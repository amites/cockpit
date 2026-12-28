// What a cockpit view in a pane of its own tells that pane's header (`pane.js`), so the two draw as one row: a show
// view's title and its line under it, its page, and that it reviews the agent's changes. Kept in shared state by pane,
// as Herdr gives a mod pane's header only the pane's id and the mod's name.

import { run, shared, setShared } from "herdr";

/** Shared: {pane: {title, sub, url}} for each pane whose view draws no header of its own. */
export const PANE_HEADS = "cockpit.pane-heads";

/** What the view in `pane` gives its header, or null when it gives nothing (a terminal, a view with its own header). */
export function paneHead(pane) {
  const heads = shared(PANE_HEADS);
  return (heads && typeof heads === "object" && heads[pane]) || null;
}

/**
 * Sets what the view in `pane` gives its header (null takes it back), and drops the panes no longer in `live` (the
 * ids of the panes open now). Written only when it changes: every mod draws again on a write.
 */
export function publishHead(pane, head, live) {
  const before = shared(PANE_HEADS);
  const heads = before && typeof before === "object" ? before : {};
  const next = {};
  for (const [p, h] of Object.entries(heads)) if (p === pane ? head : live.includes(p)) next[p] = p === pane ? head : h;
  if (head && !(pane in next)) next[pane] = head;
  if (JSON.stringify(next) !== JSON.stringify(heads)) setShared(PANE_HEADS, next);
}

/**
 * Opens the side panel on the review of the agent in front. The flags are set as openPanel sets them
 * (`cockpit.panel.open`, `cockpit.panel.child` in commands.js), so a subject leaving before the layout catches up keeps
 * the review.
 */
export function openReviewPanel() {
  setShared("cockpit.panel.open", true);
  setShared("cockpit.panel.child", "review");
  run("layout.show", { id: "panel" });
  run("layout.select", { stack: "panel-body", child: "review" });
}
