import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ZOOM, PAN_SLOP, MIN_HEIGHT, clampScale, zoomAbout, zoomStep, fitView, viewportHeight, clampPan, pastSlop, press, dragTo, wheelFactor, zoomKey,
  viewportKey, keptViewport, shownView, applyZoom, zoomAt, panTo, pressOn, KEPT, pruneViewports, layoutShape, refitOnShape, settle, tapOnly,
} from "../mods/cockpit/zoompan.js";
import { FULL_LOOK, PANEL_FULL_COMMAND, PANEL_CLOSE_COMMAND, fullLook, isFull } from "../mods/cockpit/panel-full.js";

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ""} ${a} ≈ ${b}`);
const BOX = { w: 400, h: 300 };
const FLOW = { w: 800, h: 200 };
// The content point drawn under a viewport point.
const under = (view, p) => ({ x: (p.x - view.x) / view.scale, y: (p.y - view.y) / view.scale });
// A viewport state as a draw leaves it.
const drawn = (extra = {}) => ({ fit: true, view: null, drag: null, panned: false, content: FLOW, box: BOX, limits: { min: 0.2, max: 1 }, ...extra });

test("zooming about a point keeps the content under it in place", () => {
  const view = { scale: 1, x: -50, y: 20 };
  const cursor = { x: 120, y: 80 };
  const before = under(view, cursor);
  const zoomed = zoomAbout(view, 2, cursor);
  assert.equal(zoomed.scale, 2);
  const after = under(zoomed, cursor);
  near(after.x, before.x, "x");
  near(after.y, before.y, "y");
  const back = zoomAbout(zoomed, 1, cursor);
  near(back.x, view.x);
  near(back.y, view.y);
});

test("a button step zooms about the centre of the viewport", () => {
  const view = { scale: 1, x: 10, y: 10 };
  const centre = { x: BOX.w / 2, y: BOX.h / 2 };
  const before = under(view, centre);
  const step = zoomStep(view, 1, BOX);
  near(step.scale, ZOOM.step);
  near(under(step, centre).x, before.x);
  near(under(step, centre).y, before.y);
  near(zoomStep(step, -1, BOX).scale, 1);
});

test("the scale stays between a fifth and four times, and garbage reads as 1", () => {
  assert.equal(clampScale(10), ZOOM.max);
  assert.equal(clampScale(0.01), ZOOM.min);
  assert.equal(clampScale(NaN), 1);
  assert.equal(clampScale(-3), 1);
  assert.equal(zoomAbout({ scale: 3.5, x: 0, y: 0 }, 99, { x: 0, y: 0 }).scale, 4);
  let view = { scale: 1, x: 0, y: 0 };
  for (let i = 0; i < 40; i++) view = zoomStep(view, -1, BOX);
  assert.equal(view.scale, 0.2);
  assert.deepEqual([ZOOM.min, ZOOM.max], [0.2, 4]);
});

test("fit sizes the content to the viewport both ways, never above its own size, and centres it", () => {
  const wide = fitView(FLOW, BOX);
  near(wide.scale, (400 - 24) / 800, "the width decides a wide chart");
  near(wide.x, (400 - 800 * wide.scale) / 2);
  near(wide.y, (300 - 200 * wide.scale) / 2);
  const small = fitView({ w: 100, h: 50 }, BOX);
  assert.equal(small.scale, 1, "a small chart is never blown up");
  assert.equal(small.x, 150);
  const tall = fitView({ w: 200, h: 1000 }, BOX);
  near(tall.scale, (300 - 24) / 1000, "the height decides a tall chart");
  const floored = fitView({ w: 4000, h: 200 }, BOX, { min: 0.45 });
  assert.equal(floored.scale, 0.45, "the floor holds");
  assert.equal(floored.x, 12, "too big at its floor, it starts at its left edge");
  const below = fitView({ w: 100, h: 50 }, BOX, { top: 36 });
  assert.equal(below.y, 36 + (300 - 36 - 50) / 2, "the toolbar's band stays clear");
  assert.equal(viewportHeight({ w: 400, h: 100 }, 424, 500, { top: 36 }), 160);
});

test("the viewport is as tall as the fitted content, between its floor and the room there is", () => {
  assert.equal(viewportHeight({ w: 400, h: 100 }, 424, 500), 124);
  assert.equal(viewportHeight({ w: 400, h: 2000 }, 424, 500), 500, "capped by the room");
  assert.equal(viewportHeight({ w: 400, h: 10 }, 424, 500), MIN_HEIGHT);
  assert.ok(viewportHeight({ w: 400, h: 2000 }, 424, 900) > viewportHeight({ w: 400, h: 2000 }, 424, 500), "more room, as in the full panel, grows it");
});

test("a pan keeps some of the content in the viewport", () => {
  const far = clampPan({ scale: 1, x: 5000, y: -5000 }, FLOW, BOX, 40);
  assert.equal(far.x, 360);
  assert.equal(far.y, 40 - 200);
  assert.deepEqual(clampPan({ scale: 1, x: 10, y: 10 }, FLOW, BOX), { scale: 1, x: 10, y: 10 });
});

test("a press is a click until it moves past the slop, then a pan from where it started", () => {
  assert.equal(pastSlop(PAN_SLOP, 0), false);
  assert.equal(pastSlop(3, 3), true);
  const drag = press({ scale: 1, x: 10, y: 20 }, { x: 100, y: 100 });
  assert.equal(dragTo(drag, { x: 102, y: 101 }), null, "a jitter is a click");
  assert.equal(drag.moved, false);
  assert.deepEqual(dragTo(drag, { x: 130, y: 90 }), { x: 40, y: 10 });
  assert.equal(drag.moved, true);
  assert.deepEqual(dragTo(drag, { x: 101, y: 100 }), { x: 11, y: 20 }, "once panning, small moves pan too");
});

test("a viewport state pans on a drag and marks it, so the click at its end is not taken for one", () => {
  const st = drawn();
  pressOn(st, { x: 50, y: 50 });
  assert.equal(panTo(st, { x: 52, y: 51 }), false);
  assert.equal(st.panned, false, "a click on a node stays a click");
  assert.equal(st.fit, true);
  assert.equal(panTo(st, { x: 80, y: 60 }), true);
  assert.equal(st.panned, true);
  assert.equal(st.fit, false);
  const fitted = fitView(FLOW, BOX, st.limits);
  near(st.view.x, fitted.x + 30);
  pressOn(st, { x: 0, y: 0 });
  assert.equal(st.panned, false, "the next press starts afresh");
});

test("the wheel zooms in going up and out going down, a step at a time, about the pointer", () => {
  assert.ok(wheelFactor(120) > 1);
  assert.ok(wheelFactor(-120) < 1);
  assert.equal(wheelFactor(0), 1);
  assert.equal(wheelFactor(1e6), 2);
  assert.equal(wheelFactor("x"), 1);
  const st = drawn();
  const before = shownView(st, FLOW, BOX, st.limits);
  const at = { x: 100, y: 150 };
  assert.ok(zoomAt(st, 2, at));
  near(under(st.view, at).x, under(before, at).x);
  assert.equal(zoomAt({ fit: true }, 2, at), false, "not drawn yet: nothing to zoom");
});

test("the +, − and 0 keys zoom a focused viewport and fit it again", () => {
  assert.equal(zoomKey("+"), "in");
  assert.equal(zoomKey("shift-="), "in");
  assert.equal(zoomKey("="), "in");
  assert.equal(zoomKey("-"), "out");
  assert.equal(zoomKey("0"), "fit");
  assert.equal(zoomKey("j"), null);
  const st = drawn();
  const fitted = fitView(FLOW, BOX, st.limits).scale;
  assert.ok(applyZoom(st, "in"));
  near(st.view.scale, fitted * ZOOM.step);
  assert.ok(applyZoom(st, "out"));
  near(st.view.scale, fitted);
  assert.ok(applyZoom(st, "fit"));
  assert.equal(st.fit, true);
  assert.equal(st.view, null);
  assert.equal(applyZoom(st, null), false, "other keys fall through to the view");
  assert.equal(applyZoom({ fit: true }, "in"), false);
});

test("a block's zoom and pan are kept across a rewrite of its view, not handed to another block", () => {
  const store = new Map();
  const block = { n: 2, type: "flow" };
  const st = keptViewport(store, viewportKey("plan", block));
  Object.assign(st, { content: FLOW, box: BOX, limits: { min: 0.2, max: 1 } });
  applyZoom(st, "in");
  // The same block in the next write of the view (its `at` moved, its rows changed).
  const again = keptViewport(store, viewportKey("plan", { ...block, nodes: [{ id: "a" }] }));
  assert.equal(again, st);
  assert.equal(again.fit, false);
  assert.notEqual(keptViewport(store, viewportKey("plan", { n: 2, type: "table" })), st, "another type in its place starts afresh");
  assert.notEqual(keptViewport(store, viewportKey("other", block)), st, "another view keeps its own");
  assert.equal(keptViewport(store, viewportKey("plan", { n: 3, type: "flow" })).fit, true);
});

test("the full panel toggle reads maximize while the panel sits beside the agent, minimize while it fills the window", () => {
  assert.equal(PANEL_FULL_COMMAND, "cockpit.panel-full");
  assert.equal(PANEL_CLOSE_COMMAND, "cockpit.panel-close");
  assert.deepEqual(fullLook(false), { icon: "maximize", tooltip: "Fill the window (⌃⌘0)" });
  assert.deepEqual(fullLook(true), { icon: "minimize", tooltip: "Back to its size (⌃⌘0)" });
  assert.equal(fullLook(true), FULL_LOOK.on);
  assert.equal(isFull({ id: "panel" }, { id: "view", hidden: true }), true);
  assert.equal(isFull({ id: "panel" }, { id: "view" }), false, "beside the agent");
  assert.equal(isFull({ id: "panel", hidden: true }, { id: "view", hidden: true }), false, "a closed panel fills nothing");
  assert.equal(isFull(null, null), false, "no side panel in the layout");
});

test("a new status or label keeps the zoom and pan; only a turn of the layout's direction fits again", () => {
  const st = drawn();
  assert.equal(refitOnShape(st, layoutShape("LR", false)), false, "the first draw only notes the direction");
  applyZoom(st, "in");
  pressOn(st, { x: 0, y: 0 });
  panTo(st, { x: 30, y: 0 });
  const kept = { ...st.view };
  // The blueprint marks a box done, or a label is reworded: same direction, so the same view.
  assert.equal(refitOnShape(st, layoutShape("LR", false)), false);
  assert.deepEqual(st.view, kept);
  assert.equal(st.fit, false);
  // The pane narrows and the wide chart turns top to bottom.
  assert.equal(refitOnShape(st, layoutShape("LR", true)), true);
  assert.equal(st.fit, true);
  assert.equal(layoutShape("TB", false), "TB");
  assert.equal(layoutShape(undefined, false), "TB");
});

test("the viewports of blocks gone from a view are dropped, other views' kept", () => {
  const store = new Map();
  const a = { n: 0, type: "flow" }, b = { n: 1, type: "sequence" };
  keptViewport(store, viewportKey("plan", a));
  keptViewport(store, viewportKey("plan", b));
  keptViewport(store, viewportKey("other", a));
  pruneViewports(store, "plan", [a]);
  assert.deepEqual([...store.keys()].sort(), [viewportKey("other", a), viewportKey("plan", a)].sort());
  pruneViewports(store, "plan", [{ n: 0, type: "table" }]);
  assert.deepEqual([...store.keys()], [viewportKey("other", a)], "another type in the block's place drops it too");
  pruneViewports(store, "pla", []);
  assert.equal(store.size, 1, "a view whose name starts another's leaves that one alone");
});

test("the store keeps the most recently drawn viewports", () => {
  const store = new Map();
  for (let i = 0; i < KEPT; i++) keptViewport(store, `v#${i}:flow`);
  const first = keptViewport(store, "v#0:flow");
  keptViewport(store, "v#new:flow");
  assert.equal(store.size, KEPT);
  assert.equal(store.get("v#0:flow"), first, "drawn again lately: kept");
  assert.equal(store.has("v#1:flow"), false, "the least recently drawn went");
});

test("a zoomed view is pulled back into a box that shrank, a fitted one left to fit", () => {
  const st = drawn({ fit: false, view: { scale: 1, x: 380, y: 0 } });
  st.box = { w: 200, h: 300 };
  settle(st);
  assert.equal(st.view.x, 160);
  const fitted = drawn();
  settle(fitted);
  assert.equal(fitted.view, null);
});

test("a click handler wrapped for the viewport ignores the release that ends a pan", () => {
  const st = drawn();
  const got = [];
  const click = tapOnly(st, (x) => got.push(x));
  click(1);
  st.panned = true;
  click(2);
  assert.deepEqual(got, [1]);
});
