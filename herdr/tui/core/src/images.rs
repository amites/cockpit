//! The pictures a person sent an agent, as its transcript holds them (base64 inside the message): each written once to
//! ~/.cache/cockpit/images/, named by a hash of its data, and laid into the message's words as its path on a line of
//! its own, where an `[Image #N]` placeholder stood. A chat draws such a line as the picture itself.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};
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

/// Writes a base64 picture into `dir` once, owner-only, and gives its path; one already there is only marked as read,
/// so the sweep keeps it. None for an unknown type, data that is not base64, or a picture over `MAX_BYTES`.
pub fn store(dir: &Path, media_type: &str, data: &str) -> Option<PathBuf> {
    let ext = extension(media_type)?;
    let data = data.trim();
    if data.is_empty() || data.len() / 4 * 3 > MAX_BYTES + 3 {
        return None;
    }
    let hash: String = Sha256::digest(data.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let path = dir.join(format!("{}.{ext}", &hash[..NAME_LEN]));
    sweep_now_and_then(dir);
    if path.is_file() {
        let _ = OpenOptions::new().write(true).open(&path).and_then(|f| f.set_modified(SystemTime::now()));
        return Some(path);
    }
    let bytes = decode(data).filter(|b| !b.is_empty() && b.len() <= MAX_BYTES)?;
    std::fs::create_dir_all(dir).ok()?;
    let _ = platform::set_mode(dir, 0o700);
    // Written beside it under a name of this write's own, then renamed: a reader never sees half a picture.
    static WRITES: AtomicU64 = AtomicU64::new(0);
    let n = WRITES.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{}-{}-{n}.tmp", &hash[..NAME_LEN], std::process::id()));
    let written = platform::private_file(OpenOptions::new().write(true).create(true).truncate(true)).open(&tmp).and_then(|mut f| f.write_all(&bytes));
    if written.and_then(|()| std::fs::rename(&tmp, &path)).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return None;
    }
    Some(path)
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

/// Removes the files not written or read in the `KEPT_FOR` before `now`.
pub fn sweep(dir: &Path, now: SystemTime) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .ok()
            .filter(|m| m.is_file())
            .and_then(|m| m.modified().ok())
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > KEPT_FOR);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The picture a text block names as the one that follows it, as Codex writes it: `<image name=[Image #2]>`.
pub fn named(text: &str) -> Option<u32> {
    let rest = text.trim().strip_prefix("<image name=")?;
    PLACEHOLDER.captures(rest).filter(|c| c.get(0).is_some_and(|m| m.start() == 0)).and_then(|c| c[1].parse().ok())
}

/// The person's text blocks of one message with its pictures laid in: each `[Image #N]` becomes the matching
/// picture's path on a line of its own, by number when the transcript numbers them, else in order. A placeholder
/// whose picture was not written stays as it is; a picture no placeholder names goes on a line at the start of the
/// first block, or makes a block of its own when the message has no words.
pub fn lay(texts: Vec<String>, images: &[Sent]) -> Vec<String> {
    if images.is_empty() {
        return texts;
    }
    let numbered = images.iter().all(|i| i.id.is_some());
    let mut used = vec![false; images.len()];
    let mut next = 0;
    let mut out: Vec<String> = texts
        .iter()
        .map(|text| {
            let mut laid = String::with_capacity(text.len());
            let mut rest = text.as_str();
            while let Some(caps) = PLACEHOLDER.captures(rest) {
                let whole = caps.get(0).expect("whole match");
                let at = if numbered {
                    let n = caps[1].parse::<u32>().ok();
                    images.iter().position(|i| i.id.is_some() && i.id == n)
                } else {
                    let at = (next < images.len()).then_some(next);
                    next += 1;
                    at
                };
                let path = at.filter(|a| !used[*a]).and_then(|a| images[a].path.as_ref().map(|p| (a, p)));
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
    fn named_reads_codexs_image_wrapper() {
        assert_eq!(named("<image name=[Image #3]>"), Some(3));
        assert_eq!(named("</image>"), None);
        assert_eq!(named("look at [Image #1]"), None);
    }
}
