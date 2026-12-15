// The mod loaded in a VM for drawing tests: Herdr's natives stubbed (any not given throws when called), elements kept as
// what was chained on them, so a test finds the ids, tooltips and handlers a view drew.
import { readFile, readdir } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

/** Elements as gpui chains them, each keeping what was set on it; `state` backs `shared` and holds the layout (`tree`). */
export function drawing(state = new Map()) {
  const element = (kind = "div", path = null) => {
    const value = { kind, path, kids: [], made: [] };
    const el = new Proxy(value, {
      get: (t, name) => {
        if (name in t) return t[name];
        if (name === "when") return (yes, draw) => (yes ? draw(el) : el);
        if (name === "child") return (child) => (value.kids.push(child), el);
        if (name === "children") return (children) => (value.kids.push(...children), el);
        return (...args) => (value.made.push([name, ...args]), el);
      },
    });
    return el;
  };
  const primitives = Object.fromEntries(["div", "svg", "image", "h_flex", "v_flex"].map((name) => [name, (path) => element(name, path)]));
  const runs = [];
  // A path builder takes every call and builds nothing; painting a path draws an empty element.
  const path = new Proxy({}, { get: (_t, name) => (name === "build" ? () => ({}) : () => path) });
  const globals = { window: { paint_path: () => element("path") } };
  const stubs = {
    herdr: {
      layout: () => state.get("tree") ?? { id: "root", children: [{ id: "view" }, { id: "panel" }] },
      run: (...args) => runs.push(args),
      shared: (key) => state.get(key),
      setShared: (key, value) => state.set(key, value),
      settings: () => ({ zoom: 1 }),
      // No keys bound: a tooltip reads without one (keymap.js asks for them since the PC keymap).
      keys: () => [],
      window: () => ({ platform: "macos" }),
      theme: () => ({ foreground: "#eeeeee", muted: "#aaaaaa", dim: "#888888", background: "#101010", border: "#333333" }),
    },
    "gpui-kit": { ...primitives, PathBuilder: path },
    "gpui-base": { ...primitives, VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) } },
  };
  const flat = (el) => (typeof el === "string" || !el ? [el] : [el, ...(el.kids ?? []).flatMap(flat)]);
  const made = (el, name) => (el?.made ?? []).filter(([n]) => n === name).map(([, ...args]) => args);
  const byId = (root, id) => flat(root).find((e) => made(e, "id").some(([x]) => x === id)) ?? null;
  const ids = (root) => flat(root).flatMap((e) => made(e, "id").map(([id]) => id));
  return { stubs, globals, runs, flat, made, byId, ids };
}

/** The named exports of the mod's modules (`{ Show: "./show.js#default", Graph: "./diagram.js#Graph" }`), loaded in a VM. */
export async function loadMod(wanted, stubs, globals = {}) {
  const context = createContext({ console, performance, setTimeout, clearTimeout, localStorage: { getItem: () => null, setItem() {} }, ...globals });
  // The hub's socket is never opened in these tests.
  const natives = { net: { default: {} }, ...stubs };
  const sources = new Map();
  const folder = new URL("../mods/cockpit/", import.meta.url);
  for (const name of await readdir(folder)) {
    if (!name.endsWith(".js")) continue;
    const text = await readFile(new URL(name, folder), "utf8");
    sources.set(`./${name}`, text);
    for (const match of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*"(herdr|gpui-kit|gpui-base)"/g)) {
      const exports = (natives[match[2]] ??= {});
      for (const word of match[1].split(",")) {
        const key = word.trim().split(/\s+as\s+/)[0];
        if (key) exports[key] ??= () => { throw new Error(`unexpected native call: ${key}`); };
      }
    }
  }
  const modules = new Map();
  const load = (name) => {
    if (modules.has(name)) return modules.get(name);
    const native = natives[name];
    const module = native
      ? new SyntheticModule(Object.keys(native), function () { for (const [k, v] of Object.entries(native)) this.setExport(k, v); }, { context })
      : new SourceTextModule(sources.get(name), { context, identifier: name });
    modules.set(name, module);
    return module;
  };
  const lines = Object.entries(wanted).map(([as, spec]) => {
    const [file, name] = spec.split("#");
    return `export { ${name} as ${as} } from "${file}";`;
  });
  const entry = new SourceTextModule(lines.join("\n"), { context });
  await entry.link(load);
  await entry.evaluate();
  return entry.namespace;
}
