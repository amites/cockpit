// The diagrams' viewport and the full panel toggle as the views draw them, in a VM (vm.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";

import { drawing, loadMod } from "./vm.mjs";
import { FULL_LOOK, CLOSE_LOOK } from "../mods/cockpit/panel-full.js";

const K = new Proxy({}, { get: () => "#888888" });
const BESIDE = { id: "root", children: [{ id: "view" }, { id: "panel" }] };
const FULL = { id: "root", children: [{ id: "view", hidden: true }, { id: "panel" }] };
const NO_PANEL = { id: "root", children: [{ id: "show" }] };

/** The handler a drawn element registered for `name` (its last argument). */
const handler = (d, el, name) => {
  const args = d.made(el, name).at(-1);
  assert.ok(args, `${name} is registered`);
  return args.at(-1);
};

test("a click under the slop reaches the box clicked, a drag pans instead and its release clicks nothing", async () => {
  const d = drawing();
  const { ZoomPan } = await loadMod({ ZoomPan: "./diagram.js#ZoomPan" }, d.stubs, d.globals);
  const st = { fit: true, view: null, drag: null, panned: false };
  const clicked = [];
  const cx = { notified: 0, notify() { this.notified++; }, stop_propagation() {} };
  const draw = () => ZoomPan("zp", st, { content: { w: 800, h: 200 }, width: 400, height: 240, draw: (_scale, tap) => d.stubs["gpui-kit"].div().id("box-a").on_click(tap((_e, cx) => clicked.push(cx))) });
  const press = (root, x, y) => handler(d, d.byId(root, "zp"), "on_mouse_down")({ position: { x, y } }, cx);
  const move = (root, x, y) => handler(d, d.byId(root, "zp"), "on_window_mouse_move")({ position: { x, y }, pressed_button: "left" }, cx);
  const release = (root) => handler(d, d.byId(root, "zp"), "on_window_mouse_up")({}, cx);
  const click = (root) => handler(d, d.byId(root, "box-a"), "on_click")({ click_count: 1 }, cx);

  let root = draw();
  press(root, 100, 100);
  move(root, 102, 101);
  release(root);
  click(root);
  assert.equal(clicked.length, 1, "a jitter under the slop is a click");
  assert.equal(st.fit, true, "and moves nothing");

  root = draw();
  press(root, 100, 100);
  move(root, 160, 110);
  release(root);
  click(root);
  assert.equal(clicked.length, 1, "the release ending a pan clicks nothing");
  assert.equal(st.fit, false);
  assert.equal(st.view.x, 12 + 60, "the drag panned the fitted view (x 12) by the 60px moved");
  assert.equal(st.panned, true);

  root = draw();
  press(root, 10, 10);
  release(root);
  click(root);
  assert.equal(clicked.length, 2, "the next plain click goes through again");
});

test("the viewport keeps a panned view inside a box that shrank", async () => {
  const d = drawing();
  const { ZoomPan } = await loadMod({ ZoomPan: "./diagram.js#ZoomPan" }, d.stubs, d.globals);
  const st = { fit: false, view: { scale: 1, x: 900, y: 0 }, drag: null, panned: false };
  ZoomPan("zp", st, { content: { w: 800, h: 200 }, width: 400, height: 240, draw: () => d.stubs["gpui-kit"].div() });
  assert.equal(st.view.x, 400 - 40, "pulled back so 40px of the diagram stay in view");
});

test("the show view's header carries the full panel toggle, its look following the panel", async () => {
  const state = new Map([["tree", BESIDE]]);
  const d = drawing(state);
  const { Show } = await loadMod({ Show: "./show.js#default" }, d.stubs, d.globals);
  const s = Object.assign(Object.create(Show.prototype), { panel: true, name: null, data: null });
  const tooltip = () => d.made(d.byId(s.header(K, null, false), "show-full"), "tooltip").at(-1)?.[0];
  assert.equal(tooltip(), FULL_LOOK.off.tooltip);
  state.set("tree", FULL);
  assert.equal(tooltip(), FULL_LOOK.on.tooltip);
  const button = d.byId(s.header(K, null, false), "show-full");
  assert.ok(d.flat(button).some((e) => String(e?.path ?? "").includes(FULL_LOOK.on.icon)), "the minimize icon while full");
  handler(d, button, "on_click")({}, { stop_propagation() {} });
  assert.equal(JSON.stringify(d.runs.at(-1)), JSON.stringify(["cockpit.panel-full", {}]), "it runs ⌃⌘0's command");
  const close = d.byId(s.header(K, null, false), "show-full-close");
  assert.equal(d.made(close, "tooltip").at(-1)?.[0], CLOSE_LOOK.tooltip, "a close button beside it");
  handler(d, close, "on_click")({}, { stop_propagation() {} });
  assert.equal(JSON.stringify(d.runs.at(-1)), JSON.stringify(["cockpit.panel-close", {}]), "it closes the side panel");
  state.set("tree", NO_PANEL);
  assert.equal(d.byId(s.header(K, null, false), "show-full"), null, "no side panel in the layout, no toggle");
  assert.equal(d.byId(s.header(K, null, false), "show-full-close"), null, "and no close button");
  s.panel = false;
  state.set("tree", BESIDE);
  assert.equal(d.byId(s.header(K, null, false), "show-full"), null, "a show pane of its own has none");
});

test("every panel view's header draws the full panel toggle", async () => {
  const d = drawing(new Map([["tree", BESIDE]]));
  const mod = await loadMod({ Show: "./show.js#default", Review: "./review.js#default", Runbook: "./runbook.js#default", Files: "./files.js#default", Git: "./git.js#default", Search: "./search.js#default", Code: "./code.js#default" }, d.stubs, d.globals);
  const make = (cls, fields) => Object.assign(Object.create(cls.prototype), fields);
  const input = { value: () => "" };
  const heads = {
    "show-full": () => make(mod.Show, { panel: true, name: null, data: null }).header(K, null, false),
    "review-full": () => make(mod.Review, { repo: "/work/acme/api", scope: "uncommitted", mode: "diff", model: null, fixed: true, diff: { viewed: new Set() }, repos: () => [], elsewhere: () => false }).header(K, false),
    "runbook-full": () => make(mod.Runbook, { sel: null }).panelHead(K, { total: 3, done: 1, todo: 2, name: "ENG-412", title: "Roll out quotas", acts: [] }),
    "files-full": () => make(mod.Files, { root: "/work/acme/api" }).header(K, null),
    "git-full": () => make(mod.Git, { status: null, repos: [{ path: "/work/acme/api" }], picked: null, loading: false, busy: null }).header(K),
    "search-full": () => make(mod.Search, { root: "/work/acme/api", folded: new Set(), query: input }).header(K),
    "code-full": () => make(mod.Code, { panel: true, docs: new Map(), tabs: [], wrap: false, finding: false, asking: false, saving: false, current: () => null }).tabStrip(K, false),
  };
  for (const [id, draw] of Object.entries(heads)) {
    const ids = d.ids(draw());
    assert.ok(ids.includes(id), `${id} in its header`);
    // The editor has its own close, which gives the panel back to what it showed before the file.
    if (id === "code-full") assert.ok(!ids.includes(`${id}-close`) && ids.includes("code-close"), "the editor keeps its own close");
    else assert.ok(ids.includes(`${id}-close`), `${id}-close in its header`);
  }
});
