// Unsaved text of Cockpit Chat's side-panel editor, kept in files of the app's folder so a copy of the editor made anew
// gets it back: shared state names each buffer by a ref, never holds its text. A buffer is two files, the text as
// edited and the file's text it was edited from, written once under a ref of their own and removed when the buffer is
// saved, closed or written again; the folder is the person's alone.

import { appHome, exec, readTextFile, writeTextFile } from "herdr";
import * as hub from "./hub.js";

/** The most bytes of unsaved text kept in files at once; past it a buffer stays in memory only. */
export const MAX_KEPT = 5 * 1024 * 1024;
// Herdr reads at most 1 MiB of a file back.
const MAX_FILE = 1024 * 1024;

export const unsavedDir = () => `${appHome()}/data/cockpit/unsaved`;
/** Whether a ref is one this module could have made: anything else, from shared state, is never read or removed. */
export const validRef = (ref) => typeof ref === "string" && /^[\w-]{1,64}$/.test(ref);
/** Unreferenced buffers go once untouched this many days: a fresh one may be another window's, sharing the folder. */
const STALE_DAYS = 7;
const pathOf = (ref, part) => `${unsavedDir()}/${ref}.${part}`;

// The buffers in the folder this run knows of, by ref: their size, counted against MAX_KEPT.
const sizes = new Map();
let made = null;
let seq = 0;

/** UTF-8 length of a string. */
function bytes(s) {
  let n = 0;
  for (const c of s) {
    const p = c.codePointAt(0);
    n += p < 0x80 ? 1 : p < 0x800 ? 2 : p < 0x10000 ? 3 : 4;
  }
  return n;
}

async function sh(script, args) {
  return exec(await hub.tool("sh"), ["-c", hub.shellScript(script), "sh", ...args]);
}

/**
 * Makes the folder, private to the person, once a run, and counts the buffers `live` (the refs shared state names)
 * against MAX_KEPT; then removes buffers nothing names that have not been touched for a week. False, said once in
 * the log, when the folder cannot be made: unsaved text then stays in memory.
 */
export function prepare(live = []) {
  made ??= (async () => {
    const script = `d="$1"; mkdir -p "$d" && chmod 700 "$d" && cd "$d" || exit 1
for f in *.text *.base; do [ -f "$f" ] && printf 'size %s %s\\n' "$(wc -c <"$f" | tr -d ' ')" "$f"; done
find . -maxdepth 1 -type f -mtime +${STALE_DAYS} | sed 's|^\\./|old |'`;
    const r = await sh(script, [unsavedDir()]).catch(() => null);
    if (r?.code !== 0) {
      console.warn("cockpit: the folder for unsaved text could not be made; unsaved text stays in memory only");
      return false;
    }
    const keep = new Set(live.filter(validRef));
    const refOf = (name) => name.replace(/\.(text|base)$/, "");
    const stale = [];
    for (const line of String(r.stdout ?? "").split("\n")) {
      const size = /^size (\d+) ([\w-]+\.(?:text|base))$/.exec(line);
      if (size && keep.has(refOf(size[2]))) sizes.set(refOf(size[2]), (sizes.get(refOf(size[2])) ?? 0) + Number(size[1]));
      const old = /^old ([\w-]+\.(?:text|base))$/.exec(line);
      if (old && !keep.has(refOf(old[1]))) stale.push(old[1]);
    }
    if (stale.length) await sh('cd "$1" && shift && rm -f -- "$@"', [unsavedDir(), ...stale]).catch(() => null);
    return true;
  })();
  return made;
}

/** Writes a buffer under a new ref, named after `name`; null when it does not fit or could not be written. */
export async function keepBuffer(name, text, original, live = []) {
  const size = bytes(text) + bytes(original ?? "");
  const total = [...sizes.values()].reduce((a, b) => a + b, 0);
  if (bytes(text) > MAX_FILE || bytes(original ?? "") > MAX_FILE || total + size > MAX_KEPT) {
    console.warn(`cockpit: unsaved text of ${name} kept in memory only (${size} bytes)`);
    return null;
  }
  if (!(await prepare(live))) return null;
  let h = 5381;
  for (const c of String(name)) h = ((h << 5) + h + c.charCodeAt(0)) | 0;
  const ref = `${(h >>> 0).toString(36)}-${Date.now().toString(36)}-${(seq++).toString(36)}`;
  try {
    await writeTextFile(pathOf(ref, "text"), text, null);
    await writeTextFile(pathOf(ref, "base"), original ?? "", null);
  } catch {
    dropBuffers([ref]);
    return null;
  }
  sizes.set(ref, size);
  return ref;
}

/** A buffer's {text, original}, or null when its files are gone. */
export async function readBuffer(ref) {
  if (!validRef(ref)) return null;
  const [text, original] = await Promise.all([readTextFile(pathOf(ref, "text")).catch(() => null), readTextFile(pathOf(ref, "base")).catch(() => null)]);
  if (text === null || original === null) return null;
  // A buffer of an earlier run counts against MAX_KEPT from here on.
  if (!sizes.has(ref)) sizes.set(ref, bytes(text) + bytes(original));
  return { text, original };
}

/** Removes buffers' files. */
export function dropBuffers(refs) {
  const gone = refs.filter(validRef);
  if (!gone.length) return null;
  for (const ref of gone) sizes.delete(ref);
  return sh('cd "$1" && shift && rm -f -- "$@"', [unsavedDir(), ...gone.flatMap((ref) => [`${ref}.text`, `${ref}.base`])]).catch(() => null);
}
