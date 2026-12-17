import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";

/** inbox.js with every native import stubbed: only the cleanup's own logic runs. `shared` answers the shared state reads. */
async function load(shared = () => "cockpit", written = []) {
  const context = createContext({ console });
  // The theme only colours what take() flashes.
  const theme = () => ({ foreground: "#eeeeee", muted: "#aaaaaa", dim: "#888888", background: "#101010", border: "#333333" });
  const imports = { herdr: { shared, setShared: (k, v) => written.push([k, v]), settings: () => ({}), theme }, net: { default: {} } };
  const sources = new Map(), modules = new Map();
  const folder = new URL("../mods/cockpit/", import.meta.url);
  for (const name of await readdir(folder)) {
    if (!name.endsWith(".js")) continue;
    const text = await readFile(new URL(name, folder), "utf8");
    sources.set(`./${name}`, text);
    for (const match of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*"(herdr|gpui-kit|gpui-base)"/g)) {
      const exports = imports[match[2]] ??= {};
      for (const word of match[1].split(",")) {
        const key = word.trim().split(/\s+as\s+/)[0];
        if (key) exports[key] ??= () => { throw new Error(`unexpected native call: ${key}`); };
      }
    }
  }
  function link(name) {
    if (modules.has(name)) return modules.get(name);
    const native = imports[name];
    const module = native
      ? new SyntheticModule(Object.keys(native), function () {
        for (const [key, value] of Object.entries(native)) this.setExport(key, value);
      }, { context })
      : new SourceTextModule(sources.get(name), { context, identifier: name });
    modules.set(name, module);
    return module;
  }
  const module = new SourceTextModule('export { default } from "./inbox.js";', { context });
  await module.link(link);
  await module.evaluate();
  return module.namespace.default;
}

/** Values made in the module's own realm, as plain ones to compare. */
const plain = (v) => JSON.parse(JSON.stringify(v));

const CLEAR = { path: "/w/api/eng-412", repo: "api", branch: "me/eng-412-quota-model", pr: "https://github.com/acme/api/pull/2190", blockers: [] };
const KEPT = {
  path: "/w/api/eng-413", repo: "api", branch: "me/eng-413-quota-ui", pr: "https://github.com/acme/api/pull/2191",
  blockers: [{ id: "uncommitted", words: "1 uncommitted change" }, { id: "running", words: "Claude Code still runs in it" }, { id: "not_merged", words: "not merged into main" }],
};
const row = (tree) => ({
  key: `worktree:${tree.path}`, kind: "worktree", name: `${tree.repo} ${tree.branch}`, item: tree,
  acts: [
    { label: "remove worktree", key: "D", confirm: `remove-${tree.path}`, call: { fn: "remove_worktree", args: [tree.path] } },
    { label: "go", key: "o", call: { fn: "open_worktree", args: [tree.path] } },
  ],
});

/** An inbox on these worktrees, its hub calls and toasts kept. */
async function inbox(trees, refuse = []) {
  const Inbox = await load();
  const box = Object.create(Inbox.prototype);
  const calls = [], toasts = [];
  Object.assign(box, {
    model: { worktrees: trees }, picked: new Set(), dialog: null,
    toasts: { push: (_cx, text) => toasts.push(text) },
    all: () => trees.map(row),
    call: async (_cx, call, opts) => {
      calls.push([call.fn, call.args, opts?.armed ?? null]);
      return { error: refuse.includes(call.args?.[0]) ? `kept ${call.args[0]}: 1 uncommitted change` : null };
    },
  });
  return { box, calls, toasts };
}

const cx = () => ({ notify: () => {}, spawn: (f) => f(cx()) });

test("a worktree's remove dialog says it goes, or what keeps it and offers nothing to run", async () => {
  const { box, calls } = await inbox([CLEAR, KEPT]);
  box.run(cx(), row(CLEAR), row(CLEAR).acts[0]);
  assert.equal(box.dialog.title, "Remove this worktree?");
  assert.deepEqual(plain(box.dialog.lines), [{ text: "Goes: api me/eng-412-quota-model, its folder deleted; its branch too once git counts it merged" }]);
  assert.equal(box.dialog.confirm, "remove");
  await box.dialog.run(cx());
  assert.deepEqual(plain(calls), [["remove_worktree", ["/w/api/eng-412"], "remove-/w/api/eng-412"]]);
  box.run(cx(), row(KEPT), row(KEPT).acts[0]);
  assert.deepEqual([box.dialog.title, box.dialog.confirm], ["This worktree is kept", null]);
  assert.deepEqual(plain(box.dialog.lines), [{ text: "Stays: api me/eng-413-quota-ui (1 uncommitted change, Claude Code still runs in it, not merged into main)", tone: "warning" }]);
});

test("a batch cleanup removes only what nothing keeps, and says why the rest stays", async () => {
  const { box, calls } = await inbox([CLEAR, KEPT]);
  box.picked = new Set([`worktree:${CLEAR.path}`, `worktree:${KEPT.path}`]);
  box.runShared(cx(), "remove worktree", "D");
  assert.equal(box.dialog.title, "Remove 1 worktree?");
  assert.deepEqual(plain(box.dialog.lines.map((l) => l.text)), [
    "Goes: api me/eng-412-quota-model, its folder deleted; its branch too once git counts it merged",
    "Stays: api me/eng-413-quota-ui (1 uncommitted change, Claude Code still runs in it, not merged into main)",
  ]);
  await box.dialog.run(cx());
  assert.deepEqual(plain(calls.map(([fn, args]) => [fn, args])), [["remove_worktree", ["/w/api/eng-412"]]]);
  box.picked = new Set([`worktree:${KEPT.path}`]);
  box.runShared(cx(), "remove worktree", "D");
  assert.deepEqual([box.dialog.title, box.dialog.description, box.dialog.confirm], ["Nothing to remove", "Every picked worktree is kept.", null]);
});

test("any other shared action runs on every picked worktree, kept ones included", async () => {
  const { box, calls } = await inbox([CLEAR, KEPT]);
  box.picked = new Set([`worktree:${CLEAR.path}`, `worktree:${KEPT.path}`]);
  box.runShared(cx(), "go", "o");
  await box.dialog.run(cx());
  assert.deepEqual(plain(calls.map(([fn, args]) => [fn, args[0]])), [["open_worktree", CLEAR.path], ["open_worktree", KEPT.path]]);
});

test("a batch says how many went and what refused the rest", async () => {
  const { box, toasts } = await inbox([CLEAR, KEPT], [CLEAR.path]);
  const acts = [CLEAR, { ...KEPT, blockers: [] }].map((t) => [row(t), row(t).acts[0]]);
  await box.runActs(cx(), "remove worktree", acts);
  assert.deepEqual(toasts, ["remove worktree: 1 done, 1 refused"]);
});

test("after a merge, the toast offers its worktree's removal, or says what keeps it besides the merge", async () => {
  const { box, toasts } = await inbox([CLEAR, KEPT]);
  assert.equal(box.cleanupAction({ fn: "merge", args: [CLEAR.pr] }, "api#2190 joined the merge queue"), undefined, "a place in the queue is no merge");
  const clear = box.cleanupAction({ fn: "merge", args: [CLEAR.pr] }, "merged api#2190 (squash): its worktree is in To clean up");
  assert.equal(clear.label, "Remove worktree");
  clear.onClick(null, cx());
  assert.equal(box.dialog.title, "Remove this worktree?");
  assert.equal(box.dialog.confirm, "remove");
  const kept = box.cleanupAction({ fn: "merge", args: [KEPT.pr] }, "merged api#2191 (squash): its worktree is in To clean up");
  assert.equal(kept.label, "Why kept");
  kept.onClick(null, cx());
  assert.deepEqual(toasts, ["Worktree kept: 1 uncommitted change, Claude Code still runs in it"]);
  assert.equal(box.cleanupAction({ fn: "rerun", args: [CLEAR.pr] }, "merged"), undefined);
});

test("a merged session's worktree is asked about as ending its session first", async () => {
  const { box, calls } = await inbox([CLEAR, KEPT]);
  const alert = { key: "alert:session:w7", kind: "alert", name: "session on merged api me/x" };
  const act = { label: "remove worktree", key: "D", confirm: "close-w7", call: { fn: "close_space", args: ["w7", "merged api me/x", true] } };
  box.run(cx(), alert, act);
  assert.deepEqual([box.dialog.title, box.dialog.description, box.dialog.confirm], ["Remove this worktree?", "session on merged api me/x: ends the session in it, then deletes its folder; its branch too once git counts it merged.", "remove"]);
  await box.dialog.run(cx());
  assert.deepEqual(plain(calls), [["close_space", ["w7", "merged api me/x", true], "close-w7"]]);
});

test("a tab switch asks the hub for that tab's rows, and a legacy group screen keeps its source", async () => {
  const state = { "cockpit.inbox.tab": null };
  const written = [];
  const Inbox = await load((key) => state[key], written);
  const box = Object.create(Inbox.prototype);
  const asked = [];
  Object.assign(box, {
    tab: null, source: null, group: "feature", model: { tabs: [{ id: "all" }, { id: "github" }, { id: "group:acme" }, { id: "archived" }] },
    picked: new Set(), seenNow: new Set(), details: new Map(), filter: "", search: { set_value() {} },
    subscribe() { asked.push(plain(this.viewArgs())); },
  });
  assert.deepEqual(plain(box.viewArgs()), { group: "feature" }, "no tab picked: the hub's own default");
  assert.equal(box.activeTab(), "github", "the strip shows the GitHub tab for that default");
  // Picking a tab shares it and resubscribes with it.
  state["cockpit.inbox.tab"] = "group:acme";
  box.setTab("group:acme", cx());
  assert.deepEqual(written, [["cockpit.inbox.tab", "group:acme"]]);
  assert.deepEqual(asked, [{ group: "feature", tab: "group:acme" }]);
  assert.equal(box.model, null, "the rows of the other tab are not shown while the new ones load");
  // The same tab again asks nothing more; another tab changed elsewhere (the sidebar, a command) is followed.
  box.followTab(cx());
  assert.equal(asked.length, 1);
  state["cockpit.inbox.tab"] = "archived";
  box.followTab(cx());
  assert.deepEqual(asked.at(-1), { group: "feature", tab: "archived" });
  // A legacy group screen follows its source alone, whatever tab is shared.
  box.source = "acme";
  assert.deepEqual(plain(box.viewArgs()), { group: "feature", source: "acme" });
  assert.equal(box.pickedTab(), null);
});

const SNOOZED_ROW = { key: "https://github.com/acme/api/pull/7", path: "/snoozed/https://github.com/acme/api/pull/7", kind: "snoozed", name: "api#7", acts: [], item: { url: "https://github.com/acme/api/pull/7", hidden: "snoozed" } };
const SECTIONS = [
  { key: "review", path: "/review", kind: "plain", title: "Review", expand: true, acts: [], children: [{ key: "r1", path: "/review/r1", kind: "review", name: "web#1", acts: [], item: {} }] },
  { key: "snoozed", path: "/snoozed", kind: "plain", title: "Snoozed", expand: false, acts: [], children: [SNOOZED_ROW] },
  { key: "work", path: "/work", kind: "plain", title: "Work", expand: true, acts: [], children: [{ key: "p1", path: "/work/p1", kind: "pr", name: "api#1", acts: [], item: {} }] },
];
const TABS = [{ id: "all", label: "All", count: 2 }, { id: "archived", label: "Archived", count: 0 }];

/** An inbox on a model the hub sent, with the shared state these keys hold. */
async function boxOn(state, model) {
  const written = [];
  const Inbox = await load((key) => state[key], written);
  const box = Object.create(Inbox.prototype);
  Object.assign(box, {
    model: null, tab: state["cockpit.inbox.tab"] ?? null, filter: "", folds: new Map(), unfolded: new Set(), picked: new Set(), pending: new Map(),
    seenNow: new Set(), flashes: { start() {} }, toasts: { push() {} }, source: null, followTab() {}, settle() {},
  });
  box.take(model, cx());
  return { box, written };
}

test("a tab's snoozed PRs come last, folded, and stay out of its other sections", async () => {
  const { box } = await boxOn({}, { state: "ok", tabs: TABS, sections: SECTIONS });
  const sections = box.model.sections;
  assert.equal(sections.at(-1).key, "snoozed");
  assert.equal(box.isOpen(sections.at(-1)), false, "folded until opened");
  assert.ok(!sections.slice(0, -1).some((s) => JSON.stringify(s).includes(SNOOZED_ROW.key)));
  box.toggleFold(sections.at(-1));
  assert.ok(box.visible().some((v) => v.row.kind === "snoozed"), "a click on its heading opens it");
});

test("the board is the person's pick, toggled for every screen, and leaves Clean up and Archived as lists", async () => {
  const state = { "cockpit.inbox.layout": "board", "cockpit.inbox.tab": "all" };
  const { box, written } = await boxOn(state, { state: "ok", tabs: TABS, sections: SECTIONS });
  assert.equal(box.boardOn(), true);
  assert.deepEqual(plain(box.selectable().map((r) => r.path)), ["/review/r1", "/work/p1", "/snoozed"], "the cards, then the folded snoozed heading");
  assert.equal(box.sel, "/review/r1");
  box.boardMove("right");
  assert.equal(box.sel, "/work/p1");
  box.boardMove("down");
  assert.equal(box.sel, "/snoozed");
  box.boardMove("up");
  assert.equal(box.sel, "/work/p1", "back up to the column it came from");
  box.boardMove("down");
  box.toggleLayout(cx());
  assert.deepEqual(plain(written.at(-1)), ["cockpit.inbox.layout", "list"]);
  box.tab = "archived";
  assert.equal(box.boardOn(), false);
  box.filter = "api";
  box.tab = "all";
  assert.equal(box.boardOn(), false, "a filter lists");
});

test("Clean up, once nothing is left to clean, hands the screen to All", async () => {
  const written = [];
  const Inbox = await load((key) => ({ "cockpit.inbox.tab": "cleanup" })[key], written);
  const box = Object.create(Inbox.prototype);
  let moved = null;
  Object.assign(box, { tab: "cleanup", filter: "", folds: new Map(), unfolded: new Set(), picked: new Set(), flashes: { start() {} }, source: null, settle() {}, setTab: (id) => (moved = id) });
  box.take({ state: "ok", tabs: TABS, sections: [] }, cx());
  assert.equal(moved, "all");
  moved = null;
  box.take({ state: "ok", tabs: [...TABS, { id: "cleanup", label: "Clean up", count: 1 }], sections: [] }, cx());
  assert.equal(moved, null, "listed: it stays");
});
