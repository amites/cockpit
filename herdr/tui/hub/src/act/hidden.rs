//! Ignoring a PR, a to-do item or a group's task, and bringing one back: the inbox's and the to-do's `set_ignored`, one
//! action over the config folder's ignored.json (`cockpit_core::ignored`).

use cockpit_core::{files, ignored};
use serde_json::{Value, json};

use super::{Ctx, arg};
use crate::value::{Res, truthy};

/// What the note says once something is ignored, and once it is back.
pub const IGNORED_NOTE: &str = "ignored: listed under Archived until restored";
pub const RESTORED_NOTE: &str = "back in the list";
/// What the refusal says when ignored.json is there but is no list of entries (or no JSON at all).
const NOT_A_LIST: &str = "is not a list of ignored entries: fix or remove it";

/// `set_ignored [entry | key, on]`: ignores what the entry names (a PR's URL, `todo:<text>`, `task:<group>:<key>`), or
/// brings it back. The entry is kept as given, stamped with when; a file that is no list is never overwritten.
pub fn set_ignored(ctx: &mut Ctx, args: &[Value]) -> Res {
    let given = arg(args, 0)?;
    let on = truthy(arg(args, 1)?);
    let mut entry = ignored::entry_of(given).ok_or_else(|| format!("nothing to ignore: {given}"))?;
    let path = ignored::path();
    let kept = match files::load(&path) {
        // Missing is empty; there but unreadable as JSON is the person's to fix, never replaced.
        None if path.exists() => return Err(format!("{} {NOT_A_LIST}", path.display())),
        None => Vec::new(),
        Some(kept) => ignored::parse(&kept).ok_or_else(|| format!("{} {NOT_A_LIST}", path.display()))?,
    };
    entry["at"] = json!(crate::feed::now_ms());
    files::write(&path, &json!(ignored::set(kept, entry, on))).map_err(|e| e.to_string())?;
    ctx.note(if on { IGNORED_NOTE } else { RESTORED_NOTE });
    Ok(())
}
