// What happened out of the person's view and waits for them behind a quiet mark on the sidebar's rows, instead of taking
// the window: a session started from a dialog they left. Copies of the mod share it on globalThis; it imports nothing,
// so tests load it as it is.

/** The tooltip of the mark on a session started while the person was elsewhere. */
export const STARTED_TIP = "Started while you were elsewhere · click to read it";

const store = () => (globalThis.cockpitWaiting ??= { started: new Map(), version: 0 });

/** Where the focus is, as the fields that say where the person is: {space, tab, pane, terminal}, or null. */
export function placeOf(f) {
  return f ? { space: f.space ?? null, tab: f.tab ?? null, pane: f.pane ?? null, terminal: f.terminal ?? null } : null;
}

/** Whether two places are the same space, tab and pane (the terminal when no pane is focused). */
export function samePlace(a, b) {
  if (!a || !b) return !a && !b;
  return a.space === b.space && a.tab === b.tab && (a.pane || b.pane ? a.pane === b.pane : a.terminal === b.terminal);
}

/** Marks a driven session, by its key, as started while the person was elsewhere. */
export function markStarted(key, now = Date.now()) {
  if (!key || store().started.has(key)) return;
  store().started.set(key, now);
  store().version++;
}

/** Whether a session waits behind the started mark. */
export function startedWaits(key) {
  return Boolean(key) && store().started.has(key);
}

/** Takes the started mark off a session, once it was read. */
export function clearStarted(key) {
  if (store().started.delete(key)) store().version++;
}

/** The sessions waiting behind the started mark. */
export function startedKeys() {
  return [...store().started.keys()];
}

/** A number that changes with every mark set or taken off, so a view knows to draw again. */
export function waitingVersion() {
  return store().version;
}

/** Counts a change made elsewhere (browser.js's marks) so views draw again. */
export function bumpWaiting() {
  store().version++;
}
