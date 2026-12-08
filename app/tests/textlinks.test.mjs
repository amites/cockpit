import assert from "node:assert/strict";
import { test } from "node:test";
import { linkify, linkOf, imagesIn, pathOf, fileAndLine, expand, resolveIn, candidates } from "../mods/cockpit/textlinks.js";

test("bare paths and URLs become links, their sentence's punctuation left outside", () => {
  assert.equal(
    linkify("See /tmp/acme/shot.png and ~/code/api/lib/quota.ex:12."),
    "See [/tmp/acme/shot.png](file:///tmp/acme/shot.png) and [~/code/api/lib/quota.ex:12](file://~/code/api/lib/quota.ex:12).",
  );
  assert.equal(
    linkify("Open https://github.com/acme/api/pull/12, then (https://linear.app/acme/issue/ENG-412)."),
    "Open [https://github.com/acme/api/pull/12](https://github.com/acme/api/pull/12), then ([https://linear.app/acme/issue/ENG-412](https://linear.app/acme/issue/ENG-412)).",
  );
});

test("a code span holding only a path or a URL is linked, and what Markdown already links stays as written", () => {
  assert.equal(linkify("In `~/code/api` run `mix test`."), "In [`~/code/api`](file://~/code/api) run `mix test`.");
  const kept = "Read [the docs](https://acme.example/a/b), <https://acme.example/c> and `/tmp/a b`.";
  assert.equal(linkify(kept), kept);
});

test("a slash command, a relative path and a URL's own path are no path", () => {
  const plain = "Type /plan, then edit lib/quota.ex.";
  assert.equal(linkify(plain), plain);
  assert.equal(linkify("https://acme.example/a/b"), "[https://acme.example/a/b](https://acme.example/a/b)");
});

test("the images a text names are found once each, under home, never a web picture", () => {
  const text = "Before ~/shots/before.png, after /tmp/acme/after.webp and /tmp/acme/after.webp again; https://acme.example/x/y.png is a page.";
  assert.deepEqual(imagesIn(text, "/Users/me"), ["/Users/me/shots/before.png", "/tmp/acme/after.webp"]);
  assert.deepEqual(imagesIn("a /tmp/1.png b /tmp/2.png c /tmp/3.png", "/h", 2), ["/tmp/1.png", "/tmp/2.png"]);
});

test("a clicked path is read back whole, with its line", () => {
  assert.equal(pathOf("file:///tmp/acme%20notes/plan.md"), "/tmp/acme notes/plan.md");
  assert.equal(pathOf("https://acme.example"), null);
  assert.deepEqual(fileAndLine("/r/api/lib/quota.ex:42"), { file: "/r/api/lib/quota.ex", line: 42 });
  assert.deepEqual(fileAndLine("/r/api/README.md"), { file: "/r/api/README.md", line: null });
  assert.equal(expand("~/code/api", "/Users/me"), "/Users/me/code/api");
});

test("Windows drive and UNC paths link and images remain local", () => {
  assert.equal(linkify(String.raw`Read C:\acme\api\README.md:12.`), String.raw`Read [C:\acme\api\README.md:12](file:///C:/acme/api/README.md:12).`);
  assert.equal(linkify("Read `C:/acme/api/README.md`."), "Read [`C:/acme/api/README.md`](file:///C:/acme/api/README.md).");
  assert.equal(pathOf("file:///C:/acme/api/README.md:12"), "C:/acme/api/README.md:12");
  assert.deepEqual(fileAndLine(String.raw`C:\acme\api\README.md:12`), { file: String.raw`C:\acme\api\README.md`, line: 12 });
  assert.equal(pathOf("file://C:/acme/api/README.md"), "C:/acme/api/README.md");
  assert.deepEqual(imagesIn(String.raw`C:\acme\before.png C:/acme/after.webp \\acme\api\shot.png`, "C:/acme"), [String.raw`C:\acme\before.png`, "C:/acme/after.webp", String.raw`\\acme\api\shot.png`]);
  assert.equal(linkify(String.raw`Read \\acme\api\README.md`), String.raw`Read [\\acme\api\README.md](file:////acme/api/README.md)`);
});

test("prose with a drive word, a ratio, a time or a URL holding a drive path stays text", () => {
  for (const prose of [
    "Is the C: drive full?",
    String.raw`Open the C:\ drive`,
    "a 3/4 cup, a/b and 12:30",
    "see http://acme.example/C:/api/README.md",
    "the ratio is 4:3/2",
    "x:/y",
  ]) {
    const out = linkify(prose);
    assert.ok(!out.includes("file://"), `${prose} -> ${out}`);
  }
  assert.equal(linkify("see https://acme.example/C:/api"), "see [https://acme.example/C:/api](https://acme.example/C:/api)");
  assert.deepEqual(imagesIn("http://acme.example/C:/shot.png"), []);
});

test("a Windows path with spaces, a dot-dot or a trailing slash links only its first segment run", () => {
  assert.equal(linkify(String.raw`C:\acme\api\ now`), String.raw`[C:\acme\api](file:///C:/acme/api)\ now`);
  assert.equal(linkOf(String.raw`C:\acme api\a b.md`), "file:///C:/acme%20api/a%20b.md");
});

const CWD = "/r/automation";

test("with the agent's folder, a relative path links to the file under it, alone in a code span or in prose", () => {
  assert.equal(
    linkify("I wrote the plan to `ai/tasks/herdr-gui-remote.md`.", { cwd: CWD }),
    "I wrote the plan to [`ai/tasks/herdr-gui-remote.md`](file:///r/automation/ai/tasks/herdr-gui-remote.md).",
  );
  assert.equal(
    linkify("Then edit lib/quota.ex:12, and ../api/README.md.", { cwd: CWD }),
    "Then edit [lib/quota.ex:12](file:///r/automation/lib/quota.ex:12), and [../api/README.md](file:///r/api/README.md).",
  );
  assert.equal(linkify("See ./docs/a.md", { cwd: "/r/x y" }), "See [./docs/a.md](file:///r/x%20y/docs/a.md)");
});

test("without a folder, or for prose and scheme-less hosts, a relative path stays text", () => {
  assert.equal(linkify("edit `ai/tasks/plan.md`"), "edit `ai/tasks/plan.md`");
  for (const prose of ["and/or", "a 3/4 cup", "TCP/IP", "see github.com/acme/README.md", "the ai/tasks folder", "`mix test`", "`plan.md`", "w/o it", "km/h."]) {
    assert.ok(!linkify(prose, { cwd: CWD }).includes("file://"), `${prose} -> ${linkify(prose, { cwd: CWD })}`);
  }
});

test("absolute paths and URLs link as before when a folder is given", () => {
  assert.equal(linkify("Open /tmp/acme/a.md and https://acme.example/x/y.md", { cwd: CWD }), "Open [/tmp/acme/a.md](file:///tmp/acme/a.md) and [https://acme.example/x/y.md](https://acme.example/x/y.md)");
  assert.equal(linkify("[plan](ai/tasks/plan.md)", { cwd: CWD }), "[plan](ai/tasks/plan.md)");
});

test("a relative path resolves under the folder, its dots folded, never above the root", () => {
  assert.equal(resolveIn("/r/a/", "./b/../c.md"), "/r/a/c.md");
  assert.equal(resolveIn("/r", "../../x.md"), null);
  assert.equal(resolveIn(String.raw`C:\acme\api`, "lib/q.ex"), "C:/acme/api/lib/q.ex");
});

test("a long run of ./ stays fast, and underscore emphasis is not taken for a file", () => {
  const t = Date.now();
  linkify("./".repeat(100000), { cwd: CWD });
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
  assert.ok(!linkify("_lib/a.ex_", { cwd: CWD }).includes("a.ex_]("));
  assert.equal(linkify("see *lib/a.ex*", { cwd: CWD }), "see *[lib/a.ex](file:///r/automation/lib/a.ex)*");
});

test("a clicked file is looked for in the folders above the agent's, never above home", () => {
  assert.deepEqual(candidates("/Users/me/ws/auto/integrations/ai/tasks/plan.md", "/Users/me/ws/auto/integrations", "/Users/me"), [
    "/Users/me/ws/auto/integrations/ai/tasks/plan.md",
    "/Users/me/ws/auto/ai/tasks/plan.md",
    "/Users/me/ws/ai/tasks/plan.md",
    "/Users/me/ai/tasks/plan.md",
  ]);
  assert.deepEqual(candidates("/tmp/x/a.md", "/Users/me/ws", "/Users/me"), ["/tmp/x/a.md"]);
  assert.deepEqual(candidates("/Users/me/ws/a.md", null, "/Users/me"), ["/Users/me/ws/a.md"]);
  assert.deepEqual(candidates("/opt/w/sub/a.md", "/opt/w/sub", "/Users/me"), ["/opt/w/sub/a.md"]);
});

test("no parent folders are tried without a home, or for a path that climbs with ..", () => {
  assert.deepEqual(candidates("/h/a/b/x.md", "/h/a/b", ""), ["/h/a/b/x.md"]);
  assert.deepEqual(candidates("/h/a/b/../../x.md", "/h/a/b", "/h"), ["/h/a/b/../../x.md"]);
});
