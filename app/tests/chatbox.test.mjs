import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";

const PLACEHOLDER = "Ask anything, @ to mention files, / for commands";
const DARK = { foreground: "#eee", ansi2: "#2d2", ansi4: "#44f", ansi5: "#f5f", dim: "#666" };
const LIGHT = { foreground: "#111", ansi2: "#060", ansi4: "#00a", ansi5: "#a0a", dim: "#999" };

/** A text state as Herdr's: it keeps its value, selection, handlers and focus, and says when it is released. */
function textState(kind, options) {
  const state = {
    kind,
    options,
    text: options?.value ?? "",
    range: null,
    handlers: [],
    released: false,
    focused: 0,
    value: () => state.text,
    set_value: (v) => (state.text = v),
    on: (event, handler) => (state.handlers.push(event), true),
    focus: () => state.focused++,
    blur() {},
    release: () => (state.released = true),
  };
  if (kind !== "input") Object.assign(state, { selected_range: () => state.range ?? { start: state.text.length, end: state.text.length }, set_selected_range: (r) => (state.range = r), replace: (t) => (state.text += t) });
  return state;
}

/** chatbox.js on stubbed natives: `widgets` says which of Herdr's text widgets this Herdr has. */
async function load({ widgets = ["Textarea", "Editor"], look = DARK } = {}) {
  const made = [];
  const element = (kind) => {
    const calls = [];
    const el = new Proxy({ kind, calls }, { get: (t, key) => (key in t ? t[key] : (...args) => (calls.push([key, ...args]), key === "when" ? (args[0] ? args[1](el) : el) : el)) });
    return el;
  };
  const maker = (kind) => ({ new: (options) => (made.push(textState(kind, options)), made.at(-1)) });
  const base = { Input: { new: () => element("input") }, InputState: maker("input") };
  if (widgets.includes("Textarea")) Object.assign(base, { Textarea: { new: () => element("textarea") }, TextareaState: maker("textarea") });
  if (widgets.includes("Editor")) Object.assign(base, { Editor: { new: () => element("editor") }, EditorState: maker("editor") });
  const world = { look };
  const natives = { "gpui-kit": { div: () => element("div") }, "gpui-base": base, herdr: { theme: () => world.look, settings: () => ({ ui_font_family: "Geist" }) } };
  const context = createContext({ console });
  const module = new SourceTextModule(await readFile(new URL("../mods/cockpit/chatbox.js", import.meta.url), "utf8"), { context });
  await module.link((name) => new SyntheticModule(Object.keys(natives[name]), function () {
    for (const [key, value] of Object.entries(natives[name])) this.setExport(key, value);
  }, { context }));
  await module.evaluate();
  return { m: module.namespace, made, world };
}

test("the box grows a line per line typed and per wrap guessed, from one to eight", async () => {
  const { m } = await load();
  assert.equal(m.boxRows(""), 1, "empty, one line");
  assert.equal(m.boxRows("one\ntwo\nthree"), 3);
  assert.equal(m.boxRows("a".repeat(250), { cols: 100 }), 3, "a long line wraps where the width ends");
  assert.equal(m.boxRows("x\n".repeat(20)), 8, "past eight lines it scrolls");
  assert.equal(m.boxRows("\n\n"), 3, "blank lines count");
  assert.equal(m.colsFor(0), Infinity, "before its width is known nothing wraps");
  assert.ok(m.colsFor(700, 13) > m.colsFor(700, 13, true), "a proportional font fits more on a line than a mono one");
  assert.equal(m.rowsHeight(2, 13), 2 * m.rowsHeight(1, 13));
});

test("the setting picks the Editor only where this Herdr has one, else the Textarea, else the one-line Input", async () => {
  const { m } = await load();
  assert.equal(m.boxKind(false, { Textarea: 1, TextareaState: 1, Editor: 1, EditorState: 1 }), "textarea", "off, nothing changes");
  assert.equal(m.boxKind(true, { Textarea: 1, TextareaState: 1, Editor: 1, EditorState: 1 }), "editor");
  assert.equal(m.boxKind(true, { Textarea: 1, TextareaState: 1, Editor: 1 }), "textarea", "the widget without its state is no Editor");
  assert.equal(m.boxKind(true, {}), "input");
  const old = await load({ widgets: ["Textarea"] });
  const box = new old.m.ChatBox({ markdown: true });
  assert.equal(box.kind, "textarea", "on, but no Editor here: the Textarea");
  assert.deepEqual(JSON.parse(JSON.stringify(old.made[0].options)), { placeholder: PLACEHOLDER, rows: 1, value: "" });
});

test("the Markdown box is an Editor with no code chrome, in the interface font, colored from the theme", async () => {
  const { m, made } = await load();
  const box = new m.ChatBox({ markdown: true });
  const { options } = made[0];
  assert.equal(box.kind, "editor");
  assert.equal(options.language, "markdown");
  assert.equal(options.line_numbers, false);
  assert.equal(options.folding, false);
  assert.equal(options.soft_wrap, true);
  assert.equal(options.font_family, "Geist");
  assert.equal(options.font_size, 13);
  for (const key of ["heading", "strong", "emphasis", "code", "quote", "list", "link"]) assert.ok(options.syntax[key], `${key} has a color`);
  assert.notEqual(options.syntax.code, DARK.foreground, "code reads apart from the prose");
  assert.equal(box.indents, true, "Tab would indent: the chat takes it");
  assert.equal(new m.ChatBox().indents, false);
});

test("the placeholder is drawn over the empty Editor and goes once something is typed; the height follows the lines", async () => {
  const { m } = await load();
  const box = new m.ChatBox({ markdown: true });
  const k = { foreground: "#eee", mutedFg: "#999" };
  const words = (el) => JSON.stringify(el.calls, (_k, v) => (v?.calls ? { kind: v.kind, calls: v.calls } : v));
  assert.ok(words(box.element(k)).includes(PLACEHOLDER));
  const height = (el) => el.calls.find((c) => c[0] === "h")[1];
  const one = height(box.element(k));
  box.set_value("Fix the **rounding**\n- in `pricing`\n- and tests");
  const drawn = box.element(k);
  assert.ok(!words(drawn).includes(PLACEHOLDER));
  assert.equal(height(drawn), 3 * one);
});

test("a theme change or the setting turned off makes the box again with its text, cursor, focus and handlers", async () => {
  const { m, made, world } = await load();
  const box = new m.ChatBox({ markdown: true });
  for (const event of ["change", "submit", "paste_other"]) box.on(event, () => {});
  box.set_value("- one");
  box.set_selected_range({ start: 2, end: 2 });
  box.focused = true;
  assert.equal(box.sync(true), false, "nothing changed, nothing made");
  world.look = LIGHT;
  assert.equal(box.sync(true), true);
  const [dark, light] = made;
  assert.ok(dark.released, "the old state is freed");
  assert.equal(light.options.value, "- one");
  assert.deepEqual(light.range, { start: 2, end: 2 });
  assert.equal(light.focused, 1, "it had the keyboard and keeps it");
  assert.equal(light.options.syntax.code, LIGHT.ansi2);
  assert.deepEqual(light.handlers.filter((e) => e !== "focus" && e !== "blur"), ["change", "submit", "paste_other"], "every handler the chat gave it is there again");
  assert.equal(box.sync(false), true);
  assert.equal(made[2].kind, "textarea", "turned off, the Textarea comes back");
  assert.equal(box.value(), "- one");
});

test("the chat's calls are the same on every widget, the one-line Input included", async () => {
  const { m } = await load({ widgets: [] });
  const box = new m.ChatBox({ markdown: true });
  assert.equal(box.kind, "input");
  assert.equal(box.multiLine, false);
  box.set_value("hello");
  assert.deepEqual(JSON.parse(JSON.stringify(box.selected_range())), { start: 5, end: 5 }, "an Input that cannot say has its cursor at the end");
  box.replace(" there");
  assert.equal(box.value(), "hello there");
  assert.equal(box.release(), true);
});
