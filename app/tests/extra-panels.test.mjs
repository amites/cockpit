import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";

/** extras.js on stand-ins for what it imports: `shared` is a plain map, cockpit.json is `install`. */
async function load({ install = null } = {}) {
  const store = {};
  const stubs = {
    herdr: { shared: (k) => store[k] ?? null, setShared: (k, v) => (store[k] = v) },
    "./config.js": { installOf: async () => install },
  };
  const context = createContext({ console });
  const source = await readFile(new URL("../mods/cockpit/extras.js", import.meta.url), "utf8");
  const mod = new SourceTextModule(source, { context, identifier: "extras.js" });
  await mod.link(async (spec) => {
    const values = stubs[spec];
    const m = new SyntheticModule(Object.keys(values), function () {
      for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    }, { context, identifier: spec });
    await m.link(() => {});
    return m;
  });
  await mod.evaluate();
  const plain = (f) => (...a) => JSON.parse(JSON.stringify(f(...a) ?? null));
  const ns = mod.namespace;
  return { readExtras: ns.readExtras, extraPanels: plain(ns.extraPanels), extraItems: plain(ns.extraItems), cleanExtras: ns.cleanExtras, withoutGone: plain(ns.withoutGone) };
}

const sessions = { id: "sessions", mod: "sessions", icon: "history", label: "Sessions", key: "⌃⌘7" };

test("the panels cockpit.json lists are read once, then only when they change", async () => {
  const x = await load({ install: { panels: [sessions, { id: "", mod: "x", icon: "a" }, null, { id: "plain", mod: "plain", icon: "layers" }] } });
  assert.deepEqual(x.extraPanels(), [], "none before a read");
  assert.equal(await x.readExtras(), true);
  assert.deepEqual(x.extraPanels().map((p) => [p.id, p.label]), [["sessions", "Sessions"], ["plain", "plain"]], "a label falls back to the id, a malformed entry is dropped");
  assert.equal(await x.readExtras(), false, "the same list is no change");
});

test("a cockpit.json without panels gives none", async () => {
  const x = await load({ install: { bin: "cockpit" } });
  assert.equal(await x.readExtras(), false);
  assert.deepEqual(x.extraPanels(), []);
});

test("the activity bar shows only the panels the shown layout has a node for, after its own, keeping their key", async () => {
  const x = await load();
  const items = x.extraItems(x.cleanExtras([sessions, { id: "gone", mod: "gone", icon: "layers" }]), (id) => id === "sessions");
  assert.deepEqual(items, [{ name: "sessions", icon: "history", label: "Sessions", key: "⌃⌘7" }]);
});

test("a panel taken out of the config leaves workspace.panels, and nothing else does", async () => {
  const x = await load();
  assert.deepEqual(x.withoutGone(["files", "sessions", "kept"], ["sessions", "kept"], ["kept"]), ["files", "kept"]);
  assert.deepEqual(x.withoutGone(["files"], [], []), ["files"]);
});
