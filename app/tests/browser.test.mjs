// The browser beside the agent in Cockpit Chat: a terminal-browser split right of the agent's terminal shows in the side
// panel, its tab zoomed on it, while the chat stays in front; the Cockpit layout keeps the tab's panes as they are. A
// browser that appears waits behind a mark until the person goes to it, and the focus its split takes is given back.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";

const MODS = new URL("../mods/cockpit/", import.meta.url);

const program = (key, name = key) => ({ key, name, icon: null, tint: false, tile: null, color: null, shell: false, agent: key === "claude" });
const AGENT = { pane: "p62d2", terminal: "t2", tab: "tb1", title: "claude", program: program("claude", "Claude Code"), zoomed: false };
const BROWSER_PANE = { pane: "pe496", terminal: "t3", tab: "tb1", title: "Acme preview", program: program("program", "terminal-browser"), zoomed: false };

async function load(layoutName) {
  const tree = JSON.parse(await readFile(new URL(`../layouts/${layoutName}.json`, import.meta.url), "utf8"));
  const state = new Map(Object.entries({ layout: layoutName }));
  const ran = [];
  const world = { panes: [], focus: null };
  const find = (node, id) => {
    if (!node || typeof node !== "object") return null;
    if (node.id === id) return node;
    for (const c of [...(node.children ?? []), ...(node.floating ?? [])]) {
      const found = find(c, id);
      if (found) return found;
    }
    return null;
  };
  const imports = {
    herdr: {
      run: (name, args) => {
        ran.push([name, args]);
        if (name === "layout.select") find(tree, args.stack).active = args.child;
        if (name === "layout.show" || name === "layout.hide") find(tree, args.id).hidden = name === "layout.hide";
        return null;
      },
      layout: () => tree,
      shared: (key) => state.get(key) ?? null,
      setShared: (key, value) => state.set(key, value),
      panes: () => world.panes,
      focused: () => world.focus,
    },
    "./hub.js": { subscribe: () => ({ stop() {} }), act: async () => ({}), sleep: async () => {}, remoteMachine: () => null, isNotInstalled: () => false, isStoppedOnPurpose: () => false, downWords: () => "" },
  };
  const context = createContext({ console });
  const sources = new Map();
  const modules = new Map();
  for (const name of await readdir(MODS)) {
    if (!name.endsWith(".js")) continue;
    const text = await readFile(new URL(name, MODS), "utf8");
    sources.set(`./${name}`, text);
    for (const match of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*"(herdr|gpui-kit|gpui-base|gpui-components)"/g)) {
      const exports = (imports[match[2]] ??= {});
      for (const word of match[1].split(",")) exports[word.trim().split(/\s+as\s+/)[0]] ??= () => null;
    }
    for (const match of text.matchAll(/import\s+(\w+)\s*,?\s*(?:\{[^}]*\})?\s*from\s*"(herdr|gpui-kit|gpui-base|gpui-components)"/g)) {
      (imports[match[2]] ??= {}).default ??= class {};
    }
  }
  const linker = (name) => {
    if (modules.has(name)) return modules.get(name);
    const native = name.startsWith("./") && !imports[name] ? null : imports[name];
    const module = native
      ? new SyntheticModule(Object.keys(native), function () {
        for (const [key, value] of Object.entries(native)) this.setExport(key, value);
      }, { context })
      : new SourceTextModule(sources.get(name), { context, identifier: name });
    modules.set(name, module);
    return module;
  };
  const module = new SourceTextModule('export * as browser from "./browser.js";', { context });
  await module.link(linker);
  await module.evaluate();
  return { browser: module.namespace.browser, tree, state, ran, world, node: (id) => find(tree, id) };
}

/** A value made in the mod's own realm, as plain data. */
const plain = (v) => JSON.parse(JSON.stringify(v));

const base = { inChat: true, onTab: false, list: [AGENT, BROWSER_PANE], tab: "tb1", focusedPane: "p62d2", panel: false, child: "show", zoomed: null, away: false, seen: [] };

test("a browser the person went to opens the panel on it and zooms its tab on it; one still waiting stays quiet", async () => {
  const { browser } = await load("cockpit-chat");
  assert.deepEqual(plain(browser.browserSteps({ ...base, ready: ["pe496"] })), [["seen", "pe496"], ["open"], ["zoom", "pe496"], ["track", "pe496"]]);
  assert.deepEqual(plain(browser.browserSteps({ ...base, pending: ["pe496"] })), [], "no panel, no zoom, no focus");
  assert.deepEqual(plain(browser.browserSteps(base)), [], "a browser nobody let in stays where it is");
  assert.equal(browser.isBrowserPane(AGENT), false);
  assert.equal(browser.browserIn([AGENT, BROWSER_PANE], "tb2"), null, "another tab's browser is not this agent's");
});

test("a panel the person closed stays closed, and the tab gets its panes and its focus back", async () => {
  const { browser } = await load("cockpit-chat");
  const list = [AGENT, { ...BROWSER_PANE, zoomed: true }];
  const closed = { ...base, list, focusedPane: "pe496", panel: false, child: "browser", zoomed: "pe496", seen: ["pe496"] };
  assert.deepEqual(plain(browser.browserSteps(closed)), [["unzoom", "pe496"], ["focus", "p62d2"], ["track", null]]);
  const settled = { ...closed, list: [AGENT, BROWSER_PANE], focusedPane: "p62d2", zoomed: null };
  assert.deepEqual(plain(browser.browserSteps(settled)), [], "nothing to do once it is put back");
  assert.deepEqual(plain(browser.browserSteps({ ...settled, panel: true })), [["zoom", "pe496"], ["track", "pe496"]], "reopened on the browser, it zooms again");
});

test("something focusing the agent in the zoomed tab hands the panel back to the browser", async () => {
  const { browser } = await load("cockpit-chat");
  const list = [{ ...AGENT, zoomed: true }, BROWSER_PANE];
  const state = { ...base, list, panel: true, child: "browser", zoomed: "pe496", seen: ["pe496"] };
  assert.deepEqual(plain(browser.browserSteps(state)), [["focus", "pe496"]]);
  assert.deepEqual(plain(browser.browserSteps({ ...state, focusedPane: "pe496" })), [], "steady while it shows");
});

test("the Tab screen takes the browser back from the panel, and the chat gives it to the panel again", async () => {
  const { browser } = await load("cockpit-chat");
  const list = [AGENT, { ...BROWSER_PANE, zoomed: true }];
  const onTab = { ...base, inChat: false, onTab: true, list, focusedPane: "pe496", panel: true, child: "browser", zoomed: "pe496", seen: ["pe496"] };
  assert.deepEqual(plain(browser.browserSteps(onTab)), [["close"], ["away", true], ["unzoom", "pe496"], ["focus", "p62d2"], ["track", null]]);
  const back = { ...base, panel: false, child: "browser", away: true, seen: ["pe496"] };
  assert.deepEqual(plain(browser.browserSteps(back)), [["open"], ["away", false], ["zoom", "pe496"], ["track", "pe496"]]);
});

test("the browser closing closes its panel and forgets the zoom", async () => {
  const { browser } = await load("cockpit-chat");
  const state = { ...base, list: [AGENT], panel: true, child: "browser", zoomed: "pe496", seen: ["pe496"] };
  assert.deepEqual(plain(browser.browserSteps(state)), [["close"], ["track", null]]);
  assert.deepEqual(plain(browser.browserSteps({ ...state, child: "show" })), [["track", null]], "another panel stays");
});

test("in the window: the panel opens wide enough on the browser, and leaving the layout unzooms", async () => {
  const f = await load("cockpit-chat");
  f.world.panes = [AGENT];
  f.world.focus = { space: "s1", tab: "tb1", pane: "p62d2", terminal: "t2" };
  f.node("screen").active = "work";
  f.node("view").active = "chat";
  f.browser.syncBrowser(500);
  f.world.panes = [AGENT, BROWSER_PANE];
  f.browser.syncBrowser(600);
  assert.equal(f.browser.waitingIn("tb1"), "pe496", "a browser in the tab in front is marked, not shown");
  assert.deepEqual(f.ran, []);
  f.browser.letIn("pe496", 900);
  assert.equal(f.browser.syncBrowser(1000), true);
  const names = f.ran.map(([name]) => name);
  assert.deepEqual(plain(f.ran.find(([n]) => n === "layout.resize")), ["layout.resize", { id: "panel", px: 600 }]);
  assert.ok(names.includes("layout.show") && f.node("panel-body").active === "browser", names.join(" "));
  assert.deepEqual(plain(f.ran.at(-1)), ["pane.zoom", { pane: "pe496" }]);
  assert.equal(f.state.get(f.browser.ZOOMED), "pe496");
  f.ran.length = 0;
  assert.equal(f.browser.syncBrowser(1200), false, "the window answers the zoom before the next step");
  f.world.panes = [{ ...AGENT, zoomed: true }, { ...BROWSER_PANE, zoomed: true }];
  f.world.focus = { tab: "tb1", pane: "pe496", terminal: "t3" };
  f.state.set("layout", "cockpit");
  f.browser.releaseBrowser();
  assert.deepEqual(plain(f.ran), [["pane.zoom", { pane: "pe496" }], ["pane.focus", { pane: "p62d2" }]]);
  assert.equal(f.state.get(f.browser.ZOOMED), null);
});

test("the cockpit layout has no browser panel and never zooms a browser", async () => {
  const f = await load("cockpit");
  f.state.set("layout", "cockpit");
  f.world.panes = [AGENT, BROWSER_PANE];
  f.world.focus = { tab: "tb1", pane: "p62d2", terminal: "t2" };
  assert.equal(f.node("browser"), null);
  assert.equal(f.browser.syncBrowser(5000), false);
  assert.deepEqual(f.ran, []);
});

test("the chat's box takes the keyboard back once the panel's move landed, once, and never long after", async () => {
  const { browser } = await load("cockpit-chat");
  const at = { took: 10_000, answered: null, now: 10_400 };
  assert.equal(browser.boxTakesBack(at), true);
  assert.equal(browser.boxTakesBack({ ...at, answered: 10_000 }), false, "answered already");
  assert.equal(browser.boxTakesBack({ ...at, now: 10_100 }), false, "the move has not landed yet");
  assert.equal(browser.boxTakesBack({ ...at, now: 13_000 }), false, "a later click of the person's stands");
  assert.equal(browser.boxTakesBack({ ...at, took: null }), false);
});

// The person types in the chat on Sam's session (tb0); Maya's agent in tb1 opens a browser in the background.
const SAM = { pane: "p0a11", terminal: "t1", tab: "tb0", title: "claude", program: program("claude", "Claude Code"), zoomed: false };
const HERE = { space: "s1", tab: "tb0", pane: "p0a11", terminal: "t1" };
const THERE = { space: "s1", tab: "tb1", pane: "pe496", terminal: "t3" };
const SHELL = { ...BROWSER_PANE, program: program("zsh"), title: "zsh" };
const old = { p0a11: -Infinity, p62d2: -Infinity };
const guard = { follow: false, list: [SAM, AGENT, BROWSER_PANE], focus: HERE, place: HERE, born: { ...old, pe496: 10_000 }, now: 10_200, pending: [], ready: [] };
const stolen = { ...guard, focus: THERE };

test("a browser an agent opens in a background tab gives the focus back and waits behind a mark", async () => {
  const { browser } = await load("cockpit-chat");
  assert.deepEqual(plain(browser.guardSteps(stolen)), [["pending", "pe496"], ["restore", { to: HERE, pane: "pe496", tries: 1 }]]);
  assert.deepEqual(plain(browser.browserSteps({ ...base, pending: ["pe496"] })), [], "nothing opens or zooms meanwhile");
  // Its second focus, once the first came back, is given back too, a few times at most.
  assert.deepEqual(plain(browser.guardSteps({ ...stolen, marked: ["pe496"], pending: ["pe496"], restores: { pe496: 1 } }))[0][0], "restore");
  assert.deepEqual(plain(browser.guardSteps({ ...stolen, marked: ["pe496"], pending: ["pe496"], restores: { pe496: 3 } })), [["giveup", "pe496"], ["ready", "pe496"], ["place", THERE]]);
});

test("the focus a split takes across tabs goes back while the pane is still a shell, and a slow browser is still marked", async () => {
  const { browser } = await load("cockpit-chat");
  const split = { ...stolen, list: [SAM, AGENT, SHELL] };
  assert.equal(browser.takenFocus(split), "steal");
  assert.deepEqual(plain(browser.guardSteps(split)), [["restore", { to: HERE, pane: "pe496", tries: 1 }]]);
  // The browser starts in it long after: marked all the same, with the focus where the person is.
  assert.deepEqual(plain(browser.guardSteps({ ...guard, now: 30_000, claimed: [] })), [["pending", "pe496"]]);
});

test("a browser the person starts from their own shell, or reaches by a click, keeps the focus", async () => {
  const { browser } = await load("cockpit-chat");
  // Their own shell in tb2, no agent there: terminal-browser splits beside it and focuses the split.
  const mine = { pane: "p5b20", terminal: "t5", tab: "tb2", title: "zsh", program: program("zsh"), zoomed: false };
  const own = { ...BROWSER_PANE, tab: "tb2" };
  const at = { space: "s1", tab: "tb2", pane: "p5b20", terminal: "t5" };
  const onIt = { space: "s1", tab: "tb2", pane: "pe496", terminal: "t3" };
  const ran = plain(browser.guardSteps({ ...guard, list: [mine, own, AGENT], place: at, focus: onIt }));
  assert.deepEqual(ran, [["pending", "pe496"], ["claim", "pe496"], ["ready", "pe496"], ["place", onIt]]);
  // Even beside an agent, in their own tab, a split from their own shell is theirs.
  assert.equal(browser.takenFocus({ ...guard, list: [mine, { ...AGENT, tab: "tb2" }, own], place: at, focus: onIt }), null);
  // A click or key in the mod just before: the person went there.
  assert.equal(browser.takenFocus({ ...stolen, actAt: 10_000 }), null);
  // A tab no agent runs in: nothing to give back.
  assert.equal(browser.takenFocus({ ...stolen, list: [SAM, BROWSER_PANE] }), null);
});

test("a browser that appears in the person's own tab is only marked, and the focus it takes from the agent goes back", async () => {
  const { browser } = await load("cockpit-chat");
  const mine = { space: "s1", tab: "tb1", pane: "p62d2", terminal: "t2" };
  const quiet = { ...guard, list: [AGENT, BROWSER_PANE], focus: mine, place: mine };
  assert.deepEqual(plain(browser.guardSteps(quiet)), [["pending", "pe496"]], "marked; staying in the tab lets nothing in");
  const took = { ...quiet, focus: { ...mine, pane: "pe496", terminal: "t3" } };
  assert.deepEqual(plain(browser.guardSteps(took)), [["pending", "pe496"], ["restore", { to: mine, pane: "pe496", tries: 1 }]]);
  // Its shell waits a moment to become a browser, then counts as the person's: no hold lasts.
  assert.equal(browser.takenFocus({ ...took, list: [AGENT, SHELL] }), "wait");
  assert.equal(browser.takenFocus({ ...took, list: [AGENT, SHELL], now: 12_500 }), null);
});

test("a restore is checked: landed it ends, the person's own move wins at once, and one retry is all", async () => {
  const { browser } = await load("cockpit-chat");
  const restoring = { to: HERE, pane: "pe496", tries: 1, at: 10_200 };
  const on = { ...stolen, pending: ["pe496"], marked: ["pe496"], restoring, now: 10_400 };
  assert.deepEqual(plain(browser.guardSteps({ ...on, focus: HERE })), [["landed"]]);
  assert.deepEqual(plain(browser.guardSteps(on)), [], "let land");
  const away = { space: "s2", tab: "tb9", pane: "p9c00", terminal: "t9" };
  assert.deepEqual(plain(browser.guardSteps({ ...on, focus: away })), [["landed"], ["claim", "pe496"], ["place", away]]);
  assert.deepEqual(plain(browser.guardSteps({ ...on, now: 11_100 })), [["restore", { ...restoring, tries: 2 }]]);
  assert.deepEqual(plain(browser.guardSteps({ ...on, restoring: { ...restoring, tries: 2 }, now: 11_100 })), [["giveup", "pe496"], ["place", THERE]]);
});

test("going to the browser's tab lets it in, and the panel opens on it there", async () => {
  const { browser } = await load("cockpit-chat");
  const there = { space: "s1", tab: "tb1", pane: "p62d2", terminal: "t2" };
  assert.deepEqual(plain(browser.guardSteps({ ...guard, focus: there, pending: ["pe496"], marked: ["pe496"] })), [["ready", "pe496"], ["place", there]]);
  assert.deepEqual(plain(browser.browserSteps({ ...base, ready: ["pe496"] })), [["seen", "pe496"], ["open"], ["zoom", "pe496"], ["track", "pe496"]]);
  const opened = plain(browser.browserSteps({ ...base, panel: true, child: "browser", pending: ["pe496"] }));
  assert.deepEqual(opened, [["release", "pe496"], ["zoom", "pe496"], ["track", "pe496"]], "opening the panel by hand lets it in");
});

test("a pane the person focuses that is not new is never given back", async () => {
  const { browser } = await load("cockpit-chat");
  const older = { ...stolen, born: { ...old, pe496: -Infinity } };
  assert.equal(browser.takenFocus(older), null);
  assert.deepEqual(plain(browser.guardSteps(older)), [["place", THERE]]);
});

test("a driven session's row, or the bar, marks a browser waiting in its tab", async () => {
  const waiting = await import("../mods/cockpit/waiting.js");
  assert.equal(waiting.waitKind({ driven: true, browser: "pe496", started: true }), "browser");
  assert.equal(waiting.waitKind({ driven: true, started: true }), "started");
  assert.equal(waiting.waitKind({ driven: false, started: true }), null);
  const bar = await readFile(new URL("chat-top.js", MODS), "utf8");
  assert.match(bar, /waitingIn\(focused\(\)\?\.tab\)/, "the top bar draws the tab in front's globe");
});

test("with browserTakesFocus on, a browser takes the focus and the panel as it appears, as it always did", async () => {
  const { browser } = await load("cockpit-chat");
  assert.equal(browser.FOLLOW_OPTION, "browserTakesFocus");
  const on = { ...stolen, follow: true };
  assert.deepEqual(plain(browser.guardSteps(on)), [["place", THERE]], "no mark, no restore");
  assert.deepEqual(plain(browser.guardSteps({ ...on, pending: ["pe496"] })), [["drop", "pe496"], ["place", THERE]], "marks left go");
  assert.deepEqual(plain(browser.browserSteps({ ...base, follow: true })), [["seen", "pe496"], ["open"], ["zoom", "pe496"], ["track", "pe496"]]);
});

test("a browser that closes drops its mark, and its panel and zoom go as before", async () => {
  const { browser } = await load("cockpit-chat");
  assert.deepEqual(plain(browser.guardSteps({ ...guard, list: [SAM, AGENT], pending: ["pe496"] })), [["drop", "pe496"]]);
  const state = { ...base, list: [AGENT], panel: true, child: "browser", zoomed: "pe496", seen: ["pe496"] };
  assert.deepEqual(plain(browser.browserSteps(state)), [["close"], ["track", null]]);
});

test("in the window, in any layout: a stolen focus goes back, is checked, and the browser is marked", async () => {
  const f = await load("cockpit");
  f.state.set("layout", "cockpit");
  f.world.panes = [SAM, AGENT];
  f.world.focus = HERE;
  assert.equal(f.browser.guardFocus(1_000), false);
  f.world.panes = [SAM, AGENT, BROWSER_PANE];
  f.world.focus = THERE;
  assert.equal(f.browser.focusHeld(1_050), true, "what follows the focus waits before the clock even looked");
  assert.equal(f.browser.guardFocus(1_100), true);
  assert.deepEqual(plain(f.ran), [["tab.select", { id: "tb0" }], ["pane.focus", { pane: "p0a11" }]]);
  assert.equal(f.browser.waitingIn("tb1"), "pe496");
  f.world.focus = HERE;
  f.ran.length = 0;
  f.browser.guardFocus(1_300);
  assert.equal(f.browser.focusHeld(1_350), false, "landed: nothing held");
  assert.deepEqual(f.ran, []);
  f.world.focus = { space: "s1", tab: "tb1", pane: "p62d2", terminal: "t2" };
  assert.equal(f.browser.guardFocus(3_000), true);
  assert.equal(f.browser.waitingIn("tb1"), null, "the person went there: the mark goes");
});

test("in the window: a restore that never lands is tried once more, then the focus is left and nothing stays held", async () => {
  const f = await load("cockpit");
  f.state.set("layout", "cockpit");
  f.world.panes = [SAM, AGENT];
  f.world.focus = HERE;
  f.browser.guardFocus(1_000);
  f.world.panes = [SAM, AGENT, BROWSER_PANE];
  f.world.focus = THERE;
  f.browser.guardFocus(1_100);
  f.browser.guardFocus(2_000);
  f.browser.guardFocus(2_900);
  assert.equal(f.ran.filter(([n]) => n === "pane.focus").length, 2, "one restore and one retry");
  assert.equal(f.browser.focusHeld(3_000), false);
  f.browser.guardFocus(3_500);
  assert.equal(f.ran.filter(([n]) => n === "pane.focus").length, 2, "then left to the person");
});

test("in the window: what is there when the panes first arrive is old, even after an empty first look", async () => {
  const f = await load("cockpit");
  f.state.set("layout", "cockpit");
  f.world.panes = [];
  f.world.focus = null;
  f.browser.guardFocus(1_000);
  f.world.panes = [SAM, AGENT, BROWSER_PANE];
  f.world.focus = HERE;
  f.browser.guardFocus(1_100);
  f.world.focus = THERE;
  f.browser.guardFocus(1_200);
  assert.deepEqual(f.ran, [], "an old browser is never given back");
  assert.equal(f.browser.waitingIn("tb1"), null, "nor marked");
});
