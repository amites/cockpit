import assert from "node:assert/strict";
import { test } from "node:test";
import * as b from "../mods/cockpit/board.js";

const card = (path, kind = "pr") => ({ path, key: path, kind, acts: [] });
const SECTIONS = [
  { key: "today", title: "Today", children: [card("/today/a", "brief")] },
  { key: "review", title: "Reviews", children: [card("/review/r1", "review"), { path: "/review/team", kind: "plain", children: [card("/review/team/r2", "review")] }] },
  { key: "prs", title: "Your PRs", children: [] },
  { key: "tickets", title: "Tickets", children: [{ ...card("/tickets/t1", "ticket"), children: [card("/tickets/t1/p", "pr")] }] },
  { key: "snoozed", title: "Snoozed", children: [card("/snoozed/s1", "snoozed")] },
  { key: "cleanup", title: "To clean up", children: [card("/cleanup/w", "worktree")] },
];

test("the layout is the list unless the board was picked, and the toggle flips it", () => {
  assert.equal(b.layoutOf(undefined), b.LAYOUT_LIST);
  assert.equal(b.layoutOf("nonsense"), b.LAYOUT_LIST);
  assert.equal(b.layoutOf(b.LAYOUT_BOARD), b.LAYOUT_BOARD);
  assert.equal(b.toggled(b.LAYOUT_LIST), b.LAYOUT_BOARD);
  assert.equal(b.toggled(undefined), b.LAYOUT_BOARD);
  assert.equal(b.toggled(b.LAYOUT_BOARD), b.LAYOUT_LIST);
  assert.equal(b.INBOX_LAYOUT, "cockpit.inbox.layout");
});

test("the board draws the source tabs; Clean up and Archived stay lists", () => {
  assert.equal(b.boardFor(b.LAYOUT_BOARD, "all"), true);
  assert.equal(b.boardFor(b.LAYOUT_BOARD, "group:acme"), true);
  assert.equal(b.boardFor(b.LAYOUT_BOARD, "cleanup"), false);
  assert.equal(b.boardFor(b.LAYOUT_BOARD, "archived"), false);
  assert.equal(b.boardFor(b.LAYOUT_LIST, "all"), false);
});

test("a column per section in order, snoozed and clean-up left out, a group's rows as the section's cards", () => {
  const cols = b.columnsOf(SECTIONS);
  assert.deepEqual(cols.map((c) => c.key), ["today", "review", "prs", "tickets"]);
  assert.deepEqual(cols[1].cards.map((c) => c.path), ["/review/r1", "/review/team/r2"]);
  assert.deepEqual(cols[3].cards.map((c) => c.path), ["/tickets/t1"], "a ticket is one card, its PRs under it");
  assert.equal(cols[1].tone, b.COLUMN_TONE.review);
  assert.equal(cols[2].cards.length, 0);
});

test("arrows move within a column, across columns that have cards, and down to the snoozed rows", () => {
  const columns = b.columnsOf(SECTIONS).map((c) => c.cards.map((r) => r.path));
  const below = ["/snoozed", "/snoozed/s1"];
  assert.equal(b.boardStep(columns, below, null, "down"), "/today/a", "nothing selected: the first card");
  assert.equal(b.boardStep(columns, below, "/review/r1", "down"), "/review/team/r2");
  assert.equal(b.boardStep(columns, below, "/review/r1", "up"), "/review/r1");
  assert.equal(b.boardStep(columns, below, "/review/team/r2", "down"), "/snoozed", "past the last card, the rows below");
  assert.equal(b.boardStep(columns, below, "/review/team/r2", "right"), "/tickets/t1", "the empty column is stepped over");
  assert.equal(b.boardStep(columns, below, "/tickets/t1", "left"), "/review/r1");
  assert.equal(b.boardStep(columns, below, "/today/a", "left"), "/today/a");
  assert.equal(b.boardStep(columns, below, "/snoozed", "down"), "/snoozed/s1");
  assert.equal(b.boardStep(columns, below, "/snoozed", "up"), "/today/a", "no column to go back to: the first with cards");
  assert.equal(b.boardStep(columns, below, "/snoozed", "up", 3), "/tickets/t1", "back to the column it came down from");
  assert.equal(b.boardStep(columns, below, "/snoozed", "up", 2), "/today/a", "that column is empty: the first with cards");
  assert.equal(b.boardStep(columns, below, "/snoozed/s1", "up", 3), "/snoozed");
  assert.equal(b.boardDir("right"), "right");
  assert.equal(b.boardDir("]"), "right");
  assert.equal(b.boardDir("k"), "up");
  assert.equal(b.boardDir("x"), null);
});
