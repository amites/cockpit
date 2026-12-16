//! The PRs set aside: archived ones (`cockpit_core::archived`), ignored ones (`cockpit_core::ignored`) and snoozed ones
//! (`cockpit_core::snoozed`) leave the inbox's sections and counts. An archived PR waits under Archived while the code
//! host still lists it as open; an ignored one is listed there from its entry until it is restored; a snoozed one waits
//! under its tab's Snoozed until it moves.

use std::collections::HashSet;
use std::path::PathBuf;

use serde_json::Value;

/// The inbox document's lists of PRs an archive can take from: asked of me, of my team, by bots, and mine.
pub const LISTS: [&str; 4] = ["direct", "team", "botPrs", "mine"];
/// The field an archived PR carries to say the first list it came from, which its row names.
pub const FROM: &str = "archivedFrom";
/// The field an archived PR carries to say every list it came from, for `rejoin`.
pub const IN: &str = "archivedIn";
/// The field a PR taken out carries to say why: `ARCHIVED` or `IGNORED`.
pub const HIDDEN_AS: &str = "hiddenAs";
pub const ARCHIVED: &str = "archived";
pub const IGNORED: &str = "ignored";
pub const SNOOZED: &str = "snoozed";

/// Where the archived PRs' URLs are kept.
pub fn path() -> PathBuf {
    cockpit_core::archived::path()
}

/// The archived PRs' URLs.
pub fn load() -> Vec<String> {
    cockpit_core::archived::load()
}

/// Where the ignored entries are kept.
pub fn ignored_path() -> PathBuf {
    cockpit_core::ignored::path()
}

/// The ignored PRs' entries (`cockpit_core::ignored`, those of kind pr).
pub fn load_ignored() -> Vec<Value> {
    cockpit_core::ignored::of_kind(&cockpit_core::ignored::load(), cockpit_core::ignored::KIND_PR)
}

/// The snoozed PRs' entries (`cockpit_core::snoozed`).
pub fn load_snoozed() -> Vec<Value> {
    cockpit_core::snoozed::load()
}

/// The URLs of these ignored entries.
pub fn keys(ignored: &[Value]) -> Vec<String> {
    ignored.iter().filter_map(|e| e["key"].as_str()).map(str::to_string).collect()
}

/// The inbox document without the archived and the ignored PRs, and those PRs once each, marked with the lists they
/// came from and why they were taken out (`HIDDEN_AS`: ignored over archived).
pub fn split(data: Option<Value>, archived: &[String], ignored: &[String]) -> (Option<Value>, Vec<Value>) {
    let Some(mut data) = data else { return (None, Vec::new()) };
    if archived.is_empty() && ignored.is_empty() {
        return (Some(data), Vec::new());
    }
    let is_ignored: HashSet<&str> = ignored.iter().map(String::as_str).collect();
    let wanted: HashSet<&str> = archived.iter().chain(ignored).map(String::as_str).collect();
    let mut taken = Vec::new();
    let mut seen = HashSet::new();
    for name in LISTS {
        let Some(items) = data.get_mut(name).and_then(Value::as_array_mut) else { continue };
        let mut kept = Vec::with_capacity(items.len());
        for item in items.drain(..) {
            let url = item["url"].as_str().unwrap_or_default().to_string();
            if !wanted.contains(url.as_str()) {
                kept.push(item);
                continue;
            }
            if seen.insert(url.clone()) {
                let mut item = item;
                item[FROM] = Value::from(name);
                item[IN] = Value::Array(vec![Value::from(name)]);
                item[HIDDEN_AS] = Value::from(if is_ignored.contains(url.as_str()) { IGNORED } else { ARCHIVED });
                taken.push(item);
            } else if let Some(first) = taken.iter_mut().find(|t| t["url"] == url.as_str()) {
                first[IN].as_array_mut().expect("set when taken").push(Value::from(name));
            }
        }
        *items = kept;
    }
    (Some(data), taken)
}

/// The inbox document without the PRs still asleep under a snoozed entry (listed with the fingerprint they were snoozed
/// with), and those PRs once each, marked like `split`'s with `HIDDEN_AS` `SNOOZED`. Run after `split`, so an archived or
/// ignored PR is never also snoozed.
pub fn snooze(data: Option<Value>, entries: &[Value]) -> (Option<Value>, Vec<Value>) {
    let Some(mut data) = data else { return (None, Vec::new()) };
    if entries.is_empty() {
        return (Some(data), Vec::new());
    }
    // A PR is asleep when any of its listings matches its entry, so every list it is in agrees.
    let asleep_urls: HashSet<String> = LISTS
        .iter()
        .flat_map(|name| data[*name].as_array().into_iter().flatten())
        .filter(|pr| entries.iter().any(|e| e["key"] == pr["url"] && cockpit_core::snoozed::asleep(e, pr)))
        .filter_map(|pr| pr["url"].as_str().map(str::to_string))
        .collect();
    let asleep = |pr: &Value| pr["url"].as_str().is_some_and(|u| asleep_urls.contains(u));
    let mut taken: Vec<Value> = Vec::new();
    for name in LISTS {
        let Some(items) = data.get_mut(name).and_then(Value::as_array_mut) else { continue };
        let mut kept = Vec::with_capacity(items.len());
        for item in items.drain(..) {
            if !asleep(&item) {
                kept.push(item);
            } else if let Some(first) = taken.iter_mut().find(|t| t["url"] == item["url"]) {
                first[IN].as_array_mut().expect("set when taken").push(Value::from(name));
            } else {
                let mut item = item;
                item[FROM] = Value::from(name);
                item[IN] = Value::Array(vec![Value::from(name)]);
                item[HIDDEN_AS] = Value::from(SNOOZED);
                taken.push(item);
            }
        }
        *items = kept;
    }
    (Some(data), taken)
}

/// The document with the archived PRs back in every list they came from: what the code host lists, for whatever must
/// still see them (my open branches, the changes the inbox shows).
pub fn rejoin(data: &Value, archived: &[Value]) -> Value {
    let mut data = data.clone();
    for pr in archived {
        for name in pr[IN].as_array().into_iter().flatten().filter_map(Value::as_str) {
            if let Some(items) = data.get_mut(name).and_then(Value::as_array_mut) {
                items.push(pr.clone());
            }
        }
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pr(repo: &str, number: u64) -> Value {
        json!({"repo": repo, "number": number, "url": format!("https://github.com/acme/{repo}/pull/{number}"), "title": "x"})
    }

    #[test]
    fn archived_prs_leave_every_list_and_are_handed_back_once_with_where_they_came_from() {
        let data = json!({"direct": [pr("api", 1), pr("api", 2)], "team": [pr("web", 3)], "botPrs": [pr("ui", 4)], "mine": [pr("api", 2), pr("docs", 5)],
            "tickets": [{"id": "ENG-412"}]});
        let archived = [
            "https://github.com/acme/api/pull/2".to_string(),
            "https://github.com/acme/ui/pull/4".to_string(),
            "https://github.com/acme/gone/pull/9".to_string(),
        ];
        let (kept, taken) = split(Some(data), &archived, &[]);
        let kept = kept.expect("the document stays");
        let numbers = |name: &str| kept[name].as_array().unwrap().iter().map(|p| p["number"].as_u64().unwrap()).collect::<Vec<_>>();
        assert_eq!((numbers("direct"), numbers("team"), numbers("botPrs"), numbers("mine")), (vec![1], vec![3], vec![], vec![5]));
        assert_eq!(kept["tickets"], json!([{"id": "ENG-412"}]), "the rest of the document is untouched");
        let from: Vec<(u64, &str)> = taken.iter().map(|p| (p["number"].as_u64().unwrap(), p[FROM].as_str().unwrap())).collect();
        assert_eq!(from, [(2, "direct"), (4, "botPrs")], "one row each, from the first list it shows in; a closed one is simply not there");
        assert_eq!(taken[0][IN], json!(["direct", "mine"]), "it remembers every list it was in");
        assert!(taken.iter().all(|p| p[HIDDEN_AS] == ARCHIVED));
        let back = rejoin(&kept, &taken);
        let urls = |name: &str| back[name].as_array().unwrap().iter().map(|p| p["number"].as_u64().unwrap()).collect::<Vec<_>>();
        assert_eq!((urls("direct"), urls("botPrs"), urls("mine")), (vec![1, 2], vec![4], vec![5, 2]), "back in each list it came from");
    }

    #[test]
    fn nothing_archived_or_no_document_changes_nothing() {
        let data = json!({"direct": [pr("api", 1)]});
        assert_eq!(split(Some(data.clone()), &[], &[]), (Some(data), Vec::new()));
        assert_eq!(split(None, &["x".to_string()], &[]), (None, Vec::new()));
    }

    #[test]
    fn ignored_prs_leave_the_lists_too_and_say_so() {
        let data = json!({"direct": [pr("api", 1), pr("api", 2)], "mine": [pr("docs", 5)]});
        let archived = ["https://github.com/acme/api/pull/1".to_string(), "https://github.com/acme/docs/pull/5".to_string()];
        let ignored = ["https://github.com/acme/docs/pull/5".to_string(), "https://github.com/acme/api/pull/2".to_string()];
        let (kept, taken) = split(Some(data), &archived, &ignored);
        assert!(kept.unwrap()["direct"].as_array().unwrap().is_empty());
        let why: Vec<(u64, &str)> = taken.iter().map(|p| (p["number"].as_u64().unwrap(), p[HIDDEN_AS].as_str().unwrap())).collect();
        assert_eq!(why, [(1, "archived"), (2, "ignored"), (5, "ignored")], "ignored over archived");
    }

    #[test]
    fn snoozed_prs_leave_the_lists_while_unchanged_and_come_back_once_they_move() {
        let mut moved = pr("web", 3);
        moved["ci"] = json!("FAILURE");
        let data = json!({"direct": [pr("api", 1), pr("web", 3)], "mine": [pr("docs", 5)], "team": [pr("api", 1)]});
        let entries =
            [cockpit_core::snoozed::pr_entry(&pr("api", 1)), cockpit_core::snoozed::pr_entry(&moved), cockpit_core::snoozed::pr_entry(&pr("gone", 9))];
        let (kept, taken) = snooze(Some(data), &entries);
        let kept = kept.unwrap();
        let numbers = |name: &str| kept[name].as_array().unwrap().iter().map(|p| p["number"].as_u64().unwrap()).collect::<Vec<_>>();
        assert_eq!((numbers("direct"), numbers("team"), numbers("mine")), (vec![3], vec![], vec![5]), "web#3 moved since it was snoozed: back in its list");
        assert_eq!(taken.len(), 1, "once each, and a closed one is simply not there");
        assert_eq!((taken[0][HIDDEN_AS].as_str(), &taken[0][IN]), (Some(SNOOZED), &json!(["direct", "team"])));
        assert_eq!(snooze(None, &entries), (None, Vec::new()));
        let back = rejoin(&kept, &taken);
        assert_eq!(back["team"].as_array().unwrap().len(), 1, "rejoined where it came from");
    }

    #[test]
    fn an_archived_or_ignored_pr_is_never_also_snoozed() {
        let data = json!({"direct": [pr("api", 1), pr("api", 2)]});
        let entries = [cockpit_core::snoozed::pr_entry(&pr("api", 1)), cockpit_core::snoozed::pr_entry(&pr("api", 2))];
        let (kept, hidden) = split(Some(data), &["https://github.com/acme/api/pull/1".to_string()], &["https://github.com/acme/api/pull/2".to_string()]);
        let (_, snoozed) = snooze(kept, &entries);
        assert!(snoozed.is_empty());
        assert_eq!(hidden.iter().map(|p| p[HIDDEN_AS].as_str().unwrap()).collect::<Vec<_>>(), [ARCHIVED, IGNORED]);
    }
}
