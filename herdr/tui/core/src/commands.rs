//! The descriptions of the commands a person added to an agent (`~/.claude/commands/*.md`, a plugin's skills, Codex's
//! prompts…), read from their files' front matter, for a driven session whose agent lists its commands by name only.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde_json::Value;

/// Fills the empty `description` of each `{name, description}` in `commands` from the files agent `id` reads in
/// `cwd`; a command that no file describes keeps its empty description.
pub fn describe(id: &str, cwd: &str, commands: &mut [Value]) {
    describe_in(id, &crate::files::home().to_string_lossy(), cwd, commands)
}

/// `describe` with the home folder given.
pub fn describe_in(id: &str, home: &str, cwd: &str, commands: &mut [Value]) {
    if commands.iter().all(|c| c["description"].as_str().is_some_and(|d| !d.is_empty())) {
        return;
    }
    let mut known: HashMap<String, String> = HashMap::new();
    for pattern in crate::agent::command_files(id) {
        let pattern = pattern.replace("{home}", home).replace("{cwd}", cwd);
        for path in matching(&pattern) {
            if let Some((name, description)) = described(&path, &pattern) {
                known.entry(name).or_insert(description);
            }
        }
    }
    for c in commands.iter_mut() {
        if c["description"].as_str().is_some_and(|d| !d.is_empty()) {
            continue;
        }
        let name = c["name"].as_str().unwrap_or_default();
        let bare = name.rsplit(':').next().unwrap_or(name);
        if let Some(d) = known.get(name).or_else(|| known.get(bare)) {
            c["description"] = Value::from(d.as_str());
        }
    }
}

/// The commands agent `id` has built in, as its own completion menu lists them: `[{name, description, aliases?}]`.
/// Kept as data beside this file, from the agent's documented list; an agent with none listed has none here.
const BUILT_IN: &[(&str, &str)] = &[("claude", include_str!("commands/claude.json"))];

/// The patterns of plugin files: the listing reads the plugins Claude Code installed and enabled instead, by name.
const PLUGIN_FILES: &str = "/.claude/plugins/";

/// Where Claude Code records the plugins it installed: `{plugins: {"name@marketplace": [{scope, installPath,
/// projectPath?}]}}`.
const INSTALLED_PLUGINS: &str = ".claude/plugins/installed_plugins.json";

/// The settings files whose `enabledPlugins` turn a plugin on or off, later ones over earlier ones.
const PLUGIN_SETTINGS: &[&str] = &["{home}/.claude/settings.json", "{cwd}/.claude/settings.json", "{cwd}/.claude/settings.local.json"];

/// A plugin's manifest, under its install folder: its `name` is what its commands are named under.
const PLUGIN_MANIFEST: &str = ".claude-plugin/plugin.json";

/// A plugin's own commands and skills, under its install folder.
const PLUGIN_COMMANDS: &[&str] = &["commands/*.md", "skills/*/SKILL.md"];

/// How long a listing is kept before the files are read again: the chat asks on every redraw.
const LISTED_FOR: std::time::Duration = std::time::Duration::from_secs(15);

/// Every command agent `id` offers in `cwd`, for a chat that has no menu of the agent's own to read: its built-in ones,
/// then the person's, the project's and the installed plugins' commands and skills, each `{name, description,
/// aliases?}`, one per name (a person's own file over a built-in): the built-in ones first, as the agent's own menu
/// lists them before what was added to it, each part by name.
pub fn listed(id: &str, cwd: &str) -> Vec<Value> {
    type Listed = HashMap<(String, String), (std::time::Instant, Vec<Value>)>;
    static LISTED: Mutex<Option<Listed>> = Mutex::new(None);
    let key = (id.to_string(), cwd.to_string());
    if let Some((at, list)) = LISTED.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|l| l.get(&key))
        && at.elapsed() < LISTED_FOR
    {
        return list.clone();
    }
    let list = listed_in(id, &crate::files::home().to_string_lossy(), cwd);
    let mut cache = LISTED.lock().unwrap_or_else(|e| e.into_inner());
    let cache = cache.get_or_insert_with(HashMap::new);
    if cache.len() > 64 {
        cache.clear();
    }
    cache.insert(key, (std::time::Instant::now(), list.clone()));
    list
}

/// `listed` with the home folder given, read now.
pub fn listed_in(id: &str, home: &str, cwd: &str) -> Vec<Value> {
    let own = crate::agent::get(id).map(|a| a.id).unwrap_or_else(|| id.to_string());
    let mut by_name: std::collections::BTreeMap<String, Value> = std::collections::BTreeMap::new();
    let mut built_in: Vec<String> = Vec::new();
    if let Some((_, json)) = BUILT_IN.iter().find(|(a, _)| *a == own) {
        for c in serde_json::from_str::<Vec<Value>>(json).unwrap_or_default() {
            if let Some(name) = c["name"].as_str() {
                built_in.push(name.to_string());
                by_name.insert(name.to_string(), c.clone());
            }
        }
    }
    built_in.sort();
    let mut add = |name: String, description: String| {
        if !name.is_empty() {
            by_name.insert(name.clone(), serde_json::json!({"name": name, "description": description}));
        }
    };
    for pattern in crate::agent::command_files(id).into_iter().filter(|p| !p.contains(PLUGIN_FILES)) {
        let pattern = pattern.replace("{home}", home).replace("{cwd}", cwd);
        for path in matching(&pattern) {
            if let Some((name, description)) = described(&path, &pattern) {
                add(name, description);
            }
        }
    }
    if own == "claude" {
        for (plugin, root) in enabled_plugins(home, cwd) {
            for files in PLUGIN_COMMANDS {
                let pattern = Path::new(&root).join(files).to_string_lossy().into_owned();
                for path in matching(&pattern) {
                    if let Some((name, description)) = described(&path, &pattern) {
                        add(format!("{plugin}:{name}"), description);
                    }
                }
            }
        }
    }
    let mut out: Vec<Value> = built_in.iter().filter_map(|n| by_name.remove(n)).collect();
    out.extend(by_name.into_values());
    out
}

/// The plugins Claude Code installed for `cwd` and has on, each `(name, install folder)`: a user's install anywhere, a
/// project's only in or under its folder; one its settings turn off is left out, one they do not name is on.
fn enabled_plugins(home: &str, cwd: &str) -> Vec<(String, String)> {
    let read = |path: String| std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null);
    let mut on: HashMap<String, bool> = HashMap::new();
    for file in PLUGIN_SETTINGS {
        let settings = read(file.replace("{home}", home).replace("{cwd}", cwd));
        for (key, value) in settings["enabledPlugins"].as_object().into_iter().flatten() {
            if let Some(v) = value.as_bool() {
                on.insert(key.clone(), v);
            }
        }
    }
    let installed = read(Path::new(home).join(INSTALLED_PLUGINS).to_string_lossy().into_owned());
    let mut out = Vec::new();
    for (key, installs) in installed["plugins"].as_object().into_iter().flatten() {
        if on.get(key) == Some(&false) {
            continue;
        }
        let fallback = key.split('@').next().unwrap_or(key).to_string();
        let here = installs.as_array().into_iter().flatten().find(|i| match i["projectPath"].as_str() {
            Some(project) if i["scope"].as_str() != Some("user") => Path::new(cwd).starts_with(project),
            _ => true,
        });
        if let Some(root) = here.and_then(|i| i["installPath"].as_str()) {
            // The manifest's name over the marketplace entry's, as Claude Code names a plugin's commands.
            let manifest = read(Path::new(root).join(PLUGIN_MANIFEST).to_string_lossy().into_owned());
            let name = manifest["name"].as_str().filter(|n| !n.is_empty()).map(str::to_string).unwrap_or(fallback);
            out.push((name, root.to_string()));
        }
    }
    out
}

/// The files a pattern names: `*` one name, `**` any folders, in a fixed prefix.
fn matching(pattern: &str) -> Vec<PathBuf> {
    let parts: Vec<String> = Path::new(pattern).components().map(|p| p.as_os_str().to_string_lossy().into_owned()).collect();
    let mut found = vec![PathBuf::new()];
    for (i, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        let last = i + 1 == parts.len();
        let mut next = Vec::new();
        for dir in &found {
            match part.as_str() {
                "**" => next.extend(folders_under(dir, 4)),
                p if p.contains('*') => {
                    let (prefix, suffix) = p.split_once('*').unwrap_or((p, ""));
                    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        let is_dir = entry.path().is_dir();
                        if name.starts_with(prefix) && name.ends_with(suffix) && (last != is_dir) {
                            next.push(entry.path());
                        }
                    }
                }
                p => {
                    let path = dir.join(p);
                    if path.exists() {
                        next.push(path);
                    }
                }
            }
        }
        found = next;
        if found.is_empty() {
            break;
        }
    }
    found.into_iter().filter(|p| p.is_file()).collect()
}

/// A folder and every folder under it, a few levels down.
fn folders_under(dir: &Path, depth: usize) -> Vec<PathBuf> {
    let mut out = vec![dir.to_path_buf()];
    if depth == 0 {
        return out;
    }
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() && !entry.file_name().to_string_lossy().starts_with('.') {
            out.extend(folders_under(&path, depth - 1));
        }
    }
    out
}

/// A command's name and description from its file, kept until the file changes: the name is the file's stem (a
/// skill's folder), namespaced with the folder between the pattern's `**` and the file as Claude Code does
/// (`frontend:deploy`, `tools:ship`); the description is the front matter's, else the first line of words.
fn described(path: &Path, pattern: &str) -> Option<(String, String)> {
    type Seen = HashMap<PathBuf, (Option<SystemTime>, Option<(String, String)>)>;
    static SEEN: Mutex<Option<Seen>> = Mutex::new(None);
    let stamp = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    let mut seen = SEEN.lock().unwrap_or_else(|e| e.into_inner());
    let seen = seen.get_or_insert_with(HashMap::new);
    if let Some((at, found)) = seen.get(path)
        && *at == stamp
    {
        return found.clone();
    }
    let found = std::fs::read_to_string(path).ok().map(|text| (name_of(path, pattern), description_in(&text)));
    if seen.len() > 2000 {
        seen.clear();
    }
    seen.insert(path.to_path_buf(), (stamp, found.clone()));
    found
}

fn name_of(path: &Path, pattern: &str) -> String {
    let skill = path.file_name().is_some_and(|n| n == "SKILL.md");
    let stem = if skill {
        path.parent().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    } else {
        path.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    };
    if !pattern.contains("**") {
        return stem;
    }
    // The folders between the pattern's fixed head and the file name it: `commands/frontend/deploy.md` is `frontend:deploy`.
    let text = path.to_string_lossy().into_owned();
    #[cfg(windows)]
    let text = text.replace('\\', "/");
    #[cfg(windows)]
    let pattern = pattern.replace('\\', "/");
    let head = pattern.split("**").next().unwrap_or("").trim_end_matches('/');
    let rest = text.strip_prefix(head).map(|r| r.trim_start_matches('/').to_string()).unwrap_or_default();
    let dirs: Vec<&str> = rest.split('/').collect();
    let keep = dirs.len().saturating_sub(if skill { 2 } else { 1 });
    let between: Vec<&str> = dirs[..keep].iter().copied().filter(|d| !d.is_empty() && *d != "commands" && *d != "skills" && !d.contains('.')).collect();
    match between.last() {
        Some(ns) => format!("{ns}:{stem}"),
        None => stem,
    }
}

/// The `description:` of a YAML or TOML front matter, else the first line that is words.
fn description_in(text: &str) -> String {
    let fenced = matches!(text.lines().next().map(str::trim), Some("---") | Some("+++"));
    if fenced {
        for l in text.lines().skip(1) {
            let t = l.trim();
            if t == "---" || t == "+++" {
                break;
            }
            if let Some(d) = t.strip_prefix("description") {
                let d = d.trim_start_matches([':', '=', ' ']).trim().trim_matches(['"', '\'']);
                return d.chars().take(200).collect();
            }
        }
    }
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#') && !l.starts_with("---") && !l.starts_with("+++"))
        .map(|l| l.chars().take(200).collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_listing_has_the_built_in_commands_then_the_person_s_and_the_installed_plugins_skills_by_name() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let h = home.path();
        let write = |path: std::path::PathBuf, text: &str| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write(h.join(".claude/skills/crew/SKILL.md"), "---\ndescription: Split a task across helpers\n---\n");
        write(h.join(".claude/commands/copy.md"), "My own copy\n");
        write(cwd.path().join(".claude/commands/deploy.md"), "Deploy it\n");
        // Installed and on, in a folder named by its commit; installed and turned off; in a marketplace only.
        let tools = h.join(".claude/plugins/cache/market/tools/3aff66a9d9c7");
        write(tools.join("skills/ship/SKILL.md"), "---\ndescription: Ship\n---\n");
        write(tools.join("commands/tidy.md"), "Tidy up\n");
        let renamed = h.join(".claude/plugins/cache/market/entry/1.0.0");
        write(renamed.join(".claude-plugin/plugin.json"), r#"{"name": "kit"}"#);
        write(renamed.join("skills/make/SKILL.md"), "---\ndescription: Make\n---\n");
        let off = h.join(".claude/plugins/cache/market/mem/1.0.0");
        write(off.join("skills/recall/SKILL.md"), "---\ndescription: Off\n---\n");
        write(h.join(".claude/plugins/marketplaces/market/plugins/other/skills/nope/SKILL.md"), "---\ndescription: Not installed\n---\n");
        let elsewhere = h.join(".claude/plugins/cache/market/proj/1.0.0");
        write(elsewhere.join("skills/theirs/SKILL.md"), "---\ndescription: Another project's\n---\n");
        let installs = json!({"version": 2, "plugins": {
            "tools@market": [{"scope": "user", "installPath": tools}],
            "mem@market": [{"scope": "user", "installPath": off}],
            "entry@market": [{"scope": "user", "installPath": renamed}],
            "proj@market": [{"scope": "project", "projectPath": "/elsewhere", "installPath": elsewhere}],
        }});
        write(h.join(".claude/plugins/installed_plugins.json"), &installs.to_string());
        write(h.join(".claude/settings.json"), &json!({"enabledPlugins": {"mem@market": false, "tools@market": true}}).to_string());
        let list = listed_in("claude", &h.to_string_lossy(), &cwd.path().to_string_lossy());
        let names: Vec<&str> = list.iter().filter_map(|c| c["name"].as_str()).collect();
        let first_own = names.iter().position(|n| *n == "crew").unwrap();
        assert!(names[..first_own].contains(&"clear") && names[..first_own].contains(&"copy"), "the built-in ones first");
        let (built, added) = names.split_at(names.iter().position(|n| *n == "workflows").unwrap() + 1);
        for part in [built, added] {
            let mut sorted = part.to_vec();
            sorted.sort_unstable();
            assert_eq!(part, &sorted[..], "each part by name");
        }
        for want in ["clear", "compact", "crew", "deploy", "tools:ship", "tools:tidy", "kit:make"] {
            assert!(names.contains(&want), "{want} in {names:?}");
        }
        assert!(!names.iter().any(|n| n.ends_with("nope")), "a marketplace's plugin that is not installed is not offered");
        assert!(!names.iter().any(|n| n.ends_with("recall")), "a plugin the settings turn off is not offered");
        assert!(!names.iter().any(|n| n.ends_with("theirs")), "another project's plugin is not offered here");
        let copy = list.iter().find(|c| c["name"] == "copy").unwrap();
        assert_eq!(copy["description"], "My own copy", "the person's own command over the built-in one");
        let clear = list.iter().find(|c| c["name"] == "clear").unwrap();
        assert_eq!(clear["aliases"], json!(["reset", "new"]));
        assert!(listed_in("nobody", &h.to_string_lossy(), "").is_empty(), "an agent cockpit does not know has none");
    }

    #[test]
    fn descriptions_come_from_the_files_the_agent_reads() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let at = |root: &Path, rel: &str, text: &str| {
            let p = root.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        };
        at(home.path(), ".claude/commands/review.md", "---\ndescription: Review the branch\n---\nDo it.");
        at(home.path(), ".claude/commands/frontend/deploy.md", "Deploy the front.\n\nMore.");
        at(cwd.path(), ".claude/skills/quotas/SKILL.md", "---\nname: quotas\ndescription: \"Daily quotas per account\"\n---");
        at(home.path(), ".claude/plugins/cache/acme/tools/1.0/skills/ship/SKILL.md", "---\ndescription: Ship it\n---");
        let mut commands = vec![
            json!({"name": "review", "description": ""}),
            json!({"name": "frontend:deploy", "description": ""}),
            json!({"name": "quotas", "description": ""}),
            json!({"name": "tools:ship", "description": ""}),
            json!({"name": "help", "description": ""}),
            json!({"name": "compact", "description": "Keep it"}),
        ];
        describe_in("claude", home.path().to_str().unwrap(), cwd.path().to_str().unwrap(), &mut commands);
        let got: Vec<&str> = commands.iter().map(|c| c["description"].as_str().unwrap()).collect();
        assert_eq!(got, ["Review the branch", "Deploy the front.", "Daily quotas per account", "Ship it", "", "Keep it"]);
        let mut none = [json!({"name": "x", "description": ""})];
        describe_in("pig", home.path().to_str().unwrap(), "", &mut none);
        assert_eq!(none[0]["description"], "", "an agent with no files");
    }
}
