import assert from "node:assert/strict";
import { test } from "node:test";
import * as t from "../mods/cockpit/tabs.js";

const TABS = [
  { id: "all", label: "All", kind: "all", count: 9 },
  { id: "github", label: "GitHub", kind: "github", count: 4 },
  { id: "group:one", label: "One", kind: "group", count: 3, confirm: ["Ready"] },
  { id: "group:two", label: "Two", kind: "group", count: 2 },
  { id: "archived", label: "Archived", kind: "archived", count: 0 },
];

test("group tab ids round trip, and only a group's names a group", () => {
  assert.equal(t.groupTab("one"), "group:one");
  assert.equal(t.groupOf("group:one"), "one");
  assert.equal(t.groupOf("group:"), null);
  assert.equal(t.groupOf("all"), null);
  assert.equal(t.groupOf(null), null);
  assert.equal(t.isGroupTab("group:one"), true);
  assert.equal(t.isGroupTab("archived"), false);
});

test("the to-do shows a group's own screen for a group tab, the Markdown one for any other", () => {
  assert.equal(t.todoScreenFor("group:one"), "group-todo");
  assert.equal(t.todoScreenFor("todo"), "todo");
  assert.equal(t.todoScreenFor("archived"), "todo");
  assert.equal(t.todoScreenFor(null), "todo");
});

test("the tab in front is the one picked, else the fallback, else the first", () => {
  assert.equal(t.current(TABS, "group:two", "github"), "group:two");
  assert.equal(t.current(TABS, null, "github"), "github");
  assert.equal(t.current(TABS, "group:gone", "github"), "github");
  assert.equal(t.current(TABS, "gone", "nope"), "all");
  // Tabs not listed yet: what was picked stays.
  assert.equal(t.current(null, "archived", "github"), "archived");
  assert.equal(t.current([], null, "github"), "github");
});

test("number keys pick by place, braces step and wrap, other keys are not tab keys", () => {
  assert.deepEqual(t.keyAction(TABS, "3"), { to: "group:one" });
  assert.equal(t.keyAction(TABS, "9"), null);
  assert.equal(t.keyAction(TABS, "0"), null);
  assert.deepEqual(t.keyAction(TABS, "}"), { step: 1 });
  assert.deepEqual(t.keyAction(TABS, "shift-["), { step: -1 });
  assert.equal(t.keyAction(TABS, "j"), null);
  assert.equal(t.keyAction(TABS, "["), null, "plain brackets keep jumping sections");
  assert.equal(t.stepped(TABS, "archived", 1), "all");
  assert.equal(t.stepped(TABS, "all", -1), "archived");
  assert.equal(t.stepped([], "all", 1), null);
  assert.equal(t.pickedBy(TABS, "all", "2"), "github");
  assert.equal(t.pickedBy(TABS, "github", "2"), null, "the tab in front is not a change");
  assert.equal(t.pickedBy(TABS, "github", "}"), "group:one");
  assert.equal(t.pickedBy(TABS, "github", "x"), null);
});

test("the strip carries each tab's label, count and number key, the first nine only", () => {
  assert.deepEqual(t.strip(TABS).slice(0, 2), [{ value: "all", label: "All", count: 9, kbd: "1" }, { value: "github", label: "GitHub", count: 4, kbd: "2" }]);
  const many = Array.from({ length: 11 }, (_, i) => ({ id: `group:g${i}`, label: `G${i}` }));
  assert.equal(t.strip(many)[9].kbd, undefined);
  assert.deepEqual(t.strip(null), []);
});

test("a group's tab entry makes the selection its to-do screen follows", () => {
  assert.deepEqual(t.selectionFromTab(TABS[2]), { id: "one", name: "One", confirm: ["Ready"] });
  assert.equal(t.selectionFromTab(TABS[0]), null);
  assert.equal(t.selectionFromTab(null), null);
  assert.equal(t.tabEntry(TABS, "archived").label, "Archived");
  assert.equal(t.tabEntry(TABS, "x"), null);
});

test("Clean up falls back to All once the view lists its tabs without it", () => {
  const withCleanup = [...TABS.slice(0, 4), { id: t.TAB_CLEANUP, label: "Clean up", kind: "cleanup", count: 2 }, TABS[4]];
  assert.equal(t.fallback(TABS, t.TAB_CLEANUP), t.TAB_ALL);
  assert.equal(t.fallback(withCleanup, t.TAB_CLEANUP), null, "listed: it stays");
  assert.equal(t.fallback([], t.TAB_CLEANUP), null, "tabs not listed yet: it stays");
  assert.equal(t.fallback(TABS, "group:one"), null, "only Clean up comes and goes");
  assert.deepEqual(t.pickedBy(withCleanup, "group:two", "}"), t.TAB_CLEANUP, "braces step through it");
  assert.equal(t.pickedBy(withCleanup, "all", "5"), t.TAB_CLEANUP, "number keys count it");
});
