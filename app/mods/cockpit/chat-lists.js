// Markdown list editing for the chat box: pure text and cursor in, one small edit out.
//
// Levels follow CommonMark: an item nests when it starts where its parent's text starts, so a sub-item sits 2 spaces in
// under "- ", 3 under "1. " and 4 under "10. ". Anything less reads as the parent's own list, which is why a numbered
// list nested by two spaces shows flat.
import { continueList } from "./editing.js";

/** The fewest spaces a sub-item is indented by: the width of the narrowest marker, "- ". */
export const LIST_INDENT = 2;
const NEWLINE = "\n";
const CR = "\r";
const SPACE = " ";
const SPACES = /^ {1,2}$/;
/** More spaces than this after a marker and the item's text starts one space after it (CommonMark). */
const MAX_GAP = 4;
/** A list line: its indent, marker, the number and delimiter of a numbered one, the spaces after the marker, the rest. */
const ITEM = /^([ \t]*)([-*+]|(\d+)([.)]))([ \t]+)(.*)$/;
/** The ways an item moves: nested under the item above it at its level, or lifted to its parent's level. */
export const NEST = 1;
export const LIFT = -1;

/** The line holding offset `at` of `text`: its start and end, a pasted line's `\r` left outside it. */
function span(text, at) {
  const start = at === 0 ? 0 : text.lastIndexOf(NEWLINE, at - 1) + 1;
  let end = text.indexOf(NEWLINE, at);
  if (end < 0) end = text.length;
  if (end > start && text[end - 1] === CR) end--;
  return { start, end };
}

/** A list line read: its indent, marker, number (null for a bullet), delimiter, gap, text, and where that text starts. */
function item(line) {
  const m = ITEM.exec(line);
  if (!m) return null;
  const indent = m[1].length;
  const marker = m[2];
  const gap = m[5].length;
  const rest = m[6];
  const number = m[3] === undefined ? null : Number(m[3]);
  // An empty item, or one with a code block's worth of spaces after its marker, has its text one space in.
  const content = indent + marker.length + (!rest || gap > MAX_GAP ? 1 : gap);
  return { indent, marker, number, delim: m[4] ?? null, gap, rest, content };
}

/** The lines above the line starting at `start`, nearest first, each `{start, end, text}`. */
function* linesAbove(text, start) {
  let at = start;
  while (at > 0) {
    const line = span(text, at - 1);
    yield { ...line, text: text.slice(line.start, line.end) };
    at = line.start;
  }
}

/**
 * The nearest item above the line at `start` at `indent` or shallower, in the same list: blank lines and deeper lines
 * (sub-items, an item's own wrapped text) are passed over; any other line ends the list. Null when there is none.
 */
function above(text, start, indent) {
  for (const line of linesAbove(text, start)) {
    if (!line.text.trim()) continue;
    const it = item(line.text);
    if (it && it.indent <= indent) return { ...it, start: line.start };
    if (!it && line.text.length - line.text.trimStart().length <= indent) return null;
  }
  return null;
}

/** The nearest item at exactly `indent` between the line at `from` and the one at `start`: a sub-list already there. */
function lastAt(text, start, from, indent) {
  for (const line of linesAbove(text, start)) {
    if (line.start <= from) return null;
    const it = item(line.text);
    if (it && it.indent === indent) return it;
  }
  return null;
}

/** The marker an item gets after `prev` in the same list: the next number, or the same bullet. */
function markerAfter(prev) {
  return prev.number === null ? prev.marker : `${prev.number + 1}${prev.delim}`;
}

/**
 * The list line at `cursor` of `text` moved one level: `NEST` under the item above it at its level, `LIFT` to its
 * parent's. A nested item joins a sub-list already there (its marker, the next number), else keeps its kind, a number
 * starting at 1; a lifted one carries on its parent's list. An edit `{ from, to, insert, cursor }`, `{ stay: true }` for
 * a list line with nowhere to go, or null off a list line and for a top-level one lifted.
 */
export function moveItem(text, cursor, dir) {
  const line = span(text, cursor);
  const it = item(text.slice(line.start, line.end));
  if (!it) return null;
  let indent;
  let marker;
  if (dir === NEST) {
    const sibling = above(text, line.start, it.indent);
    if (!sibling || sibling.indent !== it.indent) return { stay: true };
    indent = sibling.content;
    const there = lastAt(text, line.start, sibling.start, indent);
    marker = there ? markerAfter(there) : it.number === null ? it.marker : `1${it.delim}`;
  } else {
    if (it.indent === 0) return null;
    const parent = above(text, line.start, it.indent - 1);
    indent = parent ? parent.indent : 0;
    marker = parent ? markerAfter(parent) : it.marker;
  }
  const head = `${SPACE.repeat(indent)}${marker}${SPACE.repeat(it.rest ? it.gap : 1)}`;
  const insert = `${head}${it.rest}`;
  const col = cursor - line.start;
  const textAt = it.indent + it.marker.length + it.gap;
  // In the indent the cursor stays just before the marker; on the marker it goes after it; in the text it keeps its character.
  const to = col <= it.indent ? indent : col < textAt ? head.length : head.length + col - textAt;
  return { from: line.start, to: line.end, insert, cursor: line.start + Math.min(to, insert.length) };
}

/**
 * What ⇧⏎ does once the box has put in its new line (the cursor at its start): after an item with text, the next
 * marker at its level; after an empty one, the item lifted to its parent's level, or at the top the list ended with a
 * blank line under it, so what comes next is not read as part of its last item. An edit as in `moveItem`; null outside
 * a list, or when the new line took text with it (⇧⏎ in the middle of a line).
 */
export function shiftEnter(text, cursor) {
  if (cursor < 1 || text[cursor - 1] !== NEWLINE) return null;
  const prev = span(text, cursor - 1);
  const line = text.slice(prev.start, prev.end);
  const it = item(line);
  const next = it && continueList(line);
  if (!next) return null;
  if (!next.end) return { from: cursor, to: cursor, insert: next.next, cursor: cursor + next.next.length };
  if (span(text, cursor).end > cursor) return null;
  // The new line taken back out: the empty item is what moves or goes.
  // Only an item with a parent is nested: a top-level list may itself start a few spaces in.
  if (it.indent > 0 && above(text, prev.start, it.indent - 1)) {
    const joined = text.slice(0, cursor - 1) + text.slice(cursor);
    const up = moveItem(joined, prev.end, LIFT);
    if (up && !up.stay) return { from: prev.start, to: cursor, insert: up.insert, cursor: up.cursor };
  }
  const listAbove = prev.start > 0 && Boolean(text.slice(span(text, prev.start - 1).start, prev.start - 1).trim());
  const blank = text[cursor - 2] === CR || text[prev.start - 2] === CR ? CR + NEWLINE : NEWLINE;
  return listAbove
    ? { from: prev.start, to: cursor, insert: blank, cursor: prev.start + blank.length }
    : { from: prev.start, to: cursor, insert: "", cursor: prev.start };
}

/** Whether the change from `before` to `after` was one new line typed, the cursor `at` just after it. */
export function newLineAt(before, after, at) {
  return after.length === before.length + 1 && after[at - 1] === NEWLINE && after.slice(0, at - 1) + after.slice(at) === before;
}

/**
 * What a change of the box does to the list line the cursor is on, from the text before and after it. Only one or two
 * spaces typed or deleted count; anything else (a paste, a send, an undo) is left alone. Spaces typed before an item,
 * or a second one after a fresh empty marker, nest it a level; spaces deleted before it lift it a level, as Tab and ⇧Tab
 * do. An edit as in `moveItem` (on `after`), or null.
 */
export function nestEdit(before, after, cursor) {
  let p = 0;
  while (p < before.length && p < after.length && before[p] === after[p]) p++;
  let s = 0;
  while (s < before.length - p && s < after.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  const del = before.slice(p, before.length - s);
  const ins = after.slice(p, after.length - s);
  const typed = ins && !del && SPACES.test(ins);
  const lifted = del && !ins && SPACES.test(del);
  if (!typed && !lifted) return null;
  const old = span(before, p);
  const was = item(before.slice(old.start, old.end));
  const line = span(after, p);
  if (!was || !item(after.slice(line.start, line.end))) return null;
  const leading = p - old.start <= was.indent;
  let moved = null;
  if (leading) moved = moveItem(before, p, typed ? NEST : LIFT);
  else if (typed && !was.rest && was.gap >= LIST_INDENT && p - old.start >= was.indent + was.marker.length) moved = moveItem(before, p, NEST);
  if (!moved || moved.stay || after.slice(line.start, line.end) === moved.insert) return null;
  const col = leading ? moved.cursor - moved.from : moved.insert.length;
  return { from: line.start, to: line.end, insert: moved.insert, cursor: line.start + col };
}
