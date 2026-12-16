//! The Herdr app half: the views the hub serves to its cockpit mod (registered here, since the hub does not depend on
//! the app crates), `cockpit hub start` the mod runs, and `cockpit app install` that puts the layout, the mod and its
//! keys into the Herdr app's home.

use cockpit_core::platform;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use cockpit_core::{files, frontend};
use cockpit_hub::views::{self, Def};
use serde_json::{Map, Value, json};

use crate::proc::fail;

/// Every app's view; an app crate adds its own `Def` here.
pub fn register() {
    views::register(Def {
        name: "agents",
        docs: &["agents"],
        dirs: cockpit_agents::gui::dirs,
        build: cockpit_agents::gui::view,
        act: cockpit_agents::gui::act,
    });
    views::register(Def {
        name: "session",
        docs: &[],
        dirs: cockpit_agents::session::dirs,
        build: cockpit_agents::session::view,
        act: cockpit_agents::session::act,
    });
    // Who sent a request is placed by the agents' process trees: what only a person may do is refused to the rest.
    cockpit_core::peer::on_place(cockpit_agents::gui::place);
    // Words for an agent go through one door: a session cockpit drives takes them, and none goes into a question.
    cockpit_core::deliver::on_driven(cockpit_agents::session::deliver_to);
    cockpit_core::deliver::on_waiting(cockpit_agents::gui::waiting);
    // A session that moves can change what the agents view and the chat show: a new ask, an answered one.
    cockpit_agents::session::on_change(
        || views::touch("session"),
        || {
            views::touch("agents");
            views::touch("chat");
        },
    );
    // The hub stays, and an update waits, while a session it drives is in a turn; one at rest comes back paused in the
    // hub that starts next.
    cockpit_hub::keep_alive(cockpit_agents::session::driving);
    cockpit_hub::on_start(cockpit_agents::session::restore);
    cockpit_agents::session::on_hand_over(cockpit_hub::store::handed_over);
    // A session goes to a terminal only with nothing left in its queue.
    cockpit_agents::session::on_queued(crate::queue::waiting);
    views::register(Def {
        name: "chat",
        docs: &["agents"],
        dirs: cockpit_agents::chat::dirs,
        build: cockpit_agents::chat::view,
        act: cockpit_agents::chat::act,
    });
    // A long turn writes its transcript without its status moving: the chat is built again as the transcript grows.
    cockpit_agents::chat::on_growth(|| views::touch("chat"));
    cockpit_agents::gui::start(|| {
        views::touch("agents");
        views::touch("chat");
    });
    // A failed or stopped turn holds the agent's queue; an agent at rest gets its next prompt.
    cockpit_agents::gui::on_turn_end(crate::queue::turn_ended);
    cockpit_agents::gui::on_rest(crate::queue::rested);
    views::register(Def {
        name: "inbox",
        docs: &["inbox", "ci", "brief", "groups"],
        dirs: cockpit_inbox::gui::dirs,
        build: cockpit_inbox::gui::view,
        act: cockpit_inbox::gui::act,
    });
    views::register(Def {
        name: "todo",
        docs: &["inbox", "groups"],
        dirs: cockpit_todo::gui::dirs,
        build: cockpit_todo::gui::view,
        act: cockpit_todo::gui::act,
    });
    views::register(Def { name: "palette", docs: &[], dirs: cockpit_palette::gui::dirs, build: cockpit_palette::gui::view, act: cockpit_palette::gui::act });
    // Start work's runs, step by step; their actions are the hub's own (`act start work|cancel|retry|dismiss`).
    views::register(Def { name: "start", docs: &[], dirs: Vec::new, build: cockpit_hub::start_view, act: |_, _| None });
    views::register(Def {
        name: "runbook",
        docs: &["inbox"],
        dirs: cockpit_runbook::gui::dirs,
        build: cockpit_runbook::gui::view,
        act: cockpit_runbook::gui::act,
    });
    views::register(Def {
        name: "meetings",
        docs: &["meetings"],
        dirs: cockpit_meetings::gui::dirs,
        build: cockpit_meetings::gui::view,
        act: cockpit_meetings::gui::act,
    });
    views::register(Def { name: "mail", docs: &["mail"], dirs: cockpit_mail::gui::dirs, build: cockpit_mail::gui::view, act: cockpit_mail::gui::act });
    views::register(Def { name: "mail-thread", docs: &[], dirs: cockpit_mail::gui::dirs, build: cockpit_mail::gui::thread_view, act: cockpit_mail::gui::act });
    views::register(Def {
        name: "monitor",
        docs: &["monitor"],
        dirs: cockpit_monitor::gui::dirs,
        build: cockpit_monitor::gui::view,
        act: cockpit_monitor::gui::act,
    });
    views::register(Def {
        name: "routines",
        docs: &["routines"],
        dirs: cockpit_routines::gui::dirs,
        build: cockpit_routines::gui::view,
        act: cockpit_routines::gui::act,
    });
    views::register(Def { name: "routines-when", docs: &[], dirs: Vec::new, build: cockpit_routines::gui::when_view, act: cockpit_routines::gui::no_act });
    views::register(Def { name: "show", docs: &[], dirs: cockpit_show::gui::dirs, build: cockpit_show::gui::view, act: cockpit_show::gui::act });
    views::register(Def { name: "show-block", docs: &[], dirs: Vec::new, build: cockpit_show::gui::block_data, act: |_, _| None });
    views::register(Def { name: "review", docs: &[], dirs: Vec::new, build: cockpit_show::review::view, act: cockpit_show::review::act });
    views::register(Def { name: "home", docs: &["inbox", "ci"], dirs: crate::home::dirs, build: crate::home::view, act: crate::home::act });
    views::register(Def { name: "queue", docs: &["queue"], dirs: crate::queue::dirs, build: crate::queue::view, act: crate::queue::act });
    views::register(Def { name: "options", docs: &[], dirs: Vec::new, build: crate::options::view, act: crate::options::act });
    views::register(Def {
        name: "usage",
        docs: &[],
        dirs: cockpit_agents::gui::dirs,
        build: |_, _| cockpit_core::usage::view(cockpit_core::seen::now_ms()),
        act: |_, _| None,
    });
    #[cfg(unix)]
    crate::browser::hub::register();
    cockpit_core::usage::stream_from(|| cockpit_agents::session::keys().iter().filter_map(|k| cockpit_agents::session::summary(k)).collect());
}

/// `cockpit hub`: the hub on the person's environment, serving every app's view.
pub fn hub() {
    crate::hub_env::settle();
    // Before its first look at what is published, which rewrites the version update.json was written by.
    cockpit_core::options::note_run(env!("CARGO_PKG_VERSION"));
    register();
    cockpit_hub::run()
}

// ---------------------------------------------------------------------------------------------------------------------
// cockpit hub start

/// Starts the hub when none answers, waits for its TCP side and prints hub.json: {port, token, pid}. A hub holding the
/// socket without a TCP side (an older one) is stopped and replaced once.
pub fn hub_start() {
    // A person starts it: whatever `cockpit hub stop` said, a hub may start, and the windows may start one again.
    let _ = std::fs::remove_file(cockpit_core::hub::stopped_file());
    let path = files::cache().join("hub.json");
    for attempt in 0..2 {
        let _ = cockpit_core::hub::request(&json!({"op": "ping"}), Duration::from_secs(3));
        // A hub whose socket takes a connection is there, only slow to answer or to write hub.json: waited on, never
        // stopped.
        #[cfg(unix)]
        let there = std::os::unix::net::UnixStream::connect(cockpit_core::hub::socket()).is_ok();
        #[cfg(windows)]
        let there = cockpit_core::hub::request_if_running(&json!({"op": "ping"}), Duration::from_secs(3)).is_ok();
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(if there { 15 } else { 3 }) {
            if let Some(info) = files::load(&path).filter(|i| alive(i["pid"].as_u64().unwrap_or(0))) {
                println!("{info}");
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if attempt == 0 && !there {
            stop(&hubs());
        }
    }
    fail("the cockpit hub runs without its TCP side and did not stop (cockpit hub stop, then try again)");
}

fn alive(pid: u64) -> bool {
    platform::alive(pid)
}

/// The hubs of this home: the one hub.json names and, on Unix, whoever holds the socket, which can be another one.
pub(crate) fn hubs() -> Vec<u64> {
    let named = files::load(&files::cache().join("hub.json")).and_then(|i| i["pid"].as_u64());
    // there is no socket: the hubs of a home are the one hub.json names, and its lock admits no other.
    #[cfg(unix)]
    let held = std::process::Command::new("lsof")
        .arg("-t")
        .arg(cockpit_core::hub::socket())
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    #[cfg(windows)]
    let held = String::new();
    let mut pids: Vec<u64> = named.into_iter().chain(held.lines().filter_map(|l| l.trim().parse().ok())).collect();
    pids.sort_unstable();
    pids.dedup();
    pids.retain(|&pid| pid != u64::from(std::process::id()) && alive(pid) && is_hub(pid));
    pids
}

#[cfg(unix)]
fn is_hub(pid: u64) -> bool {
    let command = std::process::Command::new("ps")
        .args(["-o", "command=", "-p", &pid.to_string()])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    command.trim_end().ends_with("cockpit hub")
}

/// Windows has no command line to read without WMI: the process image being a cockpit executable is the check, enough
/// against a recycled pid because the pid comes from this home's hub.json.
#[cfg(windows)]
fn is_hub(pid: u64) -> bool {
    let name = |p: &std::path::Path| p.file_name().map(|n| n.to_ascii_lowercase());
    let ours = std::env::current_exe().ok().and_then(|p| name(&p));
    platform::image(pid).is_some_and(|image| ours.is_some() && name(&image) == ours)
}

/// Stops each hub and waits for it to leave. Windows hubs read the stop marker before a forced fallback; their runs
/// live in jobs of their own and survive for the next hub to finish.
fn stop(pids: &[u64]) {
    #[cfg(unix)]
    for &pid in pids {
        platform::terminate(pid);
    }
    let started = Instant::now();
    let wait = Duration::from_secs(if cfg!(windows) { 6 } else { 3 });
    while pids.iter().any(|&p| alive(p)) && started.elapsed() < wait {
        std::thread::sleep(Duration::from_millis(50));
    }
    #[cfg(windows)]
    for &pid in pids.iter().filter(|&&pid| alive(pid) && is_hub(pid)) {
        platform::kill(pid);
    }
}

/// Stops the running hubs of this home and says so to the windows, which wait for Start it or the next command that
/// starts one rather than starting it again themselves.
pub fn hub_stop() {
    let _ = std::fs::write(cockpit_core::hub::stopped_file(), b"");
    stop(&hubs());
}

/// Prints a view as the hub builds it now, as JSON, and how long the round trip took on stderr; `args` is JSON.
pub fn hub_view(args: &[String]) {
    let Some(name) = args.first() else {
        eprintln!("usage: cockpit hub view <name> [<args-json>]");
        std::process::exit(2);
    };
    let view_args: Value = args.get(1).and_then(|a| serde_json::from_str(a).ok()).unwrap_or(Value::Null);
    let started = std::time::Instant::now();
    let answer = cockpit_core::hub::request(&json!({"op": "view", "name": name, "args": view_args}), Duration::from_secs(30)).unwrap_or_default();
    eprintln!("{name}: {:.1} ms", started.elapsed().as_secs_f64() * 1000.0);
    println!("{}", answer.get("value").cloned().unwrap_or(Value::Null));
}

/// Prints the args of every drawn copy of a view, as JSON: `[]` when none is, or no hub runs.
pub fn hub_shown(view: &str) {
    let answer = cockpit_core::hub::request(&json!({"op": "shown", "view": view}), Duration::from_secs(5)).unwrap_or_default();
    println!("{}", answer.get("args").cloned().unwrap_or(json!([])));
}

// ---------------------------------------------------------------------------------------------------------------------
// cockpit app install

const USAGE: &str = "The Herdr app half of cockpit.

    cockpit app install [--watch] [--from <dir>]  the cockpit layouts, mod, themes and keys into the Herdr app's home
                                                  (HERDR_APP_HOME, else ~/.config/herdr-app); --watch keeps copying
                                                  what changes in the checkout, for working on them (Herdr loads no
                                                  mod through a symlink: its icons would not show)
    cockpit app do <command> <json>               a Herdr app command, returning what it made
    cockpit app uninstall                         takes the layouts, the mod and cockpit.json out again (keys and themes stay)";

pub fn main(args: &[String]) {
    match args.first().map(String::as_str) {
        Some("do") => {
            let [_, command, body] = args else { fail(USAGE) };
            let body: Value = serde_json::from_str(body).unwrap_or_else(|e| fail(&format!("cockpit app do: invalid JSON: {e}")));
            let answer = frontend::app_do(command, &body).unwrap_or_else(|| fail("cockpit app do: Herdr app did not answer"));
            println!("{answer}");
        }
        Some("install") => {
            let from = args.iter().position(|a| a == "--from").and_then(|i| args.get(i + 1)).map(PathBuf::from).unwrap_or_else(source);
            let from = std::fs::canonicalize(&from).unwrap_or(from);
            let home = frontend::app_home();
            let first = !home.join("layouts/cockpit.json").exists();
            match install(&from, &home, false) {
                Ok(lines) => lines.iter().for_each(|l| println!("{l}")),
                Err(err) => fail(&format!("cockpit app install: {err}")),
            }
            // The first install shows the cockpit layout once; Herdr's own stays a cmd-shift-l away.
            if first && frontend::app_do("layout.switch", &json!({"name": "cockpit"})).is_some() {
                println!("switched the Herdr window to the cockpit layout (cmd-shift-l switches layouts)");
            }
            if args.iter().any(|a| a == "--watch") {
                watch(&from, &home);
            }
        }
        Some("uninstall") => {
            let home = frontend::app_home();
            for name in ["cockpit.json", "cockpit.svg", "cockpit-chat.json", "cockpit-chat.svg"] {
                let _ = std::fs::remove_file(home.join("layouts").join(name));
            }
            let _ = remove(&home.join("mods/cockpit"));
            let _ = std::fs::remove_file(home.join("cockpit.json"));
            println!("removed the cockpit layout and mod from {}", home.display());
        }
        _ => fail(USAGE),
    }
}

/// Copies each file that changes under the checkout's app folder to its place in the Herdr home, until killed.
fn watch(from: &Path, home: &Path) {
    use notify::{RecursiveMode, Watcher};
    let (tx, rx) = std::sync::mpsc::channel();
    let Ok(mut watcher) = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if let Ok(event) = event {
            event.paths.into_iter().for_each(|p| _ = tx.send(p));
        }
    }) else {
        fail("cockpit app install --watch: cannot watch the checkout")
    };
    if watcher.watch(from, RecursiveMode::Recursive).is_err() {
        fail("cockpit app install --watch: cannot watch the checkout");
    }
    // The panels follow the config's `app.panels` and the mods folders, which are outside the checkout.
    let mods = home.join("mods");
    for (dir, mode) in [(files::config_dir(), RecursiveMode::NonRecursive), (mods.clone(), RecursiveMode::NonRecursive)] {
        let _ = std::fs::create_dir_all(&dir);
        let _ = watcher.watch(&dir, mode);
    }
    println!("watching {}", from.display());
    while let Ok(first) = rx.recv() {
        std::thread::sleep(Duration::from_millis(150));
        let mut paths: Vec<PathBuf> = std::iter::once(first).chain(rx.try_iter()).collect();
        paths.sort();
        paths.dedup();
        if paths.iter().any(|p| !p.starts_with(from) && (p.parent() == Some(mods.as_path()) || p.file_name().is_some_and(|n| n == "config.json"))) {
            match refresh_panels(from, home, &files::config()) {
                Ok(true) => println!("updated the extra panels"),
                Ok(false) => {}
                Err(e) => println!("cannot update the extra panels: {e}"),
            }
        }
        for path in paths {
            let Ok(rel) = path.strip_prefix(from) else { continue };
            let to = match rel.iter().next().and_then(|c| c.to_str()) {
                Some("mods" | "layouts" | "themes") => home.join(rel),
                _ => continue,
            };
            if path.is_file() {
                let _ = std::fs::create_dir_all(to.parent().unwrap_or(home));
                // A layout keeps the configured panels, and a mod that comes or goes changes which of them it can have.
                let blocks = panel_blocks(&installable(&files::config(), from, home).0);
                let copied = if is_layout(rel) { write_layout(&path, &to, &blocks).is_ok() } else { std::fs::copy(&path, &to).is_ok() };
                if copied {
                    println!("copied {}", rel.display());
                }
            } else if !path.exists() {
                let _ = std::fs::remove_file(&to);
            }
        }
    }
}

/// Puts the configured panels into the installed layouts and cockpit.json again, from the checkout's own layouts; true
/// when cockpit.json's list changed.
fn refresh_panels(from: &Path, home: &Path, config: &Value) -> Result<bool, String> {
    let (extra, _) = installable(config, from, home);
    let blocks = panel_blocks(&extra);
    let mut layouts = Vec::new();
    tree(&from.join("layouts"), Path::new(""), &mut layouts);
    for rel in layouts.iter().filter(|r| is_layout(&Path::new("layouts").join(r))) {
        write_layout(&from.join("layouts").join(rel), &home.join("layouts").join(rel), &blocks).map_err(|e| e.to_string())?;
    }
    let path = home.join("cockpit.json");
    let Some(mut info) = files::load(&path) else { return Ok(false) };
    if info["panels"] == json!(extra) {
        return Ok(false);
    }
    info["panels"] = json!(extra);
    files::write(&path, &info).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Whether a path under the app folder is one of the layouts.
fn is_layout(rel: &Path) -> bool {
    rel.starts_with("layouts") && rel.components().count() == 2 && rel.extension().is_some_and(|e| e == "json")
}

/// The ids of every node of the layouts: what an extra panel's id must not take.
fn layout_ids(from: &Path) -> Vec<String> {
    fn walk(node: &Value, out: &mut Vec<String>) {
        if let Some(id) = node["id"].as_str() {
            out.push(id.to_string());
        }
        node["children"].as_array().into_iter().flatten().for_each(|c| walk(c, out));
    }
    let mut ids = Vec::new();
    for entry in std::fs::read_dir(from.join("layouts")).into_iter().flatten().flatten() {
        if entry.path().extension().is_some_and(|e| e == "json") {
            files::load(&entry.path()).iter().for_each(|layout| walk(layout, &mut ids));
        }
    }
    ids
}

/// A lowercase word: letters and digits, with single dashes inside.
fn is_word(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with('-')
        && !s.ends_with('-')
        && !s.contains("--")
        && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// The icon an extra panel takes when it names none.
const PANEL_ICON: &str = "app-window";

/// The extra side panels `app.panels` of the config lists (`{id, mod, icon, label, props?, key?}`) that are well formed,
/// each with its icon and label filled in, and a line for each entry that is not. An id must be a word no node of the
/// layouts has, an icon one of the mod's own, `props` an object and `key` a string.
pub fn panels(config: &Value, from: &Path) -> (Vec<Value>, Vec<String>) {
    let mut taken = layout_ids(from);
    let (mut valid, mut problems) = (Vec::new(), Vec::new());
    let list = &config["app"]["panels"];
    if list.is_null() {
        return (valid, problems);
    }
    let Some(list) = list.as_array() else { return (valid, vec!["app.panels is not a list".into()]) };
    for (i, entry) in list.iter().enumerate() {
        let id = entry["id"].as_str().unwrap_or_default();
        let name = if id.is_empty() { format!("app.panels[{i}]") } else { format!("panel {id}") };
        let icon = entry["icon"].as_str().unwrap_or(PANEL_ICON);
        let reason = if !is_word(id) {
            Some("its id is not a word of lowercase letters, digits and dashes".to_string())
        } else if taken.iter().any(|t| t == id) {
            Some("its id is taken by the layout or by another panel".to_string())
        } else if !entry["mod"].as_str().is_some_and(is_word) {
            Some("it names no mod".to_string())
        } else if !is_word(icon) || !from.join("mods/cockpit/icons").join(format!("{icon}.svg")).is_file() {
            Some(format!("{icon} is not one of cockpit's icons"))
        } else if !entry["label"].is_null() && !entry["label"].as_str().is_some_and(|l| !l.trim().is_empty()) {
            Some("its label is not text".to_string())
        } else if !entry["props"].is_null() && !entry["props"].is_object() {
            Some("its props are not an object".to_string())
        } else if !entry["key"].is_null() && !entry["key"].is_string() {
            Some("its key is not text".to_string())
        } else {
            None
        };
        if let Some(reason) = reason {
            problems.push(format!("{name} is skipped: {reason}"));
            continue;
        }
        taken.push(id.to_string());
        let mut panel = json!({"id": id, "mod": entry["mod"], "icon": icon, "label": entry["label"].as_str().map_or(id, str::trim)});
        for key in ["props", "key"] {
            if !entry[key].is_null() {
                panel[key] = entry[key].clone();
            }
        }
        valid.push(panel);
    }
    (valid, problems)
}

/// The panels of the config that can be installed, those whose mod is in the Herdr app's mods folder, and a line for each
/// that cannot.
fn installable(config: &Value, from: &Path, home: &Path) -> (Vec<Value>, Vec<String>) {
    let (valid, mut lines) = panels(config, from);
    let mut have = Vec::new();
    for panel in valid {
        let name = panel["mod"].as_str().unwrap_or_default();
        let dir = home.join("mods").join(name);
        if dir.join("mod.json").is_file() && dir.join("main.js").is_file() {
            have.push(panel);
        } else {
            lines.push(format!(
                "panel {} is skipped: no mod {name} (mod.json and main.js) in {}",
                panel["id"].as_str().unwrap_or_default(),
                home.join("mods").display()
            ));
        }
    }
    (have, lines)
}

/// The blocks that go into a layout's `panel-body` stack, one per panel.
fn panel_blocks(panels: &[Value]) -> Vec<Value> {
    let block = |p: &Value| {
        let mut content = json!({"mod": p["mod"]});
        if !p["props"].is_null() {
            content["props"] = p["props"].clone();
        }
        json!({"id": p["id"], "type": "block", "content": content})
    };
    panels.iter().map(block).collect()
}

/// Adds blocks to the end of the `panel-body` stack under a node; false when there is none.
fn add_blocks(node: &mut Value, blocks: &[Value]) -> bool {
    if node["id"] == "panel-body"
        && let Some(children) = node["children"].as_array_mut()
    {
        children.extend(blocks.iter().cloned());
        return true;
    }
    node["children"].as_array_mut().is_some_and(|children| children.iter_mut().any(|c| add_blocks(c, blocks)))
}

/// A layout written to its place with the blocks in its panel stack; a copy as it is when there are none.
fn write_layout(from: &Path, to: &Path, blocks: &[Value]) -> std::io::Result<()> {
    let mut layout = if blocks.is_empty() { None } else { files::load(from) };
    if !layout.as_mut().is_some_and(|l| add_blocks(l, blocks)) {
        return std::fs::copy(from, to).map(|_| ());
    }
    // Never written through a link: that would edit the checkout.
    remove(to)?;
    files::write(to, &layout.unwrap_or_default())
}

/// The checkout's app/ folder beside the herdr plugin folder, else the one the release packs beside this binary.
pub fn source() -> PathBuf {
    // Through the ~/.config/cockpit/herdr link, the checkout's app/ is beside the folder the link names.
    let herdr = files::herdr_dir();
    let herdr = std::fs::canonicalize(&herdr).unwrap_or(herdr);
    let exe = std::env::current_exe().map(|e| std::fs::canonicalize(&e).unwrap_or(e)).unwrap_or_default();
    let packed = exe.parent().map(|p| p.join("app")).unwrap_or_default();
    [herdr.join("app"), herdr.parent().map(|p| p.join("app")).unwrap_or_default(), packed]
        .into_iter()
        .find(|p| p.join("mods/cockpit/main.js").exists())
        .unwrap_or_default()
}

fn remove(path: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(_) => Ok(()),
    }
}

/// A file copied, or linked to its source.
fn place(from: &Path, to: &Path, link: bool) -> std::io::Result<()> {
    remove(to)?;
    if let Some(dir) = to.parent() {
        std::fs::create_dir_all(dir)?;
    }
    #[cfg(unix)]
    {
        if link { platform::link_dir(from, to) } else { std::fs::copy(from, to).map(|_| ()) }
    }
    #[cfg(windows)]
    {
        if link && from.is_dir() {
            platform::link_dir(from, to)
        } else if link {
            // A hard link needs no privilege and follows edits made in place; it goes stale when the source is replaced by a
            // new file (as git does), and across volumes it fails: then a copy stands in.
            std::fs::hard_link(from, to).or_else(|_| std::fs::copy(from, to).map(|_| ()))
        } else {
            std::fs::copy(from, to).map(|_| ())
        }
    }
}

/// Every file under a folder, folders followed, as paths relative to it.
fn tree(dir: &Path, under: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let rel = under.join(entry.file_name());
        if path.is_dir() { tree(&path, &rel, out) } else { out.push(rel) }
    }
}

/// Puts the layout and the mod in place (copied, or the folder linked to the checkout), writes cockpit.json for the mod
/// and merges the keys; the lines say what it did.
/// The COCKPIT_* variables set for the install (a sandbox's test hooks), which go to every cockpit command the mod runs.
/// Keys from outside the window are never one: the mod reads COCKPIT_TEST_KEYS from its own process alone.
fn install_env(vars: impl Iterator<Item = (String, String)>) -> Map<String, Value> {
    vars.filter(|(k, _)| k.starts_with("COCKPIT_") && k != "COCKPIT_FRONTEND" && k != "COCKPIT_TEST_KEYS").map(|(k, v)| (k, Value::from(v))).collect()
}

pub fn install(from: &Path, home: &Path, link: bool) -> Result<Vec<String>, String> {
    install_with(from, home, link, &platform::shell(), &files::config())
}

/// `install` with the shell whose folder holds the unix tools the mod runs on Windows, and the config its panels come from.
fn install_with(from: &Path, home: &Path, link: bool, shell: &Path, config: &Value) -> Result<Vec<String>, String> {
    if !from.join("mods/cockpit/main.js").exists() {
        return Err(format!("no cockpit mod in {}: pass --from <the checkout's app folder>", from.display()));
    }
    let mut lines = Vec::new();
    let err = |e: std::io::Error| e.to_string();
    // Resolved before anything is copied, so a failed install leaves the home as it was.
    let unixbin = if cfg!(windows) {
        // The mod's exec() takes no environment and resolves bare names through the app's PATH, which a stock Git for Windows does not extend.
        let missing = || format!("no env.exe beside {}: install Git for Windows, or set COCKPIT_SH to its sh.exe", shell.display());
        Some(unix_bin(shell).ok_or_else(missing)?)
    } else {
        None
    };
    let mut layouts = Vec::new();
    tree(&from.join("layouts"), Path::new(""), &mut layouts);
    // The extra panels go into the layouts as written, so each install holds exactly the configured ones.
    let (extra, skipped_panels) = installable(config, from, home);
    let blocks = panel_blocks(&extra);
    for rel in &layouts {
        let (source, to) = (from.join("layouts").join(rel), home.join("layouts").join(rel));
        place(&source, &to, link).map_err(err)?;
        if !blocks.is_empty() && is_layout(&Path::new("layouts").join(rel)) {
            write_layout(&source, &to, &blocks).map_err(err)?;
        }
    }
    // A layout's own theme is the person's to edit afterwards, so one already there is left alone.
    let mut themes = Vec::new();
    tree(&from.join("themes"), Path::new(""), &mut themes);
    for rel in &themes {
        let to = home.join("themes").join(rel);
        if !to.exists() {
            place(&from.join("themes").join(rel), &to, link).map_err(err)?;
        }
    }
    let mod_dir = home.join("mods/cockpit");
    let mut files_in = Vec::new();
    tree(&from.join("mods/cockpit"), Path::new(""), &mut files_in);
    if link {
        // Herdr refuses a module whose file resolves outside the mod's folder: the folder itself is the link.
        place(&from.join("mods/cockpit"), &mod_dir, true).map_err(err)?;
    } else {
        // Filled beside it and swapped in by renames, so neither Herdr reloading nor a watcher copying sees half a mod.
        let (new, old) = (home.join(".cockpit-mod.new"), home.join(".cockpit-mod.old"));
        remove(&new).and_then(|_| remove(&old)).map_err(err)?;
        for rel in &files_in {
            place(&from.join("mods/cockpit").join(rel), &new.join(rel), false).map_err(err)?;
        }
        if std::fs::symlink_metadata(&mod_dir).is_ok() {
            std::fs::rename(&mod_dir, &old).map_err(err)?;
        }
        std::fs::create_dir_all(home.join("mods")).map_err(err)?;
        std::fs::rename(&new, &mod_dir).map_err(err)?;
        let _ = remove(&old);
    }
    lines.push(format!(
        "{} {} cockpit layouts and the mod ({} files) in {}",
        if link { "linked" } else { "copied" },
        layouts.iter().filter(|r| r.extension().is_some_and(|e| e == "json")).count(),
        files_in.len(),
        home.display()
    ));
    let exe = std::env::current_exe().map_err(err)?;
    let env = install_env(std::env::vars());
    let mut info = json!({"bin": exe, "cache": files::cache(), "home": files::home(), "version": env!("CARGO_PKG_VERSION"), "env": env, "panels": extra});
    if let Some(unixbin) = &unixbin {
        info["unixbin"] = json!(unixbin);
    }
    files::write(&home.join("cockpit.json"), &info).map_err(err)?;
    for panel in &extra {
        lines.push(format!("added the panel {} ({}) to the side panel", panel["id"].as_str().unwrap_or_default(), panel["mod"].as_str().unwrap_or_default()));
    }
    lines.extend(skipped_panels);
    lines.extend(bind_keys(from, home, pc_keymap(config))?);
    Ok(lines)
}

/// Whether cockpit binds its PC keymap (keys.pc.json, Ctrl where the Mac's has ⌘): as the `keyboard` option says, else
/// on every platform but macOS, where the Windows (Super) key belongs to the desktop.
pub fn pc_keymap(config: &Value) -> bool {
    match config["keyboard"].as_str() {
        Some("mac") => false,
        Some("pc") => true,
        _ => !cfg!(target_os = "macos"),
    }
}

/// Binds cockpit's keymap for the keyboard in the Herdr home's keys.json: `from`'s keys.json (a Mac's) or keys.pc.json,
/// the other one's bindings taken out where they still read as cockpit wrote them. A checkout without keys.pc.json binds
/// the Mac's. The lines name the person's own keys that stayed.
pub fn bind_keys(from: &Path, home: &Path, pc: bool) -> Result<Vec<String>, String> {
    let load = |name: &str| files::load(&from.join(name));
    let (ours, other) = match (pc, load("keys.json"), load("keys.pc.json")) {
        (true, mac, Some(pc)) => (pc, mac.unwrap_or(json!({}))),
        (_, mac, pc) => (mac.unwrap_or(json!({})), pc.unwrap_or(json!({}))),
    };
    let (keys, skipped) = merge_keys(&files::load(&home.join("keys.json")).unwrap_or(json!({})), &ours, &other);
    files::write(&home.join("keys.json"), &keys).map_err(|e| e.to_string())?;
    Ok(skipped
        .into_iter()
        .map(|(section, key, theirs)| format!("kept your {key} in {section} ({theirs}): bind a cockpit key there yourself if you want one"))
        .collect())
}

/// Bindings cockpit replaced, as (section, key, command): an install takes out exactly these, so their key takes what
/// cockpit binds there now, and a key the person bound themselves stays theirs.
const RETIRED: &[(&str, &str, &str)] = &[("layout:cockpit-chat", "escape", "cockpit.stop"), ("layout:cockpit-chat", "shift-tab", "cockpit.mode")];
/// The folder holding `env.exe`: beside `shell`, or in `usr/bin` of the Git folder when the shell is its `bin/sh.exe`.
fn unix_bin(shell: &Path) -> Option<PathBuf> {
    let dir = shell.parent()?;
    [dir.to_path_buf(), dir.join("../usr/bin")].into_iter().find(|d| d.join("env.exe").is_file())
}

/// The person's keys with cockpit's added; a key they already bind to something else stays theirs: (section, key,
/// their action) for each. A binding cockpit replaced (`RETIRED`) goes first, and so does each binding of `other` (the
/// keymap for the other keyboard) that still reads as cockpit wrote it.
pub fn merge_keys(theirs: &Value, ours: &Value, other: &Value) -> (Value, Vec<(String, String, String)>) {
    let mut merged = theirs.as_object().cloned().unwrap_or_default();
    let mut skipped = Vec::new();
    for (section, keys) in other.as_object().into_iter().flatten() {
        if let Some(into) = merged.get_mut(section).and_then(Value::as_object_mut) {
            into.retain(|key, action| keys.get(key) != Some(action));
        }
    }
    for (section, keys) in ours.as_object().into_iter().flatten() {
        let into = merged.entry(section.clone()).or_insert_with(|| Value::Object(Map::new()));
        let Some(into) = into.as_object_mut() else { continue };
        into.retain(|key, action| !RETIRED.iter().any(|(s, k, retired)| s == section && k == key && action.as_str() == Some(retired)));
        for (key, action) in keys.as_object().into_iter().flatten() {
            match into.get(key) {
                Some(existing) if existing != action => skipped.push((section.clone(), key.clone(), existing.as_str().unwrap_or_default().to_string())),
                _ => _ = into.insert(key.clone(), action.clone()),
            }
        }
    }
    (Value::Object(merged), skipped)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_merge_without_taking_the_persons() {
        let theirs = json!({"global": {"cmd-k": "app.palette", "ctrl-shift-t": "tab.new"}});
        let ours = json!({"global": {"cmd-k": "cockpit.palette", "cmd-1": "cockpit.inbox"}, "mod:cockpit": {"/": "cockpit.filter"}});
        let (merged, skipped) = merge_keys(&theirs, &ours, &json!({}));
        assert_eq!(merged["global"]["cmd-k"], "app.palette");
        assert_eq!(merged["global"]["cmd-1"], "cockpit.inbox");
        assert_eq!(merged["mod:cockpit"]["/"], "cockpit.filter");
        assert_eq!(skipped, [("global".to_string(), "cmd-k".to_string(), "app.palette".to_string())]);
        let (again, none) = merge_keys(&merged, &ours, &json!({}));
        assert_eq!((again, none.len()), (merged, 1));
    }

    #[test]
    fn the_other_keyboards_keymap_goes_where_cockpit_wrote_it_and_the_persons_keys_stay() {
        let theirs = json!({"layout:cockpit": {"cmd-shift-p": "cockpit.palette", "cmd-j": "my.own", "ctrl-x": "app.palette"}});
        let mac = json!({"layout:cockpit": {"cmd-shift-p": "cockpit.palette", "cmd-j": "cockpit.next-waiting"}});
        let pc = json!({"layout:cockpit": {"ctrl-shift-p": "cockpit.palette", "ctrl-shift-j": "cockpit.next-waiting"}});
        let (merged, skipped) = merge_keys(&theirs, &pc, &mac);
        assert_eq!(
            merged["layout:cockpit"],
            json!({"ctrl-shift-p": "cockpit.palette", "ctrl-shift-j": "cockpit.next-waiting", "cmd-j": "my.own", "ctrl-x": "app.palette"})
        );
        assert!(skipped.is_empty());
        let (back, _) = merge_keys(&merged, &mac, &pc);
        assert_eq!(back["layout:cockpit"], json!({"cmd-shift-p": "cockpit.palette", "cmd-j": "my.own", "ctrl-x": "app.palette"}));
    }

    #[test]
    fn the_keymap_follows_the_keyboard_option_else_the_platform() {
        assert!(pc_keymap(&json!({"keyboard": "pc"})));
        assert!(!pc_keymap(&json!({"keyboard": "mac"})));
        assert_eq!(pc_keymap(&json!({"keyboard": "auto"})), !cfg!(target_os = "macos"));
        assert_eq!(pc_keymap(&json!({})), !cfg!(target_os = "macos"));
    }

    #[test]
    fn a_checkout_without_a_pc_keymap_binds_the_macs() {
        let from = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        std::fs::write(from.path().join("keys.json"), r#"{"layout:cockpit": {"cmd-p": "cockpit.goto"}}"#).unwrap();
        bind_keys(from.path(), home.path(), true).unwrap();
        assert_eq!(files::load(&home.path().join("keys.json")).unwrap()["layout:cockpit"]["cmd-p"], "cockpit.goto");
        std::fs::write(from.path().join("keys.pc.json"), r#"{"layout:cockpit": {"ctrl-shift-g": "cockpit.goto"}}"#).unwrap();
        bind_keys(from.path(), home.path(), true).unwrap();
        assert_eq!(files::load(&home.path().join("keys.json")).unwrap()["layout:cockpit"], json!({"ctrl-shift-g": "cockpit.goto"}));
    }

    #[test]
    fn the_bindings_cockpit_replaced_go_and_the_persons_own_stay() {
        let theirs = json!({"layout:cockpit-chat": {
            "escape": "cockpit.stop", "shift-tab": "cockpit.mode", "ctrl-.": "cockpit.stop",
            "cmd-u": "cockpit.go:mail", "ctrl-x": "app.palette", "cmd-shift-p": "cockpit.palette"},
            "layout:cockpit": {"escape": "cockpit.stop"}});
        let ours = json!({"layout:cockpit-chat": {"escape": "cockpit.chat:stop", "shift-tab": "cockpit.chat:mode", "cmd-shift-p": "cockpit.palette"}});
        let (merged, skipped) = merge_keys(&theirs, &ours, &json!({}));
        let chat = &merged["layout:cockpit-chat"];
        assert_eq!((chat["escape"].as_str(), chat["shift-tab"].as_str()), (Some("cockpit.chat:stop"), Some("cockpit.chat:mode")));
        assert_eq!(chat["ctrl-."], "cockpit.stop", "a key the person bound themselves stays, whatever it runs");
        assert_eq!((chat["cmd-u"].as_str(), chat["ctrl-x"].as_str()), (Some("cockpit.go:mail"), Some("app.palette")), "the person's own stay");
        assert_eq!(merged["layout:cockpit"]["escape"], "cockpit.stop", "another section is left as it is");
        assert!(skipped.is_empty(), "{skipped:?}");
    }

    #[test]
    fn the_install_never_turns_on_keys_from_outside_the_window() {
        let vars = [("COCKPIT_HUB_FEED", "off"), ("COCKPIT_TEST_KEYS", "1"), ("COCKPIT_FRONTEND", "app"), ("HOME", "/h")];
        let env = install_env(vars.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        assert_eq!(Value::Object(env), json!({"COCKPIT_HUB_FEED": "off"}));
    }

    #[test]
    fn the_unix_tools_folder_is_the_shells_when_env_is_beside_it() {
        let dir = std::env::temp_dir().join(format!("cockpit-unixbin-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(unix_bin(&dir.join("sh.exe")), None);
        std::fs::write(dir.join("env.exe"), "").unwrap();
        assert_eq!(unix_bin(&dir.join("sh.exe")), Some(dir.clone()));
        let git = dir.join("git");
        std::fs::create_dir_all(git.join("bin")).unwrap();
        std::fs::create_dir_all(git.join("usr/bin")).unwrap();
        assert_eq!(unix_bin(&git.join("bin/sh.exe")), None);
        std::fs::write(git.join("usr/bin/env.exe"), "").unwrap();
        assert_eq!(unix_bin(&git.join("bin/sh.exe")), Some(git.join("bin/../usr/bin")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_linked_file_follows_edits_to_its_source_in_place() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("from.json"), dir.path().join("deep/to.json"));
        std::fs::write(&from, "one").unwrap();
        place(&from, &to, true).unwrap();
        std::fs::OpenOptions::new().append(true).open(&from).unwrap().write_all(b"+two").unwrap();
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "one+two");
        // A source replaced by a new file leaves the link on the old content; placing again links the new one.
        std::fs::remove_file(&from).unwrap();
        std::fs::write(&from, "three").unwrap();
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "one+two");
        place(&from, &to, true).unwrap();
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "three");
    }

    #[test]
    fn installs_the_layout_and_mod_and_says_where_cockpit_is() {
        let from = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        for (path, text) in [
            ("mods/cockpit/main.js", "x"),
            ("mods/cockpit/ui.js", "y"),
            ("layouts/cockpit.json", "{}"),
            ("layouts/cockpit.svg", "<svg/>"),
            ("layouts/cockpit-chat.json", "{}"),
            ("themes/cockpit-chat.json", "{}"),
            ("keys.json", "{\"global\": {\"cmd-k\": \"cockpit.palette\"}}"),
        ] {
            let p = from.path().join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }
        std::fs::write(home.path().join("themes-kept.json"), "mine").unwrap();
        let lines = install(from.path(), home.path(), true).unwrap();
        assert!(lines[0].starts_with("linked 2 cockpit layouts and the mod (2 files)"), "{}", lines[0]);
        assert!(home.path().join("layouts/cockpit-chat.json").exists());
        assert!(home.path().join("themes/cockpit-chat.json").exists());
        assert!(std::fs::symlink_metadata(home.path().join("mods/cockpit")).unwrap().file_type().is_symlink());
        assert!(files::load(&home.path().join("cockpit.json")).unwrap()["bin"].is_string());
        assert_eq!(files::load(&home.path().join("keys.json")).unwrap()["global"]["cmd-k"], "cockpit.palette");
        // A theme the person edited is theirs: the next install leaves it alone.
        std::fs::write(home.path().join("themes/cockpit-chat.json"), "mine").unwrap();
        install(from.path(), home.path(), false).unwrap();
        assert!(!std::fs::symlink_metadata(home.path().join("mods/cockpit/ui.js")).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(home.path().join("themes/cockpit-chat.json")).unwrap(), "mine");

        #[cfg(windows)]
        {
            let fresh = tempfile::tempdir().unwrap();
            let failed = install_with(from.path(), fresh.path(), false, &fresh.path().join("nosh/sh.exe"), &Value::Null);
            assert!(failed.unwrap_err().contains("no env.exe"));
            assert_eq!(std::fs::read_dir(fresh.path()).unwrap().count(), 0, "a failed install leaves the home untouched");
        }
    }

    /// A checkout with the cockpit mod, its icons and two layouts that have a panel stack, and an empty Herdr home.
    fn checkout() -> (tempfile::TempDir, tempfile::TempDir) {
        let (from, home) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let layout = r#"{"id":"root","children":[{"id":"panel","children":[{"id":"panel-body","type":"stack","active":"show","children":[{"id":"show","type":"block","content":{"mod":"cockpit"}}]}]}]}"#;
        for (path, text) in [
            ("mods/cockpit/main.js", "x"),
            ("mods/cockpit/icons/history.svg", "<svg/>"),
            ("mods/cockpit/icons/app-window.svg", "<svg/>"),
            ("layouts/cockpit.json", layout),
            ("layouts/cockpit-chat.json", layout),
        ] {
            let p = from.path().join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }
        (from, home)
    }

    /// A Herdr home with the sessions mod in it.
    fn add_mod(home: &Path) {
        std::fs::create_dir_all(home.join("mods/sessions")).unwrap();
        for f in ["mod.json", "main.js"] {
            std::fs::write(home.join("mods/sessions").join(f), "x").unwrap();
        }
    }

    fn body_ids(home: &Path, layout: &str) -> Vec<String> {
        let tree = files::load(&home.join("layouts").join(layout)).unwrap();
        let body = &tree["children"][0]["children"][0];
        body["children"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap().to_string()).collect()
    }

    fn sessions() -> Value {
        json!({"app": {"panels": [{"id": "sessions", "mod": "sessions", "icon": "history", "label": "Sessions", "props": {"view": "list"}, "key": "ctrl-cmd-7"}]}})
    }

    #[test]
    fn a_configured_panel_is_added_to_both_layouts_and_written_to_cockpit_json() {
        let (from, home) = checkout();
        add_mod(home.path());
        let lines = install_with(from.path(), home.path(), false, &platform::shell(), &sessions()).unwrap();
        assert!(lines.iter().any(|l| l == "added the panel sessions (sessions) to the side panel"), "{lines:?}");
        for layout in ["cockpit.json", "cockpit-chat.json"] {
            assert_eq!(body_ids(home.path(), layout), ["show", "sessions"]);
        }
        let tree = files::load(&home.path().join("layouts/cockpit.json")).unwrap();
        assert_eq!(
            tree["children"][0]["children"][0]["children"][1],
            json!({"id": "sessions", "type": "block", "content": {"mod": "sessions", "props": {"view": "list"}}})
        );
        let info = files::load(&home.path().join("cockpit.json")).unwrap();
        assert_eq!(info["panels"][0]["label"], "Sessions");
        assert_eq!(info["panels"][0]["icon"], "history");
        assert_eq!(info["panels"][0]["key"], "ctrl-cmd-7");
    }

    #[test]
    fn installing_again_adds_nothing_twice_and_a_removed_entry_is_gone() {
        let (from, home) = checkout();
        add_mod(home.path());
        for link in [false, true, false] {
            install_with(from.path(), home.path(), link, &platform::shell(), &sessions()).unwrap();
            assert_eq!(body_ids(home.path(), "cockpit.json"), ["show", "sessions"]);
        }
        assert_eq!(
            std::fs::read_to_string(from.path().join("layouts/cockpit.json")).unwrap().matches("sessions").count(),
            0,
            "the checkout's layout is never written"
        );
        install_with(from.path(), home.path(), true, &platform::shell(), &json!({})).unwrap();
        assert_eq!(body_ids(home.path(), "cockpit.json"), ["show"]);
        assert_eq!(body_ids(home.path(), "cockpit-chat.json"), ["show"]);
        assert_eq!(files::load(&home.path().join("cockpit.json")).unwrap()["panels"], json!([]));
    }

    #[test]
    fn a_panel_whose_mod_is_missing_is_skipped_and_said() {
        let (from, home) = checkout();
        let lines = install_with(from.path(), home.path(), false, &platform::shell(), &sessions()).unwrap();
        assert_eq!(body_ids(home.path(), "cockpit.json"), ["show"]);
        assert!(lines.iter().any(|l| l.starts_with("panel sessions is skipped: no mod sessions")), "{lines:?}");
        assert_eq!(files::load(&home.path().join("cockpit.json")).unwrap()["panels"], json!([]));
    }

    #[test]
    fn invalid_panels_are_skipped_each_with_its_reason() {
        let (from, _home) = checkout();
        let config = json!({"app": {"panels": [
            {"id": "Bad Id", "mod": "m"},
            {"id": "show", "mod": "m"},
            {"id": "panel", "mod": "m"},
            {"id": "a", "mod": "m", "icon": "nope"},
            {"id": "b"},
            {"id": "c", "mod": "m", "props": []},
            {"id": "d", "mod": "m", "key": 7},
            {"id": "ok", "mod": "m"},
            {"id": "ok", "mod": "m"},
            "text"
        ]}});
        let (valid, problems) = panels(&config, from.path());
        assert_eq!(valid.len(), 1);
        assert_eq!((valid[0]["id"].as_str(), valid[0]["icon"].as_str(), valid[0]["label"].as_str()), (Some("ok"), Some("app-window"), Some("ok")));
        assert_eq!(problems.len(), 9, "{problems:?}");
        assert!(problems.iter().any(|p| p.contains("panel a is skipped: nope is not one of cockpit's icons")));
        assert!(problems.iter().any(|p| p.contains("panel show is skipped: its id is taken")));
        assert!(problems.iter().any(|p| p.contains("app.panels[9]")));
        assert_eq!(panels(&json!({"app": {"panels": "x"}}), from.path()).1, ["app.panels is not a list"]);
    }

    #[test]
    fn a_mod_without_its_files_is_not_installable_and_a_refresh_follows_the_config() {
        let (from, home) = checkout();
        let mods = home.path().join("mods/sessions");
        std::fs::create_dir_all(&mods).unwrap();
        std::fs::write(mods.join("mod.json"), "{}").unwrap();
        let lines = install_with(from.path(), home.path(), false, &platform::shell(), &sessions()).unwrap();
        assert!(lines.iter().any(|l| l.starts_with("panel sessions is skipped")), "no main.js: {lines:?}");
        assert_eq!(body_ids(home.path(), "cockpit.json"), ["show"]);
        std::fs::write(mods.join("main.js"), "x").unwrap();
        assert_eq!(installable(&sessions(), from.path(), home.path()).0.len(), 1);
    }

    #[test]
    fn a_refresh_puts_the_panels_back_into_the_layouts_and_cockpit_json() {
        let (from, home) = checkout();
        let mods = home.path().join("mods/sessions");
        std::fs::create_dir_all(&mods).unwrap();
        install_with(from.path(), home.path(), false, &platform::shell(), &json!({})).unwrap();
        for f in ["mod.json", "main.js"] {
            std::fs::write(mods.join(f), "x").unwrap();
        }
        assert!(refresh_panels(from.path(), home.path(), &sessions()).unwrap());
        assert_eq!(body_ids(home.path(), "cockpit.json"), ["show", "sessions"]);
        assert_eq!(body_ids(home.path(), "cockpit-chat.json"), ["show", "sessions"]);
        assert_eq!(files::load(&home.path().join("cockpit.json")).unwrap()["panels"][0]["id"], "sessions");
        assert!(!refresh_panels(from.path(), home.path(), &sessions()).unwrap(), "nothing changed the second time");
        assert!(refresh_panels(from.path(), home.path(), &json!({})).unwrap());
        assert_eq!(body_ids(home.path(), "cockpit.json"), ["show"]);
    }
}
