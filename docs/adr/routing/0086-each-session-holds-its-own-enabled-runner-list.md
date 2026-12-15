---
status: accepted
amends: ["0022", "0043", "0063", "0085"]
---

# 0086 — Each session holds its own enabled-runner list, and a new one starts from the session used last

## Problem

The enabled runners were one list, `enabledRunners` in `~/.ordewell/settings.json`
([ADR-0043](0043-a-change-of-scope-reaches-the-planner-and-flags-tasks.md), *One store*), which every session read live through its
`SessionCatalog`. A toggle made in one session changed what every other session
offered its planner, checked its plan against and showed in its pills, and
reached their planners on their next turns as a `<runners_changed>` block. Two
sessions could not differ: a quick fix on one cheap runner beside a long plan
spread over three. ADR-0043 made it one list so the terminal UI and VS Code
would stop keeping two; sessions differing was not weighed.

The maintainer decided (ordewell/ordewell#463): the list belongs to each
session; a new session starts with the list of the session used last, where
used means a toggle in it or a message the user sent in it, never a wake-up,
run update or report turn; a reopened session keeps its own, after a daemon
restart too; the per-runner model allowlist, Parallel tasks, Full/Guarded,
accounts and sign-ins stay machine-wide. The planner choice took the same shape
in [ADR-0085](../planner/0085-each-session-plans-with-its-own-planner-choice.md).

## Decision

**Each session holds its own enabled-runner list, saved with its plan, and the
list in the settings file is only the default a new session starts from, which
follows the session the user last acted in.**

### What a session holds

- **Saved with the plan.** `Session` holds an optional list
  (`enabledRunnerList()`) and writes it to the plan state saved to `plan.json`
  as `enabledRunners`, at every save. It is not `plan.runners`, the set the
  first turn planned for. It never leaves the session: `SurfacePlan` and
  `surfacePlan` drop it, and a client reads it from `runners.list`.
- **Changed only through the session.** `Session.chooseRunners(list)` sets it
  and saves the plan when there is one; a session with no plan yet writes it at
  its first save. `chooseRunners(undefined)` drops it, so the session follows
  its host's default again.
- **Restored when a saved session is loaded.** Adopting a saved plan takes its
  `enabledRunners`, read through `sessionRunnerListOf`, which reads past
  anything but a list of ids. A plan saved without one keeps what its host
  seeded it with; a plan of another session loaded into a long-lived `Session`
  never takes the list of the one it replaces.
- **Carried into a fork or a rewind.** `forkPlanState` saves the session's own
  list with the fork, so a toggle another session made since never reaches it.
- **An id no manifest names stays in the list** and is left out where the list
  is read, as the settings file's is, so a runner installed again or an
  account added again comes back on.

### What reads it

The session's list stands over the host's default at the one seam everything
the planner sees goes through: the settings reader `createSession` hands the
`SessionCatalog` (`SessionRuntimeSettings.enabledRunners`). So the catalog,
`list_runners` and the per-turn block, plan validation in `submit_plan` and
`edit_plan`, `<runners_changed>`, the runners a first turn plans for, the
mandate a delegated task is carved with and the assignment scope all read the
session's list. A session holding none reads the host's default, as before.

**A child plan reads its root session's list.** The settings a child session is
built with are its root's as the root reads them, its list included, and its
mandate is carved from the root's catalog ([ADR-0056](../supervision/0056-a-mandate-narrows-down-the-tree.md) M3), so a narrowing of
the root's list reaches a child that is planning.

The rules of [ADR-0043](0043-a-change-of-scope-reaches-the-planner-and-flags-tasks.md) and [ADR-0052](0052-a-signed-out-coding-agent-is-flagged-and-signs-in-from-the-chat.md) hold within a session: a task on a
runner its session then switches off is flagged `runner-off` and still runs; a
signed-out or blocked runner stays in the list and is withheld; a change during
a live run reaches the planner on its next turn.

### The default

`enabledRunners` in `~/.ordewell/settings.json` keeps its shape and its
writers' discipline (ADR-0043, *One store*), with one meaning: the list a new
session starts with. The daemon seeds every session it creates or opens with
it (`OrchestratorPool.seedRunners`), before a saved plan's own list or the
creating request's replaces the seed. It moves, written only when it differs
(`sameRunnerList`):

- on a toggle in a session this daemon holds: the session's list changes, then
  the default is set to it (`followRunners`);
- on a toggle naming no session, or a new session's id that no saved session
  has: only the default changes, and no open session (a saved session this
  daemon does not hold is refused, below);
- when the user sends a message in a session whose list differs from it
  (`userSpokeIn`, on the message, Send now and queue routes), as the planner
  default does (ADR-0085);
- when an account is added, switched on in the default and in the session the
  request names; removing one switches it off in the default alone.

A wake-up, a run update, a report turn or any turn the user did not send runs
inside the session and never reaches those routes, so it never moves the
default.

**Nothing saved yet.** On a fresh install the default is computed live from
what is installed (`defaultEnabledRunners`, through `WebConfig`). A session
then holds no list and follows it, so an agent or a key added later still
joins. Just before the default is first written, every session this daemon
holds that has no list is pinned to the list it was showing, the live default
(`pinUnlistedSessions`), so that write changes none of them. That write, and a
pin, wait for the installed-agent probe, whose answer the live default is built
on. A first default another process wrote (VS Code, an older daemon) pins no
session beforehand: a held session still holding no list once one is saved
keeps the computed default the first time it is read (`ownRunners`), its
planner's settings included. Once a default is saved, every session the daemon
opens is seeded and none is left to follow it.

### The contract (daemon contract 9)

1. **Saved with the session.** An optional `enabledRunners: RunnerId[]` in the
   plan state, never in `SurfacePlan`.
2. **`runners.list`** (`GET /api/runners`) takes `sessionId` in its query and
   answers `enabled` from that session's list when this daemon holds it, else
   from the default.
3. **`runners.setEnabled`** (`PUT /api/runners/:id`) takes
   `{ enabled, sessionId? }`: a held session's list changes and the default
   follows; without one, or with a new session's id no saved session has, the
   default alone. A saved session this daemon does not hold (a restart since
   its surface opened it) is a 404 `session_not_found`, as a message to it
   is, so the surface opens it again rather than move the default alone. A
   `sessionId` that is not a string is a 400.
   **`runners.judgePick`** (`GET /api/runners/:id/pick`) makes the judgment
   of a switch-on that write makes, writing nothing: a 409
   `runner_not_ready` when the runner is blocked in `workspace` (ADR-0052).
   It asks that runner alone, so a switch the desktop holds for a new session
   never waits on another agent's probe.
4. `runners.list` and `runners.setEnabled` carry the `sessionIn` mark, so a desktop window joined to a
   session another daemon holds reaches the holder (ADR-0063 H8). The holder is
   on the same machine, so the default it writes is the settings file the app's
   own daemon reads.
5. **Creating a session.** `GoalRequest` (`plans.converseStart`,
   `plans.generate`) takes `enabledRunners?: string[]`, the list toggled before
   the first message. The new session takes it before its runners are judged,
   and the default follows once it is seated. Anything but a list of ids, or
   an id no manifest names, is a 400 and opens no session.
6. **Accounts.** `AddAccountRequest` takes `sessionId?`.
7. **Frames.** A change of either list sends `settings_changed` to every
   connected client, with no list in it, as every settings write does. Each
   client reads `runners.list` again with its own session's id, so no client
   paints another session's list.
8. **`DAEMON_CONTRACT` is 9:** a contract-8 daemon ignores the `sessionId` and
   switches a runner for every session.

### The clients

Each surface sends its session's id with every runner read and toggle, and
none paints another session's list.

- **Desktop.** A new session the daemon does not hold yet keeps its switches
  in the window (`HeldRunnerList`), drawn over the default's rows and applied
  in the order they were clicked. They are switches, not a copy of the list:
  a runner whose probe had not answered, or an account added meanwhile, keeps
  the default's state until switched. The first message carries the default,
  read whole, with the switches applied as `enabledRunners`; a switch made
  while that message is starting the session goes to the session once the
  daemon holds it, the window having moved on or not; one left unsent goes
  with the window. In a window joined to a session another process holds, the
  reads and toggles reach the holder (`sessionIn`), and an account added
  there is added by the app's own daemon and switched on at the holder.
- **Terminal UI and CLI.** `/runners` toggles the open session; at the
  welcome it changes the default and is held for the session the first
  message starts. `ordewell runners` changes the default, for new sessions
  only; with `--session-id` it opens that session and reads or toggles its own.
- **VS Code** hosts one session per window, in the extension, not the daemon.
  A toggle changes the window's session and the default follows; a message
  sent in it moves the default to its list, once one is saved. A new session,
  Clear and a saved session opened without a list take the saved default;
  with none saved, the session holds no list (dropping the one of the session
  it replaces) and follows what is installed, read live. Once a default is
  saved, by any window or surface, a session already started that holds no
  list keeps what is installed as its list (`keepUnsavedDefault`): the
  settings watcher pins it, and a message sent or a runner switched (the
  pill, the palette, an account added) before the watcher hears the file does
  too, so the switch builds on the list the session showed. A bare welcome has started no session, and follows the default.

## Testing decisions

The seam is the pool's public surface (`enableRunner`, `setRunnerEnabled`,
`runnerListOf`, `startPlanning`, `continuePlanning`, `forceSendPrompt`,
`addAccount`, `removeAccount`, `adoptSavedSession`) and the routes over it,
with two held sessions in one pool and the settings file read back as the
record of the default, as ADR-0085's planner tests do. A restart is a fresh
`OrchestratorPool` adopting the saved session. A turn the user did not send is
a turn run on the session directly. `Session` is tested through `makeSession`
for what is saved, restored, forked and read by the catalog, and a child plan
through the delegation test kit's tree. The planner-tools tests that toggle a
runner mid-conversation toggle it in the session.

## Out of scope

- `accounts.list` answers `enabled` from the default; it takes no session.
- `RunnersResponse.orchestratorModel` stays the default's planner model.

## Considered options

- **The design until 2026-12-14: one list for every session** (ADR-0043).
  Rejected: a toggle in one session changed every other session's planner and
  pills.
- **Stamp the default on a session at each turn.** Rejected for the reason
  ADR-0085 gave: a toggle in B still showed in A until A's next turn.
- **Seed every session with the computed default at once, even with nothing
  saved.** Rejected: an agent installed or a key set later would never reach a
  session opened before it, where a fresh install expects it to.
- **Keep each session's list in the daemon's memory only.** Rejected: a
  restart would lose it, which the maintainer ruled out.
- **A frame carrying the new list.** Rejected: a client of another session
  could paint it; a bare `settings_changed` makes each read its own.

## Consequences

- Two windows on one machine plan over different runners side by side.
- A client that does not send its session's id changes only the default, which
  no open session follows once one is saved.
- A session's list can name a runner whose account was removed; it is filtered
  at read, and comes back if the account is added again.

## History

- 2026-12-14 — accepted and implemented in core and the daemon; the clients
  follow.
- 2026-12-14 — the clients implemented (*The clients*). A toggle naming a saved
  session the daemon does not hold is refused rather than moving the default
  alone; VS Code leaves a session with no list while no default is saved, and
  `Session.chooseRunners(undefined)` drops a list.
- 2026-12-15 — a first default written by another window or process no longer
  moves a session holding no list: VS Code's settings watcher and the daemon's
  reads pin it to the computed default it was showing, and so does a switch
  made in VS Code before its watcher hears the file.
