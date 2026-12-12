//! What was ignored: PRs (GitHub's or a group's), to-do items and a group's tasks hidden for good until restored, kept in
//! the config folder's ignored.json and read the same way by the inbox, the to-do, the hub's actions, its counts and its
//! notifications. Unlike an archived PR, an ignored one stays hidden once it closes, and its merge says nothing either.
//!
//! Each entry: `{kind: "pr" | "todo" | "task", key, source, sourceLabel, title, ref?, url?, at}`. The key is a PR's URL,
//! `todo:<the item's undated text>` for an item of todo.md, `task:<group id>:<task key>` for a group's task.

use std::path::PathBuf;

use serde_json::{Value, json};

use crate::{files, groups};

/// The file's name in the config folder.
pub const FILE: &str = "ignored.json";
/// An entry's kinds.
pub const KIND_PR: &str = "pr";
pub const KIND_TODO: &str = "todo";
pub const KIND_TASK: &str = "task";
/// The key prefixes of a to-do item's entry and of a group task's.
pub const TODO_PREFIX: &str = "todo:";
pub const TASK_PREFIX: &str = "task:";
/// GitHub's PRs as a source: its id and how it reads.
pub const GITHUB_SOURCE: &str = "github";
pub const GITHUB_LABEL: &str = "GitHub";
/// The to-do file as a source: its id and how it reads.
pub const TODO_SOURCE: &str = "todo";
pub const TODO_LABEL: &str = "To-do";

/// Where the ignored entries are kept.
pub fn path() -> PathBuf {
    files::config_dir().join(FILE)
}

/// The entries a value holds: objects with a key, a bare string read as `{key}`, keys trimmed, anything else left out;
/// None when it is not a list.
pub fn parse(value: &Value) -> Option<Vec<Value>> {
    let items = value.as_array()?;
    let entry = |item: &Value| -> Option<Value> {
        match item {
            Value::String(key) => Some(key.trim()).filter(|k| !k.is_empty()).map(|k| json!({"key": k})),
            Value::Object(_) => {
                let key = item["key"].as_str().map(str::trim).filter(|k| !k.is_empty())?.to_string();
                let mut item = item.clone();
                item["key"] = json!(key);
                Some(item)
            }
            _ => None,
        }
    };
    Some(items.iter().filter_map(entry).collect())
}

/// The ignored entries; none when the file is missing or is not a list.
pub fn load() -> Vec<Value> {
    files::load(&path()).and_then(|v| parse(&v)).unwrap_or_default()
}

/// An entry's kind: its own, or for a bare key the one its prefix says (a PR's URL has none).
pub fn kind_of(entry: &Value) -> &str {
    let key = entry["key"].as_str().unwrap_or_default();
    entry["kind"].as_str().filter(|k| !k.is_empty()).unwrap_or(if key.starts_with(TODO_PREFIX) {
        KIND_TODO
    } else if key.starts_with(TASK_PREFIX) {
        KIND_TASK
    } else {
        KIND_PR
    })
}

/// The keys of the entries of one kind.
pub fn keys(entries: &[Value], kind: &str) -> Vec<String> {
    entries.iter().filter(|e| kind_of(e) == kind).filter_map(|e| e["key"].as_str()).map(str::to_string).collect()
}

/// The entries of one kind.
pub fn of_kind(entries: &[Value], kind: &str) -> Vec<Value> {
    entries.iter().filter(|e| kind_of(e) == kind).cloned().collect()
}

/// A PR's or merge request's entry: keyed by its URL, from the source its row carries (`source`, `sourceLabel`, or the
/// `group` a group's rows have), GitHub's otherwise.
pub fn pr_entry(pr: &Value) -> Value {
    let group = pr["group"].as_str().filter(|g| groups::is_id(g));
    let source = pr["source"].as_str().filter(|s| !s.is_empty()).map(str::to_string).or_else(|| group.map(groups::source));
    let source = source.unwrap_or_else(|| GITHUB_SOURCE.to_string());
    let label = pr["sourceLabel"].as_str().filter(|l| !l.is_empty()).map(str::to_string);
    let label = label.unwrap_or_else(|| groups::id_of(&source).map_or_else(|| GITHUB_LABEL.to_string(), str::to_string));
    let url = pr["url"].as_str().unwrap_or_default().trim();
    let mut entry = json!({"kind": KIND_PR, "key": url, "source": source, "sourceLabel": label, "title": pr["title"].as_str().unwrap_or_default(),
        "url": url});
    if let (Some(repo), false) = (pr["repo"].as_str(), pr["number"].is_null()) {
        entry["ref"] = json!(format!("{repo}#{}", pr["number"].as_u64().map_or_else(|| pr["number"].to_string(), |n| n.to_string())));
    }
    entry
}

/// A to-do item's entry, keyed by its text without its done date.
pub fn todo_entry(undated: &str) -> Value {
    json!({"kind": KIND_TODO, "key": format!("{TODO_PREFIX}{undated}"), "source": TODO_SOURCE, "sourceLabel": TODO_LABEL, "title": undated})
}

/// A group task's entry, keyed by the group and the task's own key.
pub fn task_entry(group: &str, group_name: &str, task: &Value) -> Value {
    let key = match &task["key"] {
        Value::String(k) => k.clone(),
        other => other.to_string(),
    };
    let mut entry = json!({"kind": KIND_TASK, "key": format!("{TASK_PREFIX}{group}:{key}"), "source": groups::source(group), "sourceLabel": group_name,
        "title": task["text"].as_str().unwrap_or_default()});
    if let Some(url) = task["url"].as_str().filter(|u| !u.is_empty()) {
        entry["url"] = json!(url);
    }
    entry
}

/// What an action was handed, as an entry: an entry (an object with a key), a PR record (keyed by its URL) or a bare key.
pub fn entry_of(given: &Value) -> Option<Value> {
    match given {
        Value::String(_) => parse(&json!([given])).and_then(|mut e| e.pop()),
        Value::Object(_) if given["key"].is_string() => parse(&json!([given])).and_then(|mut e| e.pop()),
        Value::Object(_) if given["url"].as_str().is_some_and(|u| !u.trim().is_empty()) => Some(pr_entry(given)),
        _ => None,
    }
}

/// The entries with this one in (on) or out (off), by its key, in key order.
pub fn set(mut entries: Vec<Value>, entry: Value, on: bool) -> Vec<Value> {
    let key = entry["key"].clone();
    entries.retain(|e| e["key"] != key);
    if on {
        entries.push(entry);
    }
    entries.sort_by(|a, b| a["key"].as_str().cmp(&b["key"].as_str()));
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entries_are_read_as_objects_or_bare_keys_and_anything_else_is_no_list() {
        let value =
            json!(["https://github.com/acme/api/pull/1", {"kind": "todo", "key": " todo:call the bank ", "title": "call the bank"}, "", {"title": "x"}, 3]);
        let entries = parse(&value).unwrap();
        assert_eq!(
            entries,
            [json!({"key": "https://github.com/acme/api/pull/1"}), json!({"kind": "todo", "key": "todo:call the bank", "title": "call the bank"})]
        );
        assert_eq!(parse(&json!({"key": "x"})), None);
        assert_eq!(parse(&json!([])), Some(vec![]));
    }

    #[test]
    fn a_bare_key_says_its_kind_by_its_prefix() {
        let entries = parse(&json!(["https://x/pull/1", "todo:a", "task:acme:7", {"kind": "task", "key": "odd"}])).unwrap();
        assert_eq!(entries.iter().map(kind_of).collect::<Vec<_>>(), ["pr", "todo", "task", "task"]);
        assert_eq!(keys(&entries, KIND_PR), ["https://x/pull/1"]);
        assert_eq!(of_kind(&entries, KIND_TASK).len(), 2);
    }

    #[test]
    fn a_prs_entry_says_where_it_came_from() {
        let github = pr_entry(&json!({"repo": "api", "number": 4, "title": "Sign-in", "url": "https://github.com/acme/api/pull/4"}));
        assert_eq!(
            github,
            json!({"kind": "pr", "key": "https://github.com/acme/api/pull/4", "source": "github", "sourceLabel": "GitHub", "title": "Sign-in",
                "url": "https://github.com/acme/api/pull/4", "ref": "api#4"})
        );
        let grouped = pr_entry(&json!({"repo": "acme/web", "number": 9, "url": "https://git.test/acme/web/-/merge_requests/9", "group": "acme"}));
        assert_eq!((grouped["source"].as_str(), grouped["sourceLabel"].as_str()), (Some("group:acme"), Some("acme")));
        let labelled = pr_entry(&json!({"url": "https://git.test/x", "source": "group:acme", "sourceLabel": "Acme"}));
        assert_eq!(labelled["sourceLabel"], "Acme");
        assert!(labelled["ref"].is_null());
    }

    #[test]
    fn todo_and_task_entries_are_keyed_apart() {
        assert_eq!(todo_entry("call the bank")["key"], "todo:call the bank");
        let task = task_entry("acme", "Acme", &json!({"key": 7, "text": "Write it", "url": "https://todo.test/7"}));
        assert_eq!(
            (task["key"].as_str(), task["source"].as_str(), task["url"].as_str()),
            (Some("task:acme:7"), Some("group:acme"), Some("https://todo.test/7"))
        );
    }

    #[test]
    fn an_action_takes_an_entry_a_pr_or_a_key_and_set_keeps_one_of_each() {
        assert_eq!(entry_of(&json!(" todo:a ")).unwrap(), json!({"key": "todo:a"}));
        assert_eq!(
            entry_of(&json!({"url": "https://github.com/acme/api/pull/4", "repo": "api", "number": 4})).unwrap()["key"],
            "https://github.com/acme/api/pull/4"
        );
        assert!(entry_of(&json!({"title": "no key"})).is_none() && entry_of(&json!(3)).is_none() && entry_of(&json!("")).is_none());
        let entries = set(vec![json!({"key": "b"})], json!({"key": "a", "title": "A"}), true);
        let entries = set(entries, json!({"key": "a", "title": "again"}), true);
        assert_eq!(entries, [json!({"key": "a", "title": "again"}), json!({"key": "b"})]);
        assert_eq!(set(entries, json!({"key": "a"}), false), [json!({"key": "b"})]);
    }
}
