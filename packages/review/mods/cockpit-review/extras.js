// The extra side panels `app.panels` of config.json adds, as `cockpit app install` wrote them to cockpit.json: another
// mod's view as a tab of the side panel, each `{id, mod, icon, label, key?}`. The activity bar shows them after its own,
// and `cockpit.panel:<id>` opens one.

import { shared, setShared } from "herdr";
import { installOf } from "./config.js";

/** The panels as last read from cockpit.json, shared so the activity bar and the commands see one list. */
export const EXTRA = "cockpit.panel.extra";

/** The well formed entries of a list: an id, a mod, an icon and a label of text. */
export function cleanExtras(list) {
  if (!Array.isArray(list)) return [];
  const text = (v) => typeof v === "string" && v.trim() !== "";
  return list
    .filter((p) => p && typeof p === "object" && text(p.id) && text(p.mod) && text(p.icon))
    .map((p) => ({ id: p.id, mod: p.mod, icon: p.icon, label: text(p.label) ? p.label : p.id, key: text(p.key) ? p.key : undefined }));
}

/** The extra panels as last read; none before a read. */
export const extraPanels = () => cleanExtras(shared(EXTRA));

/** The activity bar's items for them: those the shown layout has a node for. */
export const extraItems = (list, has) => list.filter((p) => has(p.id)).map((p) => ({ name: p.id, icon: p.icon, label: p.label, key: p.key }));

/** Reads cockpit.json again; true when the list changed. */
export async function readExtras() {
  const list = cleanExtras((await installOf())?.panels);
  if (JSON.stringify(list) === JSON.stringify(extraPanels())) return false;
  setShared(EXTRA, list);
  return true;
}

/** `workspace.panels` without the ids that were extra panels (`before`) and no longer are (`now`). */
export const withoutGone = (panels, before, now) => (Array.isArray(panels) ? panels.filter((p) => !before.includes(p) || now.includes(p)) : panels);
