//! Project groups: the config's `groups`, each a folder with its own code requests and to-do tasks, read through the
//! group's own tools and written to the `groups` document under the group's id. A group's tools are a local script
//! (`command`, see `cockpit_connectors::script`) run in the group's folder, or for its code an MCP `server` of the
//! `servers` block. Groups read on a thread of their own, so a slow script never holds the main feed, and each keeps
//! its own freshness and error: one group failing shows on that group only.
//!
//! ```json
//! "groups": [{ "id": "acme", "name": "Acme", "cwd": "~/work/acme",
//!              "code": { "name": "GitLab", "command": ["python3", "…/merge_requests.py"],
//!                        "tools": { "listReviews": {"args": ["cockpit", "--scope", "review"]}, … } },
//!              "todo": { "name": "Todoist", "command": ["python3", "…/cockpit_tasks.py"],
//!                        "tools": { "list": {"args": ["list", "--settings", "…"]}, "complete": {…}, … } } }]
//! ```
//!
//! The document: `{"<id>": {"name", "direct", "mine", "merged", "projects", "tasks", "fresh": {"code", "todo"}}}`, each
//! request row carrying `group: <id>`.

use std::collections::HashMap;
use std::path::Path;

use cockpit_connectors::script::{Script, expand_home, is_script};
use cockpit_connectors::{Server, block_on, code};
use cockpit_core::files;
use serde_json::{Map, Value, json};

use super::http::Failure;
use super::schedule::Schedule;
use super::{asked_at, mcp, now_ms, now_secs};

/// The document the groups fill.
pub const DOC: &str = "groups";
/// The file a group action writes to have the groups read again at once, without the main feed's sources.
pub const REFRESH_FILE: &str = "groups-refresh-request";
/// Seconds between two reads of a group's code or tasks, unless the group's `every` says otherwise (at least 15).
const DEFAULT_EVERY: u64 = 60;
/// A script source prints cockpit's own field names, so its fields map to themselves unless the section maps them.
const CODE_FIELDS: [&str; 15] =
    ["repo", "number", "title", "url", "author", "authorName", "updatedAt", "isDraft", "review", "ci", "branch", "base", "mergeSha", "mergedAt", "localPath"];

/// One group of the config.
#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    pub id: String,
    pub name: String,
    pub cwd: Option<String>,
    pub code: Option<Value>,
    pub todo: Option<Value>,
    pub every: u64,
}

/// The config's groups, those with an id and a source, in order; a repeated id keeps its first group.
pub fn groups(config: &Value) -> Vec<Group> {
    let mut seen = std::collections::HashSet::new();
    config["groups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|g| g["enabled"] != false)
        .filter_map(|g| {
            let id = g["id"].as_str().map(str::trim).filter(|id| is_id(id))?.to_string();
            let cwd = g["cwd"].as_str().filter(|c| !c.is_empty()).map(expand_home);
            let section = |key: &str| Some(&g[key]).filter(|s| s.is_object() && s["enabled"] != false).map(|s| with_cwd(s, cwd.as_deref()));
            let (code, todo) = (section("code"), section("todo"));
            (code.is_some() || todo.is_some()).then(|| Group {
                name: g["name"].as_str().unwrap_or(&id).to_string(),
                every: g["every"].as_u64().unwrap_or(DEFAULT_EVERY).max(15),
                id,
                cwd,
                code,
                todo,
            })
        })
        .filter(|g| seen.insert(g.id.clone()))
        .collect()
}

/// A group id: letters, digits, `-` and `_`, as it names the group in spaces, the document and environment values.
pub fn is_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A section that runs a script, in the group's folder unless it names its own.
fn with_cwd(section: &Value, cwd: Option<&str>) -> Value {
    let mut section = section.clone();
    if is_script(&section) && section["cwd"].as_str().is_none_or(str::is_empty)
        && let Some(cwd) = cwd
    {
        section["cwd"] = json!(cwd);
    }
    section
}

/// The code mapping of a group's section: a script's fields map to themselves unless it maps them.
pub fn code_mapping(section: &Value) -> Value {
    let mut mapping = code::mapping(section);
    if is_script(section) {
        let fields = mapping["fields"].as_object_mut().expect("code::mapping gives fields");
        fields.entry("prs").or_insert_with(|| json!("prs"));
        for name in CODE_FIELDS {
            fields.entry(name).or_insert_with(|| json!(name));
        }
    }
    mapping
}

/// A group's requests: `{direct, mine, merged}`, each row with the group's id.
pub fn read_code(group: &Group, section: &Value, raw: &Value) -> Result<Value, String> {
    let mapping = code_mapping(section);
    let [direct, _, _, mine, merged] = match Script::of(section) {
        Some(script) => block_on(code::inbox(&script, &mapping))?,
        None => {
            let name = section["server"].as_str().filter(|s| !s.is_empty()).ok_or("names neither a command nor a server")?;
            let server = Server::from_entry(&raw["servers"][name]).filter(Server::is_ready).ok_or_else(|| format!("no ready server {name} in servers"))?;
            mcp::code(&server, section).map_err(|f| match f {
                Failure::Other(message) => message,
                Failure::Limited(_) => "rate limited".into(),
            })?
        }
    };
    let tag = |list: Value| -> Value {
        let rows = list.as_array().cloned().unwrap_or_default();
        Value::Array(rows.into_iter().map(|mut row| { row["group"] = json!(group.id); row }).collect())
    };
    Ok(json!({"direct": tag(direct), "mine": tag(mine), "merged": tag(merged)}))
}

/// A group's tasks: the script's `list` answer, `{projects, tasks}`, each task with the group's id.
pub fn read_todo(group: &Group, section: &Value) -> Result<Value, String> {
    use cockpit_connectors::tools::Tools;
    let script = Script::of(section).ok_or("a to-do source runs a command")?;
    if !script.has("list") {
        return Err("no tool mapped for list".into());
    }
    let answer = block_on(script.call("list", &json!({})))?;
    let projects = answer["projects"].as_array().cloned().unwrap_or_default();
    let tasks: Vec<Value> = answer["tasks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| t["key"].is_string() || t["key"].is_number())
        .map(|t| {
            let mut t = t.clone();
            t["group"] = json!(group.id);
            t
        })
        .collect();
    Ok(json!({"projects": projects, "tasks": tasks}))
}

/// What a read leaves in the group's `fresh`: when it read, when it reads next, and why it last failed.
fn fresh(prev: &Value, outcome: &Result<(), String>, now: u64, every: u64, next: u64) -> Value {
    let mut fresh = json!({"every": every * 1000, "next": next * 1000});
    match outcome {
        Ok(()) => fresh["at"] = json!(now),
        Err(error) => {
            fresh["at"] = prev["at"].clone();
            fresh["error"] = json!(error);
            fresh["failingSince"] = prev["failingSince"].as_u64().map_or(json!(now), |s| json!(s));
        }
    }
    fresh
}

/// The document with one group's part written: its fields replaced on success, kept on failure, and its freshness.
pub fn merge(doc: &Value, group: &Group, kind: &str, read: &Result<Value, String>, now: u64, every: u64, next: u64) -> Value {
    let mut doc = if doc.is_object() { doc.clone() } else { json!({}) };
    let entry = doc.as_object_mut().expect("object").entry(group.id.clone()).or_insert_with(|| json!({}));
    entry["name"] = json!(group.name);
    if let Ok(Value::Object(fields)) = read {
        for (key, value) in fields {
            entry[key.as_str()] = value.clone();
        }
    }
    let outcome = read.as_ref().map(|_| ()).map_err(Clone::clone);
    let prev = entry["fresh"][kind].clone();
    entry["fresh"][kind] = fresh(&prev, &outcome, now, every, next);
    doc
}

/// The document without groups the config no longer has.
pub fn prune(doc: &Value, groups: &[Group]) -> Value {
    let kept: Map<String, Value> =
        doc.as_object().into_iter().flatten().filter(|(id, _)| groups.iter().any(|g| &g.id == *id)).map(|(k, v)| (k.clone(), v.clone())).collect();
    Value::Object(kept)
}

/// Starts the groups' thread, beside the main feed.
pub fn start() {
    std::thread::spawn(run);
}

fn run() {
    let mut schedules: HashMap<(String, &'static str), Schedule> = HashMap::new();
    let mut asked = 0;
    loop {
        let path = files::config_dir().join("config.json");
        // A config caught mid-write reads as nothing: that round is skipped rather than taken for "no groups".
        match files::load(&path) {
            Some(raw) => round(&raw, &files::cache(), &mut schedules, &mut asked),
            None if !path.exists() => round(&Value::Null, &files::cache(), &mut schedules, &mut asked),
            None => {}
        }
        std::thread::sleep(super::TICK);
    }
}

/// When a refresh was last asked: of everything (the inbox's request) or of the groups alone (a group action's).
fn asked_of(cache: &Path) -> u64 {
    let groups_only = std::fs::metadata(cache.join(REFRESH_FILE))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    asked_at(cache).max(groups_only)
}

fn round(raw: &Value, cache: &Path, schedules: &mut HashMap<(String, &'static str), Schedule>, asked: &mut u64) {
    let groups = groups(raw);
    schedules.retain(|(id, _), _| groups.iter().any(|g| &g.id == id));
    // Pruned from the document as it is at the write, so nothing written meanwhile is lost.
    let current = crate::store::global().get(DOC);
    if current.is_object() && prune(&current, &groups) != current {
        crate::store::global().update(DOC, |doc| if doc.is_object() { prune(doc, &groups) } else { doc.clone() });
    }
    let at = asked_of(cache);
    let is_asked = at > *asked;
    *asked = at;
    // The reads due this round, then each group on a thread of its own: one slow group never holds up another.
    let now = now_secs();
    let mut due: Vec<(&Group, &'static str, &Value)> = Vec::new();
    for group in &groups {
        for (kind, section) in [("code", &group.code), ("todo", &group.todo)] {
            let Some(section) = section else { continue };
            let schedule = schedules.entry((group.id.clone(), kind)).or_insert_with(|| Schedule::every(group.every));
            schedule.set_every(group.every);
            if schedule.is_due(now, is_asked) {
                due.push((group, kind, section));
            }
        }
    }
    let reads: Vec<(&Group, &'static str, Result<Value, String>)> = std::thread::scope(|scope| {
        let handles: Vec<_> = due
            .iter()
            .map(|(group, kind, section)| {
                scope.spawn(move || {
                    let read = if *kind == "code" { read_code(group, section, raw) } else { read_todo(group, section) };
                    (*group, *kind, read)
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    for (group, kind, read) in reads {
        let Some(schedule) = schedules.get_mut(&(group.id.clone(), kind)) else { continue };
        let outcome = read.as_ref().map(|_| ()).map_err(|e| Failure::Other(e.clone()));
        schedule.after(&outcome, now_secs());
        let (every, next) = (schedule.interval(), schedule.next_at());
        crate::store::global().update(DOC, |doc| merge(doc, group, kind, &read, now_ms(), every, next));
    }
}

/// A group by id from the config file, for actions.
pub fn group(id: &str) -> Option<Group> {
    let raw = files::load(&files::config_dir().join("config.json"))?;
    groups(&raw).into_iter().find(|g| g.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> Value {
        json!({"groups": [
            {"id": "acme", "name": "Acme", "cwd": "/work/acme", "code": {"command": ["tool"], "tools": {}}},
            {"id": "beta", "todo": {"command": ["todo"], "cwd": "/elsewhere", "tools": {}}, "every": 5},
            {"id": "acme", "code": {"command": ["dup"]}},
            {"id": "bad id", "code": {"command": ["x"]}},
            {"id": "off", "enabled": false, "code": {"command": ["x"]}},
            {"id": "empty"},
            {"id": "mcp", "code": {"server": "GitLab MCP", "enabled": true}, "todo": {"enabled": false, "command": ["x"]}}
        ]})
    }

    #[test]
    fn groups_parse_with_their_folders_and_defaults() {
        let groups = groups(&config());
        assert_eq!(groups.iter().map(|g| g.id.as_str()).collect::<Vec<_>>(), ["acme", "beta", "mcp"]);
        let acme = &groups[0];
        assert_eq!(acme.name, "Acme");
        assert_eq!(acme.code.as_ref().unwrap()["cwd"], "/work/acme");
        assert_eq!(acme.every, DEFAULT_EVERY);
        assert!(acme.todo.is_none());
        let beta = &groups[1];
        assert_eq!(beta.name, "beta");
        assert_eq!(beta.todo.as_ref().unwrap()["cwd"], "/elsewhere");
        assert_eq!(beta.every, 15);
        let mcp = &groups[2];
        assert!(mcp.code.as_ref().unwrap()["cwd"].is_null());
        assert!(mcp.todo.is_none());
        assert!(groups_of_nothing().is_empty());
    }

    fn groups_of_nothing() -> Vec<Group> {
        groups(&json!({}))
    }

    #[test]
    fn a_scripts_fields_map_to_themselves_unless_mapped() {
        let mapping = code_mapping(&json!({"command": ["x"], "fields": {"title": "name"}}));
        assert_eq!(mapping["fields"]["title"], "name");
        assert_eq!(mapping["fields"]["repo"], "repo");
        assert_eq!(mapping["fields"]["prs"], "prs");
        assert_eq!(mapping["fields"]["localPath"], "localPath");
        let mcp = code_mapping(&json!({"server": "x"}));
        assert!(mcp["fields"]["repo"].is_null());
    }

    #[cfg(unix)]
    fn script_group(answer: &str) -> (Group, Value) {
        let section = json!({"command": ["sh", "-c", format!("printf '%s' '{answer}'"), "sh"],
            "tools": {"listReviews": {"args": []}, "listMine": {"args": []}, "list": {"args": []}}});
        let group = Group { id: "acme".into(), name: "Acme".into(), cwd: None, code: Some(section.clone()), todo: Some(section.clone()), every: 60 };
        (group, section)
    }

    #[cfg(unix)]
    #[test]
    fn a_script_groups_requests_are_read_and_tagged() {
        let (group, section) = script_group(r#"{"prs":[{"repo":"acme/api","number":3,"title":"T","url":"https://gitlab.test/acme/api/-/merge_requests/3","updatedAt":"2026-12-01","localPath":"/work/acme/api","review":"APPROVED","ci":"FAILURE"}]}"#);
        let read = read_code(&group, &section, &json!({})).unwrap();
        let row = &read["direct"][0];
        assert_eq!((row["number"].as_i64(), row["group"].as_str(), row["localPath"].as_str()), (Some(3), Some("acme"), Some("/work/acme/api")));
        assert_eq!((row["review"].as_str(), row["ci"].as_str(), row["slug"].as_str()), (Some("APPROVED"), Some("FAILURE"), Some("acme/api")));
        assert_eq!(read["mine"][0]["isDirect"], false);
        assert_eq!(read["merged"], json!([]));
    }

    #[cfg(unix)]
    #[test]
    fn a_script_groups_tasks_are_read_and_tagged() {
        let (group, section) = script_group(r#"{"projects":[{"id":"p","name":"P","sections":[{"id":"s","name":"S"}]}],"tasks":[{"key":"t1","text":"A","done":false,"sectionId":"s"},{"text":"no key"}]}"#);
        let read = read_todo(&group, &section).unwrap();
        assert_eq!(read["projects"][0]["sections"][0]["name"], "S");
        assert_eq!(read["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(read["tasks"][0]["group"], "acme");
    }

    #[test]
    fn a_server_that_is_not_configured_fails_the_group_only() {
        let group = Group { id: "g".into(), name: "G".into(), cwd: None, code: None, todo: None, every: 60 };
        let err = read_code(&group, &json!({"server": "missing"}), &json!({"servers": {}})).unwrap_err();
        assert!(err.contains("missing"), "{err}");
        assert!(read_code(&group, &json!({}), &json!({})).is_err());
        assert!(read_todo(&group, &json!({"server": "x"})).is_err());
    }

    #[test]
    fn merge_keeps_old_data_on_failure_and_tracks_since_when() {
        let group = Group { id: "acme".into(), name: "Acme".into(), cwd: None, code: None, todo: None, every: 60 };
        let ok = merge(&Value::Null, &group, "code", &Ok(json!({"direct": [1], "mine": [], "merged": []})), 1000, 60, 2);
        assert_eq!(ok["acme"]["direct"], json!([1]));
        assert_eq!(ok["acme"]["fresh"]["code"]["at"], 1000);
        let failed = merge(&ok, &group, "code", &Err("401".into()), 2000, 60, 3);
        assert_eq!(failed["acme"]["direct"], json!([1]));
        assert_eq!(failed["acme"]["fresh"]["code"]["at"], 1000);
        assert_eq!(failed["acme"]["fresh"]["code"]["error"], "401");
        assert_eq!(failed["acme"]["fresh"]["code"]["failingSince"], 2000);
        let again = merge(&failed, &group, "code", &Err("401".into()), 3000, 60, 4);
        assert_eq!(again["acme"]["fresh"]["code"]["failingSince"], 2000);
        let todo = merge(&again, &group, "todo", &Ok(json!({"tasks": []})), 4000, 60, 5);
        assert_eq!(todo["acme"]["fresh"]["code"]["error"], "401");
        assert!(todo["acme"]["fresh"]["todo"]["error"].is_null());
        let back = merge(&todo, &group, "code", &Ok(json!({"direct": []})), 5000, 60, 6);
        assert!(back["acme"]["fresh"]["code"]["error"].is_null());
    }

    #[test]
    fn prune_drops_removed_groups() {
        let doc = json!({"acme": {"name": "A"}, "gone": {"name": "G"}});
        let groups = groups(&json!({"groups": [{"id": "acme", "code": {"command": ["x"]}}]}));
        assert_eq!(prune(&doc, &groups), json!({"acme": {"name": "A"}}));
    }

    #[test]
    fn ids_are_words() {
        assert!(is_id("acme") && is_id("web-team_2"));
        assert!(!is_id("") && !is_id("a b") && !is_id("../x"));
    }
}
