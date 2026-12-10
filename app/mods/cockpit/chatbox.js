// The chat's box behind one face: Herdr's multi-line Textarea (or its one-line Input on an older Herdr), or, with
// `chat.markdownBox` on, its Editor in Markdown mode, which colors what is typed without hiding a character.

import { div } from "gpui-kit";
import { Input, InputState } from "gpui-base";
import * as base from "gpui-base";
import * as herdr from "herdr";

/** What the empty box says, drawn by the widget itself or, over the Editor, which has none, by the box. */
export const PLACEHOLDER = "Ask anything, @ to mention files, / for commands";

/** The box grows from one line to eight, then scrolls. */
export const MIN_ROWS = 1;
export const MAX_ROWS = 8;

/** The events the box passes on, whichever widget it is. */
export const BOX_EVENTS = ["change", "submit", "focus", "blur", "paste_other"];

/** The text size of the box, the chat's base size. */
export const BOX_TEXT = 13;

/** Herdr's own interface font, for a settings file that names none. */
export const UI_FONT = "Geist";

/** An Editor line's height for its font size, and the average width of a character in ems, to guess where lines wrap. */
const LINE_EM = 1.5;
const CHAR_EM = { proportional: 0.52, mono: 0.6 };

/** Where the Editor starts its text, past its own left padding: the placeholder starts there too. */
const EDITOR_INSET = 6;

/** Which widget the box is: "editor" when asked for and this Herdr has one, else "textarea", else the one-line "input". */
export function boxKind(markdown, widgets = base) {
  if (markdown && widgets.Editor && widgets.EditorState) return "editor";
  return widgets.Textarea && widgets.TextareaState ? "textarea" : "input";
}

/** How many characters fit on a line `width` pixels wide at this font size; Infinity while the width is unknown. */
export function colsFor(width, size = BOX_TEXT, mono = false) {
  if (!(width > 0)) return Infinity;
  return Math.max(1, Math.floor(width / (size * (mono ? CHAR_EM.mono : CHAR_EM.proportional))));
}

/** The rows the box shows for `text`: each line, wrapped at `cols` characters, between `min` and `max`. */
export function boxRows(text, { cols = Infinity, min = MIN_ROWS, max = MAX_ROWS } = {}) {
  const rows = String(text ?? "")
    .split("\n")
    .reduce((n, line) => n + Math.max(1, Math.ceil([...line].length / cols)), 0);
  return Math.min(max, Math.max(min, rows));
}

/** The height of `rows` lines of the Editor at this font size. */
export function rowsHeight(rows, size = BOX_TEXT) {
  return rows * Math.ceil(size * LINE_EM);
}

/** The Markdown colors from the theme: code apart from the prose, headings, lists and links in accents, quotes dimmed. */
export function markdownSyntax(t = {}) {
  const fg = t.foreground;
  return {
    heading: t.ansi4 ?? fg,
    strong: fg,
    emphasis: fg,
    code: t.ansi2 ?? t.ansi6 ?? fg,
    quote: t.dim ?? t.muted ?? fg,
    list: t.ansi5 ?? fg,
    link: t.ansi4 ?? fg,
    punctuation: t.dim ?? fg,
  };
}

/** Whether Tab and ⇧Tab would indent in the box: the chat then takes both there, so they never do. */
export function boxIndents(kind) {
  return kind === "editor";
}

/**
 * The chat's box: the calls the chat makes on it are the same whichever widget is drawn. Handlers are kept, so the box
 * can be made again (a theme change, the setting turned on or off) with its text, cursor and focus.
 */
export class ChatBox {
  constructor({ markdown = false, placeholder = PLACEHOLDER } = {}) {
    this.placeholder = placeholder;
    this.handlers = [];
    this.focused = false;
    this.width = 0;
    this.make(boxKind(markdown), "", null);
  }

  /** Whether the box takes several lines (⇧⏎ a new one). */
  get multiLine() {
    return this.kind !== "input";
  }

  /** Whether Tab would indent here, so the chat binds it in the box. */
  get indents() {
    return boxIndents(this.kind);
  }

  /** The Editor's font: Herdr's interface font, its size the chat's own. */
  font() {
    const s = herdr.settings?.() ?? {};
    return { family: s.ui_font_family || UI_FONT, size: BOX_TEXT };
  }

  /** What makes the Editor look as it does: rebuilt when this changes. */
  look() {
    return this.kind === "editor" ? JSON.stringify([markdownSyntax(herdr.theme?.()), this.font()]) : "";
  }

  make(kind, value, range) {
    this.kind = kind;
    if (kind === "editor") {
      const font = this.font();
      this.state = base.EditorState.new({
        language: "markdown",
        value,
        line_numbers: false,
        folding: false,
        soft_wrap: true,
        font_family: font.family,
        font_size: font.size,
        syntax: markdownSyntax(herdr.theme?.()),
      });
    } else if (kind === "textarea") {
      this.state = base.TextareaState.new({ placeholder: this.placeholder, rows: MIN_ROWS, value });
      this.state.set_auto_grow?.(MIN_ROWS, MAX_ROWS);
    } else {
      this.state = InputState.new({ placeholder: this.placeholder, value });
    }
    this.looks = this.look();
    if (range) this.state.set_selected_range?.(range);
    this.state.on("focus", () => (this.focused = true));
    this.state.on("blur", () => (this.focused = false));
    for (const [event, handler] of this.handlers) this.state.on(event, handler);
  }

  /**
   * Makes the box again when the setting or the theme changed, with the same text, cursor and focus. Call it outside
   * render: a state is made by a live host call. Returns whether it did.
   */
  sync(markdown) {
    const kind = boxKind(markdown);
    if (kind === this.kind && this.look() === this.looks) return false;
    const value = this.value();
    const range = this.selected_range();
    const focused = this.focused;
    this.state.release?.();
    this.make(kind, value, range);
    if (focused) this.state.focus();
    return true;
  }

  value() {
    return this.state.value();
  }
  set_value(text) {
    this.state.set_value(text);
  }
  /** The selection in UTF-16 offsets; a one-line Input that cannot say has the cursor at the end. */
  selected_range() {
    const at = this.value().length;
    return this.state.selected_range?.() ?? { start: at, end: at };
  }
  set_selected_range(range) {
    this.state.set_selected_range?.(range);
  }
  /** Replaces the selection with `text`, as typing would. */
  replace(text) {
    if (this.state.replace) return void this.state.replace(text);
    const { start, end } = this.selected_range();
    const value = this.value();
    this.set_value(value.slice(0, start) + text + value.slice(end));
  }
  focus() {
    this.state.focus();
  }
  blur() {
    this.state.blur?.();
  }
  on(event, handler) {
    this.handlers.push([event, handler]);
    return this.state.on(event, handler);
  }
  release() {
    return this.state.release?.() ?? false;
  }

  /** The box to draw: the Editor sized from its lines, with the placeholder over it while empty. */
  element(k) {
    if (this.kind !== "editor") return (this.kind === "textarea" ? base.Textarea : Input).new(this.state).w_full().text_size(BOX_TEXT).text_color(k.foreground);
    const text = this.value();
    const rows = boxRows(text, { cols: colsFor(this.width, BOX_TEXT) });
    return div()
      .relative()
      .w_full()
      .h(rowsHeight(rows))
      .on_size_change((size, cx) => {
        const width = size.width / (herdr.settings?.().zoom ?? 1);
        const before = colsFor(this.width);
        this.width = width;
        if (colsFor(width) !== before) cx?.notify?.();
      })
      .child(base.Editor.new(this.state).size_full().text_size(BOX_TEXT).text_color(k.foreground))
      .when(!text, (e) => e.child(div().absolute().top(0).left(EDITOR_INSET).text_size(BOX_TEXT).text_color(k.mutedFg).child(this.placeholder)));
  }
}
