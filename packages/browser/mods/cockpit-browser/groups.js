// Project groups, as pure functions (no Herdr imports, so the tests run them as they are): the group to-do's rows, and
// when a move or an add must be confirmed first. Which pinned spaces are a group's inbox or to-do is hub.js's
// (groupSpaces), which has to stand alone as the hub package. The terminal's
// group to-do (herdr/tui/todo/src/group.rs) is the reference for every rule here.

/** The apps a space can show for a group, by the config's `app` and the layout's screen that shows it. */
export const GROUP_APPS = { inbox: "group-inbox", todo: "group-todo" };

/** The screens that show a group: one per app, the group they follow named in shared state (SELECTED). */
export const GROUP_SCREENS = Object.values(GROUP_APPS);

/** Shared state naming the group a group screen shows: `cockpit.group.<app>` is { id, name, confirm }. */
export const SELECTED = (app) => `cockpit.group.${app}`;

/** The shared selection a click on a group space writes: what the group screen follows. */
export const selection = (space) => ({ id: space.group, name: space.groupName, confirm: space.confirm });

/** The selection a group's tab entry (the hub's `tabs` list) writes: what the group to-do screen follows. */
export { selectionFromTab } from "./tabs.js";

/** Whether two selections name the same group (a changed name or confirm list is the same group). */
export const sameGroup = (a, b) => (a?.id ?? null) === (b?.id ?? null);

/** Whether moving into the section asks first. */
export const isGuarded = (confirm, section) => (confirm ?? []).some((c) => c.toLowerCase() === String(section ?? "").trim().toLowerCase());

/** The one to-do key the hub's guard names for a move: the armed key a confirmed move is sent with. */
export const moveArmed = (task) => `move-${task.key}`;

/** The armed key a confirmed add into a guarded section is sent with. */
export const addArmed = (sectionId) => `add-${sectionId}`;

/** A section's name in a project of the group. */
export function sectionName(group, projectId, sectionId) {
  for (const p of group?.projects ?? []) {
    if (p.id !== projectId) continue;
    const s = (p.sections ?? []).find((s) => s.id === sectionId);
    if (s) return s.name ?? "";
  }
  return null;
}

/** The sections a task can move to: its project's, in order, as { id, name }. */
export function targets(group, task) {
  const p = (group?.projects ?? []).find((p) => p.id === task?.projectId);
  return (p?.sections ?? []).filter((s) => typeof s.id === "string").map((s) => ({ id: s.id, name: s.name ?? "" }));
}

/**
 * The group's rows, by project then section (tasks with no section first), open tasks in their order; done ones only
 * when asked, and only tasks whose text holds the filter (any case). Rows are { kind: "project", name },
 * { kind: "section", project, id, name } and { kind: "task", task }.
 */
export function rows(group, showDone = false, filter = "") {
  const f = String(filter ?? "").toLowerCase();
  const tasks = (group?.tasks ?? []).filter((t) => (showDone || t.done !== true) && (!f || String(t.text ?? "").toLowerCase().includes(f)));
  const out = [];
  for (const p of group?.projects ?? []) {
    const inProject = tasks.filter((t) => t.projectId === p.id);
    if (!inProject.length && f) continue;
    out.push({ kind: "project", name: p.name ?? p.id });
    const sections = [{ id: null, name: "No section" }, ...(p.sections ?? []).map((s) => ({ id: s.id ?? null, name: s.name ?? "" }))];
    for (const s of sections) {
      const here = inProject.filter((t) => (t.sectionId ?? null) === s.id).sort((a, b) => (a.done === true) - (b.done === true) || (a.order ?? 0) - (b.order ?? 0));
      if (!here.length && (s.id === null || f)) continue;
      out.push({ kind: "section", project: p.id, id: s.id, name: s.name });
      out.push(...here.map((task) => ({ kind: "task", task })));
    }
  }
  return out;
}

/** The project and section a cursor is in: its task's, else the nearest heading above; null on a project heading. */
export function placeOf(list, cursor) {
  for (let i = Math.min(cursor, list.length - 1); i >= 0; i--) {
    const r = list[i];
    if (r.kind === "task") return { project: r.task.projectId, section: r.task.sectionId ?? null };
    if (r.kind === "section") return { project: r.project, section: r.id };
    return null;
  }
  return null;
}

/**
 * What picking a section for a task does: nothing when it is there already, a send, or a confirm first (a guarded
 * section). `send` is the hub call; `armed` rides with it only once the person confirmed.
 */
export function moveStep(group, confirm, task, sectionId) {
  if ((task.sectionId ?? null) === sectionId) return { kind: "none" };
  const name = sectionName(group, task.projectId, sectionId) ?? "";
  const send = { action: "task_move", args: [task, { sectionId }] };
  return isGuarded(confirm, name) ? { kind: "confirm", name, send, armed: moveArmed(task) } : { kind: "send", name, send };
}

/** What committing a new task's text does: nothing for empty text, a send, or a confirm first (a guarded section). */
export function addStep(group, confirm, groupId, place, text) {
  const t = String(text ?? "").trim();
  if (!t || !place) return { kind: "none" };
  const body = { projectId: place.project, sectionId: place.section ?? null, text: t };
  const send = { action: "task_add", args: [groupId, body] };
  const name = place.section ? sectionName(group, place.project, place.section) : null;
  return place.section && name !== null && isGuarded(confirm, name) ? { kind: "confirm", name, send, armed: addArmed(place.section) } : { kind: "send", name: name ?? "", send };
}
