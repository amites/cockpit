//! What one rebuild reads: the documents the hub pushes, the muted repos, the archived, ignored and snoozed PRs and Claude's spend
//! per ticket, read once and handed to the model, so the model itself never touches a file and tests can feed it
//! fixtures. Every PR carries the source it came from (`source`, `sourceLabel`): GitHub's, or a project group's.

use std::collections::HashMap;
use std::path::PathBuf;

use cockpit_agents::ledger;
use cockpit_core::groups::Listed;
use cockpit_core::hub::Docs;
use cockpit_core::{files, groups, ignored};
use serde_json::{Value, json};

#[derive(Clone, Debug, Default)]
pub struct Inputs {
    /// inbox.json; None before the mod first wrote it.
    pub data: Option<Value>,
    pub ci: Value,
    pub brief: Option<Value>,
    pub muted: Vec<String>,
    /// The archived and ignored PRs the code host still lists as open, each marked with the list it came from
    /// (`archive::FROM`) and why it was taken out (`archive::HIDDEN_AS`); `data` holds them no more.
    pub archived: Vec<Value>,
    /// The ignored PRs' entries, open or not (`cockpit_core::ignored`).
    pub ignored: Vec<Value>,
    /// The snoozed PRs still asleep, marked like the archived ones (`archive::snooze`); `data` holds them no more.
    pub snoozed: Vec<Value>,
    /// What each ticket cost, in US dollars, summed over the sessions that worked on it.
    pub costs: HashMap<String, f64>,
    /// The linked worktrees of the repos: {path, repo, branch, changes}.
    pub worktrees: Vec<Value>,
    /// Seconds agents spent on each ticket this week, from the agent-time ledger.
    pub secs: HashMap<String, u64>,
    /// The hub's routines document, for the runs Today says need a look.
    pub routines: Option<Value>,
    /// The doctor's last report, read while there is no inbox yet: what is left of getting started.
    pub started: Value,
    /// Start work's runs the hub keeps, for the ones still running or failed.
    pub starts: Vec<Value>,
}

/// The documents the inbox follows through the hub.
pub const DOCS: [&str; 4] = ["inbox", "ci", "brief", "routines"];
/// The document a project group's inbox follows: the group's requests alone, none of GitHub's, CI's or the brief's.
pub const GROUP_DOCS: [&str; 1] = ["groups"];
/// The environment value that makes this inbox a project group's (set on the group's space).
pub const GROUP_VAR: &str = "COCKPIT_GROUP";

/// The project group this inbox shows, when it runs in a group's space.
pub fn group() -> Option<String> {
    std::env::var(GROUP_VAR).ok().map(|g| g.trim().to_string()).filter(|g| is_group_id(g))
}

/// A group id as the config writes it: letters, digits, `-` and `_`.
pub fn is_group_id(id: &str) -> bool {
    groups::is_id(id)
}

/// The inbox document's lists of PRs, each row of which says its source.
pub const PR_LISTS: [&str; 5] = ["direct", "team", "botPrs", "mine", "merged"];

/// The document with each PR marked with its source and how that reads, unless it says one already.
pub fn stamp(mut doc: Value, source: &str, label: &str) -> Value {
    for name in PR_LISTS {
        for pr in doc.get_mut(name).and_then(Value::as_array_mut).into_iter().flatten().filter(|pr| pr.is_object()) {
            if pr["source"].as_str().is_none_or(str::is_empty) {
                pr["source"] = json!(source);
                pr["sourceLabel"] = json!(label);
            }
        }
    }
    doc
}

/// GitHub's inbox document with its PRs marked as GitHub's.
pub fn github_inbox(data: Option<Value>) -> Option<Value> {
    data.map(|d| stamp(d, ignored::GITHUB_SOURCE, ignored::GITHUB_LABEL))
}

/// An inbox document of this version with nothing in it, which the groups' requests fill when GitHub's is missing.
fn skeleton() -> Value {
    json!({"version": crate::model::INBOX_VERSION, "direct": [], "team": [], "botRepos": [], "mine": [], "merged": [], "tickets": [], "errors": []})
}

/// Every source's requests in one inbox document: GitHub's (or an empty one of this version when it is missing or of
/// another version) with each code group's requests asking for my review, mine and merged added, every PR marked with
/// its source, and each group's freshness as a chip of its own (`hub.fresh["group:<id>"]`). None when there is nothing.
pub fn all_inbox(github: Option<Value>, groups_doc: Option<&Value>, listed: &[Listed]) -> Option<Value> {
    let github = github_inbox(github.filter(|d| d["version"].as_i64() == Some(crate::model::INBOX_VERSION)));
    let parts: Vec<Value> = listed.iter().filter(|g| g.code.is_some()).filter_map(|g| group_inbox(groups_doc, &g.id)).collect();
    if github.is_none() && parts.is_empty() {
        return None;
    }
    let mut doc = github.unwrap_or_else(skeleton);
    for part in parts {
        for name in ["direct", "mine", "merged"] {
            let rows = part[name].as_array().cloned().unwrap_or_default();
            match doc.get_mut(name).and_then(Value::as_array_mut) {
                Some(list) => list.extend(rows),
                None => doc[name] = Value::Array(rows),
            }
        }
        let chip = &part["hub"]["fresh"]["github"];
        if chip.is_object() {
            let source = groups::source(part["group"]["id"].as_str().unwrap_or_default());
            let mut chip = chip.clone();
            chip["source"] = json!(source);
            doc["hub"]["fresh"][source.as_str()] = chip;
        }
    }
    Some(doc)
}

/// The documents this inbox follows.
pub fn docs(group: Option<&str>) -> &'static [&'static str] {
    if group.is_some() { &GROUP_DOCS } else { &DOCS }
}

/// A group's part of the `groups` document in the inbox document's shape: its requests asking for my review, mine and
/// merged, and its code source's freshness as the chip the header draws (labelled with the group's name). None before
/// the hub first read the group.
pub fn group_inbox(groups: Option<&Value>, id: &str) -> Option<Value> {
    let group = groups.map(|g| &g[id]).filter(|g| g.is_object())?;
    let list = |key: &str| group[key].as_array().cloned().map(Value::Array).unwrap_or_else(|| json!([]));
    let code = &group["fresh"]["code"];
    let name = group["name"].as_str().unwrap_or(id);
    // The inbox's own version: the model reads no document written by another one.
    let doc = json!({
        "version": crate::model::INBOX_VERSION,
        "direct": list("direct"), "team": [], "botRepos": [], "mine": list("mine"), "merged": list("merged"),
        "tickets": [], "errors": [], "group": {"id": id, "name": name},
    });
    let mut doc = stamp(doc, &cockpit_core::groups::source(id), name);
    if code.is_object() {
        let error = code["error"].as_str().map(|message| json!({"kind": "other", "message": message, "since": code["failingSince"]}));
        doc["hub"]["fresh"]["github"] = json!({"source": "github", "label": name, "at": code["at"], "next": code["next"], "every": code["every"],
            "error": error});
        doc["hub"]["github"] = code["at"].clone();
    }
    Some(doc)
}

impl Inputs {
    /// The TUI's inputs: the worktrees as last scanned, a new scan running off the keys' thread when due.
    pub fn read(docs: &Docs) -> Self {
        if let Some(id) = group() {
            let data = group_inbox(docs.get("groups"), &id);
            let worktrees = crate::worktrees::scan_later(&files::config(), merged(data.as_ref()));
            return Self::with(data, None, None, worktrees);
        }
        let routines = docs.get("routines").cloned();
        let data = github_inbox(docs.get("inbox").cloned());
        let worktrees = crate::worktrees::scan_later(&files::config(), merged(data.as_ref()));
        Self { routines, ..Self::with(data, docs.get("ci").cloned(), docs.get("brief").cloned(), worktrees) }
    }

    /// The documents given and the worktrees as scanned, with what the inbox reads on disk beside them.
    pub fn with(data: Option<Value>, ci: Option<Value>, brief: Option<Value>, worktrees: Vec<Value>) -> Self {
        let ignored = crate::archive::load_ignored();
        let (data, archived) = crate::archive::split(data, &crate::archive::load(), &crate::archive::keys(&ignored));
        let (data, snoozed) = crate::archive::snooze(data, &crate::archive::load_snoozed());
        Self {
            data,
            archived,
            ignored,
            snoozed,
            ci: ci.unwrap_or_else(|| json!({"runs": []})),
            brief,
            muted: muted(),
            costs: ticket_costs(),
            worktrees,
            secs: ticket_week(crate::worktrees::now_ms()),
            routines: None,
            started: cockpit_core::started::report(),
            starts: starts(),
        }
    }
}

/// The code host's merged pull requests, from the inbox document.
pub fn merged(data: Option<&Value>) -> &[Value] {
    data.and_then(|d| d["merged"].as_array()).map_or(&[], Vec::as_slice)
}

/// Start work's runs as the hub keeps them in start-runs.json.
pub fn starts() -> Vec<Value> {
    files::load(&files::cache().join("start-runs.json")).and_then(|v| v["runs"].as_array().cloned()).unwrap_or_default()
}

/// Seconds agents spent on each ticket since Monday 00:00 local, from the agents' ledger.
pub fn ticket_week(now: u64) -> HashMap<String, u64> {
    let (_, monday) = ledger::day_and_week_start(now);
    let totals = ledger::totals(&ledger::read(&ledger::path(), monday), now);
    totals.tickets.into_iter().map(|(ticket, (_, week))| (ticket.to_uppercase(), week)).collect()
}

fn muted() -> Vec<String> {
    files::load(&files::config_dir().join("muted.json"))
        .and_then(|v| v.as_array().map(|a| a.iter().filter_map(|r| r.as_str().map(str::to_string)).collect()))
        .unwrap_or_default()
}

/// What each ticket cost, as the hub's count estimates it everywhere (`usage::ticket_estimates`).
fn ticket_costs() -> HashMap<String, f64> {
    cockpit_core::usage::ticket_estimates()
}

pub fn json_files(dir: &str) -> Vec<PathBuf> {
    let mut paths: Vec<_> = std::fs::read_dir(files::cache().join(dir))
        .map(|entries| entries.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")).collect())
        .unwrap_or_default();
    paths.sort();
    paths
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_groups_inbox_is_its_requests_alone_with_its_chip() {
        let groups = json!({"acme": {"name": "Acme", "direct": [{"number": 1, "group": "acme"}], "mine": [{"number": 2}], "merged": [],
            "fresh": {"code": {"at": 1000, "next": 2000, "every": 60000, "error": "listMine: 401", "failingSince": 900}}},
            "beta": {"name": "Beta", "direct": [{"number": 9}]}});
        let doc = group_inbox(Some(&groups), "acme").unwrap();
        assert_eq!(doc["direct"], json!([{"number": 1, "group": "acme", "source": "group:acme", "sourceLabel": "Acme"}]), "each row says its source");
        assert_eq!(doc["mine"][0]["number"], 2);
        assert_eq!((doc["team"].clone(), doc["tickets"].clone()), (json!([]), json!([])));
        assert_eq!(doc["hub"]["fresh"]["github"]["label"], "Acme");
        assert_eq!(doc["hub"]["fresh"]["github"]["error"], json!({"kind": "other", "message": "listMine: 401", "since": 900}));
        assert!(!doc.to_string().contains("\"number\":9"), "another group's rows never show");
        // The model takes it as its own version's document, so the rows show.
        let inputs = Inputs { data: Some(doc.clone()), ..Inputs::default() };
        assert!(crate::model::usable(&inputs).is_some(), "a group's inbox must read as this version's: {doc}");
        let quiet = group_inbox(Some(&groups), "beta").unwrap();
        assert!(quiet["hub"].is_null());
        assert!(group_inbox(Some(&groups), "gone").is_none());
        assert!(group_inbox(None, "acme").is_none());
    }

    #[test]
    fn group_ids_are_words_and_pick_the_documents() {
        assert!(is_group_id("acme") && !is_group_id("../x") && !is_group_id(""));
        assert_eq!(docs(Some("acme")), &GROUP_DOCS);
        assert_eq!(docs(None), &DOCS);
    }

    #[test]
    fn ticket_rows_read_the_agents_ledger() {
        crate::test_home::home();
        let path = ledger::path();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let now = crate::worktrees::now_ms();
        let lines = [
            json!({"start": now - 3_600_000, "end": now - 1_800_000, "ticket": "ENG-1", "terminal": "app:t1"}),
            json!({"start": now - 2_700_000, "end": now - 900_000, "ticket": "ENG-1", "terminal": "app:t2"}),
            json!({"start": now - 600_000, "end": now, "ticket": "eng-2", "terminal": "app:t3"}),
        ];
        std::fs::write(&path, lines.iter().map(|l| l.to_string()).collect::<Vec<_>>().join("\n")).unwrap();
        let week = ticket_week(now);
        // Stretches that started before Monday count from Monday on: early in a week ENG-1 may hold less.
        assert!(week.get("ENG-1").is_some_and(|s| *s <= 2700));
        assert!(week.get("ENG-2").is_some_and(|s| *s <= 600));
        assert_eq!(week.len(), 2);
    }

    #[test]
    fn ticket_costs_are_the_hub_s_estimates() {
        let home = crate::test_home::home();
        let cache = home.join(".cache/cockpit");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("estimates.json"), r#"{"at": 1, "sessions": {"s-a": 4.0}, "tickets": {"ENG-1": 3.0, "ENG-2": 1.0}}"#).unwrap();
        let got = ticket_costs();
        assert_eq!((got["ENG-1"], got["ENG-2"], got.len()), (3.0, 1.0, 2), "{got:?}");
    }
}
