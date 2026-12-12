// The repository a chat's PR and MR references are read against: the agent's PR, else the repository it changed last,
// else the one its folder is in, as the host and path of its git remote.

import { exec } from "herdr";
import { READ } from "./projects.js";
import { pickRemote, remoteOf, repoOfReview } from "./textlinks.js";

export class RepoRefs {
  constructor() {
    /** Each folder's repository as read once: {host, path}, or null when it has none. */
    this.known = new Map();
    this.reading = new Set();
  }

  /**
   * The repository to read `#7` against for an agent with this `pr` (its row's), `repos` (latest first) and `cwd`; null
   * while the remote is still being read or when there is none. `done` runs when a read finishes.
   */
  of({ pr, repos, cwd }, done) {
    const page = repoOfReview(pr?.url);
    if (page) return page;
    const folder = repos?.[0]?.path ?? cwd ?? null;
    if (!folder) return null;
    if (!this.known.has(folder)) this.read(folder, done);
    return this.known.get(folder) ?? null;
  }

  read(folder, done) {
    if (this.reading.has(folder)) return;
    this.reading.add(folder);
    exec("git", [...READ, "remote", "-v"], { cwd: folder })
      .then((r) => (r?.code === 0 ? remoteOf(pickRemote(r.stdout)) : null), () => null)
      .then((repo) => {
        this.reading.delete(folder);
        this.known.set(folder, repo);
        if (repo) done?.();
      });
  }
}
