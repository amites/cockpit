// The inbox as a board, like Home's: one column per section of the tab in front, each section's rows as cards, the
// snoozed PRs still a folded section under it. Pure functions and constants (no Herdr imports, so the tests run them as
// they are); inbox.js draws them.

import { TAB_ARCHIVED, TAB_CLEANUP } from "./tabs.js";

/** Shared state naming how the inbox is laid out: a list (the default) or a board. */
export const INBOX_LAYOUT = "cockpit.inbox.layout";
export const LAYOUT_LIST = "list";
export const LAYOUT_BOARD = "board";

/** The key that switches between the two. */
export const LAYOUT_KEY = "b";

/** The section of snoozed PRs: never a column, drawn folded under the board. */
export const SNOOZED = "snoozed";
/** The section of ignored PRs, which the Archived tab lists beside its archived ones. */
const IGNORED = "ignored";
/** The sections that are no column: the snoozed PRs, and what the Clean up and Archived tabs list (their sections bear
 * the tabs' ids). */
const NO_COLUMN = new Set([SNOOZED, TAB_CLEANUP, TAB_ARCHIVED, IGNORED]);

/** The tabs the board leaves as lists. */
export const LIST_TABS = new Set([TAB_CLEANUP, TAB_ARCHIVED]);

/** Each column's tone (a theme token), by its section's key. */
export const COLUMN_TONE = { today: "info", alerts: "destructive", review: "warning", prs: "success", tickets: "ring" };

/** Words the board says. */
export const BOARD_WORDS = {
  board: "Board",
  list: "List",
  empty: "Nothing here",
  toBoard: "Show the inbox as a board",
  toList: "Show the inbox as a list",
};

/** The layout a shared value names: the board when it says so, the list otherwise. */
export const layoutOf = (value) => (value === LAYOUT_BOARD ? LAYOUT_BOARD : LAYOUT_LIST);

/** The other layout. */
export const toggled = (layout) => (layoutOf(layout) === LAYOUT_BOARD ? LAYOUT_LIST : LAYOUT_BOARD);

/** Whether a tab is drawn as a board under this layout: never Clean up or Archived. */
export const boardFor = (layout, tab) => layoutOf(layout) === LAYOUT_BOARD && !LIST_TABS.has(tab);

/**
 * A section's cards: its rows, a group's rows in its place (a plain row with rows under it), a ticket with whatever
 * hangs under it.
 */
export function cardsOf(section) {
  const out = [];
  const walk = (rows) => {
    for (const row of rows ?? []) {
      if (row.kind === "plain" && row.children?.length) walk(row.children);
      else out.push(row);
    }
  };
  walk(section?.children);
  return out;
}

/** The board's columns, in the sections' order: { key, title, icon, tone, cards } for each section that is one. */
export function columnsOf(sections) {
  return (sections ?? [])
    .filter((s) => s && !NO_COLUMN.has(s.key))
    .map((s) => ({ key: s.key, title: s.title ?? s.name ?? s.key, icon: s.icon ?? null, tone: COLUMN_TONE[s.key] ?? "mutedFg", cards: cardsOf(s) }));
}

/**
 * Where an arrow key moves the selection on the board: `columns` are the columns' card paths, `below` the paths of the
 * rows under the board (the snoozed section). Up and down move within a column, past its last card to the rows below;
 * left and right to the nearest column that has cards, at the same height or its last card; up from the first row below
 * to the last card of the column it came down from (`came`, a column's index), else of the first that has cards. Nothing
 * selected yet picks the first card.
 */
export function boardStep(columns, below, sel, dir, came = null) {
  const full = columns.map((c, i) => [c, i]).filter(([c]) => c.length);
  const first = full[0]?.[0][0] ?? below[0] ?? null;
  const col = columns.findIndex((c) => c.includes(sel));
  if (col >= 0) {
    const cards = columns[col];
    const at = cards.indexOf(sel);
    if (dir === "up") return cards[Math.max(0, at - 1)];
    if (dir === "down") return at < cards.length - 1 ? cards[at + 1] : below[0] ?? sel;
    const by = dir === "left" ? -1 : dir === "right" ? 1 : 0;
    if (!by) return sel;
    const next = by < 0 ? [...full].reverse().find(([, i]) => i < col) : full.find(([, i]) => i > col);
    return next ? next[0][Math.min(at, next[0].length - 1)] : sel;
  }
  const at = below.indexOf(sel);
  if (at < 0) return first;
  if (dir === "down") return below[Math.min(below.length - 1, at + 1)];
  if (dir !== "up") return sel;
  if (at > 0) return below[at - 1];
  const back = columns[came]?.length ? columns[came] : full[0]?.[0];
  return back ? back[back.length - 1] : sel;
}

/** The direction a key moves on the board, or null. */
export function boardDir(key) {
  return { up: "up", k: "up", down: "down", j: "down", left: "left", "[": "left", right: "right", "]": "right" }[key] ?? null;
}
