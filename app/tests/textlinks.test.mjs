import assert from "node:assert/strict";
import { test } from "node:test";
import { linkify, pickRemote, remoteOf, repoOfReview, linkOf, imagesIn, pathOf, fileAndLine, expand, resolveIn, candidates } from "../mods/cockpit/textlinks.js";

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

const GH = { host: "github.com", path: "acme/api" };
const GL = { host: "gitlab.acme.example", path: "eng/platform/api" };

test("a PR or issue number links to GitHub's issues page, which redirects a PR", () => {
  assert.equal(linkify("See PR #7 and (#12).", { refs: GH }), "See PR [#7](https://github.com/acme/api/issues/7) and ([#12](https://github.com/acme/api/issues/12)).");
  assert.equal(linkify("#12 is merged", { refs: GH }), "[#12](https://github.com/acme/api/issues/12) is merged");
  assert.equal(linkify("MR !34 is not GitHub's", { refs: GH }), "MR !34 is not GitHub's");
});

test("GitLab keeps its subgroups, with !N a merge request and #N an issue", () => {
  assert.equal(linkify("MR !34, #5.", { refs: GL }), "MR [!34](https://gitlab.acme.example/eng/platform/api/-/merge_requests/34), [#5](https://gitlab.acme.example/eng/platform/api/-/issues/5).");
});

test("a qualified reference names its own repository, on the current host", () => {
  assert.equal(linkify("see acme/web#9", { refs: null }), "see [acme/web#9](https://github.com/acme/web/issues/9)");
  assert.equal(linkify("see acme/web#9", { refs: GL }), "see [acme/web#9](https://gitlab.acme.example/acme/web/-/issues/9)");
  assert.equal(linkify("see eng/ops/infra!5", { refs: GL }), "see [eng/ops/infra!5](https://gitlab.acme.example/eng/ops/infra/-/merge_requests/5)");
  assert.equal(linkify("see eng/ops/infra!5", { refs: null }), "see eng/ops/infra!5");
  assert.equal(linkify("see acme/web!9", { refs: GH }), "see acme/web!9");
});

test("code, links, headings, hex colors and a sentence's own ! stay as they are", () => {
  const plain = [
    "Run `git show #7` now",
    "[the PR #7](https://acme.example/x)",
    "# Title",
    "## 12 things",
    "color #fff and #1a2b3c",
    "black is #000000 and #0",
    "Done! Next!",
    "issue#7 and a#7 and #7a and #12.5",
    "#12345678",
  ];
  for (const text of plain) assert.equal(linkify(text, { refs: GH }), text);
  assert.equal(
    linkify("https://github.com/acme/api/pull/7#issuecomment-1", { refs: GH }),
    "[https://github.com/acme/api/pull/7#issuecomment-1](https://github.com/acme/api/pull/7#issuecomment-1)",
  );
});

test("an unknown repository, or none asked for, leaves a reference as written", () => {
  assert.equal(linkify("PR #7, MR !3", { refs: null }), "PR #7, MR !3");
  assert.equal(linkify("PR #7", {}), "PR #7");
  assert.equal(linkify("PR #7", { refs: { host: "gitlab.acme.example", path: "api" } }), "PR #7");
});

test("remotes read as host and path, over ssh and https", () => {
  const want = { host: "gitlab.acme.example", path: "eng/platform/api" };
  assert.deepEqual(remoteOf("git@gitlab.acme.example:eng/platform/api.git"), want);
  assert.deepEqual(remoteOf("ssh://git@gitlab.acme.example:2222/eng/platform/api.git"), want);
  assert.deepEqual(remoteOf("https://user:tok@gitlab.acme.example/eng/platform/api.git"), want);
  assert.deepEqual(remoteOf("https://github.com/acme/api"), { host: "github.com", path: "acme/api" });
  assert.equal(remoteOf(""), null);
  assert.equal(remoteOf("/srv/git/api.git"), null);
});

test("origin's remote is picked from the listing, else the first", () => {
  const listing = "up\tgit@github.com:acme/fork.git (fetch)\nup\tgit@github.com:acme/fork.git (push)\norigin\thttps://github.com/acme/api.git (fetch)\norigin\thttps://github.com/acme/api.git (push)\n";
  assert.equal(pickRemote(listing), "https://github.com/acme/api.git");
  assert.equal(pickRemote("up\tgit@github.com:acme/fork.git (fetch)"), "git@github.com:acme/fork.git");
  assert.equal(pickRemote(""), null);
});

test("a PR or MR page names its repository", () => {
  assert.deepEqual(repoOfReview("https://github.com/acme/api/pull/7"), GH);
  assert.deepEqual(repoOfReview("https://gitlab.acme.example/eng/platform/api/-/merge_requests/3"), GL);
  assert.equal(repoOfReview("https://acme.example/docs"), null);
});

test("a long line of brackets links in one pass, and what it keeps is unchanged", () => {
  for (const unit of ["[", "[x](", "<a:b"]) {
    const line = unit.repeat(Math.ceil(40_000 / unit.length));
    const started = performance.now();
    assert.equal(linkify(line), line);
    assert.ok(performance.now() - started < 50, `${unit} × ${line.length} took ${Math.round(performance.now() - started)} ms`);
  }
  const kept = "[a [b](https://acme.example/b) and [c](https://en.wikipedia.org/wiki/Foo_(bar)) <https://acme.example/c>";
  assert.equal(linkify(kept), kept);
});

test("the same text links under each folder and repository it is read against, not as cached for another", () => {
  const text = "Edit lib/q.ex and see #7.";
  assert.equal(linkify(text, { cwd: "/r/a" }), "Edit [lib/q.ex](file:///r/a/lib/q.ex) and see #7.");
  assert.equal(linkify(text, { cwd: "/r/b" }), "Edit [lib/q.ex](file:///r/b/lib/q.ex) and see #7.");
  assert.equal(linkify(text), "Edit lib/q.ex and see #7.");
  assert.equal(linkify(text, { refs: GH }), "Edit lib/q.ex and see [#7](https://github.com/acme/api/issues/7).");
  assert.equal(linkify(text, { refs: GL }), "Edit lib/q.ex and see [#7](https://gitlab.acme.example/eng/platform/api/-/issues/7).");
  assert.equal(linkify(text, { refs: null }), "Edit lib/q.ex and see #7.");
});
