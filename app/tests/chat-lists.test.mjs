import assert from "node:assert/strict";
import { test } from "node:test";

import { shiftEnter, nestEdit, newLineAt } from "../mods/cockpit/chat-lists.js";

/** Applies an edit to the text, as the box does, and returns the text and the cursor's place in it. */
function apply(text, edit) {
  return { text: text.slice(0, edit.from) + edit.insert + text.slice(edit.to), cursor: edit.cursor };
}

/** ⇧⏎ at the end of `line`: the box has put in its new line, then the list edit runs. */
function shift(line) {
  const text = `${line}\n`;
  const edit = shiftEnter(text, text.length);
  return edit && apply(text, edit);
}

/** Types `typed` at `at` of `before`, then runs the change edit with the cursor after it. */
function type(before, at, typed) {
  const after = before.slice(0, at) + typed + before.slice(at);
  const edit = nestEdit(before, after, at + typed.length);
  return edit ? apply(after, edit) : { text: after, cursor: at + typed.length };
}

test("⇧⏎ at the end of an item starts the next one at the same indent", () => {
  assert.deepEqual(shift("- foo"), { text: "- foo\n- ", cursor: 8 });
  assert.equal(shift("* foo").text, "* foo\n* ");
  assert.equal(shift("  - foo").text, "  - foo\n  - ");
  assert.equal(shift("2. foo").text, "2. foo\n3. ");
  assert.equal(shift("  9. foo").text, "  9. foo\n  10. ");
  assert.equal(shift("plain"), null);
});

test("⇧⏎ keeps a ')' marker", () => {
  assert.equal(shift("1) foo").text, "1) foo\n2) ");
});

test("⇧⏎ on an empty item ends the list and leaves the line empty", () => {
  assert.deepEqual(shift("- foo\n- "), { text: "- foo\n", cursor: 6 });
  assert.deepEqual(shift("3. "), { text: "", cursor: 0 });
});

test("two spaces after a fresh marker nest it, a numbered one restarting at 1", () => {
  assert.equal(type("1. a\n2.  ", 8, " ").text, "1. a\n  1. ");
  assert.equal(type("- a\n-  ", 6, " ").text, "- a\n  - ");
  assert.equal(type("1) a\n2)  ", 8, " ").text, "1) a\n  1) ");
  assert.equal(type("1. a\n2. ", 8, " ").text, "1. a\n2.  ");
});

test("spaces typed before an item nest it past the previous item's indent", () => {
  const one = type("1. a\n2. b", 5, " ");
  assert.equal(one.text, "1. a\n 2. b");
  const two = type(one.text, 6, " ");
  assert.deepEqual(two, { text: "1. a\n  1. b", cursor: 7 });
  assert.equal(type("- a\n- b", 4, "  ").text, "- a\n  - b");
  assert.equal(type("  1. a\n  2. b", 9, "  ").text, "  1. a\n    1. b");
});

test("⇧⏎ after a sub-item continues the sub-list, lifting it resumes the parent's numbering", () => {
  assert.equal(shift("1. a\n  1. b").text, "1. a\n  1. b\n  2. ");
  // Half way out, at an indent no item has, nothing changes; at the parent's indent the next number comes.
  assert.equal(nestEdit("1. a\n2. b\n  1. c\n  2. ", "1. a\n2. b\n  1. c\n 2. ", 20), null);
  const parent = nestEdit("1. a\n2. b\n  1. c\n 2. ", "1. a\n2. b\n  1. c\n2. ", 19);
  assert.deepEqual(parent && apply("1. a\n2. b\n  1. c\n2. ", parent), { text: "1. a\n2. b\n  1. c\n3. ", cursor: 19 });
});

test("a bullet nested under a number stays a bullet, and the reverse", () => {
  assert.equal(type("1. a\n- b", 5, "  ").text, "1. a\n  - b");
  assert.equal(type("- a\n1. b", 4, "  ").text, "- a\n  1. b");
});

test("pasted text and other edits are never rewritten", () => {
  const before = "- a\n- b";
  const pasted = "- a\n  - x\n  - y\n- b";
  assert.equal(nestEdit(before, "- a\n  1. x\n- b", 11), null);
  assert.equal(nestEdit(before, pasted, 4), null);
  assert.equal(nestEdit("1. a\n2. b", "1. a\n   2. b", 8), null);
  assert.equal(nestEdit("1. a\n2. b", "1. a\n2. bx", 10), null);
  assert.equal(nestEdit("1. a\n2. b", "1. a\n2. b", 9), null);
});

test("pasted CRLF lines still read as list items", () => {
  const text = "1. a\r\n";
  assert.deepEqual(apply(text, shiftEnter(text, text.length)), { text: "1. a\r\n2. ", cursor: 9 });
  const empty = "1. a\r\n2. \r\n";
  assert.deepEqual(apply(empty, shiftEnter(empty, empty.length)), { text: "1. a\r\n", cursor: 6 });
  assert.deepEqual(type("1. a\r\n2. b", 6, "  "), { text: "1. a\r\n  1. b", cursor: 8 });
});

test("a new line typed is told apart from other changes", () => {
  assert.equal(newLineAt("- a", "- a\n", 4), true);
  assert.equal(newLineAt("- a", "- a\n- ", 6), false);
  assert.equal(newLineAt("- ab", "- a\nb", 4), true);
  assert.equal(newLineAt("- a", "- a  ", 5), false);
});

test("a ⇧⏎ continued twice (submit, then the change) adds one marker", () => {
  const first = apply("- a\n", shiftEnter("- a\n", 4));
  assert.equal(shiftEnter(first.text, first.cursor), null);
});
