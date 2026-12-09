//! The pictures a person sent an agent, as its transcript holds them (base64 inside the message): each written once to
//! ~/.cache/cockpit/images/, named by a hash of its data, and laid into the message's words as its path on a line of
//! its own, where an `[Image #N]` placeholder stood. A chat draws such a line as the picture itself.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use regex::Regex;
use sha2::{Digest, Sha256};

use crate::{files, platform};

/// The largest picture kept, as the chat's paste box caps one.
pub const MAX_BYTES: usize = 20 * 1024 * 1024;
/// The folder under cockpit's cache that holds them.
const FOLDER: &str = "images";
/// A picture no transcript read for this long goes.
const KEPT_FOR: Duration = Duration::from_secs(7 * 24 * 3600);
/// How often the folder is swept at most.
const SWEEP_EVERY: Duration = Duration::from_secs(3600);
/// Hex digits of the data's hash in a file's name.
const NAME_LEN: usize = 32;
/// How often a picture in use is marked as read at most.
const TOUCH_EVERY: Duration = Duration::from_secs(3600);
/// What a picture being written is called until it is whole, and how long one left behind stays.
const TMP: &str = ".tmp";
const TMP_FOR: Duration = Duration::from_secs(3600);
/// The extensions of the files written.
const DRAWN: [&str; 4] = ["png", "jpg", "gif", "webp"];
/// The most pictures remembered as stored, by a quick hash of their data.
const STORED_CAP: usize = 256;

/// The pictures this process stored, by a quick hash of their folder, type and data.
static STORED: LazyLock<Mutex<HashMap<u64, PathBuf>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
thread_local! {
    /// How many pictures this thread hashed whole.
    static HASHED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// What Claude Code and Codex put in a message's words where a picture rides with it.
static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[Image #(\d+)\]").expect("placeholder pattern"));

/// One picture of a message: the number its placeholder carries when the transcript says, and its file once written.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Sent {
    pub id: Option<u32>,
    pub path: Option<PathBuf>,
}

pub fn dir() -> PathBuf {
    files::cache().join(FOLDER)
}

/// The file extension for an image's media type; None for a type the chat cannot draw.
pub fn extension(media_type: &str) -> Option<&'static str> {
    match media_type.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

/// The media type and base64 data of a `data:image/png;base64,…` URL.
pub fn data_url(url: &str) -> Option<(&str, &str)> {
    let (head, data) = url.strip_prefix("data:")?.split_once(',')?;
    let media_type = head.strip_suffix(";base64")?;
    Some((media_type, data))
}

/// Standard base64, its padding optional; None for anything else.
pub fn decode(data: &str) -> Option<Vec<u8>> {
    let data = data.trim_end_matches('=').as_bytes();
    if data.len() % 4 == 1 {
        return None;
    }
    let value = |c: u8| -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32)
    };
    let mut out = Vec::with_capacity(data.len() / 4 * 3 + 2);
    for group in data.chunks(4) {
        let mut n = 0u32;
        for (i, c) in group.iter().enumerate() {
            n |= value(*c)? << (18 - 6 * i);
        }
        let bytes = n.to_be_bytes();
        out.extend_from_slice(&bytes[1..group.len()]);
    }
    Some(out)
}

/// Writes a base64 picture into `dir` once, owner-only, and gives its path; one already there is only kept fresh, so
/// the sweep leaves it. None for an unknown type, data that is not base64, or a picture over `MAX_BYTES`.
pub fn store(dir: &Path, media_type: &str, data: &str) -> Option<PathBuf> {
    let ext = extension(media_type)?;
    let data = data.trim();
    if data.is_empty() || data.len() / 4 * 3 > MAX_BYTES + 3 {
        return None;
    }
    sweep_now_and_then(dir);
    // A transcript read again whole (each change of a Codex rollout) finds its pictures here, unhashed and undecoded.
    let quick = {
        let mut h = DefaultHasher::new();
        (dir, ext, data).hash(&mut h);
        h.finish()
    };
    let known = STORED.lock().unwrap_or_else(|e| e.into_inner()).get(&quick).cloned();
    if let Some(path) = known.filter(|p| keep(p)) {
        return Some(path);
    }
    #[cfg(test)]
    HASHED.with(|n| n.set(n.get() + 1));
    let hash: String = Sha256::digest(data.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let path = dir.join(format!("{}.{ext}", &hash[..NAME_LEN]));
    if !keep(&path) {
        write(dir, &path, &hash, data)?;
    }
    let mut stored = STORED.lock().unwrap_or_else(|e| e.into_inner());
    if stored.len() >= STORED_CAP {
        stored.clear();
    }
    stored.insert(quick, path.clone());
    Some(path)
}

/// Decodes the picture and writes it at `path` through a temporary file, so a reader never sees half of it.
fn write(dir: &Path, path: &Path, hash: &str, data: &str) -> Option<()> {
    let bytes = decode(data).filter(|b| !b.is_empty() && b.len() <= MAX_BYTES)?;
    std::fs::create_dir_all(dir).ok()?;
    let _ = platform::set_mode(dir, 0o700);
    static WRITES: AtomicU64 = AtomicU64::new(0);
    let n = WRITES.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{}-{}-{n}{TMP}", &hash[..NAME_LEN], std::process::id()));
    let written = platform::private_file(OpenOptions::new().write(true).create(true).truncate(true)).open(&tmp).and_then(|mut f| f.write_all(&bytes));
    if written.and_then(|()| std::fs::rename(&tmp, path)).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return None;
    }
    Some(())
}

/// Whether the file is there; one not marked as read for `TOUCH_EVERY` is marked now, so the sweep keeps it.
fn keep(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    let stale = meta.modified().ok().and_then(|t| t.elapsed().ok()).is_none_or(|age| age > TOUCH_EVERY);
    if stale {
        let _ = OpenOptions::new().write(true).open(path).and_then(|f| f.set_modified(SystemTime::now()));
    }
    meta.is_file()
}

/// Keeps the pictures a chat shows from the sweep: each line of `text` that is a picture's path in `dir`.
pub fn seen_in(dir: &Path, text: &str) {
    for line in text.lines() {
        let path = Path::new(line);
        if path.parent() == Some(dir) && path.extension().and_then(|e| e.to_str()).is_some_and(|e| DRAWN.contains(&e)) {
            keep(path);
        }
    }
}

/// Sweeps the folder at most once in `SWEEP_EVERY` per process.
fn sweep_now_and_then(dir: &Path) {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let last = LAST.load(Ordering::Relaxed);
    if now.saturating_sub(last) < SWEEP_EVERY.as_secs() || LAST.compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed).is_err() {
        return;
    }
    sweep(dir, SystemTime::now());
}

/// Removes the pictures not written or read in the `KEPT_FOR` before `now`, and temporary files left for `TMP_FOR`;
/// anything else in the folder stays.
pub fn sweep(dir: &Path, now: SystemTime) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let kept_for = if name.ends_with(TMP) {
            TMP_FOR
        } else if path.extension().and_then(|e| e.to_str()).is_some_and(|e| DRAWN.contains(&e)) {
            KEPT_FOR
        } else {
            continue;
        };
        let old = entry
            .metadata()
            .ok()
            .filter(|m| m.is_file())
            .and_then(|m| m.modified().ok())
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > kept_for);
        if old {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// The picture a text block names as the one that follows it, as Codex writes it: `<image name=[Image #2]>`.
pub fn named(text: &str) -> Option<u32> {
    let rest = text.trim().strip_prefix("<image name=")?;
    PLACEHOLDER.captures(rest).filter(|c| c.get(0).is_some_and(|m| m.start() == 0)).and_then(|c| c[1].parse().ok())
}

/// Which picture each placeholder of the message stands for, in their order. Numbered pictures go to the placeholders
/// with their numbers. Unnumbered ones go in order when there are as many placeholders as pictures; else to the one run
/// of consecutive numbers, each typed once, as long as the pictures (Claude Code numbers a message's pastes so), and to
/// none when no single run fits, so a placeholder the person typed never takes a picture.
fn pairs(numbers: &[Option<u32>], images: &[Sent]) -> Vec<Option<usize>> {
    if images.iter().all(|i| i.id.is_some()) {
        let mut used = vec![false; images.len()];
        return numbers
            .iter()
            .map(|n| {
                let at = images.iter().position(|i| n.is_some() && i.id == *n).filter(|a| !used[*a])?;
                used[at] = true;
                Some(at)
            })
            .collect();
    }
    let k = images.len();
    if numbers.len() == k {
        return (0..k).map(Some).collect();
    }
    let once = |n: u32| numbers.iter().filter(|m| **m == Some(n)).count() == 1;
    let mut starts: Vec<u32> = numbers.iter().flatten().copied().filter(|n| (0..k as u32).all(|i| n.checked_add(i).is_some_and(once))).collect();
    starts.sort_unstable();
    starts.dedup();
    match starts[..] {
        [first] => numbers.iter().map(|n| n.and_then(|n| n.checked_sub(first)).map(|i| i as usize).filter(|i| *i < k)).collect(),
        _ => vec![None; numbers.len()],
    }
}

/// The person's text blocks of one message with its pictures laid in: each `[Image #N]` paired with a picture (see
/// `pairs`) becomes its path on a line of its own. A placeholder whose picture was not written stays as it is; a
/// picture no placeholder names goes on a line at the start of the first block, or makes a block of its own when the
/// message has no words.
pub fn lay(texts: Vec<String>, images: &[Sent]) -> Vec<String> {
    if images.is_empty() {
        return texts;
    }
    let numbers: Vec<Option<u32>> = texts.iter().flat_map(|t| PLACEHOLDER.captures_iter(t).map(|c| c[1].parse().ok())).collect();
    let mut paired = pairs(&numbers, images).into_iter();
    let mut used = vec![false; images.len()];
    let mut out: Vec<String> = texts
        .iter()
        .map(|text| {
            let mut laid = String::with_capacity(text.len());
            let mut rest = text.as_str();
            while let Some(whole) = PLACEHOLDER.find(rest) {
                let path = paired.next().flatten().and_then(|a| images[a].path.as_ref().map(|p| (a, p)));
                let Some((a, path)) = path else {
                    laid.push_str(&rest[..whole.end()]);
                    rest = &rest[whole.end()..];
                    continue;
                };
                used[a] = true;
                laid.push_str(rest[..whole.start()].trim_end_matches([' ', '\t']));
                if !laid.is_empty() && !laid.ends_with('\n') {
                    laid.push('\n');
                }
                laid.push_str(&path.to_string_lossy());
                laid.push('\n');
                rest = rest[whole.end()..].trim_start_matches([' ', '\t']);
                rest = rest.strip_prefix('\n').unwrap_or(rest);
            }
            laid.push_str(rest);
            laid.trim_end().to_string()
        })
        .collect();
    let unnamed: Vec<String> =
        images.iter().zip(&used).filter(|(_, used)| !**used).filter_map(|(i, _)| i.path.as_ref()).map(|p| p.to_string_lossy().into_owned()).collect();
    if !unnamed.is_empty() {
        let lead = unnamed.join("\n");
        match out.first_mut() {
            Some(first) if !first.is_empty() => *first = format!("{lead}\n{first}"),
            Some(first) => *first = lead,
            None => out.push(lead),
        }
    }
    out
}

/// A one-pixel PNG, as base64.
#[cfg(test)]
pub(crate) const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

#[cfg(test)]
mod tests {
    use super::*;

    fn sent(id: Option<u32>, path: &str) -> Sent {
        Sent { id, path: Some(PathBuf::from(path)) }
    }

    #[test]
    fn decode_reads_standard_base64_with_or_without_padding() {
        assert_eq!(decode("aGVsbG8="), Some(b"hello".to_vec()));
        assert_eq!(decode("aGVsbG8"), Some(b"hello".to_vec()));
        assert_eq!(decode("aGk="), Some(b"hi".to_vec()));
        assert_eq!(decode("aGVsbG8*"), None, "a character outside the alphabet");
        assert_eq!(decode("a"), None, "a length no data has");
        assert_eq!(decode(PIXEL).map(|b| b[1..4].to_vec()), Some(b"PNG".to_vec()));
    }

    #[test]
    fn extension_knows_the_types_a_chat_draws() {
        assert_eq!(
            ["image/png", "image/jpeg", "image/gif", "image/webp", "IMAGE/PNG"].map(extension),
            [Some("png"), Some("jpg"), Some("gif"), Some("webp"), Some("png")]
        );
        assert_eq!(extension("image/svg+xml"), None);
        assert_eq!(data_url("data:image/jpeg;base64,/9j/"), Some(("image/jpeg", "/9j/")));
        assert_eq!(data_url("https://acme.example/a.png"), None);
        assert_eq!(data_url("data:image/png,raw"), None, "only base64 data");
    }

    #[test]
    fn store_writes_a_picture_once_owner_only() {
        let dir = tempfile::tempdir().unwrap();
        let path = store(dir.path(), "image/png", PIXEL).unwrap();
        assert_eq!(path.extension().unwrap(), "png");
        assert_eq!(std::fs::read(&path).unwrap(), decode(PIXEL).unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::write(&path, b"kept").unwrap();
        assert_eq!(store(dir.path(), "image/png", PIXEL), Some(path.clone()), "the same data names the same file");
        assert_eq!(std::fs::read(&path).unwrap(), b"kept", "a file already there is not written again");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "no temporary file is left");
    }

    #[test]
    fn store_skips_unknown_types_bad_data_and_oversized_pictures() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(store(dir.path(), "image/tiff", PIXEL), None);
        assert_eq!(store(dir.path(), "image/png", "not base64!"), None);
        assert_eq!(store(dir.path(), "image/png", ""), None);
        assert_eq!(store(dir.path(), "image/png", &"A".repeat(MAX_BYTES / 3 * 4 + 8)), None);
        assert_eq!(std::fs::read_dir(dir.path()).map(|d| d.count()).unwrap_or(0), 0);
    }

    #[test]
    fn sweep_removes_pictures_unread_for_a_week() {
        let dir = tempfile::tempdir().unwrap();
        let path = store(dir.path(), "image/png", PIXEL).unwrap();
        sweep(dir.path(), SystemTime::now() + Duration::from_secs(3600));
        assert!(path.is_file(), "a recent picture stays");
        sweep(dir.path(), SystemTime::now() + KEPT_FOR + Duration::from_secs(60));
        assert!(!path.exists());
    }

    #[test]
    fn lay_puts_each_picture_on_its_own_line_where_its_placeholder_was() {
        let one = vec![sent(Some(2), "/c/a.png")];
        assert_eq!(lay(vec!["[Image #2]this plugin?".into()], &one), ["/c/a.png\nthis plugin?"]);
        assert_eq!(lay(vec!["see [Image #2] here".into()], &one), ["see\n/c/a.png\nhere"]);
        let two = vec![sent(None, "/c/a.png"), sent(None, "/c/b.jpg")];
        assert_eq!(lay(vec!["[Image #1] and [Image #2]".into()], &two), ["/c/a.png\nand\n/c/b.jpg"]);
        let numbered = vec![sent(Some(1), "/c/a.png"), sent(Some(2), "/c/b.jpg")];
        assert_eq!(lay(vec!["[Image #2]\nthen [Image #1]".into()], &numbered), ["/c/b.jpg\nthen\n/c/a.png"]);
    }

    #[test]
    fn lay_lists_unnamed_pictures_first_and_keeps_placeholders_it_cannot_fill() {
        assert_eq!(lay(vec!["look".into()], &[sent(None, "/c/a.png")]), ["/c/a.png\nlook"]);
        assert_eq!(lay(Vec::new(), &[sent(None, "/c/a.png"), sent(None, "/c/b.png")]), ["/c/a.png\n/c/b.png"]);
        let failed = [Sent { id: Some(1), path: None }];
        assert_eq!(lay(vec!["[Image #1] what is it".into()], &failed), ["[Image #1] what is it"]);
        assert_eq!(lay(vec!["plain [Image #3] words".into()], &[]), ["plain [Image #3] words"]);
    }

    #[test]
    fn a_stored_picture_is_not_hashed_again_until_its_file_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let before = HASHED.with(|n| n.get());
        let path = store(dir.path(), "image/png", PIXEL).unwrap();
        assert_eq!(store(dir.path(), "image/png", PIXEL), Some(path.clone()));
        assert_eq!(HASHED.with(|n| n.get()) - before, 1, "the second store finds it remembered");
        std::fs::remove_file(&path).unwrap();
        assert_eq!(store(dir.path(), "image/png", PIXEL), Some(path.clone()));
        assert!(path.is_file(), "a picture swept away is written again");
        assert_eq!(HASHED.with(|n| n.get()) - before, 2);
    }

    #[test]
    fn a_picture_a_chat_shows_stays_through_the_sweep() {
        let dir = tempfile::tempdir().unwrap();
        let shown = store(dir.path(), "image/png", PIXEL).unwrap();
        let other = store(dir.path(), "image/gif", "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==").unwrap();
        let long_ago = SystemTime::now() - KEPT_FOR - Duration::from_secs(3600);
        for path in [&shown, &other] {
            OpenOptions::new().write(true).open(path).unwrap().set_modified(long_ago).unwrap();
        }
        seen_in(dir.path(), &format!("look\n{}\nhere", shown.display()));
        sweep(dir.path(), SystemTime::now());
        assert!(shown.is_file(), "the chat still shows it");
        assert!(!other.exists(), "nothing showed it for a week");
    }

    #[test]
    fn sweep_leaves_pictures_being_written_and_files_of_other_kinds() {
        let dir = tempfile::tempdir().unwrap();
        let writing = dir.path().join(".0b1e7c9a-1-0.tmp");
        let notes = dir.path().join("notes.txt");
        std::fs::write(&writing, b"half").unwrap();
        std::fs::write(&notes, b"acme").unwrap();
        sweep(dir.path(), SystemTime::now() + Duration::from_secs(30 * 60));
        assert!(writing.is_file(), "a picture still being written stays");
        sweep(dir.path(), SystemTime::now() + KEPT_FOR * 2);
        assert!(!writing.exists(), "one left behind for over an hour goes");
        assert!(notes.is_file(), "only pictures and their temporary files are swept");
    }

    #[test]
    fn lay_never_gives_a_typed_placeholder_a_picture_when_the_count_disagrees() {
        let two = [sent(None, "/c/a.png"), sent(None, "/c/b.png")];
        assert_eq!(lay(vec!["[Image #3] and [Image #4]: what does [Image #1] mean?".into()], &two), ["/c/a.png\nand\n/c/b.png\n: what does [Image #1] mean?"]);
        let one = [sent(None, "/c/a.png")];
        assert_eq!(lay(vec!["[Image #1] or [Image #2]?".into()], &one), ["/c/a.png\n[Image #1] or [Image #2]?"], "no single run: the picture leads");
        assert_eq!(lay(vec!["[Image #2] twice [Image #2]".into()], &one), ["/c/a.png\n[Image #2] twice [Image #2]"]);
    }

    #[test]
    fn named_reads_codexs_image_wrapper() {
        assert_eq!(named("<image name=[Image #3]>"), Some(3));
        assert_eq!(named("</image>"), None);
        assert_eq!(named("look at [Image #1]"), None);
    }
}
