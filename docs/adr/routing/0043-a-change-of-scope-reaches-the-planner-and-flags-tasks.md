---
status: accepted
amends: ["0003", "0022"]
---

# 0043 — A change of scope reaches the planner and flags tasks, and the enabled runners have one store


## Problem

The user decides which runners and models a plan may be built from: the enabled
runners and each runner's allowlist. They change it between turns, and two
things went wrong:

- **The planner kept planning from a picture that had moved.** It reads the
  catalog every turn (ADR-0003, C1), but nothing told it that a change had
  happened, so tasks already in the plan sat on a runner the user had switched
  off, or on a model they had taken off the list, and neither the planner nor
  the user was told.
- **Two surfaces kept two lists.** The terminal UI saved the enabled runners in
  the settings file; VS Code kept them in its own `enabledRunners` setting. A
  toggle in one did not reach the other, and a plan built in one surface used
  the list the other had not seen.

## Decision

**The planner is told on its next turn what changed in the user's scope, tasks
outside the new scope are flagged and still run as assigned, and the enabled
runners are saved in one place.**

### Runners changed

- The session remembers the scope the planner was last told
  (`AssignmentScope`: enabled runners, allowlists, and the models discovery
  found). On the next planner turn, if it reads differently (`scopeChange`), the
  context carries a `<runners_changed>` block: runners switched on and off, each
  allowlist's change, and the plan tasks the new scope no longer covers, with
  what happens to each. A task already outside the told scope for the same
  reason is not named: it holds a model the user picked off the allowlist
  (ADR-0003), or one the planner was told of before. A model discovered in between is not read as the user
  changing the list.
- The block suggests, it does not instruct: it points to `list_runners` and
  `list_models` (or `<available_models>`) and says the planner may move the
  tasks or tell the user why it left them.
- A turn that fails or is stopped does not consume the note: the told scope is
  restored, so the next turn carries it again. The first turn of a conversation
  carries none; it already starts from the current catalog.

### Flag only

- A task on a runner that is switched off, or a model off its runner's
  allowlist, is **flagged** on every surface ("codex is switched off", "Opus 4
  is not in the allowlist"): VS Code's card badge, the TUI row, the planner's
  note. The runner being off settles the matter before its model is looked at.
- It **still runs as assigned**. The allowlist and the enabled runners shape
  what is planned, not what is started (ADR-0003, P1), and the plan is the
  source of truth (ADR-0001). Moving it is the user's or the planner's call. A
  completed or skipped task is history and is never flagged; a failed one is
  noted as one a retry would run on the old assignment, and one paused on a
  usage limit or on work that did not land as waiting, not running, since its
  attempt has ended.

### The user's own edits are unrestricted

- The scope binds the planner, never the user. A user's direct edit may put a
  task on any runner, one switched off included, and on any model: one its
  runner's discovery does not list, an id typed by hand, one off the allowlist.
  It is **never refused**, and it runs: the runner validates last, at the
  task's start, and a model it does not take fails there with the runner's own
  word. Only the planner's writes are held to the enabled runners and the
  allowlist (ADR-0003, V1).
- A task the user moves to another runner leaves the old runner's model behind
  unless the new runner lists it: a model chosen for one runner is not the
  other's. With nothing listed for the new runner, the task runs on that
  runner's own default until the user picks or types one.
- The move lands at once. It reads the new runner's models from what is
  cached, never waiting on the runner's CLI to list them; where none are
  cached, their discovery starts in the background. The task card's model
  picker then shows only that runner's models: its loading or empty state
  while they are read, never the old runner's list or the old model as the
  selection.

### One store for the enabled runners

- The enabled runners are saved in the settings file (`enabledRunners`), which
  the terminal UI, the daemon and VS Code all read. It is the default a new
  session starts with: each session holds its own list, saved with its plan,
  and a toggle made in a session changes that session's list, the default
  following it ([ADR-0086](0086-each-session-holds-its-own-enabled-runner-list.md)). What follows is how the default is written. VS Code's own
  `ordewell.enabledRunners` is retired: a list set there is copied once, unless
  the file already holds a choice, and the setting is cleared. VS Code's runner
  pills write this same list, as the terminal UI's toggles do. An empty list is
  not copied: it was one window's "none", and as the file's choice it would
  empty the catalog of every surface on the machine.
- A change is made on the file as it is now (`updateEnabledRunners`), never on
  a copy read earlier, so a toggle in one surface does not undo another's. A
  save checks the file just before replacing it and redoes the change if
  another process saved first; the check and the swap are one step under a
  lock file beside it (`<file>.lock`, created exclusively, and taken over once
  stale, from a process that died holding it). The lock names its holder: a
  holder frees only its own, and a waiter removes one only once two looks a
  poll apart agree it is still the same lock — same token, same mtime — and its
  age says the process that made it died holding it. A date ahead of the
  waiter's clock says no age, so there the waiter must itself see the lock
  unchanged that long. A lock another process has taken over in between is a
  different lock and is left to its holder — never moved aside to be looked
  at, and never waited on for ever: one still held after ten seconds, or one that cannot be removed, is reported by path, and a
  removal that fails is raised. A holder stalled past the stale age can still
  be taken over, the window that rule has always had. Saves are written beside the
  file and renamed over it, and the file is watched, so a running surface
  picks up another's toggle.

## Key properties

- The planner learns of a change once, on the turn after it, and again only if
  that turn did not happen.
- A user's own edit is never refused for its runner or model; the runner
  validates last.
- No client switches off the last runner left on: the daemon refuses it, the
  chat's pills and the phone's switch do not offer it, and VS Code's palette
  keeps it. Removing an account is not a switch-off.
- No task already in the plan is moved, blocked or refused because of a
  change of scope, and an edit that leaves one where it is lands. New work the
  planner writes goes only on the runners enabled now (ADR-0003, V1): a task it
  adds, moves onto a runner switched off, or makes by splitting or merging is
  refused there, with the enabled runners named.
- The default a runner is toggled in from VS Code is the default the terminal
  UI and the daemon start a session with, and the reverse. Two surfaces showing
  the same session show its one list (ADR-0086).

## Considered options

- **Tell the planner nothing; it reads the catalog anyway.** The catalog says
  what is allowed, not what changed, so it cannot tell that a task it wrote
  earlier is now outside.
- **Move or block flagged tasks automatically.** Rejected: it rewrites the plan
  at spawn time (ADR-0001), and a task the user assigned by hand on purpose
  would change under them.
- **Refuse to start a flagged task.** Rejected for the same reason: the
  allowlist is advice (ADR-0003, P1), and a runner switched off may still be
  installed and wanted for this task.
- **A block that instructs the planner to reassign.** Rejected: the user may
  want the task where it is.
- **Keep VS Code's setting and mirror it into the file.** Rejected: two writers
  with no owner; the one that wrote last would win.
- **Every session reads the one list live.** The design until 2026-12-14.
  Rejected: a toggle in one session changed every other session (ADR-0086).
- **Write the file whole after reading it earlier.** The earlier behaviour; a
  second process's change was undone.

## History

- 2026-10-17 — accepted and implemented: `<runners_changed>` on the planner's next turn, flags for tasks outside the scope, and the enabled runners in the shared settings file.
- 2026-10-17 — the stamp check and the swap are serialized across processes by a lock file; `ordewell status` flags tasks outside the scope too.
- 2026-10-17 — the settings lock is removed only by its holder; the planner's note does not call a task whose attempt ended running.
- 2026-10-17 — a stale lock is removed only once two looks a poll apart agree it is the same one, never moved aside to be looked at; the wait is bounded and a removal that fails is raised.
- 2026-10-26 — a planner change may put new work only on the runners enabled now, the tasks already in the plan staying as they are; VS Code's runner pills write the shared list.
- 2026-12-14 — One store: the settings file's list is the default a new session starts with; each session holds its own ([ADR-0086](0086-each-session-holds-its-own-enabled-runner-list.md)).
- 2026-12-16 — the planner's note names only the tasks the change put outside the scope, so a user's pick off the allowlist is not offered to the planner to move.
- 2026-12-18 — the user's own edits are unrestricted: a model the runner does not list, or typed by hand, is never refused, and the runner validates last. A user's runner move reads the new runner's models from the cache without waiting on its discovery, and leaves the old runner's model behind unless the new runner lists it.
- 2026-12-19 — a model id typed by hand is the user's own pick wherever a model is chosen, for every runner and provider (#483, closes #481): the planner pickers of chat, VS Code and the TUI, Settings' planner model, the allowlist editors and `ordewell model set`, `allowlist set` and `task-model`. One 'Use "<id>"' row follows the rows a search matches. The allowlist and the enabled runners bind only what the planner writes; a typed id reaches a runner's command line only through the existing `commandLineValue` check. A built-in provider runner starts only `<provider>:<model>`, so an id typed for one (allowlist, task model) is joined to its runner's prefix (`typedRunnerModelId`, `plan-utils`).
- 2026-12-30 — the daemon keeps the last runner on, so the terminal, the CLI and the phone cannot empty a list; a lock dated ahead of the clock is taken over once watched unchanged.
