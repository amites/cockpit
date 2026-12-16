// The tab strips of the Inbox and the To-do, as pure functions and constants (no Herdr imports, so the tests run them
// as they are). The hub names the tabs in each view's `tabs` list ({id, label, kind, count}); the strip is drawn from
// that, and the tab picked lives in shared state so the sidebar, the commands and every screen agree on it.

/** Shared state naming the Inbox tab in front, and the To-do's: a tab id, absent until one was picked. */
export const INBOX_TAB = "cockpit.inbox.tab";
export const TODO_TAB = "cockpit.todo.tab";

/** The tab ids that are not a group's. */
export const TAB_ALL = "all";
export const TAB_GITHUB = "github";
export const TAB_CLEANUP = "cleanup";
export const TAB_ARCHIVED = "archived";
export const TAB_TODO = "todo";

/** A group's tab id is this prefix and the group's id. */
export const GROUP_TAB_PREFIX = "group:";

/** The screen a group's to-do tab shows, and the one every other to-do tab shows. */
export const SCREEN_GROUP_TODO = "group-todo";
export const SCREEN_TODO = "todo";
export const SCREEN_INBOX = "inbox";
export const SCREEN_GROUP_INBOX = "group-inbox";

/** The most tabs a number key reaches. */
export const MAX_NUMBERED = 9;

/** The keys that step to the next tab and the previous one (a brace is shift + bracket on most keyboards). */
const NEXT_KEYS = ["}", "shift-]", "shift-}"];
const PREV_KEYS = ["{", "shift-[", "shift-{"];

/** Words the strips and the header say. */
export const TAB_WORDS = {
  archivedEmpty: "Nothing archived or ignored",
  archivedEmptyHelp: "Archive or ignore a row and it waits here until you restore it.",
  ignoredHint: "ignore",
  restoreHint: "restore",
};

/** The id of a group's tab. */
export const groupTab = (id) => `${GROUP_TAB_PREFIX}${id}`;

/** Whether a tab id is a group's. */
export const isGroupTab = (tab) => typeof tab === "string" && tab.startsWith(GROUP_TAB_PREFIX) && tab.length > GROUP_TAB_PREFIX.length;

/** The group a tab id names, or null. */
export const groupOf = (tab) => (isGroupTab(tab) ? tab.slice(GROUP_TAB_PREFIX.length) : null);

/** The screen the To-do shows for a tab: a group's own, else the Markdown to-do's (which also draws Archived). */
export const todoScreenFor = (tab) => (isGroupTab(tab) ? SCREEN_GROUP_TODO : SCREEN_TODO);

/** The tab ids of a view's `tabs` list. */
export const tabIds = (tabs) => (Array.isArray(tabs) ? tabs.map((t) => t?.id).filter((id) => typeof id === "string") : []);

/** The tab entry for an id, or null. */
export const tabEntry = (tabs, id) => (Array.isArray(tabs) ? (tabs.find((t) => t?.id === id) ?? null) : null);

/**
 * The tab in front: the one picked when the view has it, else `fallback` when it has that, else the first. A view that
 * has not listed its tabs yet keeps what was picked.
 */
export function current(tabs, picked, fallback = null) {
  const ids = tabIds(tabs);
  if (!ids.length) return picked ?? fallback;
  if (picked && ids.includes(picked)) return picked;
  if (fallback && ids.includes(fallback)) return fallback;
  return ids[0];
}

/**
 * The tab to go to instead of the one picked, or null to stay: Clean up shows only while a worktree is to clean up, so
 * once the view lists its tabs without it, All. A view that has not listed its tabs yet stays.
 */
export function fallback(tabs, picked) {
  const ids = tabIds(tabs);
  return picked === TAB_CLEANUP && ids.length && !ids.includes(TAB_CLEANUP) ? TAB_ALL : null;
}

/** What a key does to the tabs: { to: id } for a number, { step: 1 | -1 } for a brace, else null. */
export function keyAction(tabs, key) {
  const ids = tabIds(tabs);
  if (/^[1-9]$/.test(key ?? "")) {
    const id = ids.slice(0, MAX_NUMBERED)[Number(key) - 1];
    return id ? { to: id } : null;
  }
  if (NEXT_KEYS.includes(key)) return { step: 1 };
  if (PREV_KEYS.includes(key)) return { step: -1 };
  return null;
}

/** The tab a step from `from` reaches, wrapping round; null with no tabs. */
export function stepped(tabs, from, by) {
  const ids = tabIds(tabs);
  if (!ids.length) return null;
  const at = ids.indexOf(from);
  return ids[(((at < 0 ? 0 : at) + by) % ids.length + ids.length) % ids.length];
}

/** The tab a key picks from `from`, or null when the key is not a tab key or picks the one in front. */
export function pickedBy(tabs, from, key) {
  const a = keyAction(tabs, key);
  if (!a) return null;
  const to = a.to ?? stepped(tabs, from, a.step);
  return to && to !== from ? to : null;
}

/** The items of ui.js's Tabs for a view's tabs: value, label, count, and the number key that picks it. */
export function strip(tabs) {
  return (Array.isArray(tabs) ? tabs : [])
    .filter((t) => typeof t?.id === "string")
    .map((t, i) => ({ value: t.id, label: t.label ?? t.id, count: t.count ?? null, kbd: i < MAX_NUMBERED ? String(i + 1) : undefined }));
}

/**
 * The selection a group's to-do screen follows (groups.js SELECTED) from a tab entry: its group, its name, its
 * guarded sections.
 */
export function selectionFromTab(entry) {
  const id = groupOf(entry?.id);
  return id ? { id, name: entry.label ?? null, confirm: entry.confirm } : null;
}

/** The pinned space names the sidebar's Inbox and To-do buttons stand for, by the app a group space shows. */
export const IMPLIED = { inbox: "inbox", todo: "to-do" };

/**
 * The pinned names the sidebar shows an app for: a built-in app's own, and Inbox or To-do for a group space that
 * would have shown a group's (the one button holds every group now). Each app once, in the order first named.
 * `known` says which names are apps; `groupSpaces` maps a space name to { app }.
 */
export function appSpaces(spaces, groupSpaces, known) {
  const out = [];
  const add = (name) => {
    if (name && !out.includes(name)) out.push(name);
  };
  for (const s of spaces ?? []) {
    if (known(s)) add(s);
    else if (groupSpaces?.[s]) add(IMPLIED[groupSpaces[s].app]);
  }
  return out;
}

/** Whether the app `child` is the one in front, given the screen: Inbox on inbox or a group's, To-do likewise. */
export function inFrontAs(child, active) {
  if (child === "inbox") return active === SCREEN_INBOX || active === SCREEN_GROUP_INBOX;
  if (child === "todo") return active === SCREEN_TODO || active === SCREEN_GROUP_TODO;
  return active === child;
}
