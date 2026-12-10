//! The to-do's actions: an item's ticket key or URL opened (the Markdown list's edits stay in the app), and a project
//! group's tasks completed, reopened, added, edited and moved through the group's own todo tools (see feed::groups).

use cockpit_connectors::block_on;
use cockpit_connectors::script::Script;
use cockpit_connectors::tools::Tools;
use serde_json::{Map, Value, json};

use super::{Ctx, arg};
use crate::config;
use crate::feed::groups::{self, Group};
use crate::value::{Res, text};

/// Sections a task only moves into once the person confirmed it, unless the group's `todo.confirmSections` says
/// otherwise: moving a task there can start an agent on it.
pub const CONFIRM_SECTIONS: [&str; 1] = ["Ready for Claude"];

pub fn open_link(ctx: &mut Ctx, args: &[Value]) -> Res {
    let token = text(arg(args, 0)?);
    let url = if token.to_lowercase().starts_with("http") { Some(token.clone()) } else { config::ticket_url(&token, &ctx.cfg, None) };
    let Some(url) = url else {
        ctx.note(format!("no URL known for {}: set tickets.urlTemplate in the cockpit config", token.to_uppercase()));
        return Ok(());
    };
    config::open_url(&url);
    ctx.note(format!("opened {url}"));
    Ok(())
}

/// The group a task names, and its todo section.
fn group_of(task: &Value) -> Res<(Group, Value)> {
    let id = task["group"].as_str().ok_or("the task names no group")?;
    let group = groups::group(id).ok_or_else(|| format!("no group {id} in the config"))?;
    let section = group.todo.clone().ok_or_else(|| format!("{} has no to-do source", group.name))?;
    Ok((group, section))
}

/// One verb of the group's todo tools with these values.
fn call(section: &Value, verb: &str, values: Value) -> Res {
    let script = Script::of(section).ok_or("a to-do source runs a command")?;
    if !script.has(verb) {
        return Err(format!("no tool mapped for {verb}"));
    }
    block_on(script.call(verb, &values)).map(|_| ())
}

/// The task as the document holds it, changed by `edit`, so the view shows the change before the next read.
fn patch_task(group: &str, key: &Value, edit: impl Fn(&mut Map<String, Value>)) {
    crate::store::global().update(groups::DOC, |doc| {
        let mut doc = doc.clone();
        if let Some(tasks) = doc[group]["tasks"].as_array_mut() {
            for task in tasks.iter_mut().filter(|t| &t["key"] == key) {
                if let Some(fields) = task.as_object_mut() {
                    edit(fields);
                }
            }
        }
        doc
    });
}

/// Asks the groups' feed (not the main one: GitHub, tickets and CI stay on their pace) for a fresh read, so what the
/// source did shows within a few seconds.
fn refresh() {
    let _ = std::fs::create_dir_all(cockpit_core::files::cache());
    let _ = std::fs::write(cockpit_core::files::cache().join(groups::REFRESH_FILE), crate::feed::now_ms().to_string());
}

/// The task's key, which every verb names it by: a missing one would run the script on no task.
fn key_of(task: &Value) -> Res<&Value> {
    match &task["key"] {
        Value::String(k) if !k.is_empty() => Ok(&task["key"]),
        Value::Number(_) => Ok(&task["key"]),
        _ => Err("the task has no key".into()),
    }
}

fn set_done(ctx: &mut Ctx, args: &[Value], done: bool) -> Res {
    let task = arg(args, 0)?;
    let (group, section) = group_of(task)?;
    call(&section, if done { "complete" } else { "reopen" }, json!({"key": key_of(task)?}))?;
    patch_task(&group.id, &task["key"], |t| {
        t.insert("done".into(), json!(done));
    });
    refresh();
    ctx.note(format!("{} {}", if done { "completed" } else { "reopened" }, text(&task["text"])));
    Ok(())
}

/// `task_complete [task]`.
pub fn task_complete(ctx: &mut Ctx, args: &[Value]) -> Res {
    set_done(ctx, args, true)
}

/// `task_reopen [task]`.
pub fn task_reopen(ctx: &mut Ctx, args: &[Value]) -> Res {
    set_done(ctx, args, false)
}

/// The confirm key of an add into a guarded section.
pub fn add_key(section_id: &str) -> String {
    format!("add-{section_id}")
}

/// `task_add [group, {projectId, sectionId?, text, due?}]`. Into a section listed in `confirmSections`, only on a press
/// the person confirmed (armed with `add-<sectionId>`), as a move there is.
pub fn task_add(ctx: &mut Ctx, args: &[Value]) -> Res {
    let id = text(arg(args, 0)?);
    let fields = arg(args, 1)?;
    let (group, section) = group_of(&json!({"group": id}))?;
    let content = fields["text"].as_str().map(str::trim).filter(|t| !t.is_empty()).ok_or("the task has no text")?;
    let project = fields["projectId"].as_str().filter(|p| !p.is_empty()).ok_or("the task names no project")?;
    // The ids checked are the ids sent: a section given any other way than as a string is refused, not passed on.
    let section_id = match &fields["sectionId"] {
        Value::Null => None,
        Value::String(s) if s.is_empty() => None,
        Value::String(s) => Some(s.as_str()),
        _ => return Err("a section is named by its id, as text".into()),
    };
    let due = match &fields["due"] {
        Value::Null => None,
        Value::String(d) => Some(d.as_str()).filter(|d| !d.is_empty()),
        _ => return Err("a due date is text".into()),
    };
    if let Some(section_id) = section_id {
        let doc = crate::store::global().get(groups::DOC);
        let name = section_name(&doc, &group.id, project, section_id).ok_or_else(|| format!("{} has no section {section_id} in that project", group.name))?;
        if needs_confirm(&section, &name) && !ctx.confirmed(&add_key(section_id)) {
            ctx.refuse(format!("adding into {name} needs your confirm: it can start an agent on the task"));
            return Ok(());
        }
    }
    call(&section, "add", json!({"text": content, "projectId": project, "sectionId": section_id, "due": due}))?;
    refresh();
    ctx.note(format!("added {content}"));
    Ok(())
}

/// `task_update [task, {text?, due?}]`.
pub fn task_update(ctx: &mut Ctx, args: &[Value]) -> Res {
    let task = arg(args, 0)?;
    let fields = arg(args, 1)?;
    let (group, section) = group_of(task)?;
    let content = fields["text"].as_str().map(str::trim).filter(|t| !t.is_empty());
    let due = fields["due"].as_str().filter(|d| !d.is_empty());
    if content.is_none() && due.is_none() {
        return Err("nothing to change".into());
    }
    call(&section, "update", json!({"key": key_of(task)?, "text": content, "due": due}))?;
    if let Some(content) = content {
        patch_task(&group.id, &task["key"], |t| {
            t.insert("text".into(), json!(content));
        });
    }
    refresh();
    ctx.note(format!("updated {}", content.map_or_else(|| text(&task["text"]), str::to_string)));
    Ok(())
}

/// The sections of a group a move into needs the person's confirm.
pub fn confirm_sections(section: &Value) -> Vec<String> {
    match section["confirmSections"].as_array() {
        Some(list) => list.iter().filter_map(Value::as_str).map(str::to_string).collect(),
        None => CONFIRM_SECTIONS.iter().map(|s| s.to_string()).collect(),
    }
}

/// The confirm key of a move: the one a dialog arms before a move into a guarded section is sent.
pub fn move_key(task: &Value) -> String {
    format!("move-{}", text(&task["key"]))
}

/// `task_move [task, {sectionId} | {projectId}]`: into a section, or a project's top. A section listed in
/// `confirmSections` is only entered on a press the person confirmed (armed with `move-<key>`); the section's name is
/// read from the group's own projects, never taken from the caller, and an unknown section is refused.
pub fn task_move(ctx: &mut Ctx, args: &[Value]) -> Res {
    let task = arg(args, 0)?;
    let target = arg(args, 1)?;
    let (group, section) = group_of(task)?;
    key_of(task)?;
    let section_id = target["sectionId"].as_str().filter(|s| !s.is_empty());
    let project_id = target["projectId"].as_str().filter(|p| !p.is_empty());
    let values = match (section_id, project_id) {
        (Some(s), None) => json!({"key": task["key"], "sectionId": s}),
        (None, Some(p)) => json!({"key": task["key"], "projectId": p}),
        _ => return Err("move to a section or to a project, not both".into()),
    };
    // The section is looked up in the task's own project, as the group's last read lists it.
    let project = text(&task["projectId"]);
    let name = match section_id {
        Some(id) => Some(
            section_name(&crate::store::global().get(groups::DOC), &group.id, &project, id)
                .ok_or_else(|| format!("{} has no section {id} in the task's project", group.name))?,
        ),
        None => None,
    };
    if let Some(name) = &name
        && needs_confirm(&section, name)
        && !ctx.confirmed(&move_key(task))
    {
        ctx.refuse(format!("moving into {name} needs your confirm: it can start an agent on the task"));
        return Ok(());
    }
    call(&section, "move", values)?;
    patch_task(&group.id, &task["key"], |t| {
        t.insert("sectionId".into(), section_id.map_or(Value::Null, |s| json!(s)));
        t.insert("section".into(), name.clone().map_or(Value::Null, |n| json!(n)));
        if let Some(p) = project_id {
            t.insert("projectId".into(), json!(p));
        }
    });
    refresh();
    ctx.note(format!("moved {} to {}", text(&task["text"]), name.unwrap_or_else(|| "the project's top".into())));
    Ok(())
}

/// Whether entering this section needs the person's confirm.
pub fn needs_confirm(section: &Value, name: &str) -> bool {
    confirm_sections(section).iter().any(|s| s.eq_ignore_ascii_case(name.trim()))
}

/// A section's name, from the project the document holds for the group.
fn section_name(doc: &Value, group: &str, project: &str, section_id: &str) -> Option<String> {
    doc[group]["projects"]
        .as_array()?
        .iter()
        .filter(|p| p["id"] == project)
        .flat_map(|p| p["sections"].as_array().into_iter().flatten())
        .find(|s| s["id"] == section_id)?["name"]
        .as_str()
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guarded_sections_default_to_ready_for_claude_and_follow_the_config() {
        assert!(needs_confirm(&json!({}), "Ready for Claude"));
        assert!(needs_confirm(&json!({}), " ready for claude "));
        assert!(!needs_confirm(&json!({}), "On Hold"));
        let custom = json!({"confirmSections": ["Ship"]});
        assert!(needs_confirm(&custom, "ship"));
        assert!(!needs_confirm(&custom, "Ready for Claude"));
        assert!(!needs_confirm(&json!({"confirmSections": []}), "Ready for Claude"));
    }

    #[test]
    fn section_names_come_from_the_groups_projects() {
        let doc = json!({"acme": {"projects": [{"id": "p", "sections": [{"id": "s1", "name": "On Hold"}, {"id": "s2", "name": "Ready for Claude"}]}]}});
        assert_eq!(section_name(&doc, "acme", "p", "s2").as_deref(), Some("Ready for Claude"));
        assert_eq!(section_name(&doc, "acme", "p", "nope"), None);
        assert_eq!(section_name(&doc, "acme", "other-project", "s2"), None);
        assert_eq!(section_name(&doc, "other", "p", "s2"), None);
    }

    #[test]
    fn a_task_without_a_key_is_refused() {
        assert!(key_of(&json!({})).is_err());
        assert!(key_of(&json!({"key": ""})).is_err());
        assert!(key_of(&json!({"key": "t1"})).is_ok());
        assert!(key_of(&json!({"key": 7})).is_ok());
    }

    #[test]
    fn move_keys_name_the_task() {
        assert_eq!(move_key(&json!({"key": "t1"})), "move-t1");
    }
}
