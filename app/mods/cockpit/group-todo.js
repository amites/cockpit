// A project group's to-do: the group's tasks from the hub's `todo` view on the group's tab, by project and section ("No section"
// first), completed, reopened, added, edited and moved through the hub's `task_*` actions. A move into a guarded
// section (Ready for Claude by default), or an add into one, asks first and is sent armed only after a yes; the hub
// refuses it without. The terminal's version is herdr/tui/todo/src/group.rs, and the rules are groups.js's. The
// Markdown to-do (todo.js) is a different view and untouched.

import { div } from "gpui-kit";
import { h_flex, v_flex, InputState } from "gpui-base";
import { shared, setShared } from "herdr";
import * as hub from "./hub.js";
import { holds, MOVE_FIRST } from "./person.js";
import { show } from "./screens.js";
import { SELECTED, rows as buildRows, placeOf, targets, moveStep, addStep } from "./groups.js";
import { TODO_TAB, groupTab, selectionFromTab, tabEntry, pickedBy, strip, todoScreenFor } from "./tabs.js";
import {
  tokens, TEXT, RADIUS, Icon, Badge, Button, Checkbox, Kbd, ListRow, PageHeader, SearchField, TextField, KeyHints, Empty,
  Skeleton, Tabs, Toaster, Flashes, Scroller, Hover, alpha, HubDownBody, ChoiceKey,
} from "./ui.js";

/** What `cockpit.group.todo` asks for when nothing was picked. */
const NONE = "Pick a group in the sidebar";

export default class GroupTodo {
  init(_props, cx) {
    this.id = null;
    this.name = null;
    this.confirm = [];
    this.group = null;
    this.tabs = null;
    this.sub = null;
    this.docSeen = false;
    this.status = "connecting";
    this.sel = null; // the selected task's key
    this.showDone = false;
    this.filter = "";
    this.filtering = false;
    this.mode = null; // { kind: "add", place } | { kind: "edit", task } | { kind: "move", task, at } | { kind: "confirm", ... }
    this.hover = new Hover();
    this.toasts = new Toaster();
    this.flashes = new Flashes();
    this.scroller = new Scroller();
    this.handle = cx.focus_handle();
    this.editor = InputState.new({ placeholder: "What needs doing?" });
    this.editor.on("submit", (_e, cx) => this.commitText(cx));
    this.search = InputState.new({ placeholder: "Filter tasks…" });
    this.search.on("change", (_e, cx) => {
      this.filter = this.search.value();
      this.selectFirst();
      cx.notify();
    });
    this.search.on("submit", (_e, cx) => {
      this.filtering = false;
      this.handle.focus();
      cx.notify();
    });
    this.follow(cx);
  }

  /** Follows the hub's `todo` view on this group's tab: its group, name, guarded sections and the strip's tabs. */
  subscribe(cx) {
    this.sub?.stop();
    this.sub = null;
    if (!this.id) return;
    this.sub = hub.subscribe(
      cx,
      { views: [{ name: "todo", args: { tab: groupTab(this.id) } }] },
      (m, cx) => {
        if (m.view === "todo") this.take(m.value, cx);
        cx.notify();
      },
      (state, cx) => {
        this.status = state;
        cx.notify();
      },
    );
  }

  close() {
    this.sub?.stop();
  }

  /** The group the sidebar picked, read again as the copy draws and ticks: a different one starts from nothing. */
  follow(cx) {
    const picked = shared(SELECTED("todo"));
    const id = typeof picked?.id === "string" && picked.id ? picked.id : null;
    this.name = picked?.name ?? this.name;
    this.confirm = Array.isArray(picked?.confirm) ? picked.confirm : this.confirm;
    if (id === this.id) return;
    this.id = id;
    this.name = picked?.name ?? null;
    this.mode = null;
    this.sel = null;
    this.filter = "";
    this.search.set_value("");
    this.group = null;
    this.docSeen = false;
    this.subscribe(cx);
    this.selectFirst();
    cx?.notify();
  }

  tick(cx) {
    this.follow(cx);
  }

  /** Picks a tab: a group's stays here on that group, any other hands over to the to-do screen. */
  setTab(id, cx) {
    setShared(TODO_TAB, id);
    const entry = tabEntry(this.tabs, id);
    const picked = selectionFromTab(entry);
    if (picked) {
      setShared(SELECTED("todo"), picked);
      this.follow(cx);
    } else show(todoScreenFor(id));
    cx.notify();
  }

  /** Ignores a task: it leaves the group's list for the to-do's Archived tab until restored. */
  ignore(cx, task = this.task()) {
    if (task?.hide) cx.spawn(async (cx) => this.send(cx, "set_ignored", [task.hide, true]));
  }

  command(c, cx) {
    this.follow(cx);
    if (c === "focus" || c === "show:group-todo") this.handle.focus();
    cx.notify();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // The document

  /** The `todo` view's answer for this group's tab: { tab, group, confirm, name, tabs }. */
  take(value, cx) {
    const before = this.group;
    if (Array.isArray(value?.tabs)) this.tabs = value.tabs;
    // An answer for another tab is a stale one, from before the switch.
    if (value?.tab && value.tab !== groupTab(this.id)) return;
    if (typeof value?.name === "string" && value.name) this.name = value.name;
    if (Array.isArray(value?.confirm)) this.confirm = value.confirm;
    this.group = value?.group && typeof value.group === "object" ? value.group : null;
    this.docSeen = true;
    if (before && this.group) {
      const known = new Set((before.tasks ?? []).map((t) => t.key));
      for (const t of this.group.tasks ?? []) if (!known.has(t.key)) this.flashes.start(cx, t.key, tokens().ring);
    }
    if (!this.tasks().some((t) => t.key === this.sel)) this.selectFirst();
  }

  rows() {
    return buildRows(this.group, this.showDone, this.filter);
  }

  /** The tasks in view, in list order. */
  tasks() {
    return this.rows().filter((r) => r.kind === "task").map((r) => r.task);
  }

  task(key = this.sel) {
    return this.tasks().find((t) => t.key === key) ?? null;
  }

  selectFirst() {
    this.sel = this.tasks()[0]?.key ?? null;
  }

  step(by) {
    const list = this.tasks();
    if (!list.length) return;
    const at = Math.max(0, list.findIndex((t) => t.key === this.sel));
    this.sel = list[Math.max(0, Math.min(list.length - 1, at + by))].key;
  }

  /** The project and section the selection is in, for an add. */
  place() {
    const list = this.rows();
    const at = list.findIndex((r) => r.kind === "task" && r.task.key === this.sel);
    return placeOf(list, at < 0 ? 0 : at);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Actions

  /** One hub call. `armed` is the confirm key, sent only once the person said yes. */
  async send(cx, action, args, armed = null) {
    try {
      const app = action === "request_refresh" ? "inbox" : "todo";
      const r = await hub.request("act", { app, action, args, armed });
      if (r?.error) this.toasts.push(cx, r.error, { kind: "error" });
      else if (r?.note) this.toasts.push(cx, r.note, { kind: action === "open_link" ? "info" : "success" });
    } catch (e) {
      this.toasts.push(cx, "The hub did not answer", { kind: "error", description: String(e?.message ?? e) });
    }
    cx.notify();
  }

  toggle(cx, task = this.task()) {
    if (task) cx.spawn(async (cx) => this.send(cx, task.done ? "task_reopen" : "task_complete", [task]));
  }

  openLink(cx, task = this.task()) {
    if (task?.url) cx.spawn(async (cx) => this.send(cx, "open_link", [task.url]));
  }

  refresh(cx) {
    cx.spawn(async (cx) => this.send(cx, "request_refresh", []));
  }

  startAdd(cx) {
    const place = this.place();
    if (!place) return this.toasts.push(cx, "Select a task or section to add into", { kind: "info" });
    this.mode = { kind: "add", place };
    this.editor.set_value("");
    this.editor.focus();
    cx.notify();
  }

  startEdit(cx, task = this.task()) {
    if (!task) return;
    this.sel = task.key;
    this.mode = { kind: "edit", task };
    this.editor.set_value(task.text ?? "");
    this.editor.focus();
    cx.notify();
  }

  /** Enter in the text bar: an add (asking first in a guarded section) or an edit. */
  commitText(cx) {
    const mode = this.mode;
    if (!mode) return;
    const text = this.editor.value().trim();
    this.handle.focus();
    if (mode.kind === "edit") {
      this.mode = null;
      if (text && text !== mode.task.text) cx.spawn(async (cx) => this.send(cx, "task_update", [mode.task, { text }]));
    } else if (mode.kind === "add") {
      const step = addStep(this.group, this.confirm, this.id, mode.place, text);
      if (step.kind === "confirm") this.mode = { kind: "confirm", title: `Add into ${step.name}?`, description: text, step };
      else {
        this.mode = null;
        if (step.kind === "send") cx.spawn(async (cx) => this.send(cx, step.send.action, step.send.args));
      }
    }
    cx.notify();
  }

  startMove(cx, task = this.task()) {
    if (!task || !targets(this.group, task).length) return;
    this.sel = task.key;
    this.mode = { kind: "move", task, at: 0 };
    cx.notify();
  }

  /** A section picked for a move: sent at once, or confirmed first when it is guarded. */
  pickSection(cx, task, section) {
    const step = moveStep(this.group, this.confirm, task, section.id);
    if (step.kind === "confirm") this.mode = { kind: "confirm", title: `Move into ${step.name}?`, description: task.text, step };
    else {
      this.mode = null;
      if (step.kind === "send") cx.spawn(async (cx) => this.send(cx, step.send.action, step.send.args));
    }
    cx.notify();
  }

  /** The person's answer to a confirm: only a yes sends, and with the armed key. */
  answer(cx, yes) {
    const step = this.mode?.step;
    this.mode = null;
    this.handle.focus();
    if (yes && step) cx.spawn(async (cx) => this.send(cx, step.send.action, step.send.args, step.armed));
    else if (step) this.toasts.push(cx, step.send.action === "task_add" ? "Not added" : "Not moved", { kind: "info" });
    cx.notify();
  }

  cancel(cx) {
    this.mode = null;
    this.handle.focus();
    cx.notify();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Keys

  key(e, cx) {
    const k = e.keystroke;
    const mode = this.mode;
    if (mode?.kind === "confirm") {
      // Only y: Enter opened this dialog (the picker, the add field), so a repeat or a double press must not answer it.
      if (k === "y") this.answer(cx, true);
      else this.answer(cx, false);
      return true;
    }
    if (mode?.kind === "move") {
      const list = targets(this.group, mode.task);
      if (k === "escape" || k === "q") this.cancel(cx);
      else if (k === "down" || k === "j") mode.at = Math.min(list.length - 1, mode.at + 1);
      else if (k === "up" || k === "k") mode.at = Math.max(0, mode.at - 1);
      else if (/^[1-9]$/.test(k) && list[Number(k) - 1]) this.pickSection(cx, mode.task, list[Number(k) - 1]);
      else if (k === "enter" && list[mode.at]) this.pickSection(cx, mode.task, list[mode.at]);
      cx.notify();
      return true;
    }
    if (mode) {
      if (k === "escape") this.cancel(cx);
      return k === "escape";
    }
    if (this.filtering) {
      if (k !== "escape") return false;
      this.filtering = false;
      this.filter = "";
      this.search.set_value("");
      this.handle.focus();
      cx.notify();
      return true;
    }
    if (holds(this, e, ["space"])) return this.toasts.push(cx, MOVE_FIRST, { kind: "info" }), cx.notify(), true;
    // 1-9 pick a tab by its place in the strip, { and } step through them.
    const tab = this.id ? pickedBy(this.tabs, groupTab(this.id), k) : null;
    if (tab) return this.setTab(tab, cx), true;
    switch (k) {
      case "j":
      case "down":
        this.step(1);
        break;
      case "k":
      case "up":
        this.step(-1);
        break;
      case "g":
      case "home":
        this.step(-1e6);
        break;
      case "shift-g":
      case "end":
        this.step(1e6);
        break;
      case "x":
      case "space":
        this.toggle(cx);
        break;
      case "a":
        this.startAdd(cx);
        break;
      case "e":
        this.startEdit(cx);
        break;
      case "m":
        this.startMove(cx);
        break;
      case "i":
        this.ignore(cx);
        break;
      case "o":
      case "enter":
        this.openLink(cx);
        break;
      case "/":
        this.filtering = true;
        this.search.focus();
        break;
      case "d":
      case "z":
        this.showDone = !this.showDone;
        this.selectFirst();
        break;
      case "r":
      case "shift-r":
        this.refresh(cx);
        break;
      case "escape":
        this.filter = "";
        this.search.set_value("");
        break;
      default:
        return false;
    }
    cx.notify();
    return true;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Drawing

  taskRow(t, k) {
    const sel = this.sel === t.key;
    return ListRow(`gtask-${t.key}`, {
      selected: sel,
      flash: this.flashes.of(t.key),
      hover: this.hover,
      leading: Checkbox(`gcheck-${t.key}`, { checked: t.done === true, onClick: (_e, cx) => this.toggle(cx, t), tooltip: t.done ? "Reopen" : "Done" }),
      title: div().flex_1().min_w(0).truncate().when(t.done === true, (e) => e.line_through().text_color(k.mutedFg)).child(t.text ?? ""),
      meta: t.due ? Badge(String(t.due), "outline") : null,
      actions: [
        t.url && Button(`gopen-${t.key}`, { icon: "external", variant: "ghost", size: "icon-sm", tooltip: "Open  o", onClick: (_e, cx) => this.openLink(cx, t) }),
        Button(`gedit-${t.key}`, { icon: "pencil", variant: "ghost", size: "icon-sm", tooltip: "Edit  e", onClick: (_e, cx) => this.startEdit(cx, t) }),
        t.hide && Button(`gignore-${t.key}`, { icon: "eye-off", variant: "ghost", size: "icon-sm", tooltip: "Ignore  i", onClick: (_e, cx) => this.ignore(cx, t) }),
        Button(`gmove-${t.key}`, { icon: "arrow-right", variant: "ghost", size: "icon-sm", tooltip: "Move to a section  m", onClick: (_e, cx) => this.startMove(cx, t) }),
      ].filter(Boolean),
      onClick: (_e, cx) => {
        this.sel = t.key;
        this.handle.focus();
        cx.notify();
      },
      onDoubleClick: (_e, cx) => this.startEdit(cx, t),
    });
  }

  heading(r, k) {
    if (r.kind === "project") {
      return h_flex().h(34).px(10).items_center().gap(8).child(Icon("folder", { size: 14, color: k.mutedFg })).child(div().text_size(TEXT.base).font_semibold().child(r.name));
    }
    return h_flex().h(28).pl(26).pr(10).items_center().child(div().text_size(TEXT.xs).font_semibold().text_color(k.mutedFg).child(String(r.name).toUpperCase()));
  }

  body(k) {
    if (!this.id) return Empty({ icon: "list-todo", title: NONE, description: "A group's to-do opens from its space in the sidebar." });
    if (!this.group) {
      if (this.status.startsWith("error")) return HubDownBody("gtodo-hub-down", this, this.status, k);
      if (this.docSeen) return Empty({ icon: "list-todo", title: "No such group", description: `The hub has no group “${this.id}” with a to-do: check the config's groups.` });
      return v_flex().p(16).gap(10).children([0, 1, 2, 3, 4].map((i) => h_flex().gap(10).items_center().child(Skeleton({ w: 16, h: 16, radius: RADIUS.sm })).child(Skeleton({ w: 180 + ((i * 97) % 260) }))));
    }
    const list = this.rows();
    if (this.filter && !list.some((r) => r.kind === "task")) return Empty({ icon: "search", title: "No task matches", description: `Nothing has “${this.filter}”.` });
    if (!list.length) return Empty({ icon: "list-todo", title: "No projects", description: "This group's to-do has no projects yet." });
    const at = list.findIndex((r) => r.kind === "task" && r.task.key === this.sel);
    const rows = list.map((r) => (r.kind === "task" ? { height: 36, el: this.taskRow(r.task, k) } : { height: r.kind === "project" ? 34 : 28, el: this.heading(r, k) }));
    return this.scroller.view("gtodo-list", rows, at);
  }

  /** The text bar for an add or an edit, above the footer. */
  textBar(k) {
    const m = this.mode;
    if (m?.kind !== "add" && m?.kind !== "edit") return null;
    const where = m.kind === "add" ? `Add${m.place.section ? "" : " (no section)"}` : "Edit";
    return h_flex()
      .id("gtodo-text")
      .px(24)
      .py(8)
      .gap(10)
      .flex_none()
      .items_center()
      .border_t_1()
      .border_color(k.border)
      .child(div().flex_none().text_size(TEXT.sm).text_color(k.mutedFg).child(where))
      .child(div().flex_1().child(TextField(this.editor)))
      .child(Kbd("⏎"));
  }

  dialog(k) {
    const m = this.mode;
    if (m?.kind !== "move" && m?.kind !== "confirm") return null;
    let title;
    let description;
    let body = null;
    const actions = [];
    if (m.kind === "confirm") {
      title = m.title;
      description = m.description;
      actions.push(Button("gdlg-no", { label: "Cancel", variant: "outline", kbd: "esc", onClick: (_e, cx) => this.answer(cx, false) }), Button("gdlg-yes", { label: "Confirm", kbd: "⏎", onClick: (_e, cx) => this.answer(cx, true) }));
    } else {
      title = "Move to a section";
      description = m.task.text;
      const list = targets(this.group, m.task);
      body = v_flex().gap(4).children(
        list.map((s, i) =>
          h_flex()
            .id(`gdlg-section-${s.id}`)
            .h(36)
            .px(10)
            .gap(10)
            .items_center()
            .rounded(RADIUS.md)
            .border_1()
            .border_color(m.at === i ? k.ring : k.border)
            .cursor_pointer()
            .hover((x) => x.bg(k.accent))
            .on_click((_e, cx) => this.pickSection(cx, m.task, s))
            .child(ChoiceKey(i + 1))
            .child(div().flex_1().text_size(TEXT.base).child(s.name))
            .when((m.task.sectionId ?? null) === s.id, (e) => e.child(Badge("here", "outline"))),
        ),
      );
      actions.push(Button("gdlg-cancel", { label: "Cancel", variant: "outline", kbd: "esc", onClick: (_e, cx) => this.cancel(cx) }));
    }
    return div()
      .id("gtodo-dialog")
      .absolute()
      .inset_0()
      .bg("#00000066")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(
        v_flex().size_full().items_center().justify_center().child(
          v_flex()
            .id("gtodo-dialog-card")
            .w(460)
            .p(20)
            .gap(14)
            .rounded(RADIUS.lg)
            .border_1()
            .border_color(k.border)
            .bg(k.popover)
            .shadow_lg()
            .child(v_flex().gap(4).child(div().text_size(TEXT.lg).font_semibold().child(title)).when(Boolean(description), (e) => e.child(div().text_size(TEXT.sm).text_color(k.mutedFg).child(description))))
            .when(Boolean(body), (e) => e.child(body))
            .child(h_flex().justify_end().gap(8).children(actions)),
        ),
      );
  }

  render(cx) {
    this.follow(cx);
    const k = tokens();
    const g = this.group;
    const open = (g?.tasks ?? []).filter((t) => t.done !== true).length;
    const done = (g?.tasks ?? []).length - open;
    const fresh = g?.fresh?.todo;
    const error = fresh?.error;
    const description = g ? `${open} open · ${done} done${fresh?.at ? "" : " · waiting for the first read"}` : this.id ? "Loading…" : NONE;
    const root = v_flex()
      .id("group-todo")
      .track_focus(this.handle)
      .size_full()
      .relative()
      .bg(k.background)
      .text_color(k.foreground)
      .text_size(TEXT.base)
      .on_mouse_down("left", () => {
        if (!this.mode && !this.filtering) this.handle.focus();
      })
      .on_key_down((e, cx) => {
        if (this.key(e, cx)) cx.stop_propagation();
      })
      .child(
        PageHeader({
          icon: "list-todo",
          title: `${this.name ?? this.id ?? "Group"} · To-do`,
          description,
          actions: [
            Button("grefresh", { icon: "refresh-cw", variant: "ghost", size: "icon", tooltip: "Refresh  r", onClick: (_e, cx) => this.refresh(cx) }),
            Button("gadd", { label: "Add", icon: "plus", size: "sm", kbd: "a", disabled: !g, onClick: (_e, cx) => this.startAdd(cx) }),
          ],
        }),
      )
      .when(Boolean(error), (e) => e.child(h_flex().mx(24).mt(12).px(12).py(8).flex_none().gap(8).items_center().rounded(RADIUS.md).bg(alpha(k.destructive, 0.1)).child(Icon("triangle-alert", { size: 13, color: k.destructive })).child(div().truncate().text_size(TEXT.sm).text_color(k.destructive).child(String(error)))))
      .when(Boolean(this.tabs?.length && this.id), (e) =>
        e.child(h_flex().px(24).pt(12).flex_none().child(Tabs("todo-tabs", { items: strip(this.tabs), value: groupTab(this.id), onChange: (v, cx) => this.setTab(v, cx) }))),
      )
      .child(
        h_flex()
          .px(24)
          .py(12)
          .gap(8)
          .flex_none()
          .items_center()
          .child(
            h_flex()
              .id("gfilter")
              .flex_1()
              .on_mouse_down("left", (_e, cx) => {
                this.filtering = true;
                cx.notify();
              })
              .child(SearchField(this.search, { active: this.filtering, kbd: "/" })),
          )
          .child(Button("gfold", { label: this.showDone ? "Hide done" : "Show done", icon: this.showDone ? "eye-off" : "eye", variant: "outline", size: "sm", kbd: "d", onClick: (_e, cx) => ((this.showDone = !this.showDone), this.selectFirst(), cx.notify()) })),
      )
      .child(v_flex().flex_1().min_h(0).px(16).child(this.body(k)))
      .child(this.textBar(k) ?? div())
      .child(KeyHints([["j k", "move"], ["x", "done"], ["a", "add"], ["e", "edit"], ["m", "move"], ["i", "ignore"], ["o", "open"], ["/", "filter"], ["d", "done tasks"], ["1-9", "tab"], ["r", "refresh"]]));
    const toasts = this.toasts.render();
    let out = toasts ? root.child(toasts) : root;
    const dialog = this.dialog(k);
    if (dialog) out = out.child(dialog);
    return out;
  }
}
