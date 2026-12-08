import assert from "node:assert/strict";
import { test } from "node:test";

import { KEEP, draftKey, draftsOf, markdown, prints, viewedOf, withDrafts, withViewed } from "../mods/cockpit/drafts.js";

const API = "/work/acme/api";
const KEY = draftKey(API, "branch", "eng-412-quotas");
const line = (kind, n, code) => [kind, n, n, [[code, "p", false]]];
const QUOTA = { path: "src/quota.rs", added: 2, removed: 1, lines: [["@", 1, 1, [["@@ -10,3 +10,4 @@", "c"]]], line(" ", 10, "fn limit() {"), line("-", 11, "  let max = 100;"), line("+", 11, "  let max = plan.max;"), line("+", 12, "  check(max);")] };
const BANNER = { path: "web/banner.tsx", added: 1, removed: 0, lines: [line("+", 4, "<QuotaBanner />")] };
const COMMENT = { id: "review-1", f: 0, l: 3, path: "src/quota.rs", line: 11, old: false, code: "  let max = plan.max;", text: "Use the constant", stale: false };

test("a review's drafts are kept per repository, scope and branch, never before the repository is known", () => {
  assert.notEqual(draftKey(API, "uncommitted", "eng-412-quotas"), KEY, "uncommitted lines are numbered on another side");
  assert.equal(draftKey(API, "uncommitted", null), draftKey(API, "uncommitted", ""));
  assert.notEqual(draftKey("/r|branch", "b", "x"), draftKey("/r", "branch|b", "x"), "a | in a name never makes two keys one");
  assert.equal(draftKey(null, "branch", "main"), null);
});

test("draft comments survive as where and what, not the view's rows, and none left removes the entry", () => {
  const store = withDrafts({}, KEY, [COMMENT], 1000);
  assert.deepEqual(store[KEY], { comments: [{ path: "src/quota.rs", line: 11, old: false, code: "  let max = plan.max;", text: "Use the constant" }], at: 1000 });
  assert.deepEqual(draftsOf(store, KEY), store[KEY].comments);
  assert.deepEqual(withDrafts(store, KEY, [], 2000), {}, "the last comment sent or cleared drops the entry");
  assert.deepEqual(withDrafts(store, null, [COMMENT]), store, "no repository yet: nothing changes");
});

test("malformed drafts read as none, and only the latest reviews are kept", () => {
  const bad = { [KEY]: { comments: [null, { path: "a", text: "", line: 1 }, { path: "a", text: "ok", line: "x" }, { path: "a", text: "fine", line: 3 }] } };
  assert.deepEqual(draftsOf(bad, KEY).map((c) => c.text), ["fine"]);
  assert.deepEqual(draftsOf({ [KEY]: { comments: "nope" } }, KEY), []);
  let store = {};
  for (let i = 0; i <= KEEP; i++) store = withDrafts(store, draftKey(API, "branch", `b${i}`), [COMMENT], i);
  assert.equal(Object.keys(store).length, KEEP);
  assert.equal(store[draftKey(API, "branch", "b0")], undefined, "the oldest goes first");
});

test("a file marked viewed stays viewed until its diff changes, and files that left the diff are forgotten", () => {
  let store = withViewed({}, KEY, [QUOTA, BANNER], QUOTA, true, 1);
  assert.deepEqual([...viewedOf(store, KEY, [QUOTA, BANNER])], ["src/quota.rs"]);
  store = withViewed(store, KEY, [QUOTA, BANNER], BANNER, true, 2);
  assert.deepEqual([...viewedOf(store, KEY, [QUOTA, BANNER])].sort(), ["src/quota.rs", "web/banner.tsx"]);
  const moved = { ...QUOTA, lines: [...QUOTA.lines, line("+", 13, "  log(max);")] };
  assert.deepEqual([...viewedOf(store, KEY, [moved, BANNER])], ["web/banner.tsx"], "a new line unmarks the file");
  store = withViewed(store, KEY, [BANNER], BANNER, false, 3);
  assert.deepEqual(store, {}, "unmarking the last one drops the entry, and quota.rs left the diff");
  assert.equal(viewedOf({}, null, [QUOTA]).size, 0);
});

test("a large file stays viewed whether its lines are held back or loaded, until its counts or lines move", () => {
  const lines = [line("+", 1, "{"), line("+", 2, '  "free": 100')];
  const held = { path: "data/plans.json", large: true, lines: [], added: 2, removed: 0, total: 2 };
  const loaded = { ...held, large: false, lines };
  let store = withViewed({}, KEY, [held], held, true, 1);
  assert.deepEqual([...viewedOf(store, KEY, [loaded])], ["data/plans.json"], "marked held, read loaded");
  store = withViewed({}, KEY, [loaded], loaded, true, 1);
  assert.deepEqual([...viewedOf(store, KEY, [held])], ["data/plans.json"], "marked loaded, held back again after a reload");
  store = withViewed(store, KEY, [held, BANNER], BANNER, true, 2);
  assert.deepEqual([...viewedOf(store, KEY, [{ ...loaded, lines: [line("+", 1, "{"), line("+", 2, '  "free": 200')] }, BANNER])].sort(), ["web/banner.tsx"], "a mark made with the lines keeps them while held");
  assert.equal(viewedOf(store, KEY, [{ ...held, added: 3 }]).size, 0, "held, a new line still shows in the counts");
});

test("only changed lines count: context around them may move without unmarking the file", () => {
  const store = withViewed({}, KEY, [QUOTA], QUOTA, true, 1);
  const shifted = { ...QUOTA, lines: QUOTA.lines.map((ln) => (ln[0] === " " ? [" ", 20, 20, [["fn limit_for(plan) {", "p", false]]] : ln)) };
  assert.deepEqual([...viewedOf(store, KEY, [shifted])], ["src/quota.rs"]);
  assert.notDeepEqual(prints(QUOTA), prints(BANNER));
});

test("the comments copy as Markdown, grouped by file and in line order", () => {
  const comments = [
    { path: "src/quota.rs", line: 12, old: false, code: "  check(max);", text: "Check before reading" },
    { path: "web/banner.tsx", line: 4, old: false, code: "<QuotaBanner />", text: "Hide it on the free plan\nand in the trial" },
    { path: "src/quota.rs", line: 11, old: true, code: "  let max = `100`;", text: "Keep a default" },
  ];
  const md = markdown({ name: "api", branch: "eng-412-quotas", base: "main", scope: "branch", comments });
  assert.equal(md, [
    "# Review: api (eng-412-quotas)",
    "",
    "3 comments on the branch against main.",
    "",
    "## `src/quota.rs`",
    "",
    "- **Line 11 (removed)**: `let max = '100';`",
    "  Keep a default",
    "- **Line 12**: `check(max);`",
    "  Check before reading",
    "",
    "## `web/banner.tsx`",
    "",
    "- **Line 4**: `<QuotaBanner />`",
    "  Hide it on the free plan",
    "  and in the trial",
    "",
  ].join("\n"));
  assert.match(markdown({ name: "api", scope: "uncommitted", comments: comments.slice(0, 1) }), /1 comment on the uncommitted changes\./);
});
