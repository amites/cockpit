// Markdown list editing for the chat box: pure text and cursor in, one small edit out.
import { continueList } from "./editing.js";

/** The spaces one list level is indented by, and the most a single edit may type to nest or lift an item. */
export const LIST_INDENT = 2;
const NEWLINE = "\n";
const CR = "\r";
const SPACES = /^ {1,2}$/;
/** A list line: its indent, marker, the number and delimiter of a numbered one, the spaces after the marker, the rest. */
const ITEM = /^( *)([-*+]|(\d+)([.)]))( +)(.*)$/;

/** The line holding offset `at` of `text`: its start and end, a pasted line's `\r` left outside it. */
function span(text, at) {
  const start = at === 0 ? 0 : text.lastIndexOf(NEWLINE, at - 1) + 1;
  let end = text.indexOf(NEWLINE, at);
  if (end < 0) end = text.length;
  if (end > start && text[end - 1] === CR) end--;
  return { start, end };
}

/** The list line right above the line starting at `start`, parsed, or null. */
function itemAbove(text, start) {
  if (start === 0) return null;
  const above = span(text, start - 1);
  return ITEM.exec(text.slice(above.start, above.end));
}

/**
 * What ⇧⏎ does once the box has put in its new line (the cursor at its start): the next marker after a list item, or
 * the item emptied with the new line taken back out when it was empty. An edit is `{ from, to, insert, cursor }`; null
 * outside a list.
 */
export function shiftEnter(text, cursor) {
  if (cursor < 1 || text[cursor - 1] !== NEWLINE) return null;
  const prev = span(text, cursor - 2 < 0 ? 0 : cursor - 2);
  const next = continueList(text.slice(prev.start, prev.end));
  if (!next) return null;
  if (next.end) return { from: prev.start, to: cursor, insert: "", cursor: prev.start };
  return { from: cursor, to: cursor, insert: next.next, cursor: cursor + next.next.length };
}

/** Whether the change from `before` to `after` was one new line typed, the cursor `at` just after it. */
export function newLineAt(before, after, at) {
  return after.length === before.length + 1 && after[at - 1] === NEWLINE && after.slice(0, at - 1) + after.slice(at) === before;
}

/**
 * What a change of the box does to the list line the cursor is on, from the text before and after it. Only one or two
 * spaces typed or deleted count; anything else (a paste, a send, an undo) is left alone. Nesting a numbered item
 * restarts it at 1, two spaces after a fresh empty marker nest it, and lifting an item back resumes its level's
 * numbering. An edit as in `shiftEnter`, or null.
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
  const line = span(after, p);
  const m = ITEM.exec(after.slice(line.start, line.end));
  if (!m) return null;
  const indent = m[1].length;
  const leading = p - line.start <= indent;
  const number = m[3] !== undefined;
  const digits = (n) => {
    const from = line.start + indent;
    const to = from + m[3].length;
    const insert = String(n);
    return { from, to, insert, cursor: cursor >= to ? cursor + insert.length - m[3].length : cursor };
  };
  const above = itemAbove(after, line.start);
  if (typed && leading) {
    const was = indent - ins.length;
    if (!number || !above || Number(m[3]) === 1) return null;
    return was - above[1].length < LIST_INDENT && indent - above[1].length >= LIST_INDENT ? digits(1) : null;
  }
  if (typed) {
    if (!above || m[6] || m[5].length < 1 + LIST_INDENT) return null;
    const marker = number ? `1${m[4]}` : m[2];
    const insert = `${" ".repeat(indent + LIST_INDENT)}${marker} `;
    return { from: line.start, to: line.end, insert, cursor: line.start + insert.length };
  }
  if (!leading || !number) return null;
  // The item the line now sits level with: deeper items are skipped, a shallower one or a plain line ends the search.
  let at = line.start;
  for (let up = itemAbove(after, at); up; ) {
    const level = up[1].length;
    if (level < indent) return null;
    if (level === indent) return up[3] === undefined || Number(up[3]) + 1 === Number(m[3]) ? null : digits(Number(up[3]) + 1);
    at = span(after, at - 1).start;
    up = itemAbove(after, at);
  }
  return null;
}
