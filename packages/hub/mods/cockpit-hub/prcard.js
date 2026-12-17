// The boards' card, Home's and the inbox's: a tone stripe down its left, a head line (an icon, a chip, the branch in
// mono, a timer on the right), the title, then what the board adds, the card's facts and its actions.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { tokens, TEXT, RADIUS, alpha, Mono, Chip } from "./ui.js";

/** A card's head line: its icon, a chip (a project, a source), the branch, and the timer on the right. */
export function CardHead({ icon, chip, chipColor, branch, timer, timerColor }) {
  const k = tokens();
  return h_flex()
    .w_full()
    .gap(6)
    .items_center()
    .child(icon)
    .when(Boolean(chip), (e) => e.child(Chip(chip, { color: chipColor })))
    .child(div().flex_1().min_w(0).truncate().font_family("JetBrains Mono").text_size(TEXT.xs).text_color(k.dim).child(branch ?? ""))
    .child(Mono(timer ?? "", { color: timerColor }));
}

/**
 * A board's card: `tone` colours its stripe and, when `tinted`, its ground; selected, its border. With no `head` the
 * title leads; a title that is no text is drawn as it is. `middle` sits between the title and the facts. A click and a right click are the board's; a flash ({ on, color }) fades over it.
 */
export function BoardCard(id, { tone, selected = false, tinted = false, head, title, middle = [], facts = [], actions = [], onClick, onRightClick, flash }) {
  const k = tokens();
  const body = v_flex()
    .flex_1()
    .min_w(0)
    .px(12)
    .py(10)
    .gap(7)
    .when(Boolean(head), (e) => e.child(head))
    .child(typeof title === "string" || title == null ? div().w_full().truncate().text_size(13.5).font_medium().text_color(k.foreground).child(title ?? "") : title)
    .children(middle.filter(Boolean))
    .when(facts.length > 0, (e) => e.child(h_flex().w_full().flex_wrap().gap(6).items_center().children(facts)))
    .when(actions.length > 0, (e) => e.child(h_flex().w_full().flex_wrap().gap(6).items_center().children(actions)));
  let el = div()
    .id(id)
    .w_full()
    .flex_none()
    .flex()
    .flex_row()
    .relative()
    .rounded(RADIUS.lg)
    .overflow_hidden()
    .border_1()
    .border_color(selected ? alpha(tone, 0.7) : k.border)
    .bg(tinted ? alpha(tone, 0.04) : k.card)
    .cursor_pointer()
    .hover((s) => s.border_color(alpha(tone, 0.5)))
    .when(Boolean(onClick), (e) => e.on_click(onClick))
    .when(Boolean(onRightClick), (e) => e.on_mouse_down("right", onRightClick))
    .child(div().w(3).flex_none().bg(tone))
    .child(body);
  if (flash) el = el.child(div().id(`${id}-flash`).absolute().inset_0().bg(alpha(flash.color ?? tone, 0.25)).opacity(flash.on ? 1 : 0).transition("opacity", { duration: 1400, easing: "ease-out" }));
  return el;
}
