//! The PRs archived from the inbox: their URLs in the config folder's archived.json, read the same way by the inbox,
//! the hub's actions, its counts and its notifications.

use std::path::PathBuf;

use serde_json::Value;

use crate::files;

/// The file's name in the config folder.
pub const FILE: &str = "archived.json";

/// Where the archived PRs' URLs are kept.
pub fn path() -> PathBuf {
    files::config_dir().join(FILE)
}

/// The URLs a value holds: a list of strings or of `{url}`, trimmed, empty ones left out; None when it is not a list.
pub fn parse(value: &Value) -> Option<Vec<String>> {
    let items = value.as_array()?;
    let url = |item: &Value| item.as_str().or_else(|| item["url"].as_str()).map(str::trim).filter(|u| !u.is_empty()).map(str::to_string);
    Some(items.iter().filter_map(url).collect())
}

/// The archived PRs' URLs; none when the file is missing or is not a list.
pub fn load() -> Vec<String> {
    files::load(&path()).and_then(|v| parse(&v)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn urls_are_read_as_strings_or_objects_and_anything_else_is_no_list() {
        let value = json!(["https://github.com/acme/api/pull/1", {"url": " https://gitlab.com/acme/web/-/merge_requests/2 "}, "", {"title": "x"}, 3]);
        assert_eq!(parse(&value).unwrap(), ["https://github.com/acme/api/pull/1", "https://gitlab.com/acme/web/-/merge_requests/2"]);
        assert_eq!(parse(&json!({"url": "https://github.com/acme/api/pull/1"})), None);
        assert_eq!(parse(&json!([])), Some(vec![]));
    }
}
