// The arithmetic of a zoomable, pannable viewport (the show view's diagrams): a view is `{scale, x, y}`, the content drawn
// `scale` times its size with its top left corner at (x, y) of the viewport, all in layout pixels. Pure, for the views
// and their tests.

/** How far a viewport zooms: from a fifth to four times the content's size, a button or key step at a time. */
export const ZOOM = { min: 0.2, max: 4, step: 1.25 };

/** How far the pointer moves, in pixels, before a press is a pan rather than a click. */
export const PAN_SLOP = 4;

/** How much of the content a pan keeps in the viewport, in pixels, so it is never dragged out of sight. */
export const PAN_KEEP = 40;

/** The gap Fit leaves around the content, in pixels. */
export const FIT_PAD = 12;

/** The band the corner toolbar takes at the top of the viewport, which Fit leaves clear, in pixels. */
export const TOOLBAR = 36;

/** The shortest viewport, in pixels. */
export const MIN_HEIGHT = 120;

/** The labels of the viewport's toolbar and keys. */
export const ZOOM_TIPS = { out: "Zoom out (−)", in: "Zoom in (+)", fit: "Fit (0)", fitLabel: "Fit", pan: "Drag to pan, ⌘ and scroll to zoom" };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** A scale kept between `ZOOM.min` and `ZOOM.max`; anything not a number reads as 1. */
export function clampScale(scale) {
  return clamp(Number.isFinite(scale) && scale > 0 ? scale : 1, ZOOM.min, ZOOM.max);
}

/** The view zoomed to `to`, the content point under `at` (viewport pixels) staying under it. */
export function zoomAbout(view, to, at) {
  const scale = clampScale(to);
  const r = scale / view.scale;
  return { scale, x: at.x - (at.x - view.x) * r, y: at.y - (at.y - view.y) * r };
}

/** The view one step in (`dir` 1) or out (-1), about the viewport's centre. */
export function zoomStep(view, dir, box) {
  return zoomAbout(view, view.scale * (dir > 0 ? ZOOM.step : 1 / ZOOM.step), { x: box.w / 2, y: box.h / 2 });
}

/**
 * The view that fits `content` ({w, h} at scale 1) into `box` both ways, centred: never larger than `max` nor smaller
 * than `min`, as the show view's `fit` sizes a diagram to its pane, below a band `top` high left for the toolbar.
 * Content still too big at `min` starts at its top left corner.
 */
export function fitView(content, box, { min = ZOOM.min, max = 1, pad = FIT_PAD, top = 0 } = {}) {
  const sw = (box.w - 2 * pad) / Math.max(1, content.w);
  const sh = (box.h - top - 2 * pad) / Math.max(1, content.h);
  const scale = clamp(Math.min(sw, sh), Math.max(ZOOM.min, min), Math.min(ZOOM.max, max));
  const place = (room, size) => (size * scale <= room - 2 * pad ? (room - size * scale) / 2 : pad);
  return { scale, x: place(box.w, content.w), y: top + place(box.h - top, content.h) };
}

/**
 * The viewport's height: the content's height at the scale that fits the width, with the toolbar's band `top`, between
 * `MIN_HEIGHT` and `cap`.
 */
export function viewportHeight(content, width, cap, { min = ZOOM.min, max = 1, pad = FIT_PAD, top = 0 } = {}) {
  const scale = clamp((width - 2 * pad) / Math.max(1, content.w), Math.max(ZOOM.min, min), max);
  return Math.round(clamp(content.h * scale + 2 * pad + top, MIN_HEIGHT, Math.max(MIN_HEIGHT, cap)));
}

/** The view moved no further than keeps `keep` pixels of the content inside the box on every side. */
export function clampPan(view, content, box, keep = PAN_KEEP) {
  const w = content.w * view.scale, h = content.h * view.scale;
  const kx = Math.min(keep, w), ky = Math.min(keep, h);
  return { ...view, x: clamp(view.x, kx - w, box.w - kx), y: clamp(view.y, ky - h, box.h - ky) };
}

/** Whether a press that moved (dx, dy) has gone past the slop: a click until then. */
export function pastSlop(dx, dy, slop = PAN_SLOP) {
  return Math.hypot(dx, dy) > slop;
}

/** A press at `point` (window pixels) on a viewport showing `view`, the start of a possible pan. */
export function press(view, point) {
  return { from: { x: point.x, y: point.y }, x: view.x, y: view.y, moved: false };
}

/** The pan a press has become with the pointer at `point`: null while it is still a click. Marks the press moved. */
export function dragTo(drag, point) {
  const dx = point.x - drag.from.x, dy = point.y - drag.from.y;
  if (!drag.moved && !pastSlop(dx, dy)) return null;
  drag.moved = true;
  return { x: drag.x + dx, y: drag.y + dy };
}

/** The factor a wheel step zooms by: up (a positive `dy`, in pixels) zooms in. One step stays within half and double. */
export function wheelFactor(dy) {
  return clamp(2 ** ((Number(dy) || 0) / 240), 0.5, 2);
}

/** What a key does to a focused viewport: "in", "out", "fit" or null. Charts read the same keys for their own zoom. */
export function zoomKey(key) {
  if (key === "+" || key === "=" || key === "shift-=" || key === "shift-+") return "in";
  if (key === "-" || key === "_") return "out";
  if (key === "0") return "fit";
  return null;
}

/**
 * The key a block's viewport is kept under: its view and place, not the view's write time, so a live update or a rewrite
 * of the same block keeps where it was zoomed and panned. A block of another type in that place starts afresh.
 */
export function viewportKey(viewName, block) {
  return `${viewName ?? ""}#${block?.n ?? ""}:${block?.type ?? ""}`;
}

/** How many viewport states a store keeps: the least recently drawn goes first. */
export const KEPT = 200;

/** The viewport state kept in `store` under `key`, made the first time: `{fit: true}` until zoomed or panned. */
export function keptViewport(store, key) {
  let st = store.get(key);
  if (st) store.delete(key);
  else st = { fit: true, view: null, drag: null, panned: false };
  store.set(key, st);
  while (store.size > KEPT) store.delete(store.keys().next().value);
  return st;
}

/** Drops the viewport states of view `viewName` whose block is no longer in `blocks`. */
export function pruneViewports(store, viewName, blocks) {
  const prefix = `${viewName ?? ""}#`;
  const live = new Set((blocks ?? []).map((b) => viewportKey(viewName, b)));
  for (const key of [...store.keys()]) if (key.startsWith(prefix) && !live.has(key)) store.delete(key);
}

/** A graph's layout direction as drawn: its own, or "TB" when a wide chart was turned top to bottom. */
export function layoutShape(dir, turned) {
  return turned ? "TB" : dir ?? "TB";
}

/**
 * Fits a viewport state again when its layout's direction changed, the boxes then in other places altogether; a new
 * status or label keeps the zoom and pan. True when it fitted again.
 */
export function refitOnShape(st, shape) {
  const turned = st.shape !== undefined && st.shape !== shape;
  st.shape = shape;
  if (turned) applyZoom(st, "fit");
  return turned;
}

/** Keeps a zoomed or panned view inside its box after the box or the content changed size (the full panel, a resize). */
export function settle(st) {
  if (st.fit || !st.view || !st.content || !st.box) return;
  st.view = clampPan(st.view, st.content, st.box);
}

/** `fn` as a click handler that ignores the click ending a pan. */
export function tapOnly(st, fn) {
  return (...args) => (st.panned ? undefined : fn(...args));
}

/** The view a viewport state shows for this content in this box: the fitted one until the person zoomed or panned. */
export function shownView(st, content, box, opts) {
  return st.fit || !st.view ? fitView(content, box, opts) : st.view;
}

/**
 * Zooms a viewport state one step "in" or "out" about its centre, or back to "fit", from the content, box and fit limits
 * its last draw left on it (`st.content`, `st.box`, `st.limits`). False when it has not been drawn yet.
 */
export function applyZoom(st, action) {
  if (action === "fit") {
    st.fit = true;
    st.view = null;
    return true;
  }
  if ((action !== "in" && action !== "out") || !st.content || !st.box) return false;
  const now = shownView(st, st.content, st.box, st.limits);
  st.view = clampPan(zoomStep(now, action === "in" ? 1 : -1, st.box), st.content, st.box);
  st.fit = false;
  return true;
}

/** Zooms a viewport state by `factor` about `at` (a wheel step or a pinch under the pointer). */
export function zoomAt(st, factor, at) {
  if (!st.content || !st.box || !Number.isFinite(factor) || factor <= 0) return false;
  const now = shownView(st, st.content, st.box, st.limits);
  st.view = clampPan(zoomAbout(now, now.scale * factor, at), st.content, st.box);
  st.fit = false;
  return true;
}

/** Pans a viewport state for a pointer at `point` during the press `st.drag`; false while the press is still a click. */
export function panTo(st, point) {
  if (!st.drag || !st.content || !st.box) return false;
  const moved = dragTo(st.drag, point);
  if (!moved) return false;
  const now = shownView(st, st.content, st.box, st.limits);
  st.view = clampPan({ scale: now.scale, ...moved }, st.content, st.box);
  st.fit = false;
  st.panned = true;
  return true;
}

/** Starts a press on a viewport state: a pan once it moves past the slop, a click on what is under it otherwise. */
export function pressOn(st, point) {
  if (!st.content || !st.box) return;
  st.drag = press(shownView(st, st.content, st.box, st.limits), point);
  st.panned = false;
}
