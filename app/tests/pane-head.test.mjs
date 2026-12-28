// A show view in a pane of its own and that pane's header draw as one row: the header takes the view's title, its line
// and its buttons, always shown; the view draws no header of its own, and a view of one block titles it once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { drawing, loadMod } from "./vm.mjs";

const K = new Proxy({}, { get: () => "#888888" });
const PANE = "p1";
const HEADS = "cockpit.pane-heads";
const DOC = { pane: PANE, terminal: null, mod: "cockpit", tab: "tA", title: "cockpit", name: null, cwd: null, branch: null, status: null, program: {}, zoomed: false };
const SHELL = { pane: "p2", terminal: "t2", tab: "tA", title: "zsh", name: null, cwd: "/w", branch: "main", status: null, program: { shell: true, name: "zsh" }, zoomed: false };
const VIEW = { name: "chat-panel-check", title: "Chat side panel check", at: 0, blocks: [{ n: 0, type: "mermaid", text: "flowchart TD\nA-->B" }] };

async function setup(list = [DOC, SHELL], pane = PANE) {
  const state = new Map();
  const d = drawing(state);
  Object.assign(d.stubs.herdr, { panes: () => list, props: () => ({ pane }), home: () => "/home", spaces: () => [], notify: () => {} });
  const mod = await loadMod({ Header: "./pane.js#default", Show: "./show.js#default", publishHead: "./panehead.js#publishHead", paneHead: "./panehead.js#paneHead" }, d.stubs, d.globals);
  return { state, d, mod };
}

const header = (mod, hovered = false) => Object.assign(Object.create(mod.Header.prototype), { hovered, editor: "editor" });
const texts = (d, el) => d.flat(el).filter((e) => typeof e === "string");

test("a pane whose view gives its header is titled by it, every button shown without a hover", async () => {
  const { d, mod } = await setup();
  mod.publishHead(PANE, { title: VIEW.title, sub: "chat-panel-check · 12:54 · 1 block", url: null }, [PANE, "p2"]);
  const row = header(mod).render();
  assert.ok(texts(d, row).includes(VIEW.title), "the view's title, not the mod's name");
  assert.ok(!texts(d, row).includes("cockpit"));
  assert.ok(texts(d, row).includes("chat-panel-check · 12:54 · 1 block"), "its line beside the title");
  for (const id of ["ph-rv-p1", "ph-sr-p1", "ph-sd-p1", "ph-zm-p1", "ph-cl-p1"]) assert.ok(d.byId(row, id), `${id} shown without a hover`);
  assert.equal(d.byId(row, "ph-pg-p1"), null, "no page, no page button");
  d.made(d.byId(row, "ph-rv-p1"), "on_click").at(-1)[0]({}, { stop_propagation() {} });
  assert.deepEqual(JSON.parse(JSON.stringify(d.runs.at(-1))), ["layout.select", { stack: "panel-body", child: "review" }], "Review opens the side panel's review");
});

test("a terminal's header still shows its buttons only on a hover", async () => {
  const { d, mod } = await setup([DOC, SHELL], "p2");
  mod.publishHead("p2", { title: "never", sub: "", url: null }, [PANE, "p2"]);
  const row = header(mod).render();
  assert.equal(d.byId(row, "ph-cl-p2"), null, "no buttons until hovered");
  assert.ok(!texts(d, row).includes("never"), "a terminal never takes a view's title");
  assert.ok(d.byId(header(mod, true).render(), "ph-cl-p2"), "shown on a hover");
});

test("heads are written only when they change, and closed panes drop out", async () => {
  const { state, mod } = await setup();
  mod.publishHead(PANE, { title: "A" }, [PANE, "p9"]);
  mod.publishHead("p9", { title: "B" }, [PANE, "p9"]);
  assert.deepEqual(JSON.parse(JSON.stringify(state.get(HEADS))), { p1: { title: "A" }, p9: { title: "B" } });
  const kept = state.get(HEADS);
  mod.publishHead(PANE, { title: "A" }, [PANE, "p9"]);
  assert.equal(state.get(HEADS), kept, "the same head writes nothing");
  mod.publishHead(PANE, { title: "A" }, [PANE]);
  assert.deepEqual(JSON.parse(JSON.stringify(state.get(HEADS))), { p1: { title: "A" } }, "p9 closed");
  mod.publishHead(PANE, null, []);
  assert.deepEqual(JSON.parse(JSON.stringify(state.get(HEADS))), {});
  assert.equal(mod.paneHead(PANE), null);
});

test("a show view in its pane draws no header of its own, and titles a lone block once", async () => {
  const { d, mod } = await setup();
  const show = Object.assign(Object.create(mod.Show.prototype), { name: VIEW.name, panel: false, pane: PANE });
  assert.equal(show.merged(), true);
  const card = (titled) => show.card(K, VIEW.blocks[0], null, 400, false, titled);
  const blocks = (titled) => texts(d, card(titled));
  // A drawing stub for the diagram body is enough: the title row is what is read.
  show.blockBody = () => d.stubs["gpui-kit"].div();
  show.actions = () => [];
  show.live = new Map();
  show.state = () => ({});
  show.interactive = () => false;
  const named = show.typeName(VIEW.blocks[0]);
  assert.ok(blocks(true).includes(named), "a titled card names its block");
  assert.ok(!blocks(false).includes(named), "an untitled card does not");
  show.actions = () => [d.stubs["gpui-kit"].div()];
  assert.ok(!blocks(false).includes(named), "nor one that keeps its row for its buttons");
  // Not in a pane it found, or a pane gone: its own header, as before.
  show.pane = null;
  assert.equal(show.merged(), false);
  show.pane = "gone";
  assert.equal(show.merged(), false);
  show.pane = "p2";
  assert.equal(show.merged(), false, "a kept id that now names a terminal's pane");
});
