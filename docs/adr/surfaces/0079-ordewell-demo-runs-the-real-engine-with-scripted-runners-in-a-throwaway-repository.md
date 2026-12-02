---
status: accepted
---

# 0079 — `ordewell demo` runs the real engine with scripted runners in a throwaway repository

## Problem

Before installing and signing in a coding agent, a visitor has no way to see
Ordewell work. The README and the site describe a plan, parallel worktrees, a
check with its fix loop and a merge, but the only way to watch one is to set
up an agent first, which is the step a visitor is deciding whether to take.

A command that shows a run is public surface and hard to take back once the
site and the README point at it. It is also surprising without context: a
command that runs tasks with no runner installed, reads none of the user's
settings, and starts no version check.

## Decision

**`ordewell demo` runs core's own `TaskOrchestrator`, in the CLI's process,
over a throwaway git repository, with every runner replaced by a scripted one
that says and writes fixed text and reports through `task_complete`.** Nothing
of the engine is copied or simulated: the plan is loaded and edited with
`applyTaskOps`, the scheduler starts tasks in parallel, worktree isolation
cuts each task its own worktree and lands its work on the integration branch,
the check's loop (ADR-0045) repeats it after its fix, and Merge all merges the
integration branch into `main`.

- **It says what it is.** "Scripted demo: no real agent ran." is the first
  line, the last line, and in `ordewell demo --help`, followed by how to run
  for real. Every runner is shown as "scripted runner" and a name that is no
  vendor's.
- **The check is real.** The scripted check runs the tests as its own
  worktree holds them and reports what they printed, so its first round fails
  on a bug planted by the first task and its second passes on the fix. They
  run in the CLI's process, in a `vm` context of their own, since the
  standalone binary ([ADR-0065](0065-the-cli-also-ships-as-a-standalone-node-binary.md))
  has no `node` to spawn.
- **It touches nothing of the user's.** It runs in a new directory under the
  system's temp directory, with a home of its own, no global or system git
  config, and no `.env` or settings read, moved or migrated; the directory is
  removed when it ends, by Ctrl-C included. `main` routes it before the
  settings step every other command takes.
- **It adds no network traffic and is no install signal.** It starts no
  version check, so it neither pings nor counts toward ADR-0048's installs,
  whose check and what it sends are unchanged.
- **Its runner ids are borrowed.** The engine refuses a task whose runner has
  no connector, so each scripted runner borrows a built-in runner's id from
  `PROVIDER_RUNNER_IDS`. The scripted `IRunner` starts none of them, and the
  screen shows only the scripted names. The sessions are core's
  `FakeRunnerSession` from `@ordewell/core/testing`, the same scripted session
  the engine's own tests drive.

It needs an interactive terminal and git 2.38 or newer, as worktree isolation
does, and says so and exits 1 otherwise. It exits 0 when every task passed, 1
when it could not run or a task did not pass, and 130 when stopped.

## Testing decisions

`runDemo` is the seam: it takes the terminal to write to, a pace (0 runs with
no pauses) and the directory to work in. The end-to-end test runs it against
real git and asserts the screen and that the directory is empty after, as the
`*.e2e.test.ts` files in core do for isolation. `main`'s routing is tested
through the real `main.ts` with the registry, the version check and the
settings step mocked, as `mainHelp.test.ts` does.

## Out of scope

A demo in the TUI or the desktop app, a recording for the site, and a choice
of scenarios.

## Considered options

- **A canned animation.** Rejected: it would show what the docs say rather than
  what the engine does, and drift from it unnoticed.
- **The TUI over a daemon started with scripted runners.** Rejected for now: the
  daemon starts each task's runner through its connector, and giving it
  scripted ones means a new injection point in the daemon and its session,
  for a view this command can print as plain lines.
- **Scripted runner ids with a connector of their own.** Rejected: core would
  accept those ids in every real plan, where they could run nothing.
- **The desktop marketing fakes**, which stand in for `claude`, `codex` and the
  others on `PATH`. Rejected: they impersonate real agents' binaries and
  output, which the demo must not.

## Consequences

- The demo breaks when the engine's behaviour changes in a way it shows, which
  is the point, and its end-to-end test is where that surfaces.
- `@ordewell/core/testing` is now loaded by shipped code, so `FakeRunnerSession`
  and `fakeConfig` must stay free of test-only dependencies.

## History

- 2026-12-02 — accepted.
