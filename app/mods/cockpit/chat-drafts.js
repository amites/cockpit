// What was typed in the chat's box for each subject, kept in the mod's localStorage so a reload of the mod (any of its
// files saved, `cockpit app install`, an update) or a restart of the app gives the words back. Pure, for chat.js and
// its tests: the storage is passed in.

/** The localStorage key the drafts are kept under: `{[subject]: {text, files}}`. */
export const CHAT_DRAFTS = "chat.drafts";

/** How many subjects keep a draft, the latest kept: an old terminal's words go once this many newer ones exist. */
export const KEEP_DRAFTS = 40;

/** A draft as it is kept, or null when it holds nothing worth keeping. */
export function keptDraft(draft) {
  const text = typeof draft?.text === "string" ? draft.text : "";
  const files = Array.isArray(draft?.files) ? draft.files.filter((f) => typeof f === "string" && f) : [];
  return text.trim() || files.length ? { text, files } : null;
}

/**
 * The drafts to keep: the ones saved for other subjects, then the subject in front's as its box holds it now (an edit
 * of a queued prompt keeps what was being written before it, as a switch away does). Empty ones are left out.
 */
export function draftsSnapshot(drafts, current = null) {
  const out = new Map();
  for (const [subject, draft] of drafts ?? []) {
    const kept = keptDraft(draft);
    if (subject !== null && subject !== undefined && kept) out.set(subject, kept);
  }
  if (current && current.subject !== null && current.subject !== undefined) {
    out.delete(current.subject);
    const kept = keptDraft(current.draft);
    if (kept) out.set(current.subject, kept);
  }
  return [...out].slice(-KEEP_DRAFTS);
}

/** The drafts kept in `storage`, as the chat's Map; nothing on a missing, unreadable or malformed entry. */
export function loadDrafts(storage) {
  let raw = null;
  try {
    raw = JSON.parse(storage?.getItem?.(CHAT_DRAFTS) ?? "null");
  } catch {
    return new Map();
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return new Map();
  const out = new Map();
  for (const [subject, draft] of Object.entries(raw)) {
    const kept = keptDraft(draft);
    if (kept) out.set(subject, kept);
  }
  return out;
}

/** Writes the snapshot to `storage` when it differs from `last` (what was written before); answers what is kept now. */
export function saveDrafts(storage, snapshot, last = null) {
  const text = JSON.stringify(Object.fromEntries(snapshot));
  if (text === last) return last;
  try {
    storage?.setItem?.(CHAT_DRAFTS, text);
  } catch {
    return last;
  }
  return text;
}
