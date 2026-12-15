//! The config's project groups as every reader lists them: the hub's feed, the inbox's tabs and the to-do's. A group
//! counts with an id of letters, digits, `-` and `_`, not turned off, and a `code` or `todo` section that is not turned
//! off; a repeated id keeps its first group.

use std::collections::HashSet;

use serde_json::Value;

use crate::files;

/// What a group's id becomes as a source of rows, a tab or a header chip: `group:<id>`.
pub const SOURCE_PREFIX: &str = "group:";

/// One listed group: its id, its name (its id when it has none), its enabled sections as the config writes them, and
/// the whole entry for what else a reader wants of it (its folder, its pace).
#[derive(Clone, Debug, PartialEq)]
pub struct Listed {
    pub id: String,
    pub name: String,
    pub code: Option<Value>,
    pub todo: Option<Value>,
    pub entry: Value,
}

/// A group id: letters, digits, `-` and `_`, as it names the group in spaces, documents, tabs and environment values.
pub fn is_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The source a group's rows carry: `group:<id>`.
pub fn source(id: &str) -> String {
    format!("{SOURCE_PREFIX}{id}")
}

/// The group id of a `group:<id>` source or tab, when it is one.
pub fn id_of(source: &str) -> Option<&str> {
    source.strip_prefix(SOURCE_PREFIX).filter(|id| is_id(id))
}

/// The config's groups with a source, in its order.
pub fn listed(config: &Value) -> Vec<Listed> {
    let mut seen = HashSet::new();
    config["groups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|g| g["enabled"] != false)
        .filter_map(|g| {
            let id = g["id"].as_str().map(str::trim).filter(|id| is_id(id))?.to_string();
            let section = |key: &str| Some(&g[key]).filter(|s| s.is_object() && s["enabled"] != false).cloned();
            let (code, todo) = (section("code"), section("todo"));
            (code.is_some() || todo.is_some()).then(|| Listed { name: g["name"].as_str().unwrap_or(&id).to_string(), id, code, todo, entry: g.clone() })
        })
        .filter(|g| seen.insert(g.id.clone()))
        .collect()
}

/// The groups of the config file in the config folder, the one the hub's groups feed reads.
pub fn load() -> Vec<Listed> {
    listed(&files::load(&files::config_dir().join("config.json")).unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn groups_with_a_source_are_listed_once_in_order() {
        let config = json!({"groups": [
            {"id": "acme", "name": "Acme", "code": {"command": ["x"]}},
            {"id": "beta", "todo": {"command": ["y"]}},
            {"id": "acme", "code": {"command": ["dup"]}},
            {"id": "bad id", "code": {"command": ["x"]}},
            {"id": "off", "enabled": false, "code": {"command": ["x"]}},
            {"id": "empty"},
            {"id": "half", "code": {"enabled": false}, "todo": {"command": ["z"]}}
        ]});
        let groups = listed(&config);
        let seen: Vec<(&str, &str, bool, bool)> = groups.iter().map(|g| (g.id.as_str(), g.name.as_str(), g.code.is_some(), g.todo.is_some())).collect();
        assert_eq!(seen, [("acme", "Acme", true, false), ("beta", "beta", false, true), ("half", "half", false, true)]);
        assert_eq!(groups[0].entry["name"], "Acme");
        assert!(listed(&json!({})).is_empty());
    }

    #[test]
    fn a_groups_source_names_it() {
        assert_eq!(source("acme"), "group:acme");
        assert_eq!(id_of("group:acme"), Some("acme"));
        assert_eq!(id_of("group:../x"), None);
        assert_eq!(id_of("github"), None);
        assert!(is_id("web-team_2") && !is_id("") && !is_id("a b"));
    }
}
