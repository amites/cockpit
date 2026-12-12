#![cfg(unix)]

//! Project groups end to end: the hub reads each group's code requests and to-do tasks through the group's scripts,
//! run in the group's folder, into the `groups` document; one group failing shows on that group alone; and a group's
//! actions go through its own scripts, with a move into a guarded section refused until the person confirms it.

mod common;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use common::{Hub, Sandbox};
use serde_json::{Value, json};

fn read(path: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap_or_default()).unwrap_or(Value::Null)
}

fn wait_for(path: &Path, ready: impl Fn(&Value) -> bool) -> Value {
    let start = Instant::now();
    loop {
        let value = read(path);
        if ready(&value) {
            return value;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "{} never got ready: {value}", path.display());
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// A script that logs its folder and arguments, then answers by its first argument.
fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    let log = dir.join(format!("{name}.log"));
    std::fs::write(&path, format!("#!/bin/sh\necho \"$(pwd -P) $*\" >> '{}'\n{body}\n", log.display())).unwrap();
    std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    path
}

fn log(dir: &Path, name: &str) -> String {
    std::fs::read_to_string(dir.join(format!("{name}.log"))).unwrap_or_default()
}

const PRS: &str = r#"{"prs":[{"repo":"acme/api","number":7,"title":"Fix it","url":"https://gitlab.test/acme/api/-/merge_requests/7","author":"me","updatedAt":"2026-12-01T10:00:00Z","isDraft":true,"review":"REVIEW_REQUIRED","ci":"SUCCESS","branch":"feat/x","base":"main","localPath":"/work/acme/api"}]}"#;
const TASKS: &str = r#"{"projects":[{"id":"p1","name":"Acme","sections":[{"id":"s-hold","name":"On Hold"},{"id":"s-ready","name":"Ready for Claude"}]}],"tasks":[{"key":"t1","text":"Ship it","done":false,"projectId":"p1","sectionId":"s-hold","section":"On Hold"}]}"#;

#[test]
fn groups_read_through_their_scripts_and_act_through_them() {
    let sandbox = Sandbox::new(&json!({}), &json!({}));
    let work = sandbox.home().join("work");
    let acme = work.join("acme");
    let beta = work.join("beta");
    std::fs::create_dir_all(&acme).unwrap();
    std::fs::create_dir_all(&beta).unwrap();
    let bin = sandbox.home().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let code = script(&bin, "code", &format!("case \"$1\" in mark) echo '{{}}' ;; *) echo '{PRS}' ;; esac"));
    let todo = script(&bin, "todo", &format!("case \"$1\" in list) echo '{TASKS}' ;; *) echo '{{\"ok\":true}}' ;; esac"));
    let broken = script(&bin, "broken", "echo 'token_error: 401 Unauthorized' >&2; exit 1");

    let config = json!({
        "github": {"enabled": false},
        "groups": [
            {"id": "acme", "name": "Acme", "cwd": acme,
             "code": {"name": "GitLab", "command": [code],
                      "tools": {"listReviews": {"args": ["cockpit", "--scope", "review"]}, "listMine": {"args": ["cockpit", "--scope", "mine"]},
                                "ready": {"args": ["mark", "--project", "{repo}", "--mr", "{number}", "--ready"]}}},
             "todo": {"name": "Todoist", "command": [todo],
                      "tools": {"list": {"args": ["list"]}, "complete": {"args": ["complete", "--task", "{key}"]},
                                "add": {"args": ["add", "--project-id={projectId}", "--section-id={sectionId}", "--content={text}"]},
                                "move": {"args": ["move", "--task", "{key}", "--section-id={sectionId}", "--project-id={projectId}"]}}}},
            {"id": "beta", "name": "Beta", "cwd": beta,
             "code": {"command": [broken], "tools": {"listMine": {"args": []}}}}
        ]
    });
    let path = sandbox.home().join(".config/cockpit/config.json");
    let mut current = read(&path);
    for (k, v) in config.as_object().unwrap() {
        current[k] = v.clone();
    }
    std::fs::write(&path, current.to_string()).unwrap();
    let cache = sandbox.home().join(".cache/cockpit");
    let hub = Hub::start(&sandbox, &[("COCKPIT_HUB_FEED", "on")]);
    hub.request(&json!({"op": "ping"}));

    let doc = wait_for(&cache.join("groups.json"), |v| {
        v["acme"]["fresh"]["code"]["at"].is_number() && v["acme"]["fresh"]["todo"]["at"].is_number() && v["beta"]["fresh"]["code"]["error"].is_string()
    });
    let pr = &doc["acme"]["direct"][0];
    assert_eq!((&pr["number"], &pr["group"], &pr["slug"], &pr["isDraft"]), (&json!(7), &json!("acme"), &json!("acme/api"), &json!(true)));
    assert_eq!(pr["localPath"], "/work/acme/api");
    assert_eq!(doc["acme"]["mine"][0]["isDirect"], false);
    assert_eq!(doc["acme"]["tasks"][0]["group"], "acme");
    assert_eq!(doc["acme"]["projects"][0]["sections"][1]["name"], "Ready for Claude");
    // The broken group fails on its own, with the script's own words, and the good one is untouched by it.
    assert_eq!(doc["beta"]["fresh"]["code"]["error"], "listMine: token_error: 401 Unauthorized");
    assert!(doc["acme"]["fresh"]["code"]["error"].is_null());
    // Each script ran in its group's folder.
    let acme_real = acme.canonicalize().unwrap();
    assert!(log(&bin, "code").lines().all(|l| l.starts_with(&acme_real.display().to_string())), "{}", log(&bin, "code"));
    assert!(log(&bin, "broken").starts_with(&beta.canonicalize().unwrap().display().to_string()));

    // Ready goes through the group's own script; merge has no tool in the group, so it is refused and nothing runs.
    let reply = hub.request(&json!({"op": "act", "app": "inbox", "action": "ready", "args": [pr], "armed": null}));
    assert!(reply["error"].is_null(), "{reply}");
    assert!(log(&bin, "code").contains("mark --project acme/api --mr 7 --ready"), "{}", log(&bin, "code"));
    let refused = hub.request(&json!({"op": "act", "app": "inbox", "action": "merge", "args": [pr], "armed": null}));
    assert!(refused["error"].as_str().is_some_and(|e| e.contains("no tool mapped for merge")), "{refused}");

    // Completing a task runs the group's script and shows at once.
    let task = &doc["acme"]["tasks"][0];
    let reply = hub.request(&json!({"op": "act", "app": "todo", "action": "task_complete", "args": [task], "armed": null}));
    assert!(reply["error"].is_null(), "{reply}");
    assert!(log(&bin, "todo").contains("complete --task t1"));

    // A move into Ready for Claude is refused until the person confirmed it, then goes.
    let target = json!({"sectionId": "s-ready"});
    let refused = hub.request(&json!({"op": "act", "app": "todo", "action": "task_move", "args": [task, target], "armed": null}));
    assert!(refused["error"].as_str().is_some_and(|e| e.contains("needs your confirm")), "{refused}");
    assert!(!log(&bin, "todo").contains("move --task t1"));
    let moved = hub.request(&json!({"op": "act", "app": "todo", "action": "task_move", "args": [task, target], "armed": "move-t1"}));
    assert!(moved["error"].is_null(), "{moved}");
    assert!(log(&bin, "todo").contains("move --task t1 --section-id=s-ready"), "{}", log(&bin, "todo"));
    // An unguarded section needs no confirm; an unknown one is refused.
    let hold = hub.request(&json!({"op": "act", "app": "todo", "action": "task_move", "args": [task, {"sectionId": "s-hold"}], "armed": null}));
    assert!(hold["error"].is_null(), "{hold}");
    let unknown = hub.request(&json!({"op": "act", "app": "todo", "action": "task_move", "args": [task, {"sectionId": "nope"}], "armed": null}));
    assert!(unknown["error"].as_str().is_some_and(|e| e.contains("no section nope")), "{unknown}");

    // Adding straight into Ready for Claude asks as a move there does; elsewhere it goes at once, data never an option.
    let guarded = json!({"projectId": "p1", "sectionId": "s-ready", "text": "Do it"});
    let refused = hub.request(&json!({"op": "act", "app": "todo", "action": "task_add", "args": ["acme", guarded], "armed": null}));
    assert!(refused["error"].as_str().is_some_and(|e| e.contains("needs your confirm")), "{refused}");
    assert!(!log(&bin, "todo").contains("--content=Do it"));
    let added = hub.request(&json!({"op": "act", "app": "todo", "action": "task_add", "args": ["acme", guarded], "armed": "add-s-ready"}));
    assert!(added["error"].is_null(), "{added}");
    let plain = json!({"projectId": "p1", "sectionId": "s-hold", "text": "--help"});
    let added = hub.request(&json!({"op": "act", "app": "todo", "action": "task_add", "args": ["acme", plain], "armed": null}));
    assert!(added["error"].is_null(), "{added}");
    assert!(log(&bin, "todo").contains("--content=--help"), "{}", log(&bin, "todo"));
    let numeric = json!({"projectId": "p1", "sectionId": 12345, "text": "Sneak"});
    let refused = hub.request(&json!({"op": "act", "app": "todo", "action": "task_add", "args": ["acme", numeric], "armed": null}));
    assert!(refused["error"].as_str().is_some_and(|e| e.contains("as text")), "{refused}");
    assert!(!log(&bin, "todo").contains("Sneak"));
    let keyless = hub.request(&json!({"op": "act", "app": "todo", "action": "task_complete", "args": [{"group": "acme", "text": "x"}], "armed": null}));
    assert!(keyless["error"].as_str().is_some_and(|e| e.contains("no key")), "{keyless}");
    drop(hub);
}
