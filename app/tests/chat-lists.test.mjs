import assert from "node:assert/strict";
import { test } from "node:test";

import { shiftEnter, nestEdit, newLineAt, moveItem, NEST, LIFT } from "../mods/cockpit/chat-lists.js";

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

test("⇧⏎ twice at the top level ends the list, a blank line under it so what follows is not its last item's", () => {
  const first = shift("- foo");
  const second = apply(`${first.text}\n`, shiftEnter(`${first.text}\n`, first.text.length + 1));
  assert.deepEqual(second, { text: "- foo\n\n", cursor: 7 });
  assert.deepEqual(shift("1. a\n2. "), { text: "1. a\n\n", cursor: 6 });
  // Nothing above it: the empty marker just goes.
  assert.deepEqual(shift("3. "), { text: "", cursor: 0 });
});

test("⇧⏎ twice in a sub-list lifts the empty item to its parent's level, carrying on the parent's numbering", () => {
  assert.deepEqual(shift("1. a\n   1. b\n   2. "), { text: "1. a\n   1. b\n2. ", cursor: 16 });
  assert.equal(shift("- a\n  - b\n  - ").text, "- a\n  - b\n- ");
  assert.equal(shift("- a\n  1. b\n  2. ").text, "- a\n  1. b\n- ");
  // Three levels: one level a time, then out of the list.
  const deep = "1. a\n   - b\n     1. c\n     2. ";
  const once = shift(deep);
  assert.equal(once.text, "1. a\n   - b\n     1. c\n   - ");
  const twice = apply(`${once.text}\n`, shiftEnter(`${once.text}\n`, once.text.length + 1));
  assert.equal(twice.text, "1. a\n   - b\n     1. c\n2. ");
});

test("⇧⏎ in the middle of an item's line is a plain new line", () => {
  const text = "- \nfoo";
  assert.equal(shiftEnter(text, 3), null);
});

test("two spaces after a fresh marker nest it, a numbered one restarting at 1", () => {
  assert.equal(type("1. a\n2.  ", 8, " ").text, "1. a\n   1. ");
  assert.equal(type("- a\n-  ", 6, " ").text, "- a\n  - ");
  assert.equal(type("1) a\n2)  ", 8, " ").text, "1) a\n   1) ");
  assert.equal(type("1. a\n2. ", 8, " ").text, "1. a\n2.  ");
});

test("a space typed before an item nests it where the item above's text starts", () => {
  assert.deepEqual(type("1. a\n2. b", 5, " "), { text: "1. a\n   1. b", cursor: 8 });
  assert.equal(type("- a\n- b", 4, "  ").text, "- a\n  - b");
  assert.equal(type("10. a\n11. b", 6, " ").text, "10. a\n    1. b");
  assert.equal(type("   1. a\n   2. b", 11, " ").text, "   1. a\n      1. b");
  // The first item has nothing to nest under: the space stays as typed.
  assert.equal(type("1. a", 0, " ").text, " 1. a");
});

test("⇧⏎ after a sub-item continues the sub-list at its level, a space deleted lifts it to the parent's", () => {
  assert.equal(shift("1. a\n   1. b").text, "1. a\n   1. b\n   2. ");
  const before = "1. a\n2. b\n   1. c\n   2. ";
  const after = "1. a\n2. b\n   1. c\n  2. ";
  assert.deepEqual(apply(after, nestEdit(before, after, 20)), { text: "1. a\n2. b\n   1. c\n3. ", cursor: 18 });
});

test("an item nested next to a sub-list joins it, taking its marker and next number", () => {
  assert.equal(type("1. a\n   1. x\n2. b", 13, " ").text, "1. a\n   1. x\n   2. b");
  assert.equal(type("1. a\n   - x\n2. b", 12, " ").text, "1. a\n   - x\n   - b");
});

test("a bullet nested under a number stays a bullet, and the reverse", () => {
  assert.equal(type("1. a\n- b", 5, " ").text, "1. a\n   - b");
  assert.equal(type("- a\n1. b", 4, "  ").text, "- a\n  1. b");
});

test("pasted text and other edits are never rewritten", () => {
  const before = "- a\n- b";
  const pasted = "- a\n  - x\n  - y\n- b";
  assert.equal(nestEdit("1. a\n2. b", "1. a\n2. b   ", 12), null);
  assert.equal(nestEdit(before, "- a\n  1. x\n- b", 11), null);
  assert.equal(nestEdit(before, pasted, 4), null);
  assert.equal(nestEdit("1. a\n2. b", "1. a\n    2. b", 9), null);
  assert.equal(nestEdit("1. a\n2. b", "1. a\n2. bx", 10), null);
  assert.equal(nestEdit("1. a\n2. b", "1. a\n2. b", 9), null);
});

test("pasted CRLF lines still read as list items", () => {
  const text = "1. a\r\n";
  assert.deepEqual(apply(text, shiftEnter(text, text.length)), { text: "1. a\r\n2. ", cursor: 9 });
  const empty = "1. a\r\n2. \r\n";
  assert.deepEqual(apply(empty, shiftEnter(empty, empty.length)), { text: "1. a\r\n\r\n", cursor: 8 });
  assert.deepEqual(type("1. a\r\n2. b", 6, " "), { text: "1. a\r\n   1. b", cursor: 9 });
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

test("⇥ nests the item the cursor is on, ⇧⇥ lifts it, the cursor keeping its character", () => {
  const text = "1. a\n2. bc";
  const nested = apply(text, moveItem(text, 10, NEST));
  assert.deepEqual(nested, { text: "1. a\n   1. bc", cursor: 13 });
  assert.deepEqual(apply(nested.text, moveItem(nested.text, nested.cursor, LIFT)), { text: "1. a\n2. bc", cursor: 10 });
});

test("⇥ on a list item with nothing to nest under stays put, ⇧⇥ at the top level and off a list does nothing", () => {
  assert.deepEqual(moveItem("1. a", 4, NEST), { stay: true });
  assert.deepEqual(moveItem("- a\n  - b\n- c", 13, NEST), { from: 10, to: 13, insert: "  - c", cursor: 15 });
  assert.equal(moveItem("1. a", 4, LIFT), null);
  assert.equal(moveItem("plain", 2, NEST), null);
  // A paragraph between ends the list: nothing above to nest under.
  assert.deepEqual(moveItem("- a\ntext\n- b", 12, NEST), { stay: true });
});

test("numbered lists nest under numbered lists, several levels deep", () => {
  let text = "1. a\n2. b";
  text = apply(text, moveItem(text, text.length, NEST)).text;
  assert.equal(text, "1. a\n   1. b");
  text = `${text}\n   2. c`;
  text = apply(text, moveItem(text, text.length, NEST)).text;
  assert.equal(text, "1. a\n   1. b\n      1. c");
  text = apply(text, moveItem(text, text.length, LIFT)).text;
  assert.equal(text, "1. a\n   1. b\n   2. c");
  text = apply(text, moveItem(text, text.length, LIFT)).text;
  assert.equal(text, "1. a\n   1. b\n2. c");
});

test("a top-level list indented a few spaces ends on ⇧⏎ twice rather than lifting", () => {
  assert.deepEqual(shift("  - a\n  - "), { text: "  - a\n\n", cursor: 7 });
  assert.equal(shift("text\n\n - a\n - ").text, "text\n\n - a\n\n");
});

test("tab-indented items and a tab after the marker still continue and end", () => {
  assert.equal(shift("\t- a").text, "\t- a\n\t- ");
  assert.equal(shift("1.\ta").text, "1.\ta\n2.\t");
  assert.equal(shift("- a\n\t- ").text, "- a\n- ");
});

test("ending a list of CRLF lines keeps CRLF", () => {
  const text = "- a\r\n- \n";
  assert.equal(apply(text, shiftEnter(text, text.length)).text, "- a\r\n\r\n");
});

/** ⇧⏎ at the end of `line` in a code editor: its new line carries `indent` over, then the list edit runs. */
function editorShift(text, indent) {
  const after = `${text}\n${indent}`;
  assert.equal(newLineAt(text, after, after.length), true, "the editor's new line and its indent read as one new line");
  const edit = shiftEnter(after, after.length);
  return edit ? apply(after, edit) : { text: after, cursor: after.length };
}

test("⇧⏎ in the Markdown box, whose new line keeps the line's indent, still continues an indented list", () => {
  assert.deepEqual(editorShift(" - foo", " "), { text: " - foo\n - ", cursor: 10 });
  assert.equal(editorShift("  - foo", "  ").text, "  - foo\n  - ");
  assert.equal(editorShift(" 1. foo", " ").text, " 1. foo\n 2. ");
  assert.equal(editorShift("- [ ] foo", "").text, "- [ ] foo\n- [ ] ", "a task carries on as an open task");
});

test("an indent the editor took from a deeper line below goes: the next item is at the item's own level", () => {
  const text = "- a\n  - b";
  const after = "- a\n  \n  - b";
  assert.equal(newLineAt(text, after, 6), true);
  assert.deepEqual(apply(after, shiftEnter(after, 6)), { text: "- a\n- \n  - b", cursor: 6 });
});

test("⇧⏎ twice in the Markdown box lifts a sub-item and ends a top-level list, the carried indent taken out", () => {
  assert.equal(editorShift("- a\n  - b\n  - ", "  ").text, "- a\n  - b\n- ");
  assert.deepEqual(editorShift(" - a\n - ", " "), { text: " - a\n\n", cursor: 6 });
});

test("a new line with an editor's indent is told apart from words typed after it", () => {
  assert.equal(newLineAt(" - a", " - a\n ", 6), true);
  assert.equal(newLineAt(" - a", " - a\n x", 7), false);
  assert.equal(newLineAt(" - a", " - a\n - ", 8), false, "a marker the editor put in itself is not redone");
});

test("⇧⏎ after a quote quotes the next line, a list inside it carrying on, and an empty quote line ends it", () => {
  assert.deepEqual(shift("> foo"), { text: "> foo\n> ", cursor: 8 });
  assert.equal(shift(">> nested").text, ">> nested\n>> ");
  assert.equal(shift("> - item").text, "> - item\n> - ");
  assert.equal(shift("> 1. first").text, "> 1. first\n> 2. ");
  assert.deepEqual(apply("> foo\n> \n", shiftEnter("> foo\n> \n", 9)), { text: "> foo\n\n", cursor: 7 }, "a blank line ends it, so the next words are not read into it");
  assert.deepEqual(apply("> - a\n> - \n", shiftEnter("> - a\n> - \n", 11)), { text: "> - a\n> ", cursor: 8 }, "an empty item ends the list and stays in the quote");
  assert.equal(editorShift("> foo", "").text, "> foo\n> ");
});

test("inside a fenced code block, ⇧⏎, spaces and ⇥ leave list-looking lines alone", () => {
  const yaml = "```yaml\nsteps:\n  - run: ls";
  assert.equal(shiftEnter(`${yaml}\n`, yaml.length + 1), null, "a YAML list in a fence is code");
  assert.equal(shiftEnter("~~~\n> quoted\n", 13), null);
  assert.equal(moveItem(`${yaml}\n  - b`, yaml.length + 3, NEST), null);
  assert.equal(type("```\n- a\n- b", 8, " ").text, "```\n- a\n - b", "a space typed in a fence stays a space");
  const closed = "```\ncode\n```\n- a";
  assert.equal(shift(closed).text, `${closed}\n- `, "after the fence closes, lists carry on again");
  assert.equal(shift("````\n```\n- a"), null, "a shorter fence does not close a longer one");
});

test("a line of backticks with a backtick after them is no fence, so lists after it carry on, as the message shows it", () => {
  assert.equal(shift("```x```\n- a").text, "```x```\n- a\n- ");
  assert.equal(shift("```a`b\n- a").text, "```a`b\n- a\n- ");
  assert.equal(shift("~~~a`b\n- a"), null, "a tilde fence's info string may hold one");
});
