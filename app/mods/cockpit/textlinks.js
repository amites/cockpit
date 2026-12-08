// Paths and links in what a conversation says, made clickable: a bare URL or file path in its words, or alone in a code
// span, becomes a Markdown link (a path as `file://`), and the images it names are listed to be drawn under it.

const SEGMENT = String.raw`[\w.@+%~-]+`;
// A path starts at ~, /, a drive or a UNC share; slash commands are excluded and :<line> is optional.
const NATIVE = String.raw`(?:[A-Za-z]:[\\/]|\\\\${SEGMENT}\\)${SEGMENT}(?:[\\/]${SEGMENT})+`;
const PATH = String.raw`(?:${NATIVE}|(?:~|\/${SEGMENT})(?:\/${SEGMENT})+)(?::\d+)?`;
// A path relative to the agent's folder (`ai/tasks/plan.md`, `../api/lib/quota.ex:12`) needs a folder and a slash and
// must end in a file name with an extension, so prose like "and/or", "3/4" or "TCP/IP" stays text.
// The leading ./ and ../ run is capped, so a long run of them cannot make every start backtrack over the rest; the
// extension holds no underscore, so `_lib/a.ex_` (emphasis) is not taken for a file named `a.ex_`.
const REL = String.raw`(?:(?:\.\.?\/){1,8}|${SEGMENT}\/)(?:${SEGMENT}\/)*${SEGMENT}\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+)?(?![\w/-])`;
const BARE_PATH = new RegExp(String.raw`(?<![\w:/.~@%+\-\]\\])(?:${PATH}|${REL})`, "g");
const BARE_URL = /(?<![\w/])https?:\/\/[^\s<>()[\]`"']+/g;
const ONLY_PATH = new RegExp(String.raw`^${PATH}\/?$`);
const ONLY_URL = /^https?:\/\/\S+$/;
const ONLY_REL = new RegExp(String.raw`^${REL}$`);
// A first segment shaped like a host (`github.com/acme/x.md`) is a URL without its scheme, not a folder.
const HOSTLIKE = /^[\w-]+(?:\.[\w-]+)+\//;
const IMAGE = new RegExp(String.raw`(?<![\w:/.~@%+\-])(?:${NATIVE}|(?:~|\/${SEGMENT})(?:\/${SEGMENT})*)\.(?:png|jpe?g|gif|webp)(?![\w.])`, "gi");
// What Markdown already holds as code or links is left as it is.
const KEPT = /(`[^`\n]+`|\[[^\]\n]*\]\([^)\n]*\)|<[a-z][a-z0-9+.-]*:[^>\s]+>)/i;
// Sentence punctuation after a path or a URL is not part of it.
const TRAILING = /[.,;:!?'"]+$/;

const cut = (s) => {
  const tail = TRAILING.exec(s)?.[0] ?? "";
  return [s.slice(0, s.length - tail.length), tail];
};

/** The link a path or URL opens: the URL itself, or the path as `file://`. */
export const linkOf = (target) => {
  if (ONLY_URL.test(target)) return target;
  const path = /^[A-Za-z]:[\\/]|^\\\\/.test(target) ? target.replace(/\\/g, "/") : target;
  return `file://${/^[A-Za-z]:\//.test(path) ? "/" : ""}${encodeURI(path)}`;
};

/** The path a `file://` link opens, or null for any other link. */
export function pathOf(url) {
  if (!String(url ?? "").startsWith("file://")) return null;
  try {
    return decodeURI(url.slice(7)).replace(/^\/(?=[A-Za-z]:\/)/, "");
  } catch {
    return url.slice(7);
  }
}

/** `path:line` split: the file, and the line as a number when one is given. */
export function fileAndLine(path) {
  const m = /^(.*?)(?::(\d+))?$/.exec(path);
  return { file: m[1], line: m[2] ? Number(m[2]) : null };
}

/** `~/x` as the absolute path under `home`. */
export const expand = (path, home) => (path.startsWith("~/") ? `${home}${path.slice(1)}` : path);

/** `rel` under `cwd`, its `.` and `..` folded away; null when `..` climbs above the root. */
export function resolveIn(cwd, rel) {
  const base = String(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
  const drive = /^[A-Za-z]:/.exec(base)?.[0] ?? "";
  const parts = base.slice(drive.length).split("/").filter(Boolean);
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return `${drive}/${parts.join("/")}`;
}

/**
 * Where a clicked file may be: the path itself, then, when it sits under `cwd`, the same relative path under each
 * folder above `cwd` up to `home`. The folder the hub reports for an agent can be a subfolder of the one it really
 * works in (a repo inside it), and a path the agent wrote relative to its own folder is then one level up.
 */
export function candidates(file, cwd, home) {
  const out = [file];
  const base = String(cwd ?? "").replace(/\/+$/, "");
  if (!base || !file.startsWith(`${base}/`)) return out;
  const rel = file.slice(base.length + 1);
  const top = String(home ?? "").replace(/\/+$/, "");
  // Without a home to stop at, or with a `..` that could climb past it, only the path as written is tried.
  if (!top || rel.split("/").includes("..")) return out;
  let dir = base;
  while (dir.includes("/") && dir !== top) {
    dir = dir.slice(0, dir.lastIndexOf("/"));
    if (!dir || (top && !`${dir}/`.startsWith(`${top}/`))) break;
    out.push(`${dir}/${rel}`);
  }
  return out;
}

const isRelative = (path) => !/^(?:~|\/|[A-Za-z]:[\\/]|\\\\)/.test(path);

/** The link of a path relative to `cwd`, or null when there is no folder to read it in or it reads as a URL. */
function relLink(path, cwd) {
  if (!cwd || HOSTLIKE.test(path)) return null;
  const { file, line } = fileAndLine(path);
  const abs = resolveIn(cwd, file);
  return abs ? linkOf(line ? `${abs}:${line}` : abs) : null;
}

/**
 * Markdown with its bare URLs and paths as links, and a code span holding only one wrapped in a link. With `cwd`, a
 * path relative to it links too, to the file under it; without, it stays text.
 */
export function linkify(text, { cwd = null } = {}) {
  return String(text ?? "")
    .split(KEPT)
    .map((part, i) => {
      if (i % 2 === 1) {
        if (!part.startsWith("`")) return part;
        const inner = part.slice(1, -1).trim();
        if (ONLY_URL.test(inner) || ONLY_PATH.test(inner)) return `[${part}](${linkOf(inner.replace(/\/$/, "") || inner)})`;
        const rel = ONLY_REL.test(inner) ? relLink(inner, cwd) : null;
        return rel ? `[${part}](${rel})` : part;
      }
      return part
        .replace(BARE_URL, (url) => {
          const [clean, tail] = cut(url);
          return `[${clean}](${clean})${tail}`;
        })
        .replace(BARE_PATH, (path) => {
          const [clean, tail] = cut(path);
          if (!isRelative(clean)) return `[${clean}](${linkOf(clean)})${tail}`;
          const rel = relLink(clean, cwd);
          return rel ? `[${clean}](${rel})${tail}` : path;
        });
    })
    .join("");
}

/** The images a text names by path, absolute (`~` under `home`), each once, at most `max`. */
export function imagesIn(text, home, max = 6) {
  const out = [];
  for (const m of String(text ?? "").matchAll(IMAGE)) {
    const path = expand(m[0], home);
    if ((path.startsWith("/") || /^[A-Za-z]:[\\/]|^\\\\/.test(path)) && !out.includes(path)) out.push(path);
    if (out.length >= max) break;
  }
  return out;
}
