// What a review keeps between reads, reloads and restarts: its draft comments and the files marked viewed, each under
// the repository, scope and branch it was made on, and the comments as Markdown to copy. Pure, for review.js and its tests.

/** The shared keys: drafts `{[key]: {at, comments}}` and viewed files `{[key]: {at, files: {[path]: {l, c}}}}` (`prints`). */
export const DRAFTS = "review.drafts";
export const VIEWED = "review.viewed";

/** How many reviews each keeps, the latest first: an old branch's drafts go once this many newer ones exist. */
export const KEEP = 40;

/** The key a review's drafts and viewed files are kept under, or null while the repository is not known. */
export function draftKey(repo, scope, branch) {
  return repo ? JSON.stringify([repo, scope, branch ?? ""]) : null;
}

/** A comment as it is kept: where it is and what it says, never the view's row numbers. */
export function keep(c) {
  return { path: c.path, line: c.line, old: Boolean(c.old), code: c.code ?? "", text: c.text };
}

/** The store with `key` set to `value` (null removes it), trimmed to the `KEEP` latest. */
export function put(store, key, value, now = Date.now()) {
  const next = { ...(store && typeof store === "object" ? store : {}) };
  if (value === null) delete next[key];
  else next[key] = { ...value, at: now };
  const keys = Object.keys(next).sort((a, b) => (next[b].at ?? 0) - (next[a].at ?? 0));
  for (const old of keys.slice(KEEP)) delete next[old];
  return next;
}

/** The comments kept under `key`, well formed only. */
export function draftsOf(store, key) {
  const list = key ? store?.[key]?.comments : null;
  if (!Array.isArray(list)) return [];
  return list.filter((c) => c && typeof c.path === "string" && typeof c.text === "string" && c.text.trim() && Number.isFinite(c.line)).map(keep);
}

/** The store after the comments of `key` changed: none left removes the entry. */
export function withDrafts(store, key, comments, now = Date.now()) {
  if (!key) return store ?? {};
  const kept = comments.map(keep);
  return put(store, key, kept.length ? { comments: kept } : null, now);
}

const hash = (seed) => {
  let h = 5381;
  for (let i = 0; i < seed.length; i++) h = ((h * 33) ^ seed.charCodeAt(i)) >>> 0;
  return `${h.toString(36)}:${seed.length}`;
};

/** A file's fingerprints, so a file marked viewed comes back unviewed once its diff moves: `l` from its added and
 * removed lines (null while a large file's lines are held back), `c` from its counts and old path, which a held file
 * and the same file loaded share. */
export function prints(file) {
  const changed = (file?.lines ?? []).filter((ln) => ln[0] === "+" || ln[0] === "-");
  const l = changed.length ? hash(changed.map((ln) => `${ln[0]}${(ln[3] ?? []).map((p) => p[0]).join("")}`).join("\n")) : null;
  return { l, c: hash(`${file?.added ?? 0}/${file?.removed ?? 0}/${file?.old_path ?? ""}/${file?.binary ? file?.size ?? "" : ""}`) };
}

/** Whether a mark still holds for the file as read now: its changed lines when both sides have them, else its counts. */
function holds(mark, file) {
  if (!mark || typeof mark !== "object") return false;
  const now = prints(file);
  return mark.l && now.l ? mark.l === now.l : mark.c === now.c;
}

/** The paths of `files` still viewed under `key`: marked, and unchanged since. */
export function viewedOf(store, key, files) {
  const marked = key ? store?.[key]?.files : null;
  if (!marked || typeof marked !== "object") return new Set();
  return new Set(files.filter((f) => holds(marked[f.path], f)).map((f) => f.path));
}

/** The store with `file` marked viewed under `key`, or unmarked; files no longer in `files` are forgotten. */
export function withViewed(store, key, files, file, on, now = Date.now()) {
  if (!key || !file) return store ?? {};
  const current = viewedOf(store, key, files);
  const marks = {};
  const before = key ? store?.[key]?.files ?? {} : {};
  // A mark made with the lines keeps them while the file is held back again.
  const keepLines = (f) => ({ ...prints(f), l: prints(f).l ?? before[f.path]?.l ?? null });
  for (const f of files) if (current.has(f.path) && f.path !== file.path) marks[f.path] = keepLines(f);
  if (on) marks[file.path] = keepLines(file);
  return put(store, key, Object.keys(marks).length ? { files: marks } : null, now);
}

/** The comments as Markdown: a heading naming what was reviewed, then each comment under its file and line. */
export function markdown({ name, branch, base, scope, comments }) {
  const what = scope === "uncommitted" ? "uncommitted changes" : scope === "pr" ? "pull request" : `branch${base ? ` against ${base}` : ""}`;
  const head = [`# Review: ${name ?? "changes"}${branch ? ` (${branch})` : ""}`, "", `${comments.length} comment${comments.length === 1 ? "" : "s"} on the ${what}.`, ""];
  const byFile = new Map();
  for (const c of comments) byFile.set(c.path, [...(byFile.get(c.path) ?? []), c]);
  const body = [];
  for (const [path, list] of byFile) {
    body.push(`## \`${path}\``, "");
    for (const c of [...list].sort((a, b) => a.line - b.line)) {
      const code = String(c.code ?? "").trim();
      body.push(`- **Line ${c.line}${c.old ? " (removed)" : ""}**${code ? `: \`${code.replaceAll("`", "'")}\`` : ""}`);
      for (const line of String(c.text).split("\n")) body.push(`  ${line}`);
    }
    body.push("");
  }
  return [...head, ...body].join("\n").trimEnd() + "\n";
}
