//! The inbox for the Herdr app's cockpit mod: the TUI's own rows (`model::model`) as JSON, with flat lists of my PRs,
//! tickets and worktrees for the home screen, and the outcomes of the requests the rows filed.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;

use cockpit_core::theme::{DIM, GREEN, ORANGE, RED};
use cockpit_core::{files, header};
use ratatui::style::{Modifier, Style};
use ratatui::text::Line;
use serde_json::{Map, Value, json};

use crate::facts::{self, Config, ago, has_ticket, is_failing, list, needs_me, s};
use crate::icons;
use crate::inputs::Inputs;
use crate::model::{self, Ctx};
use crate::row::{Body, Call, Kind, Row};
use crate::sessions::Local;

fn results_dir() -> PathBuf {
    files::cache().join("requests").join("results")
}

/// The folders the view reads: the config's (muted.json, archived.json, ignored.json, snoozed.json, the groups), Claude's costs, and
/// the requests' outcomes.
pub fn dirs() -> Vec<PathBuf> {
    vec![files::config_dir(), files::cache().join("costs"), results_dir()]
}

/// The tabs: every source's requests, GitHub's, a code group's (`group:<id>`), the worktrees to clean up, and the
/// archived and ignored PRs.
pub const TAB_ALL: &str = "all";
pub const TAB_GITHUB: &str = "github";
pub const TAB_CLEANUP: &str = "cleanup";
pub const TAB_ARCHIVED: &str = "archived";
/// How the tabs read.
const LABEL_ALL: &str = "All";
const LABEL_CLEANUP: &str = "Clean up";
const LABEL_ARCHIVED: &str = "Archived";
/// The tabs' kinds.
const KIND_ALL: &str = "all";
const KIND_GITHUB: &str = "github";
const KIND_GROUP: &str = "group";
const KIND_CLEANUP: &str = "cleanup";
const KIND_ARCHIVED: &str = "archived";

/// What leaves a tab's lists and its count: the archived PRs' URLs, the ignored ones', and the snoozed entries.
#[derive(Clone, Debug, Default)]
pub struct Hidden {
    pub archived: Vec<String>,
    pub ignored: Vec<String>,
    pub snoozed: Vec<Value>,
}

/// The view for `{group: "feature" | "status", tab?: "all" | "github" | "group:<id>" | "cleanup" | "archived", source?:
/// <project group id>}`, from the hub's documents (the cache files before the hub has them). With a `tab`, that tab's
/// requests (it wins over `source`); with a `source` alone, that project group's requests; with neither, GitHub's. Every
/// build first ends the snoozes whose PR moved, and lists the tabs with their counts. The worktrees are scanned against
/// every source's merges, whichever tab asks.
pub fn view(args: &Value, doc: &dyn Fn(&str) -> Value) -> Value {
    let pick = |name: &str| {
        let value = doc(name);
        if value.is_null() { files::load(&files::cache().join(format!("{name}.json"))) } else { Some(value) }
    };
    let listed = cockpit_core::groups::load();
    let (github, groups) = (pick("inbox"), pick("groups"));
    let tab = args["tab"].as_str().filter(|t| [TAB_ALL, TAB_GITHUB, TAB_CLEANUP, TAB_ARCHIVED].contains(t) || cockpit_core::groups::id_of(t).is_some());
    let source = args["source"].as_str().filter(|s| crate::inputs::is_group_id(s));
    let all = crate::inputs::all_inbox(github.clone(), groups.as_ref(), &listed);
    wake(github.as_ref(), groups.as_ref(), &listed, all.as_ref());
    let worktrees = crate::worktrees::scan(&files::config(), crate::inputs::merged(all.as_ref()));
    let inputs = match (tab, source) {
        (Some(TAB_ALL | TAB_CLEANUP | TAB_ARCHIVED), _) => Inputs::with(all.clone(), pick("ci"), pick("brief"), worktrees.clone()),
        (Some(TAB_GITHUB), _) | (None, None) => Inputs::with(crate::inputs::github_inbox(github.clone()), pick("ci"), pick("brief"), worktrees.clone()),
        (Some(tab), _) => {
            Inputs::with(crate::inputs::group_inbox(groups.as_ref(), cockpit_core::groups::id_of(tab).unwrap_or_default()), None, None, worktrees.clone())
        }
        (None, Some(id)) => Inputs::with(crate::inputs::group_inbox(groups.as_ref(), id), None, None, worktrees.clone()),
    };
    static LOCAL: Mutex<Option<Local>> = Mutex::new(None);
    let mut local = LOCAL.lock().unwrap_or_else(|e| e.into_inner());
    let local = local.get_or_insert_with(Local::default);
    let mut out = model_of(&inputs, &Config::load(), args["group"] == "status", local, results());
    if let Some(tab) = tab {
        on_tab(&mut out, tab, &inputs);
    }
    let cleanup = all.as_ref().map_or(0, |all| model::cleanup_of(all, &worktrees, local).children.len());
    let hidden = Hidden { archived: crate::archive::load(), ignored: crate::archive::keys(&inputs.ignored), snoozed: crate::archive::load_snoozed() };
    out["tabs"] = Value::Array(tabs(github, groups.as_ref(), &listed, &inputs.muted, &hidden, inputs.ignored.len(), cleanup));
    out
}

/// Ends the snoozes whose listed PR moved, and notes those whose PR is missing (`cockpit_core::snoozed::review`: gone
/// after a week missing), judged against every source read so far (one not read yet keeps its entries); snoozed.json is
/// written only when an entry changed.
fn wake(github: Option<&Value>, groups: Option<&Value>, listed: &[cockpit_core::groups::Listed], all: Option<&Value>) {
    let entries = crate::archive::load_snoozed();
    let Some(all) = all.filter(|_| !entries.is_empty()) else { return };
    let github_read = github.is_some_and(|d| d["version"].as_i64() == Some(model::INBOX_VERSION));
    // A group's code is read once its lists are there; until then the document may hold its name and tasks alone.
    let groups_read: HashSet<String> = listed
        .iter()
        .filter(|g| g.code.is_some())
        .filter(|g| groups.is_some_and(|d| d[g.id.as_str()]["mine"].is_array() && d[g.id.as_str()]["direct"].is_array()))
        .map(|g| cockpit_core::groups::source(&g.id))
        .collect();
    let covered = |source: &str| if source == cockpit_core::ignored::GITHUB_SOURCE { github_read } else { groups_read.contains(source) };
    let mut prs: HashMap<String, Vec<&Value>> = HashMap::new();
    for pr in crate::archive::LISTS.iter().flat_map(|name| list(all, name)) {
        prs.entry(s(pr, "url").to_string()).or_default().push(pr);
    }
    let changes = cockpit_core::snoozed::review(&entries, &prs, &covered, cockpit_core::seen::now_ms());
    if let Err(e) = cockpit_core::snoozed::apply(&changes) {
        eprintln!("cockpit inbox: {}: {e}", cockpit_core::snoozed::path().display());
    }
}

/// The view as a tab shows it: the archived section only on the Archived tab, where it is all there is, unfolded, with
/// the ignored PRs beside it; the worktrees to clean up only on the Clean up tab, where they are all there is.
pub fn on_tab(out: &mut Value, tab: &str, inputs: &Inputs) {
    out["tab"] = json!(tab);
    if tab == TAB_ARCHIVED {
        let sections = [model::archived(&inputs.archived, false), model::ignored(&inputs.ignored)];
        out["sections"] = Value::Array(sections.iter().map(|row| row_json(row, "")).collect());
    } else if let Some(sections) = out["sections"].as_array_mut() {
        if tab == TAB_CLEANUP {
            sections.retain(|s| s["key"] == model::CLEANUP);
        } else {
            sections.retain(|s| s["key"] != crate::archive::ARCHIVED && s["key"] != model::CLEANUP);
        }
    }
}

/// How many requests a document lists once the hidden ones are taken out: unique URLs over those asked of me, of my
/// team (but in muted repos) and mine; and how many archived ones are still open.
fn count(doc: Option<Value>, muted: &[String], hidden: &Hidden) -> (usize, usize, HashSet<String>) {
    let (kept, taken) = crate::archive::split(doc, &hidden.archived, &hidden.ignored);
    let (kept, _) = crate::archive::snooze(kept, &hidden.snoozed);
    let kept = kept.unwrap_or(Value::Null);
    let team = list(&kept, "team").iter().filter(|pr| !muted.iter().any(|m| pr["repo"] == m.as_str()));
    let urls: HashSet<String> = list(&kept, "direct").iter().chain(team).chain(list(&kept, "mine")).map(|pr| s(pr, "url").to_string()).collect();
    let open = taken.iter().filter(|pr| pr[crate::archive::HIDDEN_AS] == crate::archive::ARCHIVED).count();
    (urls.len(), open, urls)
}

/// The tabs, each with its count: All, GitHub (when a group has code to tell it apart from), each code group in the
/// config's order, Clean up (when a worktree is to clean up), and Archived (the archived PRs still open and the ignored
/// ones). The snoozed PRs count in none.
pub fn tabs(
    github: Option<Value>,
    groups: Option<&Value>,
    listed: &[cockpit_core::groups::Listed],
    muted: &[String],
    hidden: &Hidden,
    ignored: usize,
    cleanup: usize,
) -> Vec<Value> {
    let tab = |id: &str, label: &str, kind: &str, count: usize| json!({"id": id, "label": label, "kind": kind, "count": count});
    let (github_count, mut archived, mut all) = count(crate::inputs::github_inbox(github), muted, hidden);
    let mut middle = Vec::new();
    let code: Vec<&cockpit_core::groups::Listed> = listed.iter().filter(|g| g.code.is_some()).collect();
    if !code.is_empty() {
        middle.push(tab(TAB_GITHUB, cockpit_core::ignored::GITHUB_LABEL, KIND_GITHUB, github_count));
    }
    for group in code {
        let (n, open, urls) = count(crate::inputs::group_inbox(groups, &group.id), muted, hidden);
        archived += open;
        all.extend(urls);
        middle.push(tab(&cockpit_core::groups::source(&group.id), &group.name, KIND_GROUP, n));
    }
    let mut out = vec![tab(TAB_ALL, LABEL_ALL, KIND_ALL, all.len())];
    out.extend(middle);
    if cleanup > 0 {
        out.push(tab(TAB_CLEANUP, LABEL_CLEANUP, KIND_CLEANUP, cleanup));
    }
    out.push(tab(TAB_ARCHIVED, LABEL_ARCHIVED, KIND_ARCHIVED, archived + ignored));
    out
}

/// The outcomes the mod wrote for requests, by file name.
fn results() -> Value {
    let mut out = Map::new();
    for entry in std::fs::read_dir(results_dir()).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".json")
            && let Some(outcome) = files::load(&entry.path())
        {
            out.insert(name, outcome);
        }
    }
    Value::Object(out)
}

/// Each ticket's cost history, oldest first, from the hub's history store.
fn series(ids: &[String]) -> HashMap<String, Vec<f64>> {
    let kept = std::fs::read_to_string(files::cache().join("history").join("ticket_estimate.jsonl")).unwrap_or_default();
    let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let mut out: HashMap<String, Vec<f64>> = HashMap::new();
    for point in kept.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()) {
        if let (Some(key), Some(value)) = (point["key"].as_str().filter(|k| wanted.contains(k)), point["value"].as_f64()) {
            out.entry(key.to_string()).or_default().push(value);
        }
    }
    out
}

pub fn model_of(inputs: &Inputs, config: &Config, by_status: bool, local: &mut Local, results: Value) -> Value {
    let data = model::usable(inputs).cloned().unwrap_or(Value::Null);
    let ids: Vec<String> = list(&data, "tickets").iter().map(|t| s(t, "id").to_string()).collect();
    let series = series(&ids);
    let ctx = Ctx { config, by_status, review: Default::default(), compact: false, series: &series };
    let (head, top) = model::model(inputs, &ctx, local);
    let state = match (&inputs.data, model::usable(inputs)) {
        (None, _) => "empty",
        (Some(_), None) => "other_version",
        _ => "ok",
    };
    let message = if state == "ok" { String::new() } else { head.first().map(plain).unwrap_or_default() };
    let errors: Vec<String> = if state == "ok" { head.iter().skip(1).map(plain).collect() } else { Vec::new() };
    let sections: Vec<Value> = top.iter().map(|row| row_json(row, "")).collect();
    let alerts = top.iter().find(|r| r.key == "alerts").map_or(0, |r| r.children.len());
    let (prs, tickets, worktrees) = (prs(&data, &inputs.ci), tickets(&data, inputs), worktrees(&data, inputs));
    let direct = list(&data, "direct").len();
    let counts = json!({
        "needs_you": prs.iter().filter(|p| p["needs_you"] == true).count() + direct,
        "reviews": direct + list(&data, "team").len(),
        "direct": direct,
        "tickets": tickets.len(),
        "in_progress": tickets.iter().filter(|t| t["statusType"] == "started").count(),
        "prs": prs.len(),
        "ready": prs.iter().filter(|p| p["ready"]["state"] == "ready").count(),
        "failing": prs.iter().filter(|p| p["ci"] == "FAILURE" || p["ci"] == "ERROR").count(),
        "alerts": alerts,
        "worktrees": worktrees.len(),
        "cleanup": worktrees.iter().filter(|w| w["merged"] == true && w["blockers"].as_array().is_some_and(Vec::is_empty)).count(),
    });
    // When it was fetched goes out by the minute the app shows it in, not the millisecond: each refresh would move the
    // whole view otherwise.
    json!({
        "updated": if data["at"].is_null() { String::new() } else { facts::clock(&data["at"]) },
        "state": state,
        "message": message,
        "errors": errors,
        "sources": header::json(&header::sources(&[&data, &inputs.ci]), header::now()),
        "group": if by_status { "status" } else { "feature" },
        "counts": counts,
        "sections": sections,
        "prs": prs,
        "tickets": tickets,
        "worktrees": worktrees,
        "results": results,
    })
}

// ---------------------------------------------------------------------------------------------------------------------
// Flat lists

fn run_of<'a>(ci: &'a Value, pr: &Value) -> Option<&'a Value> {
    list(ci, "runs").iter().find(|r| r["repo"] == pr["repo"] && r["branch"] == pr["branch"])
}

fn prs(data: &Value, ci: &Value) -> Vec<Value> {
    list(data, "mine")
        .iter()
        .map(|pr| {
            let run = run_of(ci, pr);
            let (state, text, tone) = facts::readiness(pr, run);
            let ticket = list(data, "tickets").iter().map(|t| s(t, "id")).find(|id| has_ticket(s(pr, "branch"), id));
            let running = run.filter(|r| facts::flag(r, "isRunning")).map(|r| json!({"done": r["done"], "total": r["total"]}));
            json!({
                "url": pr["url"], "repo": pr["repo"], "number": pr["number"], "title": pr["title"], "branch": pr["branch"],
                "base": pr["base"], "draft": facts::flag(pr, "isDraft"), "ci": pr["ci"], "review": pr["review"],
                "updated": pr["updatedAt"], "age": ago(s(pr, "updatedAt")), "ticket": ticket, "failing": pr["failedChecks"],
                "running": running, "needs_you": needs_me(pr) || run.is_some_and(|r| s(r, "outcome") == "failed" && !facts::flag(r, "isRunning")) && !is_failing(pr),
                "ready": {"state": state, "text": text, "tone": tone},
            })
        })
        .collect()
}

fn tickets(data: &Value, inputs: &Inputs) -> Vec<Value> {
    list(data, "tickets")
        .iter()
        .map(|t| {
            let id = s(t, "id");
            let prs: Vec<&Value> = list(data, "mine").iter().filter(|pr| has_ticket(s(pr, "branch"), id)).map(|pr| &pr["url"]).collect();
            json!({
                "id": id, "title": t["title"], "url": t["url"], "status": t["status"], "statusType": t["statusType"],
                "project": t["project"], "parentId": t["parentId"], "prs": prs,
                "cost": inputs.costs.get(id).copied().filter(|c| *c != 0.0), "secs": inputs.secs.get(&id.to_uppercase()),
            })
        })
        .collect()
}

fn worktrees(data: &Value, inputs: &Inputs) -> Vec<Value> {
    let merged: HashSet<(&str, &str)> = list(data, "merged").iter().map(|m| (s(m, "repo"), s(m, "branch"))).collect();
    inputs
        .worktrees
        .iter()
        .map(|w| {
            let key = (s(w, "repo"), s(w, "branch"));
            let pr = list(data, "mine").iter().find(|pr| (s(pr, "repo"), s(pr, "branch")) == key).map(|pr| pr["url"].clone());
            let is_merged = (merged.contains(&key) || w["merged"] == true) && pr.is_none();
            json!({"path": w["path"], "repo": w["repo"], "branch": w["branch"], "changes": w["changes"], "merged": is_merged, "pr": pr,
                   "blockers": w["blockers"]})
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------------------------------
// Rows

fn plain(line: &Line) -> String {
    line.spans.iter().map(|s| s.content.as_ref()).collect::<String>().trim().to_string()
}

fn tone(style: Style) -> &'static str {
    match style.fg {
        Some(c) if c == RED => "bad",
        Some(c) if c == ORANGE => "warn",
        Some(c) if c == GREEN => "good",
        Some(c) if c == DIM => "dim",
        _ => "",
    }
}

/// A Nerd Font glyph (the private use areas): drawn as an icon in the app.
fn is_glyph(text: &str) -> bool {
    let mut chars = text.trim().chars();
    matches!((chars.next(), chars.next()), (Some(c), None) if ('\u{e000}'..='\u{f8ff}').contains(&c) || c >= '\u{f0000}')
}

fn is_glyph_char(c: char) -> bool {
    ('\u{e000}'..='\u{f8ff}').contains(&c) || c >= '\u{f0000}'
}

/// A line's spans as text and icons: each Nerd Font glyph in the text becomes an icon of its own.
fn spans(line: &Line) -> Vec<Value> {
    let mut out = Vec::new();
    for span in line.spans.iter().filter(|span| !span.content.trim().is_empty()) {
        let style = line.style.patch(span.style);
        let (tone, bold) = (tone(style), style.add_modifier.contains(Modifier::BOLD));
        let mut text = String::new();
        let flush = |text: &mut String, out: &mut Vec<Value>| {
            if !text.trim().is_empty() {
                out.push(json!({"text": text.trim(), "tone": tone, "bold": bold}));
            }
            text.clear();
        };
        for c in span.content.chars() {
            if is_glyph_char(c) {
                flush(&mut text, &mut out);
                out.push(json!({"icon": icons::lucide(&c.to_string()), "tone": tone}));
            } else {
                text.push(c);
            }
        }
        flush(&mut text, &mut out);
    }
    out
}

fn call_json(call: &Call) -> Value {
    json!({"fn": call.function, "args": call.args})
}

fn kind(kind: Kind) -> &'static str {
    match kind {
        Kind::Plain => "plain",
        Kind::Pr => "pr",
        Kind::Review => "review",
        Kind::Ticket => "ticket",
        Kind::Alert => "alert",
        Kind::Brief => "brief",
        Kind::Muted => "muted",
        Kind::Archived => "archived",
        Kind::Ignored => "ignored",
        Kind::Snoozed => "snoozed",
        Kind::Worktree => "worktree",
    }
}

fn row_json(row: &Row, above: &str) -> Value {
    let path = format!("{above}/{}", row.key);
    let acts: Vec<Value> = row
        .acts
        .iter()
        .map(|a| {
            let choices: Vec<Value> = a.act.choices.iter().zip(&a.picks).map(|(label, call)| json!({"label": label, "call": call_json(call)})).collect();
            json!({"label": a.act.label, "key": a.act.key.map(String::from), "main": a.act.main, "confirm": a.act.confirm, "call": a.call.as_ref().map(call_json), "choices": choices})
        })
        .collect();
    let mut out = json!({
        "key": row.key, "path": path, "kind": kind(row.kind), "section": row.section, "name": row.name, "expand": row.expand,
        "info": row.info.iter().map(spans).collect::<Vec<_>>(), "acts": acts, "primary": row.primary.as_ref().map(call_json),
        "status": row.status, "item": row.item,
        "children": row.children.iter().map(|kid| row_json(kid, &path)).collect::<Vec<_>>(),
    });
    match &row.body {
        Body::Text(line) => {
            out["text"] = Value::from(spans(line));
            // A heading: its icon, title and the counts after it.
            if above.is_empty() && line.spans.len() >= 2 && is_glyph(&line.spans[0].content) {
                out["icon"] = json!(icons::lucide(line.spans[0].content.trim()));
                out["title"] = json!(line.spans[1].content.trim());
                out["extra"] = json!(line.spans[2..].iter().map(|s| s.content.as_ref()).collect::<String>().trim());
            }
        }
        Body::Cells(cells) => {
            let lead: Vec<Value> = cells
                .lead
                .iter()
                .filter(|(g, _)| !g.trim().is_empty())
                .map(|(g, st)| json!({"icon": if is_glyph(g) { icons::lucide(g.trim()) } else { "circle" }, "tone": tone(*st)}))
                .collect();
            out["cells"] = json!({
                "lead": lead, "ref": cells.reference.0.trim(), "title": cells.title.0, "title_tone": tone(cells.title.1),
                "notes": cells.notes.0, "notes_tone": tone(cells.notes.1), "age": cells.age,
            });
        }
    }
    if row.kind == Kind::Ticket {
        out["item"] = json!({"id": row.key});
    }
    out
}

// ---------------------------------------------------------------------------------------------------------------------
// Actions

/// The view's own action: `forget_result [file]` drops a request's outcome once shown. The hub has the rest.
pub fn act(action: &str, args: &[Value]) -> Option<Result<String, String>> {
    match action {
        "forget_result" => {
            let file = args.first().and_then(Value::as_str).unwrap_or_default();
            if file.is_empty() || file.contains('/') {
                return Some(Err("no such result".into()));
            }
            let _ = std::fs::remove_file(results_dir().join(file));
            Some(Ok(String::new()))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> Value {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name);
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn the_rows_and_flat_lists_the_app_draws() {
        facts::freeze("2026-10-28T10:00:00Z");
        let inputs = Inputs { data: Some(fixture("inbox.json")), ci: fixture("ci.json"), brief: Some(fixture("brief.json")), ..Inputs::default() };
        let mut local = Local::fixed(HashMap::new(), Vec::new());
        let view = model_of(&inputs, &Config::from(json!({})), false, &mut local, json!({}));
        assert_eq!(view["state"], "ok");
        let keys: Vec<&str> = view["sections"].as_array().unwrap().iter().map(|s| s["key"].as_str().unwrap()).collect();
        assert_eq!(keys.last(), Some(&"other"));
        let work = view["sections"].as_array().unwrap().iter().find(|s| s["key"] == "work").unwrap();
        assert_eq!(work["icon"], "briefcase");
        let ticket = &work["children"][0]["children"][0];
        assert_eq!(ticket["kind"], "ticket");
        assert!(ticket["acts"].as_array().unwrap().iter().any(|a| a["label"] == "status" && a["choices"].as_array().unwrap().len() == 4));
        let pr = view["prs"].as_array().unwrap().first().unwrap();
        assert!(["ready", "blocked", "waiting", "draft"].contains(&pr["ready"]["state"].as_str().unwrap()));
        assert_eq!(view["counts"]["prs"], view["prs"].as_array().unwrap().len());
        let empty = model_of(&Inputs::default(), &Config::from(json!({})), true, &mut local, json!({}));
        assert_eq!((empty["state"].as_str(), empty["group"].as_str()), (Some("empty"), Some("status")));
        assert!(empty["message"].as_str().unwrap().starts_with("No data yet"));
    }

    fn group_pr(group: &str, number: u64) -> Value {
        json!({"repo": format!("{group}/web"), "number": number, "title": "MR", "url": format!("https://git.test/{group}/web/-/merge_requests/{number}"),
            "group": group, "updatedAt": "2026-10-27T10:00:00Z"})
    }

    fn groups_doc() -> Value {
        json!({"acme": {"name": "Acme", "direct": [group_pr("acme", 1)], "mine": [group_pr("acme", 2)], "merged": [],
                        "fresh": {"code": {"at": 1000, "next": 2000, "every": 60000}}},
               "beta": {"name": "Beta", "direct": [group_pr("beta", 3)], "mine": [], "merged": []}})
    }

    fn listed() -> Vec<cockpit_core::groups::Listed> {
        cockpit_core::groups::listed(&json!({"groups": [
            {"id": "acme", "name": "Acme", "code": {"command": ["x"]}},
            {"id": "notes", "name": "Notes", "todo": {"command": ["y"]}},
            {"id": "beta", "name": "Beta", "code": {"command": ["z"]}}
        ]}))
    }

    #[test]
    fn all_merges_github_and_every_code_group_each_row_saying_its_source() {
        let all = crate::inputs::all_inbox(Some(fixture("inbox.json")), Some(&groups_doc()), &listed()).unwrap();
        let direct = all["direct"].as_array().unwrap();
        let sources: HashSet<(&str, &str)> = direct.iter().map(|pr| (pr["source"].as_str().unwrap(), pr["sourceLabel"].as_str().unwrap())).collect();
        assert!(
            sources.contains(&("github", "GitHub")) && sources.contains(&("group:acme", "Acme")) && sources.contains(&("group:beta", "Beta")),
            "{sources:?}"
        );
        assert!(all["mine"].as_array().unwrap().iter().all(|pr| pr["source"].is_string()));
        assert_eq!(all["hub"]["fresh"]["group:acme"]["label"], "Acme");
        assert_eq!(all["hub"]["fresh"]["group:acme"]["source"], "group:acme");
        assert!(all["hub"]["fresh"]["group:beta"].is_null(), "a group read never yet has no chip");
    }

    #[test]
    fn without_githubs_document_all_is_the_groups_in_this_versions_shape() {
        let all = crate::inputs::all_inbox(None, Some(&groups_doc()), &listed()).unwrap();
        assert_eq!(all["version"].as_i64(), Some(model::INBOX_VERSION));
        assert_eq!(all["direct"].as_array().unwrap().len(), 2);
        let other = crate::inputs::all_inbox(Some(json!({"version": 999, "direct": [{"url": "x"}]})), Some(&groups_doc()), &listed()).unwrap();
        assert_eq!((other["version"].as_i64(), other["direct"].as_array().unwrap().len()), (Some(model::INBOX_VERSION), 2), "another version's is left out");
        assert!(crate::inputs::all_inbox(None, None, &listed()).is_none());
        let inputs = Inputs { data: Some(all), ..Inputs::default() };
        assert!(model::usable(&inputs).is_some());
    }

    #[test]
    fn tabs_count_what_each_shows_once_hidden_and_muted_are_taken_out() {
        let github = json!({"version": 1, "direct": [{"url": "https://github.com/acme/api/pull/1"}, {"url": "https://github.com/acme/api/pull/2"}],
            "team": [{"repo": "noisy", "url": "https://github.com/acme/noisy/pull/3"}, {"repo": "web", "url": "https://github.com/acme/web/pull/4"}],
            "mine": [{"url": "https://github.com/acme/api/pull/1"}, {"url": "https://github.com/acme/docs/pull/5"}]});
        let hidden = Hidden {
            archived: vec!["https://github.com/acme/docs/pull/5".to_string()],
            ignored: vec!["https://git.test/acme/web/-/merge_requests/2".to_string()],
            snoozed: vec![cockpit_core::snoozed::pr_entry(&json!({"url": "https://github.com/acme/web/pull/4", "repo": "web"}))],
        };
        let tabs = tabs(Some(github.clone()), Some(&groups_doc()), &listed(), &["noisy".to_string()], &hidden, 2, 0);
        let seen: Vec<(&str, &str, &str, u64)> =
            tabs.iter().map(|t| (t["id"].as_str().unwrap(), t["label"].as_str().unwrap(), t["kind"].as_str().unwrap(), t["count"].as_u64().unwrap())).collect();
        assert_eq!(
            seen,
            [
                ("all", "All", "all", 4),
                ("github", "GitHub", "github", 2),
                ("group:acme", "Acme", "group", 1),
                ("group:beta", "Beta", "group", 1),
                ("archived", "Archived", "archived", 3)
            ],
            "the archived count is the archived PRs still open and the ignored entries; a snoozed one counts nowhere"
        );
        let alone = super::tabs(Some(github.clone()), None, &[], &[], &Hidden::default(), 0, 0);
        assert_eq!(alone.iter().map(|t| t["id"].as_str().unwrap()).collect::<Vec<_>>(), ["all", "archived"], "no GitHub tab with no group to tell apart");
        let cleaning = super::tabs(Some(github), None, &[], &[], &Hidden::default(), 0, 3);
        let ids: Vec<(&str, u64)> = cleaning.iter().map(|t| (t["id"].as_str().unwrap(), t["count"].as_u64().unwrap())).collect();
        assert_eq!(ids, [("all", 5), (TAB_CLEANUP, 3), ("archived", 0)], "Clean up shows once a worktree is to clean up, before Archived");
        assert_eq!(cleaning[1]["label"], LABEL_CLEANUP);
    }

    #[test]
    fn the_archived_tab_lists_archived_and_ignored_prs_with_their_restore_and_the_others_leave_them_out() {
        facts::freeze("2026-10-28T10:00:00Z");
        let all = crate::inputs::all_inbox(Some(fixture("inbox.json")), Some(&groups_doc()), &listed());
        let archived_url = "https://git.test/acme/web/-/merge_requests/1";
        let entry = model::ignored_entry(&crate::inputs::stamp(json!({"mine": [group_pr("acme", 2)]}), "group:acme", "Acme")["mine"][0]);
        let ignored = vec![entry.clone()];
        let (data, taken) = crate::archive::split(all, &[archived_url.to_string()], &crate::archive::keys(&ignored));
        let inputs = Inputs { data, archived: taken, ignored, ..Inputs::default() };
        let mut local = Local::fixed(HashMap::new(), Vec::new());
        let config = Config::from(json!({}));
        let mut out = model_of(&inputs, &config, false, &mut local, json!({}));
        on_tab(&mut out, TAB_ARCHIVED, &inputs);
        let sections = out["sections"].as_array().unwrap();
        assert_eq!(sections.iter().map(|s| s["key"].as_str().unwrap()).collect::<Vec<_>>(), ["archived", "ignored"]);
        let row = &sections[0]["children"][0];
        assert_eq!((row["kind"].as_str(), row["expand"].as_bool(), row["item"]["hidden"].as_str()), (Some("archived"), Some(true), Some("archived")));
        assert_eq!((row["item"]["source"].as_str(), row["item"]["sourceLabel"].as_str()), (Some("group:acme"), Some("Acme")));
        let restore = row["acts"].as_array().unwrap().iter().find(|a| a["label"] == "restore").unwrap();
        assert_eq!((restore["key"].as_str(), &restore["call"]), (Some("u"), &json!({"fn": "set_archived", "args": [archived_url, false]})));
        let ignored_row = &sections[1]["children"][0];
        assert_eq!((ignored_row["kind"].as_str(), ignored_row["item"]["hidden"].as_str()), (Some("ignored"), Some("ignored")));
        assert_eq!(ignored_row["cells"]["notes"], "ignored · Acme");
        let restore = ignored_row["acts"].as_array().unwrap().iter().find(|a| a["label"] == "restore").unwrap();
        assert_eq!(restore["call"], json!({"fn": "set_ignored", "args": [entry, false]}));
        let mut all_tab = model_of(&inputs, &config, false, &mut local, json!({}));
        assert!(all_tab["sections"].as_array().unwrap().iter().any(|s| s["key"] == "archived"), "without a tab the folded archive stays");
        on_tab(&mut all_tab, TAB_ALL, &inputs);
        assert!(!all_tab["sections"].as_array().unwrap().iter().any(|s| s["key"] == "archived" || s["key"] == "ignored"));
        let mut acts = Vec::new();
        labels(&all_tab, &mut acts);
        assert!(acts.iter().any(|l| l == "ignore"), "the rows can be ignored");
    }

    #[test]
    fn a_snoozed_pr_waits_folded_at_the_bottom_of_its_tab_and_the_archived_tab_leaves_it_out() {
        facts::freeze("2026-10-28T10:00:00Z");
        let data = fixture("inbox.json");
        let pr = list(&data, "mine")[0].clone();
        let url = s(&pr, "url").to_string();
        let mut local = Local::fixed(HashMap::new(), Vec::new());
        let config = Config::from(json!({}));
        let awake = model_of(&Inputs { data: Some(data.clone()), ..Inputs::default() }, &config, false, &mut local, json!({}));
        let mut acts = Vec::new();
        labels(&awake, &mut acts);
        assert!(acts.iter().any(|l| l == model::SNOOZE.0), "the rows can be snoozed");
        let (data, snoozed) = crate::archive::snooze(Some(data), &[model::snoozed_entry(&pr)]);
        let inputs = Inputs { data, snoozed, ..Inputs::default() };
        let mut out = model_of(&inputs, &config, false, &mut local, json!({}));
        on_tab(&mut out, TAB_ALL, &inputs);
        let sections = out["sections"].as_array().unwrap();
        let last = sections.last().unwrap();
        assert_eq!((last["key"].as_str(), last["expand"].as_bool(), last["title"].as_str()), (Some(model::SNOOZED), Some(false), Some(model::SNOOZED_TITLE)));
        let row = &last["children"][0];
        assert_eq!((row["kind"].as_str(), row["key"].as_str(), row["item"]["hidden"].as_str()), (Some("snoozed"), Some(url.as_str()), Some("snoozed")));
        let wake = row["acts"].as_array().unwrap().iter().find(|a| a["label"] == model::UNSNOOZE.0).unwrap();
        assert_eq!((wake["key"].as_str(), &wake["call"]), (Some("u"), &json!({"fn": model::SET_SNOOZED, "args": [url, false]})));
        let elsewhere = sections.iter().take(sections.len() - 1).any(|s| s.to_string().contains(&format!("\"key\":\"{url}\"")));
        assert!(!elsewhere, "it left its own section");
        on_tab(&mut out, TAB_ARCHIVED, &inputs);
        assert!(!out["sections"].as_array().unwrap().iter().any(|s| s["key"] == model::SNOOZED));
    }

    #[test]
    fn a_build_ends_the_snoozes_whose_pr_moved_notes_a_missing_one_and_leaves_the_file_when_nothing_changed() {
        crate::test_home::home();
        let path = cockpit_core::snoozed::path();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let github = json!({"version": model::INBOX_VERSION, "direct": [{"url": "https://github.com/acme/api/pull/1", "ci": "PENDING"},
            {"url": "https://github.com/acme/api/pull/2", "ci": "SUCCESS"}], "mine": []});
        let groups = json!({"acme": {"name": "Acme", "direct": [], "mine": [group_pr("acme", 7)], "merged": []}, "beta": {"name": "Beta"}});
        let was = |url: &str, ci: &str, source: &str| {
            let mut entry = cockpit_core::snoozed::pr_entry(&json!({"url": url, "ci": ci}));
            entry["source"] = json!(source);
            entry
        };
        let asleep = was("https://github.com/acme/api/pull/1", "PENDING", "github");
        let moved = was("https://github.com/acme/api/pull/2", "PENDING", "github");
        let closed = was("https://git.test/acme/web/-/merge_requests/9", "SUCCESS", "group:acme");
        let unread = was("https://git.test/beta/web/-/merge_requests/3", "SUCCESS", "group:beta");
        std::fs::write(&path, json!([asleep, moved, closed, unread]).to_string()).unwrap();
        let build = || {
            let all = crate::inputs::all_inbox(Some(github.clone()), Some(&groups), &listed());
            wake(Some(&github), Some(&groups), &listed(), all.as_ref());
        };
        build();
        let left = cockpit_core::snoozed::load();
        let keys: Vec<&str> = left.iter().map(|e| e["key"].as_str().unwrap()).collect();
        assert_eq!(keys, [asleep["key"].as_str().unwrap(), closed["key"].as_str().unwrap(), unread["key"].as_str().unwrap()], "the moved one ends");
        assert!(left[1][cockpit_core::snoozed::MISSING_SINCE].is_u64(), "a missing one is kept, noted since when (a fetch may be partial)");
        assert!(left[0][cockpit_core::snoozed::MISSING_SINCE].is_null() && left[2][cockpit_core::snoozed::MISSING_SINCE].is_null());
        let written = std::fs::metadata(&path).unwrap().modified().unwrap();
        build();
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), written, "nothing changed: the file is left alone");
        let (_, shown) = crate::archive::snooze(crate::inputs::all_inbox(Some(github.clone()), Some(&groups), &listed()), &left);
        assert_eq!(shown.len(), 1, "a missing one has no PR to show under Snoozed");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn the_worktrees_to_clean_up_show_on_their_own_tab_alone() {
        let mut data = fixture("inbox.json");
        data["merged"] = json!([{"repo": "api", "branch": "me/old", "headSha": "abc"}]);
        let tree = json!({"path": "/w/api/old", "repo": "api", "branch": "me/old", "changes": 0, "merged": true, "blockers": []});
        let inputs = Inputs { data: Some(data.clone()), worktrees: vec![tree.clone()], ..Inputs::default() };
        let mut local = Local::fixed(HashMap::new(), Vec::new());
        let config = Config::from(json!({}));
        assert_eq!(model::cleanup_of(&data, &[tree], &mut local).children.len(), 1, "what the tab counts");
        let keys = |out: &Value| out["sections"].as_array().unwrap().iter().map(|s| s["key"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        let mut all = model_of(&inputs, &config, false, &mut local, json!({}));
        assert!(keys(&all).contains(&model::CLEANUP.to_string()), "the model builds it");
        on_tab(&mut all, TAB_ALL, &inputs);
        assert!(!keys(&all).contains(&model::CLEANUP.to_string()), "no source tab lists it");
        let mut cleanup = model_of(&inputs, &config, false, &mut local, json!({}));
        on_tab(&mut cleanup, TAB_CLEANUP, &inputs);
        assert_eq!(keys(&cleanup), [model::CLEANUP]);
        let remove = cleanup["sections"][0]["children"][0]["acts"].as_array().unwrap().iter().any(|a| a["call"]["fn"] == "remove_worktree");
        assert!(remove, "its rows keep their Remove");
    }

    #[test]
    fn a_refresh_within_the_minute_leaves_the_view_as_it_was() {
        facts::freeze("2026-10-28T10:00:00Z");
        let mut local = Local::fixed(HashMap::new(), Vec::new());
        let mut view_at = |ms: u64| {
            let mut data = fixture("inbox.json");
            data["at"] = json!(ms);
            let inputs = Inputs { data: Some(data), ci: fixture("ci.json"), ..Inputs::default() };
            model_of(&inputs, &Config::from(json!({})), false, &mut local, json!({}))
        };
        let minute = 1_761_645_540_000;
        assert_eq!(view_at(minute + 10_000), view_at(minute + 40_000), "the app shows when it was updated by the minute");
    }

    /// Every act label in the model, however deep its row.
    fn labels(v: &Value, out: &mut Vec<String>) {
        match v {
            Value::Object(m) => {
                for a in m.get("acts").and_then(Value::as_array).into_iter().flatten() {
                    out.extend(a["label"].as_str().map(str::to_string));
                }
                m.values().for_each(|x| labels(x, out));
            }
            Value::Array(a) => a.iter().for_each(|x| labels(x, out)),
            _ => {}
        }
    }

    #[test]
    fn without_claude_code_only_github_reruns_are_offered() {
        facts::freeze("2026-10-28T10:00:00Z");
        let mut ci = fixture("ci.json");
        let inputs = |ci: &Value| Inputs { data: Some(fixture("inbox.json")), ci: ci.clone(), ..Inputs::default() };
        let offered = |ci: &Value, config: Config| {
            let mut out = Vec::new();
            labels(&model_of(&inputs(ci), &config, false, &mut Local::fixed(HashMap::new(), Vec::new()), json!({})), &mut out);
            out
        };
        assert!(offered(&ci, Config::from(json!({}))).iter().any(|l| l == "rerun"), "the fixture has a failed run to rerun");
        assert!(!offered(&ci, Config::from(json!({})).without_claude()).iter().any(|l| l == "rerun" || l == "redeploy" || l == "done"));
        for run in ci["runs"].as_array_mut().unwrap() {
            run["slug"] = json!(format!("acme/{}", run["repo"].as_str().unwrap()));
        }
        assert!(offered(&ci, Config::from(json!({})).without_claude()).iter().any(|l| l == "rerun"));
    }
}
