---
status: accepted
amends: ["0049"]
note: "The read half of the desktop app's file and git views (docs/desktop/design.md)."
---

# 0064 — A host reads files and git for the user, confined to the workspace and needing no lease

## Problem

The desktop app
([ADR-0063](0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md))
shows the user's repository: an Explorer over the files, a viewer and editor, a
review of each task's diff and of the whole run, the user's own uncommitted
changes, and a commit graph with its branches. All of it is read through the
daemon, because the renderer has no file system and the daemon is the one
process that knows the runs, their worktrees and their integration branches.

Nothing in the daemon reads files or git for a person today. The reads Ordewell
has are the planner's, inside the exploration envelope
([ADR-0008](../planner-envelope/0008-planner-exploration-envelope.md)), which
exists to bound what a model may see and run. The VS Code extension reads a
task's diff in-process with `readTaskDiff` (`taskDiffRead.ts`), and no route
serves it. Two questions follow. Which principal do these reads act for, and so
which rules bound them? And may a host read a session another host holds, which
[ADR-0049](../isolation/0049-a-session-has-one-live-host.md) leaves out of scope
beyond what `GET /api/sessions/:id` serves from the file?

## Decision

**The daemon serves file and git reads to the user principal, the bearer of its
token, under their own rules and not the planner envelope's (R1). It reads
three scopes per repository: the user's checkout, a run's integration branch,
and a task's worktree (R2). Every path is confined to its scope's root by the
rules `readTaskDiff` already keeps, with `.ordewell/skills/` the one visible
part of `.ordewell` (R3). None of these reads needs the session lease (R4), and
every answer is bounded and typed (R5) and runs git read-only (R6).**

## Key properties

- **The user principal (R1).** The routes are admitted by the daemon's bearer
  token like every other route, and act for the person at the surface. No
  planner tool, MCP tool, research subagent or script reaches them, and they
  neither use nor widen the envelope of ADR-0008. One core module (the
  *workspace reader*) owns them, separate from `dirListing` and the research
  tools, so a change to what a planner may read cannot move what a person sees,
  and the other way round.
- **Three scopes per repository (R2).** A read names its *view scope*:
  `checkout` (the user's own working tree on disk, for a repository of the
  workspace); `integration` with a session (the run's integration branch, read
  from git objects, since it has no worktree); or `task` with a session and a
  task (the task's worktree on disk while it exists, otherwise its task branch
  in git objects). A scope that no longer exists, such as a pruned worktree with
  a deleted branch or a discarded run, answers a typed `gone` naming why. It
  never falls back to another scope. A workspace folder that is no repository
  itself (a folder of repositories, or one with none) reads as `repo` `.` in
  its `checkout` scope only: its tree, files and search come from disk with no
  git, under the same confinement (R3), and a search walks its loose files and
  then each repository's own. It has no status, diff, log, branches,
  integration or task scope, and asks for one by naming a repository. A save
  there is allowed; every other user git action is refused. The desktop
  Explorer opens on this folder and offers each repository beside it, never
  defaulting to the first repository it finds.
- **Confined to its scope (R3).** A path is relative and passes `allowedPath`
  (`packages/core/src/services/taskDiffRead.ts`): not empty, not absolute, no
  drive letter, and no `..`, `.git` or `.ordewell` segment, the last two in any
  case. On disk, its `realpath`, spelled as the disk spells it, must also stay
  inside the scope root, and the file is opened by that real path with no link
  followed and checked to be the one it names, so one swapped in after the
  check is refused. A new file made where a swapped folder leads is removed
  again; only an empty folder made on the way to it can stay. The one exception is
  `.ordewell/skills/`, which is committed by design
  ([ADR-0024](../planner/0024-unified-skills.md)) and is shown, and in the
  checkout edited, like any other committed file. The rest of `.ordewell`
  (sessions, worktrees, state) and every `.git` are never listed or read. Files
  git ignores are listed and marked as ignored, not hidden.
- **A link says where it leads (R8).** The daemon follows each link it lists,
  finds by name or is asked to read, and answers `link`: the repository of the
  workspace and the path of the file or folder it leads to, or that it leads
  out of the scope, to a path never shown, or nowhere, with a sentence (`why`)
  every surface shows as it is. That describes the link and grants nothing: R3
  still judges each read and save on its real path, so a link from one
  repository to another is opened as that other repository's file. A save
  through a link writes its file and leaves the link, and is recorded on the
  repository that holds the file; it never creates the file a link to nowhere
  names. A discard of an untracked link removes the link alone. In a commit a
  link is followed in that commit's own tree, and in a task's worktree inside
  that worktree, so neither ever shows the user's checkout as the task's
  version. No tree expands a link in place, so links that go round cannot hang
  one. The field is additive: a client that finds none opens the link's path
  and shows the answer.
- **No lease needed (R4).** A read changes nothing, so it does not take or need
  the session lease, as L5 already lets reads of git through. An `integration` or `task`
  scope is resolved from the session's saved isolation record on disk, without
  adopting the session. A host can therefore show the files, diffs and branches
  of a session another host holds, alongside what `GET /api/sessions/:id`
  serves.
- **Bounded and typed answers (R5).** A tree is listed one directory at a time.
  A file answers its text, or a typed `binary` or `too-large` with its size
  (the cap is a tuning value), never a silently cut text. A log is paged by
  cursor. A diff answers its list of changed files first, and each file's patch
  on request. Every answer names the commit or the on-disk state it was read
  at, so a later write can say what it saw.
- **Bytes for a preview (R7).** `files.content` with `encoding=base64` answers
  a file's bytes, text or not, as base64 in the JSON every other answer is, with
  a `contentType` read from its extension alone, under a cap of its own (50 MiB,
  a tuning value) that answers `too-large` past it. It is confined exactly as a
  text read is, from the same code: the same paths are refused, and a link is
  followed or refused as there (R8). Base64 rides
  the per-window daemon call main already relays, so a remote window's preview
  reads that machine's daemon and never this machine's disk
  ([ADR-0084](0084-another-machine-drives-a-session-over-ssh-and-the-session-stays-where-it-runs.md)
  M10), and no byte meets a text decode on the way. An older daemon ignores the
  value and answers as a text read, which the client tells from `bytes` by its
  kind and shows as before, so the value needs no contract raise
  ([ADR-0063](0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md) H3).
  The answer carries the bytes' sha256 as `hash`, as a text read does, and a
  read that names it in `unlessHash` answers `unchanged` without the bytes
  while the file still has it. A preview asks so when the window regains
  focus, so an unchanged file never crosses the bridge again; an older daemon
  ignores the value and sends the bytes, which the client compares by hash.
- **Read-only git (R6).** These reads run git with `GIT_OPTIONAL_LOCKS=0`, so a
  status never takes the index lock from a user's own git or a run's landing,
  and with no hooks. They never fetch. A remote-tracking branch is shown as of
  the last fetch, which the user starts
  ([ADR-0062](../isolation/0062-user-git-actions-are-confirmed-at-a-host-and-a-live-run-holds-only-its-landing-branch.md)).

## The routes

Every route takes `workspace` and, where it applies, `repo` (a repository path
relative to the workspace, `.` for the root) and the view scope (`scope`, with
`sessionId` and `taskId` as it needs).

| Method and path | Answers |
|---|---|
| `GET /api/files/tree` | One directory's entries: name, kind, ignored, git status. |
| `GET /api/files/content` | A file's text and its hash, or `binary` / `too-large` / `gone`. With `encoding=base64`, its bytes and `contentType`, or `too-large` (R7). |
| `GET /api/files/find` | Paths whose name holds a query, for quick open, or with `text` the lines that hold it; capped, and marked `truncated` past the cap. |
| `GET /api/git/repos` | The workspace's repositories, with each one's branch, upstream, ahead and behind, and whether it is detached. |
| `GET /api/git/status` | The checkout's staged, unstaged, untracked and conflicted files. |
| `GET /api/git/diff` | A file list, or one file's patch: staged, unstaged, or between two refs. |
| `GET /api/git/log` | A page of commits with parents and refs, for the commit graph. |
| `GET /api/git/commit` | One commit's message, author and changed files; its patch per file. |
| `GET /api/git/branches` | Local and remote-tracking branches, marking those Ordewell created and any a live run lands on. |
| `GET /api/plans/:sessionId/tasks/:taskId/diff` | A task's diff, as `readTaskDiff` reads it for VS Code, or from its landing merges once its run has closed ([ADR-0012](../planner/0012-the-task-query-read-channel.md)). A path read from commits also answers the file on each side, bounded as R5 bounds a file. |

The run's whole diff stays on the existing `GET /api/plans/:sessionId/isolation/diff`.

## Previews in the desktop app

The desktop's file tab previews common files with what R7 reads; VS Code is
unchanged. The preview registry
(`packages/desktop/src/renderer/views/explorer/preview/registry.ts`) names a
viewer by extension, which wins over what the daemon says the file holds: an
svg or a csv is text to it, and still previewed. A file it does not name opens
in Monaco or the binary notice as before. A delimited file the text read calls
binary, as a CSV saved in Windows-1252 is, is read as bytes and decoded by its
byte order mark, as UTF-8, or else as Windows-1252. Each viewer is its own lazily loaded
module, so no library is in the bundle a window starts with.

| Kind | Extensions | Library | Reads | Cap |
|---|---|---|---|---|
| Markdown | md, markdown | `markdown-it`, the preview's own instance, with `markdown-it-footnote`; its raw HTML through DOMPurify (under Apache-2.0) and an allowlist modelled on GitHub's; core's chat parser is not shared (ADR-0063) | text | the text cap |
| Image | png, jpg, jpeg, gif, webp, avif, bmp, ico, svg | Chromium's `<img>` from a `blob:` | bytes; an svg's unsaved buffer as text | 20 MiB |
| Video | mp4, webm, mov, m4v | Chromium's `<video>` from a `blob:` | bytes | 50 MiB |
| PDF | pdf | `pdfjs-dist`, its worker a file of the app | bytes | 50 MiB |
| Word | docx | `docx-preview` (its JSZip under MIT) | bytes | 20 MiB |
| Sheet | xlsx, xls, ods; csv, tsv | SheetJS CE (`xlsx`), from its own registry at a pinned tarball, in a worker; csv and tsv by the viewer's own parser | bytes; text for csv and tsv, bytes past the text cap or where it is not UTF-8 | 20 MiB |

Markdown opens on its source, delimited text on its grid and SVG on its image,
and each toggles between the two with Mod+Shift+V, as VS Code's Markdown
preview does, the keyboard moving with the view. A line asked for, as a search
result asks, opens the source, where the line is. A web link in a document
opens in the browser through main, http or https as a terminal link does, and
the preview says why one does not. A PDF page's canvas holds at most 2^25 pixels, as pdf.js's own
viewer caps it, and is drawn less sharp past that. The chord is the frame's
only where neither the terminal (its paste) nor a text field (Chromium's
plain-text paste) has the keyboard, and Monaco binds it itself. The renderer's
policy gains `img-src blob:` and `media-src blob:`: a blob URL names memory of
the page, never the network or the disk. pdf.js needs no `worker-src` of its
own, as its worker is served by `script-src 'self'` as Monaco's are, and no
viewer needs eval or `'wasm-unsafe-eval'`: pdf.js falls back to its JavaScript
decoders without WebAssembly. SheetJS CE is not on the npm registry, whose
`xlsx` 0.18.5 has known advisories; it is taken from SheetJS's own registry by
a tarball the lockfile pins by integrity, because no maintained library on the
npm registry reads `.xls` and `.ods` as well as `.xlsx`.

A Markdown document renders as GitHub renders a README, raw HTML included,
and nothing in it runs or loads by itself. Its whole HTML, Markdown's own and
the file's, is sanitized in one pass against GitHub's allowlist: no script,
style, frame, object, form, svg or math, no handler, style, class, id, name or
target, and a URL only when it is http, https, mailto or relative. Only then
does the preview add its own attributes. An image, from Markdown or HTML, is
a slot the preview fills with a `blob:` of bytes read through the daemon,
a `<picture>` choosing its source by the app's theme. A remote image shows
its alt text until the user presses Load remote images for that document,
since an image URL in a file an agent wrote can carry data out. Main then
fetches each https image over Node's https, never the renderer: only from a
public address, checked on the connection it really uses and on each of at
most three redirects, with no cookie, credential or referrer, only an image
type, at most 10 MiB, and hands back the bytes for a `blob:`, so the
renderer's policy gains no remote source. The choice is kept in the page's
memory for that file until the app quits. A link to another Markdown file
opens its preview, at the heading its fragment names.

## Testing decisions

- Bytes are tested as text reads are: every refusal, a link out of a disk
  scope, a link and a path in a commit scope (R8), the cap, and bytes read back
  equal to what was written. The proxy and IPC carry every byte value intact
  and send a remote window's read to its machine's daemon.

- Confinement is tested on the workspace reader, with no daemon: every
  `allowedPath` refusal; a symlink out of the scope root; `.ordewell/skills/`
  shown and the rest of `.ordewell` refused; `.git` refused at any depth.
- Each scope is tested against a real repository: a checkout, an integration
  branch with no worktree, a task worktree, and the same task after its
  worktree is pruned, which reads from the branch, then `gone` once the branch
  is deleted too.
- A read of a session another host holds is tested to answer from the record
  without taking the lease.
- The routes are tested through the daemon's app, as the other routes are.

## Out of scope

- Watching the file system and pushing changes. A surface reads again on a
  run's frames and on focus.
- Anything that writes: that is
  [ADR-0062](../isolation/0062-user-git-actions-are-confirmed-at-a-host-and-a-live-run-holds-only-its-landing-branch.md).

## Considered options

- **Serve the reads through the planner envelope.** Rejected: the envelope
  bounds a model, which may not read outside the workspace or past its
  allowlist and is refused shapes a person needs. Reusing it would tie what a
  person can see to a security boundary built for something else. A change to
  either would move the other.
- **A route of raw bytes, with a proxy method and an IPC channel to carry
  them.** Rejected for R7: it would hold the bytes once instead of a third
  larger, but a new route is one a 0.16.0 daemon lacks, which H3 answers with a
  contract raise, and a raised contract locks a newer app out of every window
  on a machine that runs the older daemon, not only its previews. It would also
  add a second way across the bridge beside the daemon call. The cap bounds
  base64's cost instead.
- **Electron main reads the file system and git itself.** Rejected: the daemon
  is the one process that knows the runs, their worktrees and their branches,
  and it holds the interlock of ADR-0062. Reads in main would be a second
  implementation, one per client, with confinement checked twice. Main still
  hands a file to the user's editor, which needs no read.
- **Hide all of `.ordewell`.** Rejected: `.ordewell/skills/` is committed and
  reviewed like source (ADR-0024), and a person editing a skill should not need
  another tool.
- **Show all of `.ordewell`.** Rejected: sessions, worktrees and state are
  Ordewell's own records, and a worktree under it is better read as its task's
  scope, which knows what the task is.
- **Require the lease to read a held session's files and diffs.** Rejected: a
  read changes nothing, L5 already lets git reads through, and refusing would
  leave a second window blind to a run it can see the plan of.

## Consequences

- The daemon gains a module and a set of routes whose bound is the user's, not
  the planner's. A review of a change to either names which one it touches.
- A held session's diffs and branches are visible from another host. Its
  in-memory progress is not, beyond the saved file.
- `readTaskDiff` becomes reachable over the daemon. Its path rules are now the
  confinement for every user read, so a change to them changes both.

## History

- 2026-11-03 — accepted.
- 2026-11-03 — implemented; `find` also searches file contents with `text`, capped like a name search, which the desktop's quick open had left out.
- 2026-11-03 — the desktop app draws every read here: the Explorer and its Monaco editor, quick open, the task and run diff review, and the commit graph.

- 2026-11-05 — renumbered before publication to avoid a collision with main.
- 2026-11-13 — a workspace folder that is no repository reads as a git-less checkout (`repo` `.`), and is the desktop Explorer's default beside its repositories.
- 2026-12-08 — the task diff route reads a completed task's landing merges once its run has closed.
- 2026-12-08 — a path of it read from commits carries the whole file before and after, since landing removes the branch the task scope would read; a binary, too large or linked side, or another's change between two of a task's landings, leaves the patch alone.
- 2026-12-09 — R7: `files.content` answers a file's bytes for a preview with `encoding=base64`, under its own cap; the desktop previews Markdown, images, video, PDF, Word and spreadsheets with the libraries and policy in Previews.
- 2026-12-10 — R7: a bytes answer carries its `hash`, and `unlessHash` answers `unchanged`; Previews: SVG keeps its source behind the toggle, a line request opens the source, focus follows the toggle, a delimited file that is not UTF-8 is read as bytes, a web link that does not open says why, and a PDF canvas is capped.
- 2026-12-12 — Previews: a Markdown document draws its raw HTML through a sanitizer and GitHub's allowlist, its pictures by the app's theme, and GitHub's task lists, footnotes, alerts and autolinks; remote images stay unloaded.
- 2026-12-12 — Previews: a document's remote images load once the user asks, fetched by main from public https addresses only and handed to the page as bytes.
- 2026-12-17 — Previews: a web link opens over http as well as https, as a chat or terminal link does (#465).
- 2026-12-23 — R8: a link inside the workspace opens, saves and is found as its file, in a commit too, and one that is not followed says why; until now the desktop's row did nothing at a click. A file is opened by its checked real path with no link followed, and a discard of an untracked link no longer removes the file it led to.
- 2026-12-23 — R3: a path is judged as the disk spells it, and `.git` and `.ordewell` are refused in any case, so a link to `.GIT/config` no longer opens git's config on macOS or Windows; a new file made through a folder swapped at that moment is removed again.
