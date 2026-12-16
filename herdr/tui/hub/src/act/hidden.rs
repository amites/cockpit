//! Ignoring a PR, a to-do item or a group's task, and bringing one back: the inbox's and the to-do's `set_ignored`, one
//! action over the config folder's ignored.json (`cockpit_core::ignored`). Snoozing a PR until it moves, and waking it:
//! the inbox's `set_snoozed`, over snoozed.json (`cockpit_core::snoozed`).

use std::path::Path;

use cockpit_core::{files, ignored, snoozed};
use serde_json::{Value, json};

use super::{Ctx, arg};
use crate::value::{Res, truthy};

/// What the note says once something is ignored, and once it is back.
pub const IGNORED_NOTE: &str = "ignored: listed under Archived until restored";
pub const RESTORED_NOTE: &str = "back in the list";
/// What the note says once a PR is snoozed, and once it is awake again.
pub const SNOOZED_NOTE: &str = "snoozed: back in the list once it changes";
pub const WOKEN_NOTE: &str = "awake: back in the list";
/// What the refusal says when ignored.json is there but is no list of entries (or no JSON at all).
const NOT_A_LIST: &str = "is not a list of ignored entries: fix or remove it";
/// What the refusal says when a PR to snooze comes with nothing to tell when it changes.
const NOTHING_KNOWN: &str = "nothing known of this PR to wake it by";
/// What the refusal says when snoozed.json is there but is no list of entries (or no JSON at all).
const NOT_SNOOZED: &str = "is not a list of snoozed entries: fix or remove it";

/// `set_ignored [entry | key, on]`: ignores what the entry names (a PR's URL, `todo:<text>`, `task:<group>:<key>`), or
/// brings it back. The entry is kept as given, stamped with when; a file that is no list is never overwritten.
pub fn set_ignored(ctx: &mut Ctx, args: &[Value]) -> Res {
    let given = arg(args, 0)?;
    let on = truthy(arg(args, 1)?);
    let mut entry = ignored::entry_of(given).ok_or_else(|| format!("nothing to ignore: {given}"))?;
    let path = ignored::path();
    let kept = kept_list(&path, ignored::parse, NOT_A_LIST)?;
    entry["at"] = json!(crate::feed::now_ms());
    files::write(&path, &json!(ignored::set(kept, entry, on))).map_err(|e| e.to_string())?;
    ctx.note(if on { IGNORED_NOTE } else { RESTORED_NOTE });
    Ok(())
}

/// `set_snoozed [entry | PR | url, on]`: snoozes a PR until it moves (the entry keeps the fingerprint it was snoozed
/// with; a PR handed whole is fingerprinted now), or wakes it. A file that is no list is never overwritten.
pub fn set_snoozed(ctx: &mut Ctx, args: &[Value]) -> Res {
    let given = arg(args, 0)?;
    let on = truthy(arg(args, 1)?);
    let mut entry = snoozed::entry_of(given).ok_or_else(|| format!("nothing to snooze: {given}"))?;
    // Nothing known of the PR (a link the inbox does not list) gives nothing to tell when it changes.
    let known = entry[snoozed::FINGERPRINT].as_object().is_some_and(|f| f.values().any(|v| !v.is_null()));
    if on && !known {
        return Err(format!("{NOTHING_KNOWN}: {given}"));
    }
    let path = snoozed::path();
    entry["at"] = json!(crate::feed::now_ms());
    files::locked(&path, || -> Res {
        let kept = kept_list(&path, snoozed::parse, NOT_SNOOZED)?;
        files::write(&path, &json!(ignored::set(kept, entry, on))).map_err(|e| e.to_string())
    })?;
    ctx.note(if on { SNOOZED_NOTE } else { WOKEN_NOTE });
    Ok(())
}

/// The entries a store keeps: none when the file is missing; refused when it is there but no list of entries.
fn kept_list(path: &Path, parse: fn(&Value) -> Option<Vec<Value>>, not_a_list: &str) -> Res<Vec<Value>> {
    match files::load(path) {
        // Missing is empty; there but unreadable as JSON is the person's to fix, never replaced.
        None if path.exists() => Err(format!("{} {not_a_list}", path.display())),
        None => Ok(Vec::new()),
        Some(kept) => parse(&kept).ok_or_else(|| format!("{} {not_a_list}", path.display())),
    }
}
