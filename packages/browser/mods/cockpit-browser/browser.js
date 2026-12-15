// The browser beside the agent in the reading layout. terminal-browser opens in a pane split right of the agent's
// terminal, in the tab the chat stands in for; the side panel shows that tab zoomed on the browser, beside the chat.
// A browser that appears waits behind a mark on its session's sidebar row until the person goes there, and the focus
// its split takes is given back to where the person was (`guardFocus`), unless `browserTakesFocus` is on.

import { run, panes, focused, layout, shared, setShared } from "herdr";
import { openPanel, closePanel, panelOpen, panelFull } from "./commands.js";
import { layoutName, nodeOf, CHAT_SUBJECT } from "./screens.js";
import { option } from "./config.js";
import { placeOf, samePlace, clearStarted, bumpWaiting, noteAct, lastAct } from "./waiting.js";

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
 * How long after a pane appears the focus landing on it can count as taken from the person: terminal-browser splits,
 * starts the browser, then focuses its tab and its pane again within a moment.
 */
export const CLAIM_MS = 4000;

/** How long a shell split in the person's own tab waits to become a browser before it counts as theirs. */
const WAIT_MS = 2000;

/** How recent a click or key of the person's in the mod makes the focus that follows theirs. */
const ACT_MS = 1500;

/** How long a focus given back is left to land before it is checked. */
const SETTLE_MS = 800;

/** How many times one pane's focus is given back before it is left to the person. */
const MAX_RESTORES = 3;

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

/** Whether a pane runs an agent, which is what splits a browser beside itself. */
const isAgentPane = (p) => Boolean(p?.program?.agent);

/**
 * Whether the focus on `focus` was taken from the person, who was at `place`: `steal` when it landed on a pane that
 * appeared after cockpit first looked (`born`), less than CLAIM_MS ago, that nobody claimed, in a tab an agent runs in,
 * with no click or key of the person's in the mod just before (`actAt`). Across tabs or spaces that is enough, even
 * while the pane is still the shell terminal-browser starts in; in the person's own tab only a browser counts, and only
 * when they were on the agent itself (a browser split from their own shell is theirs). `wait` while such a pane in their
 * tab is still a shell, for at most WAIT_MS. Else null: the focus is the person's.
 */
export function takenFocus({ list, focus, place, born = {}, now, claimed = [], actAt = -Infinity }) {
  if (!focus?.pane || !place || focus.pane === place.pane || claimed.includes(focus.pane)) return null;
  const all = list ?? [];
  const pane = all.find((p) => p.pane === focus.pane);
  const from = place.pane ? all.find((p) => p.pane === place.pane) : null;
  // A place that went away is no place to give the focus back to.
  if (!pane || (place.pane && !from)) return null;
  const at = born[focus.pane] ?? now;
  if (!Number.isFinite(at) || now - at >= CLAIM_MS || now - actAt < ACT_MS) return null;
  if (!all.some((p) => p.tab === pane.tab && p.pane !== pane.pane && isAgentPane(p))) return null;
  if (focus.tab !== place.tab || focus.space !== place.space) return "steal";
  if (!isAgentPane(from)) return null;
  if (isBrowserPane(pane)) return "steal";
  return now - at < WAIT_MS ? "wait" : null;
}

/**
 * The steps that keep a browser an agent opens from taking the window: a browser that appears is marked (`pending`),
 * the focus taken goes back to the person's `place` (`restore`), checked once it had time to land (`landed`), tried once
 * more, then given up (`giveup`: the focus where it is counts as the person's). A tab the person goes to, or the browser
 * they click, lets its browser in (`ready`); a new pane the person focuses is theirs (`claim`). `place` follows the
 * focus while it is the person's; `drop` forgets a browser that closed. With `follow`, browsers come in as they appear
 * and nothing waits. Pure, so tests can walk every state.
 */
export function guardSteps({ follow = false, list, focus, place, born = {}, now, pending = [], ready = [], marked = [], claimed = [], restoring = null, restores = {}, actAt = -Infinity }) {
  const steps = [];
  const all = list ?? [];
  const here = new Set(all.map((p) => p.pane));
  for (const id of new Set([...pending, ...ready])) if (!here.has(id)) steps.push(["drop", id]);
  if (follow) {
    for (const id of pending) if (here.has(id)) steps.push(["drop", id]);
    if (restoring) steps.push(["landed"]);
    if (focus && !samePlace(focus, place)) steps.push(["place", focus]);
    return steps;
  }
  const waiting = new Set(pending.filter((id) => here.has(id)));
  for (const p of all) {
    if (!isBrowserPane(p) || !Number.isFinite(born[p.pane] ?? now) || marked.includes(p.pane) || waiting.has(p.pane) || ready.includes(p.pane)) continue;
    steps.push(["pending", p.pane]);
    waiting.add(p.pane);
  }
  if (!focus) return steps;
  if (restoring) {
    if (samePlace(focus, restoring.to)) return [...steps, ["landed"]];
    const between = focus.pane === restoring.pane || focus.tab === restoring.to.tab;
    if (between && now - restoring.at < SETTLE_MS) return steps;
    // The person went somewhere else meanwhile: theirs, at once.
    if (!between) return [...steps, ["landed"], ["claim", restoring.pane], ["place", focus]];
    if (restoring.tries < 2) return [...steps, ["restore", { ...restoring, tries: restoring.tries + 1 }]];
    return [...steps, ["giveup", restoring.pane], ["place", focus]];
  }
  const taken = takenFocus({ list: all, focus, place, born, now, claimed, actAt });
  if (taken === "steal" && (restores[focus.pane] ?? 0) < MAX_RESTORES) return [...steps, ["restore", { to: place, pane: focus.pane, tries: 1 }]];
  if (taken === "wait") return steps;
  if (taken === "steal") steps.push(["giveup", focus.pane]);
  // The focus is the person's: a new pane they are on is theirs, and coming to a tab, or clicking its browser, lets
  // that browser in.
  const bornAt = born[focus.pane] ?? now;
  if (Number.isFinite(bornAt) && now - bornAt < CLAIM_MS && !claimed.includes(focus.pane) && taken !== "steal") steps.push(["claim", focus.pane]);
  const moved = !place || focus.tab !== place.tab || focus.space !== place.space;
  for (const id of waiting) {
    const p = all.find((x) => x.pane === id);
    if (p.tab === focus.tab && (moved || focus.pane === id)) steps.push(["ready", id]);
  }
  if (!samePlace(focus, place)) steps.push(["place", focus]);
  return steps;
}

/** What `guardFocus` knows across ticks and copies of the mod: when each pane appeared, the marks and the restore. */
const watch = () =>
  (globalThis.cockpitBrowserWatch ??= { seeded: false, born: {}, place: null, pending: {}, ready: {}, marked: [], claimed: [], restoring: null, restores: {}, sig: null, busyUntil: 0 });

/** The window as `guardFocus` last acted on it: the same one again, with nothing in flight, needs no work. */
function signature(list, f, subject) {
  return JSON.stringify([list.map((p) => [p.pane, p.tab, p.program?.key, p.program?.name]), placeOf(f), subject]);
}

/**
 * Runs `guardSteps` on the window as it is, in any layout: the sidebar's clock calls it ten times a second, and the
 * reading layout's top bar before it moves the panel. Says whether a mark changed.
 */
export function guardFocus(now = Date.now()) {
  const w = watch();
  const list = panes();
  // Nothing is new before the window lists its panes: what the first list holds was there before cockpit looked.
  if (!Array.isArray(list) || !list.length) return false;
  const f = focused();
  const subject = shared(CHAT_SUBJECT);
  const sig = signature(list, f, subject);
  if (w.seeded && sig === w.sig && !w.restoring && now >= w.busyUntil) return false;
  w.sig = sig;
  const since = w.seeded ? now : -Infinity;
  const here = new Set(list.map((p) => p.pane));
  for (const p of list) {
    if (p.pane in w.born) continue;
    w.born[p.pane] = since;
    // A new pane keeps the clock working while it can still turn out to be a steal.
    if (w.seeded) w.busyUntil = now + CLAIM_MS;
  }
  w.seeded = true;
  for (const id of Object.keys(w.born)) if (!here.has(id)) delete w.born[id];
  w.claimed = w.claimed.filter((id) => here.has(id));
  w.marked = w.marked.filter((id) => here.has(id));
  for (const id of Object.keys(w.restores)) if (!here.has(id)) delete w.restores[id];
  for (const [id, at] of Object.entries(w.ready)) if (now - at > READY_MS) delete w.ready[id];
  const steps = guardSteps({
    follow: following(),
    list,
    focus: placeOf(f),
    place: w.place,
    born: w.born,
    now,
    pending: Object.keys(w.pending),
    ready: Object.keys(w.ready),
    marked: w.marked,
    claimed: w.claimed,
    restoring: w.restoring,
    restores: w.restores,
    actAt: lastAct(),
  });
  let changed = false;
  for (const [step, arg] of steps) {
    if (step === "place") w.place = arg;
    else if (step === "claim") w.claimed.push(arg);
    else if (step === "landed") w.restoring = null;
    else if (step === "giveup") {
      w.restoring = null;
      w.claimed.push(arg);
    } else if (step === "restore") {
      restore(arg.to, f);
      w.restoring = { ...arg, at: now };
      w.restores[arg.pane] = (w.restores[arg.pane] ?? 0) + 1;
    } else {
      changed = true;
      delete w.pending[arg];
      if (step === "drop") delete w.ready[arg];
      if (step === "pending") {
        w.pending[arg] = now;
        w.marked.push(arg);
      }
      if (step === "ready") w.ready[arg] = now;
    }
  }
  // A session started while the person was elsewhere is read once the chat follows it.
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
 * Whether the focus in front is one an agent's split took and cockpit is giving back, or is about to: what follows the
 * focus (the chat's subject, the sidebar's screen, the web panel) stays where the person was meanwhile. It never lasts
 * past a restore and its one retry.
 */
export function focusHeld(now = Date.now()) {
  const w = globalThis.cockpitBrowserWatch;
  if (!w?.seeded || following()) return false;
  if (w.restoring) return true;
  const taken = takenFocus({ list: panes(), focus: placeOf(focused()), place: w.place, born: w.born, now, claimed: w.claimed, actAt: lastAct() });
  return taken === "steal" && (w.restores[focused()?.pane] ?? 0) < MAX_RESTORES;
}

/** The browser waiting in a tab, as its pane id, or null. `list` is the host's panes when the caller read them already
 * (the sidebar reads them once per render, not once per agent row); nothing is read while no browser waits. */
export function waitingIn(tab, list) {
  const w = globalThis.cockpitBrowserWatch;
  if (!tab || !w || !Object.keys(w.pending).length) return null;
  list = list ?? panes() ?? [];
  return Object.keys(w.pending).find((id) => list.some((p) => p.pane === id && p.tab === tab)) ?? null;
}

/** Lets a waiting browser in: the panel opens on it once its tab is in front, which the person's click brings. */
export function letIn(pane, now = Date.now()) {
  const w = watch();
  noteAct(now);
  if (!(pane in w.pending)) return;
  delete w.pending[pane];
  w.ready[pane] = now;
  w.claimed.push(pane);
  bumpWaiting();
}

/** Browsers already brought in, and when the last zoom or focus was asked: the window answers it a moment later. */
const seen = [];
/** How many browsers `seen` remembers: enough for every pane a window holds. */
const SEEN_MAX = 64;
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
    if (step === "seen") {
      seen.push(arg);
      if (seen.length > SEEN_MAX) seen.shift();
    }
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
  if (width < WIDTH && !panelFull(tree)) run("layout.resize", { id: "panel", px: WIDTH });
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
