# Project groups

A project group is a folder of your work (a client, a product) whose merge requests and tasks live somewhere other than
GitHub and your `todo.md`. For example, a GitLab group under one identity and a Todoist board. Each group gets, with no
space of its own:

- **an Inbox tab** (a group with `code`): the requests asking for your review, yours (authored or assigned), and yours
  merged lately. You can mark a request ready or draft, or start an agent reviewing it in its local checkout. The
  Inbox's **All** tab lists GitHub's rows and every group's together, each tagged with its source.
- **a To-do tab** (a group with `todo`): the group's tasks by project and section. You can complete, reopen, add, edit
  and move them. Moving or adding a task into a section that can start an agent (**Ready for Claude** by default)
  asks first, and the hub refuses it without that confirm.

The Inbox's tabs are All, GitHub, one per group, Archived; the To-do's are To-do (`todo.md`), one per group, Archived.
Pick one with `1`-`9`, `{` and `}`, or a click; counts show on the tabs. `a` archives a request until it closes, and
`i` ignores a request, a `todo.md` item or a group task for good; both wait on the Archived tab, which says which and
restores either (`u`). Ignoring a `todo.md` item is by its text: editing the text of an ignored item un-ignores it.

Groups never mix. Each one reads with its own tools, in its own folder, so with its own credentials. One group failing
shows on that group's chip alone, and GitHub's inbox and `todo.md` are untouched by any of it.

## Configuration

```json
"groups": [
  { "id": "acme", "name": "Acme", "cwd": "~/work/acme", "every": 60,
    "code": { "name": "GitLab", "command": ["python3", "~/bin/merge_requests.py"],
              "tools": { "listReviews": {"args": ["cockpit", "--scope", "review"]},
                         "listMine":    {"args": ["cockpit", "--scope", "mine"]},
                         "listMerged":  {"args": ["cockpit", "--scope", "merged"]},
                         "ready":       {"args": ["mark", "--project={repo}", "--mr={number}", "--ready"]},
                         "draft":       {"args": ["mark", "--project={repo}", "--mr={number}", "--draft"]} } },
    "todo": { "name": "Todoist", "command": ["python3", "~/bin/cockpit_tasks.py"],
              "confirmSections": ["Ready for Claude"],
              "tools": { "list":     {"args": ["list", "--settings", "~/work/acme/.claude/settings.local.json"]},
                         "complete": {"args": ["complete", "--task={key}"]},
                         "reopen":   {"args": ["reopen", "--task={key}"]},
                         "add":      {"args": ["add", "--project-id={projectId}", "--section-id={sectionId}", "--content={text}", "--due={due}"]},
                         "update":   {"args": ["update", "--task={key}", "--content={text}", "--due={due}"]},
                         "move":     {"args": ["move", "--task={key}", "--section-id={sectionId}", "--project-id={projectId}"]} } } }
],
"spaces": ["inbox", "to-do"]
```

A group needs no entry in `spaces`: the Inbox and To-do spaces hold every group's tab. A space entry of the older form,
`{ "name": "acme", "app": "inbox", "group": "acme" }` (`app` `inbox` or `todo`), still works: it adds no button of its
own, but it pins the Inbox or To-do button when that is not pinned already.

- `id`: letters, digits, `-` and `_`. It names the group in its tab and the `groups` document.
- `cwd`: the folder each script runs in, unless the section names its own `cwd`.
- `every`: seconds between reads (default 60, at least 15).
- `code` or `todo` with `enabled: false`, or the group with `enabled: false`, is left out.
- A group's `code` can instead name an MCP `server` from `servers`, mapped as the `code` source is.
- `confirmSections`: the sections a move or add into asks first. `[]` turns the confirm off for the group.

## Scripts

A script section runs `command` plus the verb's `args` once per call, with no shell, and reads its stdout as JSON. A
run that exits non-zero, prints something other than JSON, or passes `timeoutSeconds` (default 60) fails with stderr's
last line, and that line is the group's error.

- `{name}` placeholders are filled from the call's values. An argument whose placeholder has no value is left out.
- Pass data as `--flag={value}`. An argument that *starts* with a placeholder whose value starts with `-` is refused,
  so a title or a branch is never read as an option.
- `env` adds variables to the run. A timed-out run's whole process group is stopped.
- `~/` expands in `command` and `cwd`. Arguments are passed as they are, so a script that takes paths expands them itself.

**Code.** `listReviews`, `listMine` and `listMerged` print `{"prs": [...]}` with cockpit's own field names: `repo`
(the full path), `number`, `title`, `url`, `author`, `authorName`, `updatedAt`, `isDraft`, `review`
(`APPROVED` / `CHANGES_REQUESTED` / `REVIEW_REQUIRED`), `ci` (`SUCCESS` / `FAILURE` / `PENDING`), `branch`, `base`,
`mergedAt`, `mergeSha`, `localPath` (the request's local checkout, where a review agent starts), and `headSha` (its head
commit, so CI news to its agent goes once per commit). `fields` maps other names, as for the `code` source. `merge` is never needed: a group without it refuses merges.

**To-do.** `list` prints `{"projects": [{id, name, sections: [{id, name}]}], "tasks": [{key, text, done, projectId,
sectionId, section, due, url, order}]}`. `complete`, `reopen`, `add`, `update` and `move` take the values shown above.
