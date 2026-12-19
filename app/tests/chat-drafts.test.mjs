import assert from "node:assert/strict";
import { test } from "node:test";

import { CHAT_DRAFTS, KEEP_DRAFTS, draftsSnapshot, keptDraft, loadDrafts, saveDrafts } from "../mods/cockpit/chat-drafts.js";

const memory = (seed = {}) => {
  const items = new Map(Object.entries(seed));
  let writes = 0;
  return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => (writes++, items.set(k, String(v))), get writes() { return writes; } };
};

test("an empty draft is not kept, one with only files is", () => {
  assert.equal(keptDraft({ text: "  \n", files: [] }), null);
  assert.equal(keptDraft(null), null);
  assert.deepEqual(keptDraft({ text: "", files: ["/a.png", 3, ""] }), { text: "", files: ["/a.png"] });
});

test("the snapshot takes the box in front over its saved draft, and drops it once emptied", () => {
  const drafts = new Map([["t41", { text: "old", files: [] }], ["t42", { text: "other", files: [] }]]);
  assert.deepEqual(draftsSnapshot(drafts, { subject: "t41", draft: { text: "new", files: [] } }), [["t42", { text: "other", files: [] }], ["t41", { text: "new", files: [] }]]);
  assert.deepEqual(draftsSnapshot(drafts, { subject: "t41", draft: { text: "", files: [] } }), [["t42", { text: "other", files: [] }]]);
  assert.equal(draftsSnapshot(drafts, { subject: null, draft: { text: "x" } }).length, 2, "no subject yet: nothing in front to save");
});

test("only the latest drafts are kept", () => {
  const drafts = new Map(Array.from({ length: KEEP_DRAFTS + 5 }, (_, i) => [`t${i}`, { text: `d${i}`, files: [] }]));
  const kept = draftsSnapshot(drafts, { subject: "t0", draft: { text: "in front", files: [] } });
  assert.equal(kept.length, KEEP_DRAFTS);
  assert.deepEqual(kept.at(-1), ["t0", { text: "in front", files: [] }], "the one in front is the latest");
});

test("drafts round-trip through storage, written only when they change", () => {
  const storage = memory();
  const snap = draftsSnapshot(new Map(), { subject: "claude:1", draft: { text: "hello", files: [] } });
  const last = saveDrafts(storage, snap);
  assert.equal(saveDrafts(storage, snap, last), last);
  assert.equal(storage.writes, 1);
  assert.deepEqual([...loadDrafts(storage)], [["claude:1", { text: "hello", files: [] }]]);
});

test("unreadable or malformed storage gives no drafts rather than an error", () => {
  assert.equal(loadDrafts(memory({ [CHAT_DRAFTS]: "{not json" })).size, 0);
  assert.equal(loadDrafts(memory({ [CHAT_DRAFTS]: "[1,2]" })).size, 0);
  assert.equal(loadDrafts(undefined).size, 0);
  assert.deepEqual([...loadDrafts(memory({ [CHAT_DRAFTS]: JSON.stringify({ t1: { text: 5 }, t2: { text: "ok" } }) }))], [["t2", { text: "ok", files: [] }]]);
  const throwing = { setItem() { throw new Error("full"); } };
  assert.equal(saveDrafts(throwing, [["t1", { text: "x", files: [] }]], "prev"), "prev");
});
