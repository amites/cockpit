// The browser beside the agent in the reading layout. terminal-browser opens in a pane split right of the agent's
// terminal, in the tab the chat stands in for; the side panel shows that tab zoomed on the browser, beside the chat.
// A browser that appears waits behind a mark on its session's sidebar row until the person goes there, and the focus
// its split takes is given back to where the person was (`guardFocus`), unless `browserTakesFocus` is on.

import { run, panes, focused, layout, shared, setShared } from "herdr";
import { openPanel, closePanel, panelOpen } from "./commands.js";
import { layoutName, nodeOf, CHAT_SUBJECT } from "./screens.js";
import { option } from "./config.js";
import { placeOf, samePlace, clearStarted, bumpWaiting } from "./waiting.js";

/** The side panel's child that shows the browser (cockpit-chat.json). */
export const BROWSER = "browser";

/** The pane cockpit zoomed for the panel: it only ever unzooms its own. */
export const ZOOMED = "cockpit.browser.zoomed";

/** Set while the Tab screen holds the browser the panel showed, so the panel shows it again with the chat. */
export const AWAY = "cockpit.browser.away";

/** When cockpit last moved the pane focus with the chat in front: a move takes the keyboard, which the box takes back. */
export const TOOK = "cockpit.browser.took";

/** How wide the panel opens for a browser, when it is narrower. */
const WIDTH = 600;

/** config.json's option that lets a browser an agent opens take the focus and the side panel at once. */
export const FOLLOW_OPTION = "browserTakesFocus";

/** The tooltip of the mark on a session whose browser waits. */
export const WAITING_TIP = "A browser is waiting · click to open it";

/**
 * How long after a pane appears the focus landing on it counts as taken from the person: nobody clicks a pane that
 * was not there a moment before, while terminal-browser focuses its split, then its tab, then the pane again.
 */
export const FRESH_MS = 4000;

/** How long a focus given back is left to land before the focus counts as the person's again. */
const SETTLE_MS = 800;

/** How long a browser the person went to stays ready for the panel to open on it. */
const READY_MS = 10_000;

/** Whether the person asked for the browser to take the focus and the panel as soon as it appears. */
function following() {
  return option(FOLLOW_OPTION, false) === true;
}

/** Whether a pane runs terminal-browser. */
export function isBrowserPane(p) {
  return Boolean(p?.terminal) && [p.program?.key, p.program?.name, p.app].some((n) => String(n ?? "").includes("terminal-browser"));
}

/** The terminal-browser pane in a tab, or null. */
export function browserIn(list, tab) {
  return (tab && (list ?? []).find((p) => p.tab === tab && isBrowserPane(p))) || null;
}

/**
 * The steps that make the window show the tab's browser in the panel beside the chat, from what it shows now: `inChat`
 * the chat in front, `onTab` the Tab screen, `child` the panel's shown child, `zoomed` the pane cockpit zoomed, `seen`
 * the browsers already brought in (a panel the person closes stays closed). A browser comes in once the person went to
 * it (`ready`), or as soon as it appears with `follow`; one still `pending` is let in when the person opens the panel on
 * it themselves. Pure, so tests can walk every state.
 */
export function browserSteps({ inChat, onTab, list, tab, focusedPane, panel, child, zoomed, away, seen, follow = false, ready = [], pending = [] }) {
  const steps = [];
  const browser = inChat ? browserIn(list, tab) : null;
  const showing = panel && child === BROWSER;
  const pane = (id) => (id ? (list ?? []).find((p) => p.pane === id) : null);
  const tabZoomed = (t) => (list ?? []).some((p) => p.tab === t && p.zoomed);
  // The agent's own pane gets the keyboard back when the browser stops filling the tab in front.
  const release = () => {
    const own = pane(zoomed);
    if (!own) return zoomed ? steps.push(["track", null]) : null;
    if (tabZoomed(own.tab)) steps.push(["unzoom", own.pane]);
    const agent = (list ?? []).find((p) => p.tab === own.tab && p.terminal && p.pane !== own.pane && !isBrowserPane(p));
    if (agent && own.tab === tab && focusedPane === own.pane) steps.push(["focus", agent.pane]);
    steps.push(["track", null]);
  };
  if (!browser) {
    if (showing && (onTab || inChat)) steps.push(["close"], ...(onTab ? [["away", true]] : []));
    release();
    return steps;
  }
  if (showing && pending.includes(browser.pane)) steps.push(["release", browser.pane]);
  const newcomer = !seen.includes(browser.pane) && (follow || ready.includes(browser.pane));
  if (newcomer) steps.push(["seen", browser.pane]);
  if ((newcomer || away) && !showing) steps.push(["open"]);
  if (away) steps.push(["away", false]);
  if (!showing && !newcomer && !away) {
    release();
    return steps;
  }
  if (zoomed && zoomed !== browser.pane) release();
  // A zoomed tab shows its focused pane: the browser gets the zoom, or the focus when the tab is zoomed already.
  if (!tabZoomed(tab)) steps.push(["zoom", browser.pane]);
  else if (focusedPane !== browser.pane) steps.push(["focus", browser.pane]);
  if (zoomed !== browser.pane) steps.push(["track", browser.pane]);
  return steps;
}

/**
 * Whether the focus on `focus` was taken from the person, who was at `place`: `browser` when it sits on a browser pane
 * that appeared within FRESH_MS and that the person has not gone to (`ready`); `hold` when it sits on a pane that just
 * appeared in another tab older than it (terminal-browser's split runs a shell before the browser); `fresh` for a pane
 * that just appeared in the person's own tab, which counts as theirs once it is no longer new; else null. `born` and
 * `tabBorn` say when each pane and tab was first seen; one not seen yet is the newest of all.
 */
export function takenFocus({ list, focus, place, born = {}, tabBorn = {}, now, ready = [] }) {
  if (!focus?.pane || !place || focus.pane === place.pane) return null;
  const all = list ?? [];
  // A place that went away is no place to give the focus back to.
  if (place.pane && !all.some((p) => p.pane === place.pane)) return null;
  const at = born[focus.pane] ?? now;
  if (now - at >= FRESH_MS || ready.includes(focus.pane)) return null;
  const pane = all.find((p) => p.pane === focus.pane);
  if (!pane) return null;
  if (isBrowserPane(pane)) return "browser";
  if (focus.tab === place.tab) return "fresh";
  const tabAt = tabBorn[focus.tab];
  return tabAt !== undefined && tabAt < at ? "hold" : null;
}

/**
 * The steps that keep a browser an agent opens from taking the window: a browser that just appeared is marked
 * (`pending`), the focus it took goes back to the person's `place` (`restore`), and a tab the person goes to, or the
 * browser pane they click once it is no longer new, lets its browser in (`ready`). `place` follows the focus while it
 * is the person's; `drop` forgets a browser that closed. With `follow`, browsers come in as they appear and nothing
 * waits. Pure, so tests can walk every state.
 */
export function guardSteps({ follow = false, list, focus, place, born = {}, tabBorn = {}, now, pending = [], ready = [], settling = false }) {
  const steps = [];
  const all = list ?? [];
  const here = new Set(all.map((p) => p.pane));
  for (const id of new Set([...pending, ...ready])) if (!here.has(id)) steps.push(["drop", id]);
  if (follow) {
    for (const id of pending) if (here.has(id)) steps.push(["drop", id]);
    if (focus && !samePlace(focus, place)) steps.push(["place", focus]);
    return steps;
  }
  const marked = new Set(pending.filter((id) => here.has(id)));
  const fresh = (id) => now - (born[id] ?? now) < FRESH_MS;
  for (const p of all) {
    if (!isBrowserPane(p) || !fresh(p.pane) || marked.has(p.pane) || ready.includes(p.pane)) continue;
    steps.push(["pending", p.pane]);
    marked.add(p.pane);
  }
  if (settling || !focus) return steps;
  const taken = takenFocus({ list: all, focus, place, born, tabBorn, now, ready });
  if (taken === "browser") return [...steps, ["restore", place]];
  if (taken) return steps;
  // The focus is the person's: coming to a tab, or clicking its browser, lets that browser in.
  const moved = !place || focus.tab !== place.tab || focus.space !== place.space;
  for (const id of marked) {
    const p = all.find((x) => x.pane === id);
    if (p.tab === focus.tab && (moved || focus.pane === id)) steps.push(["ready", id]);
  }
  if (!samePlace(focus, place)) steps.push(["place", focus]);
  return steps;
}

/** What `guardFocus` knows across ticks and copies of the mod: when each pane and tab appeared, and the marks. */
const watch = () => (globalThis.cockpitBrowserWatch ??= { started: false, born: {}, tabBorn: {}, place: null, pending: {}, ready: {}, settleUntil: 0 });

/**
 * Runs `guardSteps` on the window as it is, in any layout: the sidebar's clock calls it ten times a second, and the
 * reading layout's top bar before it moves the panel. Says whether a mark changed.
 */
export function guardFocus(now = Date.now()) {
  const w = watch();
  const list = panes() ?? [];
  const f = focused();
  // What is there at the first look was there before: only what appears after it is new.
  const since = w.started ? now : -Infinity;
  w.started = true;
  const panesHere = new Set(list.map((p) => p.pane));
  const tabsHere = new Set(list.map((p) => p.tab));
  for (const p of list) {
    w.born[p.pane] ??= since;
    w.tabBorn[p.tab] ??= since;
  }
  for (const id of Object.keys(w.born)) if (!panesHere.has(id)) delete w.born[id];
  for (const id of Object.keys(w.tabBorn)) if (!tabsHere.has(id)) delete w.tabBorn[id];
  for (const [id, at] of Object.entries(w.ready)) if (now - at > READY_MS) delete w.ready[id];
  const steps = guardSteps({
    follow: following(),
    list,
    focus: placeOf(f),
    place: w.place,
    born: w.born,
    tabBorn: w.tabBorn,
    now,
    pending: Object.keys(w.pending),
    ready: Object.keys(w.ready),
    settling: now < w.settleUntil,
  });
  let changed = false;
  for (const [step, arg] of steps) {
    if (step === "place") w.place = arg;
    else if (step === "restore") {
      restore(arg, f);
      w.settleUntil = now + SETTLE_MS;
    } else {
      changed = true;
      delete w.pending[arg];
      if (step === "drop") delete w.ready[arg];
      if (step === "pending") w.pending[arg] = now;
      if (step === "ready") w.ready[arg] = now;
    }
  }
  // A session started while the person was elsewhere is read once the chat follows it.
  const subject = shared(CHAT_SUBJECT);
  if (subject) clearStarted(String(subject));
  if (changed) bumpWaiting();
  return changed;
}

/** Gives the focus back to `place`: its space, its tab, then its pane; the chat's box takes the keyboard back. */
function restore(place, f) {
  if (place.space && place.space !== f?.space) run("space.select", { id: place.space });
  if (place.tab && place.tab !== f?.tab) run("tab.select", { id: place.tab });
  if (place.pane) run("pane.focus", { pane: place.pane });
  else if (place.terminal) run("pane.focus", { terminal: place.terminal });
  const tree = layout();
  if (layoutName() === "cockpit-chat" && nodeOf("screen", tree)?.active === "work" && nodeOf("view", tree)?.active === "chat") setShared(TOOK, Date.now());
}

/**
 * Whether the focus in front is one a browser took and cockpit is giving back, or is about to: what follows the focus
 * (the chat's subject, the sidebar's screen, the web panel) stays where the person was meanwhile.
 */
export function focusHeld(now = Date.now()) {
  const w = globalThis.cockpitBrowserWatch;
  if (!w?.started || following()) return false;
  if (now < w.settleUntil) return true;
  const taken = takenFocus({ list: panes(), focus: placeOf(focused()), place: w.place, born: w.born, tabBorn: w.tabBorn, now, ready: Object.keys(w.ready) });
  return taken === "browser" || taken === "hold";
}

/** The browser waiting in a tab, as its pane id, or null. */
export function waitingIn(tab) {
  const w = globalThis.cockpitBrowserWatch;
  if (!tab || !w) return null;
  const list = panes() ?? [];
  return Object.keys(w.pending).find((id) => list.some((p) => p.pane === id && p.tab === tab)) ?? null;
}

/** Lets a waiting browser in: the panel opens on it once its tab is in front, which the person's click brings. */
export function letIn(pane, now = Date.now()) {
  const w = watch();
  if (!(pane in w.pending)) return;
  delete w.pending[pane];
  w.ready[pane] = now;
  bumpWaiting();
}

/** Browsers already brought in, and when the last zoom or focus was asked: the window answers it a moment later. */
const seen = [];
let settlingUntil = 0;

/** Runs `browserSteps` on the window as it is, in the reading layout; any other layout gets back the zoom it gave. */
export function syncBrowser(now = Date.now()) {
  const marked = guardFocus(now);
  if (now < settlingUntil || focusHeld(now)) return marked;
  if (layoutName() !== "cockpit-chat" || !nodeOf(BROWSER)) return releaseBrowser() || marked;
  const tree = layout();
  const onWork = nodeOf("screen", tree)?.active === "work";
  const view = nodeOf("view", tree)?.active;
  const f = focused();
  const inChat = onWork && view === "chat";
  const steps = browserSteps({
    inChat,
    onTab: onWork && view === "tab",
    list: panes(),
    tab: f?.tab ?? null,
    focusedPane: f?.pane ?? null,
    panel: panelOpen(tree),
    child: nodeOf("panel-body", tree)?.active ?? null,
    zoomed: shared(ZOOMED) ?? null,
    away: shared(AWAY) === true,
    seen,
    follow: following(),
    ready: Object.keys(watch().ready),
    pending: Object.keys(watch().pending),
  });
  for (const [step, arg] of steps) {
    if (step === "seen") seen.push(arg);
    else if (step === "release") letIn(arg, now);
    else if (step === "open") open(tree);
    else if (step === "close") closePanel();
    else if (step === "away") setShared(AWAY, arg);
    else if (step === "track") setShared(ZOOMED, arg);
    else if (step === "zoom" || step === "unzoom") run("pane.zoom", { pane: arg });
    else if (step === "focus") run("pane.focus", { pane: arg });
  }
  if (steps.some(([step]) => step === "zoom" || step === "unzoom" || step === "focus")) {
    settlingUntil = now + 800;
    if (inChat) setShared(TOOK, now);
  }
  return steps.length > 0 || marked;
}

/** Opens the panel on the browser, wide enough for a page. */
function open(tree) {
  const width = nodeOf("panel", tree)?.size?.px ?? 0;
  if (width < WIDTH) run("layout.resize", { id: "panel", px: WIDTH });
  openPanel(BROWSER);
}

/** Unzooms the pane cockpit zoomed for the panel, if it still is, and gives the keyboard back to the agent's pane. */
export function releaseBrowser() {
  const zoomed = shared(ZOOMED);
  if (!zoomed) return false;
  const list = panes();
  const own = list.find((p) => p.pane === zoomed);
  if (own && list.some((p) => p.tab === own.tab && p.zoomed)) run("pane.zoom", { pane: zoomed });
  const agent = own && list.find((p) => p.tab === own.tab && p.terminal && p.pane !== own.pane && !isBrowserPane(p));
  if (agent && focused()?.pane === zoomed) run("pane.focus", { pane: agent.pane });
  setShared(ZOOMED, null);
  return true;
}

/**
 * Whether the chat's box should take the keyboard back after a move cockpit made with the chat in front (`took`): once
 * the move has landed, and not after another moment, so a later click of the person's stands.
 */
export function boxTakesBack({ took, answered, now }) {
  return Boolean(took) && took !== answered && now - took >= 300 && now - took <= 2000;
}
