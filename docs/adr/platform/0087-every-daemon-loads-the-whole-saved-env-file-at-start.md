---
status: accepted
---

# 0087 — Every daemon loads the whole `~/.ordewell/.env` at start

## Problem

`~/.ordewell/.env` is where the CLI and the TUI keep a user's machine-wide
variables: provider keys, the planner choice, and settings such as
`ORDEWELL_NO_MODELS_DEV`, the approval and effect allowlists or the notify
command, which the docs tell the user to set there. The CLI loads the whole
file into its own environment before it starts a daemon, so a daemon it starts
inherits every line.

The desktop app forks its daemon with the app's own environment, which never
loaded the file ([ADR-0063](../surfaces/0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md)).
That daemon loaded only the keys it saves itself: provider keys and endpoints,
the web-search settings, the default planner choice and Parallel tasks
([ADR-0085](../planner/0085-each-session-plans-with-its-own-planner-choice.md)).
Every other line was silently ignored there, a restricting one included: a
`!` exclusion in `ORDEWELL_APPROVAL_ALLOW` or `ORDEWELL_APPROVAL_DEFAULTS=false`
held in the terminal and not in the app.

## Decision

**The daemon loads the whole `~/.ordewell/.env` into its own environment when it
starts, whichever surface started it, and a variable it was launched with wins
over the file's.** It reads the file with core's one parser (`readEnvFile`,
`loadEnvFileInto`), the CLI's, so both take the same lines the same way.

- **In the CLI's order.** `loadDaemonEnv` first moves an
  `ORDEWELL_AUTONOMOUS_MODE` line into `settings.json`
  (`moveAutonomyToSettings`, the CLI's own,
  [ADR-0030](../supervision/0030-global-run-settings.md)), then loads the keys
  it saves (`loadSavedCredentials`, `loadSavedPlannerChoice`), then every other
  line (`loadSavedSettings`), which leaves the keys those two own to them.
- **Read once.** A change to the file reaches a daemon started after it, as in
  the CLI.
- **What was loaded is known as Ordewell's.** Each variable the CLI or the
  daemon takes from the file into its own environment, and each one a key save
  sets there, is recorded as set by Ordewell, with the value the process was
  launched with beside it (`setOrdewellEnv`). A provider key so set reaches no
  coding agent, probe, sign-in, research command or daemon Ordewell starts
  (`childEnv`, #511): the child gets the launch value in its place, or none. A
  key the process was launched with is the user's and is handed on, even when
  the same value is saved; a key held only after a save that failed is still
  Ordewell's. The CLI starts its daemon without the keys it loaded, so the
  daemon loads them itself and knows them for its own.
- **Nothing more is written.** Loading writes nothing to the file but the
  autonomy move. A settings write saves the keys it saved before
  (`saveCredentials`, `saveChoices`), never a value the daemon only loaded or
  was launched with, and a `persist: false` write saves nothing.
- **The desktop main process loads none of it.** Its version check reads
  `ORDEWELL_NO_VERSION_CHECK` and `DO_NOT_TRACK` from the file through the same
  parser (`versionCheckEnv`), and the first-run feedback notice and the share
  hint read `ORDEWELL_NO_FEEDBACK_NOTICE` (`feedbackNoticeEnv`, ADR-0075), its
  own environment winning, a name Windows holds in another case included. It
  takes no other line: the file's keys stay out of the Electron process, and
  the daemon loads them for itself.
- **VS Code is unchanged.** The extension host is shared with other
  extensions, so nothing is loaded into its environment; it reads the file's
  provider keys and endpoints alone, and its own settings for the rest.

## Considered options

- **Load a list of keys, as the daemon did.** Rejected: each setting the docs
  place in the file had to be added to the list by hand, and every one that was
  not held in the terminal and was ignored in the app, with nothing said.
- **Load the file in the desktop app and let the fork inherit it.** Rejected:
  it would put every saved API key in the Electron main process's environment,
  and a daemon started any other way would still miss the file.
- **Let the file win.** Rejected: a script or a CI run sets its own values at
  launch, and the CLI already lets them win.

## Consequences

- A setting in the file takes effect in the desktop app as in the terminal,
  the security-relevant ones too: the approval allowlist, its defaults and
  mode, the effect allowlist, the notify command and the planner's native
  shell. The file is the user's own and owner-only, and a workspace cannot set
  it.
- A line the user forgot in the file now acts in the app as it already did in
  the terminal.

## History

- 2026-12-14 — accepted.
- 2026-12-18 — what was loaded or saved is recorded as Ordewell's, and that, not
  a value equal to the saved one, keeps a provider key from the agents it starts.
