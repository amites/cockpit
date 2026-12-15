// The side panel's activity bar: one icon per panel (Documents, Review, Runbook, Files, Changes, the Chromium browser
// when it is the side browser, and in the reading layout the terminal-browser beside the agent), the shown one marked
// by an accent edge, each with the badge its view publishes as shared `badge.<name>` = {count, tone}; a click switches
// the panel; after them, the extra panels `app.panels` adds. At the foot, one button has the panel fill the work area
// or go back beside the agent, the last closes it.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { run, layout, shared, setShared, panes, focused } from "herdr";
import { tokens, RADIUS, Icon, CornerCount } from "./ui.js";
import { findNode, PANELS, PANEL_CHILD, closePanel, panelFull, togglePanelFull } from "./status.js";
import { panelChild } from "./commands.js";
import { hint } from "./keymap.js";
import { BROWSER, browserIn } from "./browser.js";
import { WEB } from "./web.js";
import { extraPanels, extraItems, readExtras, withoutGone } from "./extras.js";
import { fullLook } from "./panel-full.js";

const ITEMS = [
  { name: "show", icon: "layers", label: "Documents", action: "cockpit.panel:show" },
  { name: "review", icon: "message-square", label: "Review", action: "cockpit.panel:review" },
  { name: "runbook", icon: "book", label: "Runbook", action: "cockpit.panel:runbook" },
  { name: "files", icon: "folder", label: "Files", action: "cockpit.panel:files" },
  { name: "changes", icon: "git-commit", label: "Git", action: "cockpit.panel:changes" },
  { name: "search", icon: "search", label: "Search", action: "cockpit.panel:search" },
  { name: BROWSER, icon: "globe", label: "The browser beside the agent" },
  { name: WEB, icon: "globe", label: "The browser" },
];

/** Whether an item has something to show here: a browser while there is one. */
function present(item, tree) {
  if (item.name === BROWSER) return Boolean(findNode(tree, BROWSER) && browserIn(panes(), focused()?.tab));
  if (item.name === WEB) return Boolean(findNode(tree, WEB) && shared("cockpit.web.model")?.enabled);
  return true;
}

/** How often the extra panels are read again, in ms. */
const READ_MS = 5000;

export default class Activity {
  init(_props, cx) {
    this.keep();
    this.look(cx);
  }

  /** The copy's clock: the extra panels are read again every few seconds, so an install reaches a window that stays open. */
  tick(cx, now) {
    if (now - (this.read ?? 0) >= READ_MS) this.look(cx);
  }

  /** Reads the extra panels from cockpit.json; a change redraws, and the ids that went leave `workspace.panels`. */
  look(cx) {
    this.read = Date.now();
    const before = extraPanels().map((p) => p.id);
    cx.spawn(async (cx) => {
      if (!(await readExtras().catch(() => false))) return;
      this.forget(before);
      this.keep();
      cx.notify();
    });
  }

  /** Takes the ids of panels that are no longer listed out of `workspace.panels`. */
  forget(before) {
    const panels = shared("workspace.panels");
    const left = withoutGone(panels, before, extraPanels().map((p) => p.id));
    if (Array.isArray(panels) && left.length !== panels.length) setShared("workspace.panels", left);
  }

  /** The tab bar restores a space's panel only among these, so the cockpit's own panels, and the extra ones, survive a space switch. */
  keep() {
    const panels = shared("workspace.panels");
    const want = [...Object.values(PANELS), "project-files", "project-changes", ...extraPanels().map((p) => p.id)];
    const have = Array.isArray(panels) ? panels : ["files", "changes"];
    if (want.some((p) => !have.includes(p))) setShared("workspace.panels", [...new Set([...have, ...want])]);
  }

  /** Another layout has no such panels: its tab bar would try to restore one and fail. */
  close() {
    const panels = shared("workspace.panels");
    const ours = [...Object.values(PANELS).filter((p) => p !== "files" && p !== "changes"), "project-files", "project-changes", ...extraPanels().map((p) => p.id)];
    if (Array.isArray(panels) && panels.some((p) => ours.includes(p))) setShared("workspace.panels", panels.filter((p) => !ours.includes(p)));
  }

  render() {
    const k = tokens();
    const active = findNode(layout(), "panel-body")?.active;
    const full = panelFull(layout());
    const button = (item) => {
      const child = panelChild(item.name);
      const on = active === child;
      const badge = shared(`badge.${item.name}`);
      const tone = badge?.tone ? k[badge.tone] ?? badge.tone : k.ring;
      return h_flex()
        .id(`act-${item.name}`)
        .w_full()
        .h(40)
        .relative()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_color(on ? k.foreground : k.mutedFg)
        .hover((s) => s.text_color(k.foreground))
        .tooltip(item.action ? hint(item.label, item.action) : item.key ? `${item.label}  ${item.key}` : item.label)
        // The flag says it at once, so a chat subject leaving before the layout catches up keeps this child.
        .on_click(() => (setShared(PANEL_CHILD, child), run("layout.select", { stack: "panel-body", child })))
        .when(on, (e) => e.child(div().absolute().left(0).top(10).bottom(10).w(2).rounded(1).bg(k.ring)))
        .child(h_flex().size(30).items_center().justify_center().rounded(RADIUS.md).when(on, (e) => e.bg(k.selected)).child(Icon(item.icon, { size: 17 })))
        .when(Boolean(badge?.count), (e) => e.child(CornerCount(badge.count, { tone, top: 4, right: 4 })));
    };
    return v_flex()
      .id("activity")
      .size_full()
      .py(6)
      .gap(2)
      .border_l_1()
      .border_color(k.border)
      .bg(k.chrome)
      .children([...ITEMS.filter((i) => present(i, layout())), ...extraItems(extraPanels(), (id) => Boolean(findNode(layout(), id)))].map(button))
      .child(div().flex_1())
      .child(
        h_flex()
          .id("act-full")
          .w_full()
          .h(36)
          .items_center()
          .justify_center()
          .cursor_pointer()
          .text_color(full ? k.foreground : k.mutedFg)
          .hover((s) => s.text_color(k.foreground))
          .tooltip(fullLook(full).tooltip)
          .on_click(() => togglePanelFull())
          .child(Icon(fullLook(full).icon, { size: 16 })),
      )
      .child(
        h_flex()
          .id("act-close")
          .w_full()
          .h(36)
          .items_center()
          .justify_center()
          .cursor_pointer()
          .text_color(k.mutedFg)
          .hover((s) => s.text_color(k.foreground))
          .tooltip(hint("Close the panel", "cockpit.panel"))
          .on_click(() => closePanel())
          .child(Icon("panel-right", { size: 16 })),
      );
  }
}
