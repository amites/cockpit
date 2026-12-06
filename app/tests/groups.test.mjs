import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";
import * as g from "../mods/cockpit/groups.js";

/** Values made in a module's own realm, as plain ones to compare. */
const plain = (v) => JSON.parse(JSON.stringify(v));

/** A mod file with every native import stubbed (a native call throws unless `extra` gives it); `hub` replaces hub.js. */
async function load(file, extra = {}, hubStub = null) {
  const context = createContext({ console });
  const imports = { herdr: { ...(extra.herdr ?? {}) }, net: { default: {} }, ...(extra.rest ?? {}) };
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
  if (hubStub) imports["./hub.js"] = hubStub;
  const link = (name) => {
    if (modules.has(name)) return modules.get(name);
    const native = imports[name];
    const module = native
      ? new SyntheticModule(Object.keys(native), function () { for (const [k, v] of Object.entries(native)) this.setExport(k, v); }, { context })
      : new SourceTextModule(sources.get(name), { context, identifier: name });
    modules.set(name, module);
    return module;
  };
  const module = new SourceTextModule(`export * from "${file}"; ${file.includes("hub") ? "" : `export { default } from "${file}";`}`, { context });
  await module.link(link);
  await module.evaluate();
  return module.namespace;
}

const CONFIG = {
  groups: [
    { id: "acme", name: "Acme", todo: { confirmSections: ["Ready for Claude", "Shipping"] } },
    { id: "plain", name: "Plain" },
    { name: "no id" },
    { id: "  " },
  ],
  spaces: [
    "inbox",
    { name: "Acme inbox", app: "inbox", group: "acme", icon: "git-pull-request" },
    { name: "Acme to-do", app: "todo", group: "acme" },
    { name: "Plain to-do", app: "TODO", group: "plain" },
    { name: "Ghost group", app: "inbox", group: "nope" },
    { name: "Bad app", app: "monitor", group: "acme" },
    { name: "No group", app: "inbox" },
    { name: "", app: "inbox", group: "acme" },
    { app: "inbox", group: "acme" },
    { name: "Proto", app: "inbox", group: "__proto__" },
    { name: "Ctor", app: "inbox", group: "constructor" },
    null,
    7,
  ],
};

test("group spaces: objects naming an inbox or to-do app and a configured group are group spaces, the rest are not", async () => {
  const hub = await load("./hub.js");
  const spaces = plain(Object.entries(hub.groupSpaces(CONFIG)));
  assert.deepEqual(spaces.map(([name]) => name), ["Acme inbox", "Acme to-do", "Plain to-do"]);
  const by = Object.fromEntries(spaces);
  assert.deepEqual(by["Acme inbox"], { app: "inbox", group: "acme", groupName: "Acme", confirm: ["Ready for Claude", "Shipping"], icon: "git-pull-request" });
  assert.equal(by["Acme to-do"].app, "todo");
  assert.equal(by["Acme to-do"].icon, null);
  // The default guarded section when the group names none; the app's case does not matter.
  assert.deepEqual(by["Plain to-do"].confirm, ["Ready for Claude"]);
  assert.equal(by["Plain to-do"].app, "todo");
  // No config, no groups, no spaces: nothing.
  assert.deepEqual(plain(Object.entries(hub.groupSpaces({}))), []);
  assert.deepEqual(plain(Object.entries(hub.groupSpaces(null))), []);
  assert.deepEqual(plain(Object.entries(hub.groupSpaces({ spaces: ["inbox"] }))), []);
});

test("pinnedSpaces keeps naming every entry as before, and pinnedConfig adds the group spaces", async () => {
  // install() reads cockpit.json through the same stub: give it an install.
  const read = async (path) => (path.endsWith("cockpit.json") ? JSON.stringify({ home: "/home", cache: "/cache" }) : JSON.stringify(CONFIG));
  const again = await load("./hub.js", { herdr: { readTextFile: read, appHome: () => "/h" } });
  assert.deepEqual(plain(await again.pinnedSpaces()), ["inbox", "Acme inbox", "Acme to-do", "Plain to-do", "Ghost group", "Bad app", "No group", "Proto", "Ctor"]);
  const pinned = await again.pinnedConfig();
  assert.deepEqual(Object.keys(pinned.groups), ["Acme inbox", "Acme to-do", "Plain to-do"]);
  const seen = [];
  const onState = again.followPinnedSpaces({ spawn: (fn) => fn({}) }, (names, _cx, groups) => seen.push([names.length, Object.keys(groups)]));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(plain(seen), [[9, ["Acme inbox", "Acme to-do", "Plain to-do"]]]);
  void onState;
  // A config with no group spaces gives an empty map: nothing in the sidebar changes.
  const plainRead = async (path) => (path.endsWith("cockpit.json") ? JSON.stringify({ home: "/home", cache: "/cache" }) : JSON.stringify({ spaces: ["inbox", { name: "to-do" }] }));
  const plainHub = await load("./hub.js", { herdr: { readTextFile: plainRead, appHome: () => "/h" } });
  assert.deepEqual(plain(await plainHub.pinnedSpaces()), ["inbox", "to-do"]);
  assert.deepEqual(Object.keys((await plainHub.pinnedConfig()).groups), []);
});

const GROUP = {
  name: "Acme",
  projects: [
    { id: "p1", name: "API", sections: [{ id: "s1", name: "Backlog" }, { id: "s2", name: "Ready for Claude" }, { id: "s3", name: "Done" }] },
    { id: "p2", name: "Web", sections: [{ id: "w1", name: "Todo" }] },
  ],
  tasks: [
    { key: "t1", text: "Fix quota", done: false, projectId: "p1", sectionId: "s1", order: 2 },
    { key: "t2", text: "Add usage page", done: false, projectId: "p1", sectionId: "s1", order: 1 },
    { key: "t3", text: "Loose end", done: false, projectId: "p1", sectionId: null, order: 0 },
    { key: "t4", text: "Shipped thing", done: true, projectId: "p1", sectionId: "s3", order: 0 },
    { key: "t5", text: "Dark mode", done: false, projectId: "p2", sectionId: "w1", order: 0 },
  ],
};
const shape = (rows) => rows.map((r) => (r.kind === "task" ? r.task.key : `${r.kind}:${r.name}`));

test("group to-do rows: by project then section, No section first, empty sections kept, done hidden, open tasks in order", () => {
  assert.deepEqual(shape(g.rows(GROUP)), [
    "project:API", "section:No section", "t3", "section:Backlog", "t2", "t1", "section:Ready for Claude", "section:Done",
    "project:Web", "section:Todo", "t5",
  ]);
  // Show done: the done task is listed, after the open ones of its section.
  assert.deepEqual(shape(g.rows(GROUP, true)).slice(0, 10), ["project:API", "section:No section", "t3", "section:Backlog", "t2", "t1", "section:Ready for Claude", "section:Done", "t4", "project:Web"]);
  // A filter keeps matching tasks (any case), drops projects without any, and shows no empty sections.
  assert.deepEqual(shape(g.rows(GROUP, false, "DARK")), ["project:Web", "section:Todo", "t5"]);
  assert.deepEqual(shape(g.rows(GROUP, false, "zzz")), []);
  // No group yet.
  assert.deepEqual(g.rows(null), []);
});

test("group to-do: the cursor's place, a task's move targets", () => {
  const rows = g.rows(GROUP);
  assert.deepEqual(g.placeOf(rows, 2), { project: "p1", section: null });
  assert.deepEqual(g.placeOf(rows, 4), { project: "p1", section: "s1" });
  assert.deepEqual(g.placeOf(rows, 3), { project: "p1", section: "s1" });
  assert.equal(g.placeOf(rows, 0), null);
  assert.deepEqual(g.targets(GROUP, GROUP.tasks[0]).map((s) => s.id), ["s1", "s2", "s3"]);
  assert.deepEqual(g.targets(GROUP, GROUP.tasks[4]).map((s) => s.id), ["w1"]);
});

test("guarded sections ask first, in any case; only a confirmed send carries the armed key", () => {
  const confirm = ["Ready for Claude"];
  assert.equal(g.isGuarded(confirm, "ready for claude "), true);
  assert.equal(g.isGuarded(confirm, "Backlog"), false);
  assert.equal(g.isGuarded([], "Ready for Claude"), false);
  const t = GROUP.tasks[0];
  // Into a guarded section: a confirm, whose send is the move and whose key is move-<task key>.
  const guarded = g.moveStep(GROUP, confirm, t, "s2");
  assert.equal(guarded.kind, "confirm");
  assert.equal(guarded.armed, "move-t1");
  assert.deepEqual(plain(guarded.send), { action: "task_move", args: [t, { sectionId: "s2" }] });
  // Into an ordinary one: sent at once, with no armed key; into its own: nothing.
  const open = g.moveStep(GROUP, confirm, t, "s3");
  assert.equal(open.kind, "send");
  assert.equal(open.armed, undefined);
  assert.equal(g.moveStep(GROUP, confirm, t, "s1").kind, "none");
  assert.equal(g.moveStep(GROUP, [], t, "s2").kind, "send");
  // Adds: guarded section asks, key add-<section id>; no section or an ordinary one sends.
  const add = g.addStep(GROUP, confirm, "acme", { project: "p1", section: "s2" }, "  New  ");
  assert.equal(add.kind, "confirm");
  assert.equal(add.armed, "add-s2");
  assert.deepEqual(plain(add.send), { action: "task_add", args: ["acme", { projectId: "p1", sectionId: "s2", text: "New" }] });
  assert.equal(g.addStep(GROUP, confirm, "acme", { project: "p1", section: "s1" }, "x").kind, "send");
  assert.equal(g.addStep(GROUP, confirm, "acme", { project: "p1", section: null }, "x").send.args[1].sectionId, null);
  assert.equal(g.addStep(GROUP, confirm, "acme", { project: "p1", section: "s1" }, "   ").kind, "none");
  assert.equal(g.addStep(GROUP, confirm, "acme", null, "x").kind, "none");
});

test("the group to-do view sends a guarded move or add armed only after a yes", async () => {
  const sent = [];
  const hub = { request: async (op, fields) => (sent.push(fields), {}), subscribe: () => ({ stop() {} }) };
  const ns = await load("./group-todo.js", { herdr: { shared: () => null } }, hub);
  const GroupTodo = ns.default;
  const toasts = [];
  const cx = { spawn: (fn) => fn(cx), notify() {} };
  const make = () => {
    const v = Object.create(GroupTodo.prototype);
    Object.assign(v, {
      id: "acme", group: plain(GROUP), confirm: ["Ready for Claude"], mode: null, sel: "t1", showDone: false, filter: "",
      toasts: { push: (_cx, text) => toasts.push(text) }, handle: { focus() {} }, editor: { value: () => "New thing", set_value() {}, focus() {} },
    });
    return v;
  };
  const task = plain(GROUP.tasks[0]);
  // Move into the guarded section: nothing is sent until the yes, and the yes carries the armed key.
  let v = make();
  v.pickSection(cx, task, { id: "s2", name: "Ready for Claude" });
  assert.equal(v.mode.kind, "confirm");
  assert.deepEqual(sent, []);
  v.key({ keystroke: "y" }, cx);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(plain(sent), [{ app: "todo", action: "task_move", args: [task, { sectionId: "s2" }], armed: "move-t1" }]);
  // Any other key says no: nothing more is sent.
  sent.length = 0;
  v = make();
  v.pickSection(cx, task, { id: "s2", name: "Ready for Claude" });
  v.key({ keystroke: "n" }, cx);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sent, []);
  assert.equal(v.mode, null);
  // An ordinary section is sent at once and unarmed.
  v = make();
  v.pickSection(cx, task, { id: "s3", name: "Done" });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(plain(sent), [{ app: "todo", action: "task_move", args: [task, { sectionId: "s3" }], armed: null }]);
  // An add into the guarded section asks; the yes sends add-<section id>.
  sent.length = 0;
  v = make();
  v.mode = { kind: "add", place: { project: "p1", section: "s2" } };
  v.commitText(cx);
  assert.equal(v.mode.kind, "confirm");
  assert.deepEqual(sent, []);
  v.answer(cx, true);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(plain(sent), [{ app: "todo", action: "task_add", args: ["acme", { projectId: "p1", sectionId: "s2", text: "New thing" }], armed: "add-s2" }]);
});

test("complete and reopen go through the to-do's task actions; the hub's error shows as a toast", async () => {
  const sent = [];
  const hub = { request: async (_op, fields) => (sent.push(fields), fields.action === "task_complete" ? { error: "needs your confirm: nope" } : { note: "ok" }), subscribe: () => ({ stop() {} }) };
  const GroupTodo = (await load("./group-todo.js", { herdr: { shared: () => null } }, hub)).default;
  const toasts = [];
  const cx = { spawn: (fn) => fn(cx), notify() {} };
  const v = Object.create(GroupTodo.prototype);
  Object.assign(v, { toasts: { push: (_cx, text) => toasts.push(text) } });
  v.toggle(cx, plain(GROUP.tasks[0]));
  v.toggle(cx, plain(GROUP.tasks[3]));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sent.map((s) => s.action), ["task_complete", "task_reopen"]);
  assert.deepEqual(toasts, ["needs your confirm: nope", "ok"]);
});

test("a group space never takes a built-in space's name", async () => {
  const hub = await load("./hub.js");
  const groupSpaces = hub.groupSpaces;
  const config = { groups: [{ id: "acme", name: "Acme", todo: { command: ["x"] } }],
    spaces: [{ name: "inbox", app: "inbox", group: "acme" }, { name: "to-do", app: "todo", group: "acme" }, { name: "acme", app: "inbox", group: "acme" }] };
  assert.deepEqual(plain(Object.keys(groupSpaces(config))), ["acme"]);
});
