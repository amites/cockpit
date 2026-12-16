//! What was snoozed: PRs (GitHub's or a group's) set aside until something happens on them, kept in the config folder's
//! snoozed.json. Each entry holds the PR's fingerprint when it was snoozed; once the listed PR moves (its checks, its
//! review, a push, a comment) the snooze is over and the inbox drops the entry. A PR the lists leave is not taken as
//! closed at once (a fetch may come back partial): its entry notes since when it is missing, and goes once that is
//! `MISSING_FOR_MS` old.
//!
//! Each entry: `{key, source, sourceLabel, title, ref?, url, at, fingerprint, missingSince?}`. The key is the PR's URL.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::{files, ignored};

/// The file's name in the config folder.
pub const FILE: &str = "snoozed.json";
/// The field an entry keeps the PR's fingerprint in.
pub const FINGERPRINT: &str = "fingerprint";
/// The fields of a PR that move when something happens on it, as every list of the inbox carries them alike: its checks,
/// its review, draft or not, its head commit and when the code host last saw it change (a comment, a thread, a push).
/// None moves by itself as time goes.
pub const FIELDS: [&str; 5] = ["ci", "review", "isDraft", "headOid", "updatedAt"];
/// The field an entry notes, in epoch ms, since when its PR is missing from the lists.
pub const MISSING_SINCE: &str = "missingSince";
/// How long a PR may be missing from the lists before its snooze is taken as over: a week.
pub const MISSING_FOR_MS: u64 = 7 * 24 * 60 * 60 * 1000;

/// Where the snoozed entries are kept.
pub fn path() -> PathBuf {
    files::config_dir().join(FILE)
}

/// The entries a value holds: objects with a key, keys trimmed, anything else left out; None when it is not a list.
pub fn parse(value: &Value) -> Option<Vec<Value>> {
    let items = value.as_array()?;
    let entry = |item: &Value| -> Option<Value> {
        let key = item["key"].as_str().map(str::trim).filter(|k| !k.is_empty())?.to_string();
        let mut item = item.clone();
        item["key"] = json!(key);
        Some(item)
    };
    Some(items.iter().filter(|i| i.is_object()).filter_map(entry).collect())
}

/// The snoozed entries; none when the file is missing or is not a list.
pub fn load() -> Vec<Value> {
    files::load(&path()).and_then(|v| parse(&v)).unwrap_or_default()
}

/// A PR's fingerprint: its `FIELDS` as the code host lists them, null for those it lacks.
pub fn fingerprint(pr: &Value) -> Value {
    Value::Object(FIELDS.iter().map(|f| (f.to_string(), pr.get(*f).cloned().unwrap_or(Value::Null))).collect::<Map<_, _>>())
}

/// A PR's snoozed entry: keyed by its URL, from the source its row carries, with its fingerprint now.
pub fn pr_entry(pr: &Value) -> Value {
    let mut entry = ignored::pr_entry(pr);
    if let Some(fields) = entry.as_object_mut() {
        fields.remove("kind");
    }
    entry[FINGERPRINT] = fingerprint(pr);
    entry
}

/// What an action was handed, as an entry: an entry (an object with a key), a PR record (keyed by its URL, its
/// fingerprint taken now) or a bare key.
pub fn entry_of(given: &Value) -> Option<Value> {
    match given {
        Value::String(key) => Some(key.trim()).filter(|k| !k.is_empty()).map(|k| json!({"key": k})),
        Value::Object(_) if given["key"].is_string() => parse(&json!([given])).and_then(|mut e| e.pop()),
        Value::Object(_) if given["url"].as_str().is_some_and(|u| !u.trim().is_empty()) => Some(pr_entry(given)),
        _ => None,
    }
}

/// Whether a PR is still asleep under this entry: listed with the fingerprint it was snoozed with, field by field.
pub fn asleep(entry: &Value, pr: &Value) -> bool {
    let kept = &entry[FINGERPRINT];
    kept.is_object() && FIELDS.iter().all(|f| kept[*f] == pr.get(*f).cloned().unwrap_or(Value::Null))
}

/// What a build changes in the entries: each `(as read, as it becomes)`, None when it goes.
pub type Changes = Vec<(Value, Option<Value>)>;

/// What the lists say of the entries of the sources they cover (`covered`; an entry of a source not read yet waits):
/// one whose PR is listed but moved goes (asleep under any of its listings, it stays); one whose PR is missing notes
/// since when (`now`), back when it is listed again, and goes once missing `MISSING_FOR_MS`. Unchanged entries are left
/// out.
pub fn review(entries: &[Value], listed: &HashMap<String, Vec<&Value>>, covered: &dyn Fn(&str) -> bool, now: u64) -> Changes {
    let mut out = Vec::new();
    for entry in entries.iter().filter(|e| covered(e["source"].as_str().unwrap_or(ignored::GITHUB_SOURCE))) {
        let Some(key) = entry["key"].as_str() else { continue };
        let since = entry[MISSING_SINCE].as_u64();
        match listed.get(key).filter(|prs| !prs.is_empty()) {
            Some(prs) if !prs.iter().any(|pr| asleep(entry, pr)) => out.push((entry.clone(), None)),
            Some(_) if since.is_some() => {
                let mut back = entry.clone();
                back.as_object_mut().map(|e| e.remove(MISSING_SINCE));
                out.push((entry.clone(), Some(back)));
            }
            Some(_) => {}
            None => match since {
                None => {
                    let mut missing = entry.clone();
                    missing[MISSING_SINCE] = json!(now);
                    out.push((entry.clone(), Some(missing)));
                }
                Some(since) if now.saturating_sub(since) > MISSING_FOR_MS => out.push((entry.clone(), None)),
                Some(_) => {}
            },
        }
    }
    out
}

/// Applies these changes to the file, one writer at a time: each only to an entry still as it was read (the same key,
/// `at` and fingerprint), so one snoozed again meanwhile is kept. A file that is missing or no list is left as it is;
/// written only when something changed. Whether it was written.
pub fn apply(changes: &Changes) -> std::io::Result<bool> {
    apply_in(&path(), changes)
}

fn apply_in(path: &Path, changes: &Changes) -> std::io::Result<bool> {
    if changes.is_empty() {
        return Ok(false);
    }
    let same = |a: &Value, b: &Value| a["key"] == b["key"] && a["at"] == b["at"] && a[FINGERPRINT] == b[FINGERPRINT];
    files::locked(path, || {
        let Some(kept) = files::load(path).as_ref().and_then(parse) else { return Ok(false) };
        let mut changed = false;
        let mut next = Vec::with_capacity(kept.len());
        for entry in kept {
            match changes.iter().find(|(was, _)| same(was, &entry)) {
                Some((_, None)) => changed = true,
                Some((_, Some(now))) => {
                    changed |= *now != entry;
                    next.push(now.clone());
                }
                None => next.push(entry),
            }
        }
        if !changed {
            return Ok(false);
        }
        files::write(path, &json!(next)).map(|()| true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const URL: &str = "https://github.com/acme/api/pull/4";
    const NOW: u64 = 1_793_611_507_779;

    fn pr(ci: &str) -> Value {
        json!({"repo": "api", "number": 4, "title": "Sign-in", "url": URL, "ci": ci, "review": "REVIEW_REQUIRED",
            "isDraft": false, "failedChecks": [], "headOid": "abc", "updatedAt": "2026-12-14T20:24:29Z", "threads": 0})
    }

    fn listed(prs: &[&Value]) -> HashMap<String, Vec<&'static Value>> {
        let prs: Vec<&'static Value> = prs.iter().map(|p| &*Box::leak(Box::new((*p).clone()))).collect();
        if prs.is_empty() { HashMap::new() } else { HashMap::from([(URL.to_string(), prs)]) }
    }

    #[test]
    fn entries_are_objects_with_a_key_and_anything_else_is_no_list() {
        let value = json!([{"key": " https://x/pull/1 ", "title": "x"}, "https://x/pull/2", {"title": "no key"}, 3]);
        assert_eq!(parse(&value).unwrap(), [json!({"key": "https://x/pull/1", "title": "x"})]);
        assert_eq!(parse(&json!({"key": "x"})), None);
        assert_eq!(parse(&json!([])), Some(vec![]));
    }

    #[test]
    fn a_prs_entry_keeps_its_fingerprint_and_no_kind() {
        let entry = pr_entry(&pr("PENDING"));
        assert_eq!((entry["key"].as_str(), entry["ref"].as_str(), entry["source"].as_str()), (Some(URL), Some("api#4"), Some("github")));
        assert!(entry["kind"].is_null());
        assert_eq!(entry[FINGERPRINT]["ci"], "PENDING");
        assert_eq!(entry[FINGERPRINT].as_object().unwrap().len(), FIELDS.len());
        assert_eq!(entry_of(&pr("PENDING")).unwrap(), entry);
        assert_eq!(entry_of(&json!(" https://x/pull/1 ")).unwrap(), json!({"key": "https://x/pull/1"}));
        assert!(entry_of(&json!({"title": "x"})).is_none() && entry_of(&json!("")).is_none());
    }

    #[test]
    fn a_snooze_holds_while_nothing_moves_and_ends_when_the_listed_pr_moves() {
        let entry = pr_entry(&pr("PENDING"));
        let everywhere = |_: &str| true;
        let run = |prs: &[&Value]| review(std::slice::from_ref(&entry), &listed(prs), &everywhere, NOW);
        assert!(run(&[&pr("PENDING")]).is_empty(), "unchanged stays asleep");
        assert_eq!(run(&[&pr("SUCCESS")]), [(entry.clone(), None)], "its checks finished");
        let mut pushed = pr("PENDING");
        pushed["headOid"] = json!("def");
        assert!(!asleep(&entry, &pushed), "a push wakes it");
        assert!(review(std::slice::from_ref(&entry), &HashMap::new(), &|s| s != "github", NOW).is_empty(), "a source not read yet says nothing");
        assert!(!asleep(&json!({"key": URL}), &pr("PENDING")), "an entry without a fingerprint holds nothing");
    }

    #[test]
    fn a_pr_in_a_review_list_and_in_mine_fingerprints_alike() {
        let mut team = pr("PENDING");
        for f in ["threads", "failedChecks"] {
            team.as_object_mut().unwrap().remove(f);
        }
        let mut mine = pr("PENDING");
        mine["threads"] = json!(2);
        mine["failedChecks"] = json!(["b", "a"]);
        let entry = pr_entry(&team);
        assert!(asleep(&entry, &mine) && asleep(&pr_entry(&mine), &team));
        assert!(review(std::slice::from_ref(&entry), &listed(&[&team, &mine]), &|_| true, NOW).is_empty(), "stays asleep");
    }

    #[test]
    fn a_pr_missing_from_the_lists_is_kept_a_week_and_back_once_listed_again() {
        let entry = pr_entry(&pr("PENDING"));
        let changes = review(std::slice::from_ref(&entry), &HashMap::new(), &|_| true, NOW);
        let missing = changes[0].1.clone().expect("kept");
        assert_eq!(missing[MISSING_SINCE], NOW, "noted the first time it is missing");
        let later = |at: u64| review(std::slice::from_ref(&missing), &HashMap::new(), &|_| true, at);
        assert!(later(NOW + MISSING_FOR_MS).is_empty(), "still within the week: nothing to write");
        assert_eq!(later(NOW + MISSING_FOR_MS + 1), [(missing.clone(), None)], "a week gone: over");
        let back = review(std::slice::from_ref(&missing), &listed(&[&pr("PENDING")]), &|_| true, NOW + 1000);
        assert_eq!(back, [(missing.clone(), Some(entry.clone()))], "listed again: no longer missing");
    }

    #[test]
    fn applying_touches_only_entries_still_as_read_and_never_a_broken_file() {
        let dir = std::env::temp_dir().join(format!("cockpit-snoozed-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE);
        let a = json!({"key": "a", "at": 1, FINGERPRINT: {"ci": "PENDING"}});
        let b = json!({"key": "b", "at": 1, FINGERPRINT: {"ci": "PENDING"}});
        std::fs::write(&path, json!([a, b]).to_string()).unwrap();
        let written = std::fs::metadata(&path).unwrap().modified().unwrap();
        let other = json!({"key": "c", "at": 1});
        assert!(!apply_in(&path, &vec![(other, None)]).unwrap() && !apply_in(&path, &vec![]).unwrap(), "nothing of it there: left alone");
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), written);
        let mut again = a.clone();
        again["at"] = json!(2);
        std::fs::write(&path, json!([again, b]).to_string()).unwrap();
        assert!(apply_in(&path, &vec![(a.clone(), None), (b.clone(), None)]).unwrap());
        assert_eq!(files::load(&path).as_ref().and_then(parse).unwrap(), [again], "snoozed again meanwhile: kept");
        for broken in [r#"{"by hand": true}"#, "[{\"key\": \"b\"},"] {
            std::fs::write(&path, broken).unwrap();
            assert!(!apply_in(&path, &vec![(b.clone(), None)]).unwrap());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), broken, "the file is left as it was");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
