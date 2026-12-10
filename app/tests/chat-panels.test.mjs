// Cockpit Chat's side panel belongs to the chat's subject: open or closed, its child and the editor's tabs come and go
// with the agent in front, on a stand-in Herdr that applies the layout commands to the shipped layout file.
import assert from "node:assert/strict";
import { readFile, readdir, mkdtemp, mkdir, writeFile, utimes, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test as nodeTest } from "node:test";

// A test waiting on a write or save that never lands fails in seconds rather than holding the run.
const test = (name, fn, options = {}) => nodeTest(name, { timeout: 10_000, ...options }, fn);

const MODS = new URL("../mods/cockpit/", import.meta.url);
const CHAT = "cockpit-chat";
const A = "t41";
const B = "t42";
const C = "t45";
const BLANK = "start:";
const README = "/acme/api/README.md";
const NOTES = "/acme/api/notes.md";
const MAIN = "/acme/api/main.go";
const APP = "/app";
const UNSAVED = `${APP}/data/cockpit/unsaved/`;

/** A node of a layout tree by id (the first one: the reading layout names two nodes `work`). */
function find(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const c of [...(node.children ?? []), ...(node.floating ?? [])]) {
    const found = find(c, id);
    if (found) return found;
  }
  return null;
}

async function fixture({ layoutName = CHAT, disk = {}, ages = {}, app = APP, shell = null } = {}) {
  // Every file name the shell was asked to remove.
  const removed = [];
  // Every path read, and how many days ago each file of the app folder was last touched (none: today).
  const reads = [];
  const tree = JSON.parse(await readFile(new URL(`../layouts/${layoutName}.json`, import.meta.url), "utf8"));
  const calls = [], writes = [], saves = [];
  // With `lag` on, Herdr applies the layout commands only when the test flushes them, as the window does a moment later.
  const layoutLag = { on: false, queue: [] };
  const state = new Map(Object.entries({ layout: layoutName, "cockpit.app": "chat" }));
  const apply = (name, args) => {
    const node = args.id ? find(tree, args.id) : null;
    if (name === "layout.hide" && node) node.hidden = true;
    if (name === "layout.show" && node) node.hidden = false;
    if (name === "layout.select") {
      const stack = find(tree, args.stack);
      if (stack) stack.active = args.child;
    }
  };
  const run = (name, args = {}) => {
    calls.push([name, args]);
    if (layoutLag.on && name.startsWith("layout.")) layoutLag.queue.push(() => apply(name, args));
    else apply(name, args);
    return null;
  };
  // An editor's text as Herdr's editor state holds it.
  let ctx = null;
  const editorState = ({ value }) => {
    let text = value;
    const handlers = {};
    return { value: () => text, set_value: (t) => ((text = t), handlers.change?.({}, ctx)), on: (name, f) => (handlers[name] = f), release() {}, focus() {}, set_selected_range() {} };
  };
  const element = () => {
    const made = [];
    const el = new Proxy({}, { get: (_t, name) => (name === "made" ? made : (...a) => (made.push([name, ...a]), el)) });
    return el;
  };
  const context = createContext({ console });
  const imports = {
    herdr: {
      run,
      layout: () => tree,
      shared: (key) => state.get(key) ?? null,
      setShared: (key, value) => (writes.push(key), state.set(key, value)),
      spaces: () => [],
      agents: () => [A, B, C].map((address) => ({ address, tab: `tab-${address}` })),
      focused: () => null,
      panes: () => [],
      notify: () => null,
      keys: () => [],
      readTextFile: async (path) => (reads.push(path), path in disk ? disk[path] : null),
      // A project file's write the test lands by hand, refused when the file moved on from what the editor read; the
      // app folder's own (unsaved.js) land at once, a new file only.
      writeTextFile: (path, text, original) =>
        path.startsWith(`${APP}/`)
          ? path in disk || original !== null ? Promise.reject(new Error("exists")) : ((disk[path] = text), Promise.resolve(null))
          : new Promise((resolve, reject) => saves.push({ path, text, land: () => (disk[path] !== original ? reject(new Error("changed on disk")) : ((disk[path] = text), resolve())) })),
      // The shell scripts unsaved.js runs, on the folder `$1`: make it and list it, or remove files from it.
      exec: async (bin, args = []) => {
        if (shell) return shell(bin, args);
        const [, script, , dir, ...rest] = args;
        if (/mkdir/.test(script ?? "")) {
          const names = Object.keys(disk).filter((p) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/"));
          const lines = names.flatMap((p) => [`size ${disk[p].length} ${p.slice(dir.length + 1)}`, ...((ages[p] ?? 0) > 7 ? [`old ${p.slice(dir.length + 1)}`] : [])]);
          return { code: 0, stdout: lines.join("\n"), stderr: "" };
        }
        if (/rm -f/.test(script ?? "")) return removed.push(...rest), rest.forEach((name) => delete disk[`${dir}/${name}`]), { code: 0, stdout: "", stderr: "" };
        return { code: 128, stdout: "", stderr: "fatal: not a git repository" };
      },
      appHome: () => app,
      settings: () => ({}),
      props: () => ({}),
      // No folder is watched: the tests read files again only where the editor asks for it.
      watchFolder: async () => {
        throw new Error("not watched");
      },
      window: () => ({ platform: "macos", titlebar: "none", fullscreen: false }),
      theme: () => ({ foreground: "#ededed", background: "#1e1e1e", hover: "#2a2a2a", muted: "#a0a0a0", dim: "#707070", border: "#333333" }),
    },
    "gpui-kit": { div: element },
    "gpui-base": { h_flex: element, v_flex: element, EditorState: { new: editorState }, InputState: { new: () => ({ on() {}, value: () => "", set_value() {} }) } },
    "./hub.js": { subscribe: () => ({ stop() {}, park() {} }), sleep: () => new Promise(() => {}), act: async () => ({}), view: async () => null, remoteMachine: () => null, openUrl: () => {}, tool: async (name) => name, shellScript: (script) => script },
  };
  const sources = new Map(), modules = new Map();
  for (const name of await readdir(MODS)) {
    if (!name.endsWith(".js")) continue;
    const text = await readFile(new URL(name, MODS), "utf8");
    sources.set(`./${name}`, text);
    for (const match of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*"(herdr|gpui-kit|gpui-base)"/g)) {
      const exports = (imports[match[2]] ??= {});
      for (const word of match[1].split(",")) {
        const key = word.trim().split(/\s+as\s+/)[0];
        exports[key] ??= () => { throw new Error(`unexpected native call: ${key}`); };
      }
    }
  }
  function load(name) {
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
  const module = new SourceTextModule('export * as commands from "./commands.js"; export { default as Code, openCode, CODE_PANEL } from "./code.js"; export { default as Chat } from "./chat.js"; export { openPlan } from "./agentsui.js"; export * as unsaved from "./unsaved.js";', { context });
  await module.link(load);
  await module.evaluate();
  const ns = module.namespace;
  const work = [];
  // Timers fire when the test says: `fire()` runs every one waiting.
  const timers = [];
  const cx = (ctx = { notify() {}, spawn: (f) => work.push(f(cx)), timer: { after: (_ms, f) => (timers.push(f), { cancel() {} }) } });
  const fire = () => timers.splice(0).forEach((f) => f(cx));
  // The side panel's editor as the layout holds it, its tabs drawn by `followSubject`, which render runs first.
  const editor = Object.create(ns.Code.prototype);
  Object.assign(editor, { panel: true, key: "panel", docs: new Map(), tabs: [], active: null, shownAt: null, subject: null, away: new Map(), matches: [], at: -1, cx });
  // A document as the editor holds one once loaded: `value` is its text in the editor.
  const opened = (file, text, original = text) => {
    let value = text;
    const d = editor.doc(file);
    Object.assign(d, { loaded: true, original, dirty: value !== original, released: false, code: { value: () => value, set_value: (t) => (value = t), release: () => (d.released = true) } });
    return d;
  };
  // The chat as the layout holds it, following one subject at a time.
  const chat = Object.create(ns.Chat.prototype);
  let typed = "";
  Object.assign(chat, { drafts: new Map(), sends: new Map(), edits: new Map(), typedPicks: new Map(), files: [], target: undefined, model: { row: () => null, value: null }, input: { value: () => typed, set_value: (t) => (typed = t), focus() {} } });
  // A copy of the panel's editor made anew, as the layout makes one.
  const fresh = () => {
    const made = new ns.Code();
    made.init({ panel: true }, cx);
    return made;
  };
  const flush = () => layoutLag.queue.splice(0).forEach((f) => f());
  return { ...ns, tree, state, calls, writes, saves, disk, reads, removed, layoutLag, flush, cx, editor, chat, opened, fresh, node: (id) => find(tree, id), open: (key) => chat.open(key, cx), fire, settled: async () => {
    for (let i = 0; i < 5; i++) await Promise.all(work.splice(0));
  } };
}

/** The editor's tabs as files, the shown one marked, as plain values of this realm. */
const tabsOf = (editor) => [...editor.tabs.map((t) => (t.file === editor.active ? `*${t.file}` : t.file))];
const shownPanel = (f) => (f.node("panel").hidden ? "closed" : f.node("panel-body").active);

test("another subject in front puts the panel away; one with nothing kept starts closed", async () => {
  const f = await fixture();
  f.open(A);
  f.commands.openPanel("search");
  assert.equal(shownPanel(f), "search");
  f.open(B);
  assert.equal(shownPanel(f), "closed", "B has no panel of its own");
  assert.equal(f.state.get("cockpit.panel.open"), false, "the flag says so, so the drawer is there");
  f.open(BLANK);
  assert.equal(shownPanel(f), "closed", "the start box counts as a subject with no panel");
});

test("coming back restores the subject's child and its editor's tabs", async () => {
  const f = await fixture();
  f.open(A);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  await f.openCode(NOTES, { temporary: true });
  f.editor.followSubject(f.cx);
  f.editor.follow();
  assert.equal(shownPanel(f), "code");
  assert.deepEqual(tabsOf(f.editor), [README, `*${NOTES}`]);
  f.open(B);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  assert.deepEqual(tabsOf(f.editor), [], "B's editor has no tabs");
  f.commands.openPanel("search");
  assert.equal(shownPanel(f), "search");
  f.open(A);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  assert.equal(shownPanel(f), "code");
  assert.deepEqual(tabsOf(f.editor), [README, `*${NOTES}`], "A's tabs, the shown one and the temporary one as they were");
  assert.equal(f.editor.tabs[1].temporary, true);
  f.open(B);
  assert.equal(shownPanel(f), "search", "B's panel comes back on its own child");
  // The file A opened last, and what its Close goes back to, are A's again.
  f.open(A);
  f.editor.followSubject(f.cx);
  assert.equal(f.state.get(f.CODE_PANEL).file, NOTES);
  assert.equal(f.state.get(f.CODE_PANEL).back.open, false, "its Close closes A's panel, as it was before A's first file");
});

test("unsaved edits stay with their subject's tab and come back dirty", async () => {
  const f = await fixture({ disk: { [README]: "# api\n" } });
  f.open(A);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  const d = f.opened(README, "# api\nhalf written\n", "# api\n");
  assert.equal(d.dirty, true);
  f.open(B);
  f.editor.followSubject(f.cx);
  await f.openCode(MAIN);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  assert.deepEqual(tabsOf(f.editor), [`*${MAIN}`]);
  assert.equal(d.released, false, "the put-away document is kept, not released");
  f.open(A);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  await f.settled();
  const back = f.editor.docs.get(README);
  assert.equal(back, d, "the same document, edits and cursor included");
  assert.equal(back.dirty, true);
  assert.equal(back.code.value(), "# api\nhalf written\n");
  assert.equal(back.notice ?? null, null, "unchanged on disk: no bar");
  assert.deepEqual(tabsOf(f.editor), [`*${README}`]);
  f.editor.close();
  assert.equal(d.released, true, "closing the editor releases every subject's documents");
});

test("a file changed on disk while its subject was away comes back with the bar, edits kept", async () => {
  const disk = { [README]: "# api\n" };
  const f = await fixture({ disk });
  f.open(A);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  const d = f.opened(README, "# mine\n", "# api\n");
  f.open(B);
  f.editor.followSubject(f.cx);
  disk[README] = "# the agent's\n";
  f.open(A);
  f.editor.followSubject(f.cx);
  await f.settled();
  assert.equal(d.code.value(), "# mine\n");
  assert.equal(d.notice?.kind, "changed");
});

test("a subject not yet seen in this run gets the tabs it had open, without its last file opened again", async () => {
  const f = await fixture();
  f.state.set("cockpit.panel.subjects", { [C]: { open: true, child: "code", tabs: [{ file: README, temporary: false }, { file: NOTES, temporary: false }], active: README, code: { file: NOTES, at: 5 } } });
  f.open(A);
  f.open(C);
  assert.equal(shownPanel(f), "code");
  f.editor.followSubject(f.cx);
  f.editor.follow();
  assert.deepEqual(tabsOf(f.editor), [`*${README}`, NOTES]);
});

test("the first subject of a run takes the panel as it finds it", async () => {
  const f = await fixture();
  f.node("panel").hidden = false;
  f.node("panel-body").active = "review";
  f.open(A);
  assert.equal(shownPanel(f), "review");
  assert.equal(f.calls.filter(([n]) => n.startsWith("layout.")).length, 0, "nothing moved");
});

test("no agent in view leaves the panel to the last subject: a tab settling does not close and reopen it", async () => {
  const f = await fixture();
  f.open(A);
  f.commands.openPanel("show");
  f.chat.watch(null, f.cx);
  assert.equal(shownPanel(f), "show");
  f.chat.watch(A, f.cx);
  assert.equal(shownPanel(f), "show");
  assert.equal(f.calls.filter(([n]) => n === "layout.hide").length, 0);
});

test("a plan opened for an agent not in front opens with that agent, not over the one in front", async () => {
  const f = await fixture();
  f.open(A);
  f.openPlan({ address: B, terminal: `app:${B}` }, "plan-b-1");
  assert.equal(shownPanel(f), "closed", "A's panel stays as it was");
  assert.equal(f.calls.some(([n]) => n === "cockpit.doc:plan-b-1"), false);
  f.open(B);
  assert.equal(shownPanel(f), "show", "B comes in front with its plan beside it");
  assert.equal(f.state.get("cockpit.show.pending").name, "plan-b-1");
  // The agent already in front opens it at once, as before.
  f.openPlan({ address: B, terminal: `app:${B}` }, "plan-b-2");
  assert.equal(f.calls.at(-1)[0], "cockpit.doc:plan-b-2");
});

test("the Cockpit layout's panel is global, as before: nothing follows a subject there", async () => {
  const f = await fixture({ layoutName: "cockpit" });
  f.commands.openPanel("files");
  const shown = shownPanel(f);
  const before = f.calls.length;
  assert.equal(f.commands.panelFollows(A), false);
  assert.equal(f.commands.panelFollows(B), false);
  assert.equal(f.calls.length, before, "no layout command");
  assert.equal(shownPanel(f), shown);
  assert.equal(f.state.get("cockpit.panel.subjects") ?? null, null);
  assert.equal(f.commands.panelLater(B, "show"), false, "a plan opens the panel at once");
  f.editor.tabs = [{ file: README, temporary: false }];
  f.editor.followSubject(f.cx);
  assert.deepEqual(tabsOf(f.editor), [README], "an editor outside Cockpit Chat keeps its tabs");
});

/** Brings `key` in front and lets the editor draw once. */
function front(f, key, editor = f.editor) {
  f.open(key);
  editor.followSubject(f.cx);
  editor.follow();
}

test("giving the panel to the subject it already belongs to moves nothing and writes nothing", async () => {
  const f = await fixture();
  f.open(A);
  f.open(B);
  f.commands.openPanel("search");
  const calls = f.calls.length, writes = f.writes.length;
  for (let i = 0; i < 3; i++) assert.equal(f.commands.panelFollows(B), false);
  assert.equal(f.calls.length, calls, "no layout command");
  assert.equal(f.writes.length, writes, "no shared write");
});

test("a save-then-close landing after a switch closes the tab of the subject it was for, never the same file's in front", async () => {
  const disk = { [README]: "# api\n" };
  const f = await fixture({ disk });
  front(f, A);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  const a = f.opened(README, "# a\n", "# api\n");
  f.editor.closeTab(README, f.cx);
  assert.equal(a.notice.kind, "closing");
  f.editor.save(f.cx, a);
  front(f, B);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  const b = f.opened(README, "# b\n", "# api\n");
  f.editor.save(f.cx, b);
  assert.equal(f.saves.length, 2, "A's save in flight does not hold up B's");
  f.saves[0].land();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(tabsOf(f.editor), [`*${README}`], "B's tab stays");
  assert.equal(f.editor.docs.get(README), b);
  assert.equal(b.dirty, true, "B's edits stay unsaved until its own save lands");
  front(f, A);
  assert.deepEqual(tabsOf(f.editor), [], "A's tab closed as asked");
  assert.equal(a.released, true);
});

test("subjects away longest let their documents go, their unsaved text kept and back as unsaved", async () => {
  const disk = { [README]: "# api\n", [MAIN]: "package main\n" };
  const f = await fixture({ disk });
  front(f, A);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  const clean = f.opened(MAIN, "package main\n");
  f.editor.add({ file: MAIN });
  const dirty = f.opened(README, "# mine\n", "# api\n");
  front(f, `t${99}`);
  // Not written out yet, A keeps its documents however many come after.
  for (let i = 0; i < 14; i++) front(f, `t${100 + i}`);
  assert.equal(f.editor.away.has(A), true);
  await f.settled();
  for (let i = 0; i < 14; i++) front(f, `t${200 + i}`);
  assert.ok(f.editor.away.size <= 12, "at most 12 subjects' documents stay open");
  assert.equal(f.editor.away.has(A), false);
  assert.equal(clean.released, true);
  assert.equal(dirty.released, true);
  front(f, A);
  assert.deepEqual(tabsOf(f.editor), [README, `*${MAIN}`]);
  const d = f.editor.doc(README);
  f.editor.load(d, f.cx);
  await f.settled();
  assert.equal(d.code.value(), "# mine\n");
  assert.equal(d.dirty, true);
  assert.equal(d.notice ?? null, null);
});

test("an editor made anew gets the subject's unsaved text back, with the bar when the file moved on", async () => {
  for (const moved of [false, true]) {
    const disk = { [README]: "# api\n" };
    const f = await fixture({ disk });
    front(f, A);
    const old = f.fresh();
    old.followSubject(f.cx);
    await f.openCode(README);
    old.follow();
    old.load(old.current(), f.cx);
    await f.settled();
    old.current().code.set_value("# half written\n");
    assert.equal(old.current().dirty, true);
    old.close();
    await f.settled();
    if (moved) disk[README] = "# the agent's\n";
    const made = f.fresh();
    assert.deepEqual(tabsOf(made), [`*${README}`]);
    const d = made.current();
    made.load(d, f.cx);
    await f.settled();
    assert.equal(d.code.value(), "# half written\n");
    assert.equal(d.dirty, true);
    assert.equal(d.notice?.kind ?? null, moved ? "changed" : null);
  }
});

test("an editor made anew after a switch takes the subject in front's tabs; the one before keeps its own", async () => {
  const f = await fixture();
  front(f, A);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  // B comes in front with the editor not drawn, and the layout makes a new one.
  f.open(B);
  const made = f.fresh();
  assert.deepEqual(tabsOf(made), [], "B's own: none");
  assert.deepEqual([...f.state.get("cockpit.panel.subjects")[A].tabs.map((t) => t.file)], [README], "A's are kept under A");
  f.open(A);
  made.followSubject(f.cx);
  assert.deepEqual(tabsOf(made), [`*${README}`]);
});

test("A to B to C before the layout catches up keeps what each was given, not what the layout still showed", async () => {
  const f = await fixture();
  f.open(A);
  f.open(B);
  f.commands.openPanel("review");
  f.open(A);
  f.commands.openPanel("search");
  assert.equal(shownPanel(f), "search");
  f.layoutLag.on = true;
  f.open(B);
  f.open(C);
  f.flush();
  assert.equal(shownPanel(f), "closed", "C has none");
  f.layoutLag.on = false;
  f.open(B);
  assert.equal(shownPanel(f), "review", "B's own, not A's search the layout showed when B left");
  f.open(A);
  assert.equal(shownPanel(f), "search");
});

test("a plan opened before the chat has a subject waits for its agent rather than opening over the chat", async () => {
  const f = await fixture();
  f.openPlan({ address: B, terminal: `app:${B}` }, "plan-b-1");
  assert.equal(shownPanel(f), "closed");
  assert.equal(f.calls.some(([n]) => n.startsWith("cockpit.doc:")), false);
  f.open(B);
  assert.equal(shownPanel(f), "show");
});

/** The unsaved text files in the app folder. */
const bufferFiles = (f) => Object.keys(f.disk).filter((p) => p.startsWith(UNSAVED));

test("unsaved text is written to files a moment after the last key, and shared state names them, never holds them", async () => {
  const disk = { [README]: "# api\n" };
  const f = await fixture({ disk });
  front(f, A);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  const d = f.editor.current();
  f.editor.load(d, f.cx);
  await f.settled();
  d.code.set_value("# a secret draft\n");
  assert.equal(bufferFiles(f).length, 0, "nothing written while typing");
  f.fire();
  await f.settled();
  const kept = f.state.get("cockpit.panel.subjects")[A];
  assert.equal(kept.dirty.length, 1);
  assert.equal(f.disk[`${UNSAVED}${kept.dirty[0].ref}.text`], "# a secret draft\n");
  assert.equal(f.disk[`${UNSAVED}${kept.dirty[0].ref}.base`], "# api\n");
  assert.equal(JSON.stringify(f.state.get("cockpit.panel.subjects")).includes("secret"), false);
  // Typed again: the new text under a new ref, the old files gone.
  d.code.set_value("# a second draft\n");
  f.fire();
  await f.settled();
  assert.equal(bufferFiles(f).length, 2);
  assert.equal(Object.values(f.disk).includes("# a secret draft\n"), false);
  // Saved: nothing kept as unsaved.
  f.editor.save(f.cx, d);
  f.saves.at(-1).land();
  await f.settled();
  assert.deepEqual([...f.state.get("cockpit.panel.subjects")[A].dirty], []);
  assert.equal(bufferFiles(f).length, 0);
});

test("a restored unsaved file whose file is gone, closed from its bar, stays closed with its text removed", async () => {
  const disk = { [README]: "# api\n", [NOTES]: "notes\n" };
  const f = await fixture({ disk });
  front(f, A);
  const old = f.fresh();
  old.followSubject(f.cx);
  await f.openCode(NOTES);
  old.follow();
  old.load(old.current(), f.cx);
  await f.settled();
  old.current().code.set_value("notes, half done\n");
  old.close();
  await f.settled();
  assert.equal(bufferFiles(f).length, 2);
  // Not loaded again yet, its tab asks before closing.
  const made = f.fresh();
  made.closeTab(NOTES, f.cx);
  assert.deepEqual(tabsOf(made), [`*${NOTES}`], "not closed silently");
  assert.equal(made.doc(NOTES).notice.kind, "closing");
  delete disk[NOTES];
  made.load(made.current(), f.cx);
  await f.settled();
  assert.equal(made.current().error, "gone");
  made.closeTab(NOTES, f.cx, true);
  await f.settled();
  f.open(B);
  made.followSubject(f.cx);
  f.open(A);
  made.followSubject(f.cx);
  await f.settled();
  assert.deepEqual(tabsOf(made), []);
  assert.deepEqual([...f.state.get("cockpit.panel.subjects")[A].dirty], []);
  assert.equal(bufferFiles(f).length, 0);
  const again = f.fresh();
  assert.deepEqual(tabsOf(again), [], "nor on an editor made anew");
});

test("unsaved text past 5 MB in all stays in memory only", async () => {
  const f = await fixture();
  const big = "x".repeat(900 * 1024);
  const refs = [];
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (let i = 0; i < 3; i++) refs.push(await f.unsaved.keepBuffer(`s${i}`, big, big));
  } finally {
    console.warn = warn;
  }
  assert.ok(refs[0] && refs[1], "the first two fit");
  assert.equal(refs[2], null, "the third would pass 5 MB");
  await f.unsaved.dropBuffers([refs[0]]);
  assert.ok(await f.unsaved.keepBuffer("s3", big, big), "room again once one goes");
});

test("a save landing after its subject's documents were let go clears its unsaved text, and keeps the subject's place", async () => {
  const disk = { [README]: "# api\n" };
  const f = await fixture({ disk });
  front(f, A);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  const d = f.editor.current();
  f.editor.load(d, f.cx);
  await f.settled();
  d.code.set_value("# mine\n");
  f.fire();
  await f.settled();
  f.editor.save(f.cx, d);
  for (let i = 0; i < 14; i++) front(f, `t${100 + i}`);
  assert.equal(f.editor.away.has(A), false);
  const order = () => Object.keys(f.state.get("cockpit.panel.subjects"));
  assert.ok(order().indexOf(A) < order().indexOf("t100"), "letting A go does not make it the newest");
  f.saves.at(-1).land();
  await f.settled();
  assert.deepEqual([...f.state.get("cockpit.panel.subjects")[A].dirty], []);
  assert.equal(bufferFiles(f).length, 0);
  assert.ok(order().indexOf(A) < order().indexOf("t100"));
});

test("a ref in shared state that is not one unsaved.js makes is never read nor removed", async () => {
  const outside = `${APP}/data/secret.text`;
  const disk = { [README]: "# api\n", [outside]: "keep me", [`${APP}/data/secret.base`]: "keep me" };
  const f = await fixture({ disk });
  f.state.set("cockpit.panel.subjects", { [A]: { tabs: [{ file: README, temporary: false }], active: README, dirty: [{ file: README, ref: "../secret" }] } });
  front(f, A);
  const made = f.fresh();
  made.load(made.current(), f.cx);
  await f.settled();
  made.keepSubject();
  await f.unsaved.dropBuffers(["../secret"]);
  assert.equal(await f.unsaved.readBuffer("../secret"), null);
  await f.settled();
  assert.equal(f.reads.some((p) => p.includes("..")), false, "nothing read outside the folder");
  assert.equal(f.calls.some((c) => JSON.stringify(c).includes("..")), false);
  assert.equal(disk[outside], "keep me", "nothing removed outside the folder");
  assert.equal(made.current().dirty, false);
  assert.deepEqual([...f.state.get("cockpit.panel.subjects")[A].dirty], [], "the bad ref is dropped from the entry");
});

test("unsaved text that cannot be written out says so, and its documents are never let go", async () => {
  const disk = { [README]: "# api\n" };
  const f = await fixture({ disk });
  front(f, A);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  const d = f.editor.current();
  f.editor.load(d, f.cx);
  await f.settled();
  const warn = console.warn;
  console.warn = () => {};
  try {
    // Past the 1 MiB Herdr reads back.
    d.code.set_value("x".repeat(1100 * 1024));
    f.fire();
    await f.settled();
  } finally {
    console.warn = warn;
  }
  assert.equal(f.editor.unbacked(d), true);
  assert.equal(bufferFiles(f).length, 0);
  for (let i = 0; i < 14; i++) front(f, `t${100 + i}`);
  assert.equal(f.editor.away.has(A), true, "kept however many subjects come after");
  front(f, A);
  assert.equal(f.editor.docs.get(README), d);
  assert.equal(d.code.value().length, 1100 * 1024);
});

test("the sweep removes only unreferenced buffers untouched for a week: a fresh one may be another window's", async () => {
  const fresh = `${UNSAVED}other-window.text`, old = `${UNSAVED}long-gone.text`;
  const f = await fixture({ disk: { [fresh]: "theirs", [old]: "nobody's" }, ages: { [old]: 30 } });
  assert.ok(await f.unsaved.keepBuffer("s", "text", "base"));
  assert.equal(f.disk[fresh], "theirs");
  assert.equal(old in f.disk, false);
});

test("buffers from an earlier run count against the 5 MB", async () => {
  const big = "x".repeat(900 * 1024);
  const f = await fixture({ disk: { [`${UNSAVED}earlier.text`]: big, [`${UNSAVED}earlier.base`]: big } });
  assert.ok(await f.unsaved.readBuffer("earlier"));
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.ok(await f.unsaved.keepBuffer("s1", big, big));
    assert.equal(await f.unsaved.keepBuffer("s2", big, big), null);
  } finally {
    console.warn = warn;
  }
});

const BAD_REFS = ["../../x", "a/b", "", "x".repeat(65)];

test("removing buffers never passes the shell a ref that is not one unsaved.js makes", async () => {
  const f = await fixture();
  await f.unsaved.dropBuffers([...BAD_REFS, "good-1"]);
  assert.deepEqual([...f.removed], ["good-1.text", "good-1.base"]);
});

test("refs that are not unsaved.js's are dropped when tabs are taken up and when they are kept", async () => {
  const f = await fixture();
  front(f, A);
  const made = f.fresh();
  made.takeKept({ tabs: [{ file: README, temporary: false }], active: README, dirty: BAD_REFS.map((ref) => ({ file: README, ref })) });
  assert.equal(made.buffers.size, 0, "none taken up");
  made.buffers = new Map(BAD_REFS.map((ref, i) => [`/acme/api/f${i}`, { file: `/acme/api/f${i}`, ref }]));
  made.keepSubject();
  assert.deepEqual([...f.state.get("cockpit.panel.subjects")[A].dirty], [], "none kept");
});

test("a write that lands after its text was typed again removes its own files", async () => {
  const disk = { [README]: "# api\n" };
  const f = await fixture({ disk });
  front(f, A);
  await f.openCode(README);
  f.editor.followSubject(f.cx);
  f.editor.follow();
  const d = f.editor.current();
  f.editor.load(d, f.cx);
  await f.settled();
  d.code.set_value("# first\n");
  f.fire();
  // Typed again before the first write landed.
  d.code.set_value("# second\n");
  f.fire();
  await f.settled();
  assert.deepEqual(Object.keys(disk).filter((p) => p.startsWith(UNSAVED)).map((p) => disk[p]).sort(), ["# api\n", "# second\n"]);
});

test("the sweep, on a real shell: an old unreferenced buffer goes, a fresh one and an old referenced one stay", async () => {
  const app = await mkdtemp(join(tmpdir(), "cockpit-unsaved-"));
  try {
    const dir = join(app, "data/cockpit/unsaved");
    await mkdir(dir, { recursive: true });
    const old = new Date(Date.now() - 30 * 86400_000);
    for (const name of ["old-gone", "fresh-other", "old-kept"]) for (const part of ["text", "base"]) await writeFile(join(dir, `${name}.${part}`), name);
    for (const name of ["old-gone", "old-kept"]) for (const part of ["text", "base"]) await utimes(join(dir, `${name}.${part}`), old, old);
    const shell = (bin, args) => new Promise((resolve) => execFile(bin, args, (e, stdout, stderr) => resolve({ code: e ? (e.code ?? 1) : 0, stdout, stderr })));
    const f = await fixture({ app, shell });
    assert.equal(await f.unsaved.prepare(["old-kept", ...BAD_REFS]), true);
    const left = (await readdir(dir)).sort();
    assert.deepEqual(left, ["fresh-other.base", "fresh-other.text", "old-kept.base", "old-kept.text"]);
  } finally {
    await rm(app, { recursive: true, force: true });
  }
}, { skip: process.platform === "win32" });
