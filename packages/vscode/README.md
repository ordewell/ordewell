# Ordewell for VS Code

Ordewell is an open source agent orchestrator. It runs Claude Code, Codex and OpenCode
on the sign-ins you already have, with no extra API key, and supports 11 more agents.
One goal becomes an editable plan, each code task in its own git worktree.

![Ordewell in VS Code: a goal becomes a plan of tasks that run and land for review](https://raw.githubusercontent.com/ordewell/ordewell/main/assets/readme/vscode-panel-loop.gif)

[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code-Marketplace-007ACC)](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell)
[![Open VSX version](https://img.shields.io/open-vsx/v/ordewell/ordewell?label=Open%20VSX)](https://open-vsx.org/extension/ordewell/ordewell)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/ordewell/ordewell/blob/main/LICENSE)

**Plan once, run it across 14 coding agents, and review one branch.**
The plan assigns a runner and model to each AI task.
By default, submitted build plans wait for you to run them. Run settings let you
automate execution and merging. Research tasks and consented script tasks can
start during planning.

This README describes 0.19.1. See the [published releases](https://github.com/ordewell/ordewell/releases)
for versions available to install and their release notes.

Ordewell is also a [terminal UI and command line](https://www.npmjs.com/package/@ordewell/cli)
and a [desktop app](https://github.com/ordewell/ordewell/blob/main/docs/desktop/README.md) for macOS, Windows and Linux. They all
drive the same local daemon, so a run started in one shows up in the others.

## Features

- **An editable plan.** Every agent task carries a runner, model, thinking effort
  and mode. Change any of them, add or remove tasks, and rewire dependencies without
  losing completed work.
- **A planner that talks back.** It researches your workspace without modifying it,
  asks clarifying questions, and then hands you the plan.
- **Choose models per task.** Review and edit each AI task's model and thinking
  effort before execution. Planning uses the selected planner model too.
- **Worktree isolation for code tasks.** With isolation enabled and git 2.38 or
  newer, code tasks run in separate worktrees and passing changes land on an
  integration branch for review. Ops and script tasks run at the workspace root. Without a git repository,
  or with isolation disabled, tasks share your workspace folder.
- **Skills your team shares.** Write a skill once and commit it. The planner
  attaches it to the tasks it fits, and it shows as a chip on each task card.
- **More than coding tasks.** A script task runs exact commands under your
  approval and run settings, a check-and-fix loop repeats until its check passes
  or its rounds run out, and a research task reports back to the planner while
  you keep talking. A read-only task lands nothing; in a single-repository
  worktree, it can save a prototype as a patch for a later task.
- **Limits and context in view.** The footers show your Codex, Claude Code or
  OpenCode Go account's plan limits beside context and cost, and an API planner
  compacts its own context before it overflows.
- **Completion is recorded.** An AI task's `task_complete` report with status
  `done` passes its completion check. Reports marked `failed` or `blocked`, or a
  runner exit without a report, do not pass. Script tasks use their exit status.
  Review the diff and test evidence before merging.
- **Harness planners.** Any supported coding agent can plan using its own sign-in;
  Qwen Code, Cline and Gemini CLI can also use applicable keys saved in Ordewell.
  Gemini CLI needs a paid Gemini API key, Vertex AI or a Gemini Code Assist Standard or Enterprise licence; Google stopped serving free, AI Pro and AI Ultra accounts on 2026-06-18.

## Getting started

1. Install the extension. The first time it starts, it opens the Ordewell
   panel, and the **Get started with Ordewell** walkthrough (**Welcome: Open
   Walkthrough...** in the Command Palette) goes through the next three steps.
2. Open the Ordewell panel from the activity bar.
3. Type a goal. With a supported coding agent installed and signed in, the first
   usable one can plan for you. Choose another planner in the planner bar.
4. Review the plan, then click **Execute Plan** to start the run.

Ordewell runs coding agents in your folder, so it is off in Restricted Mode:
trust the folder to use it.

Autorun and automatic merging are off by default, and the supervisor starts at
Watch. In `/settings`, you can enable autorun, automatic merging or an Act
supervisor that can merge. The handoff card lets you review the combined diff,
merge it or discard the run.

To plan with an API key instead, set `ordewell.openAiApiKey` (OpenRouter) or
`ordewell.apiKey` (Gemini), or export `OPENROUTER_API_KEY` or `GEMINI_API_KEY`. A key
you have set plans only when no coding agent is installed, when the agent's
last sign-in check found you signed out, or when you choose its provider: with `/planner`, the `ordewell.aiProvider`
setting, or a planner model saved for it.

Each runner you want to use must be installed and on your PATH. See the
[full runner list](https://github.com/ordewell/ordewell#readme). If a runner appears greyed out right after installing it, run
`/refresh`, which reads your login shell's PATH again.

If a login exits with an error, its terminal stays open so you can read the
message; use `/login <runner>` in the panel to retry, and Ordewell rechecks
sign-in after a successful exit. Press Enter to close a failed login terminal.

Skills are `SKILL.md` folders: type `/name` in the panel to load one into the
conversation, and attach task skills as chips on a task's card. See
[Writing skills](https://github.com/ordewell/ordewell/blob/main/docs/skills.md).

The Command Palette offers **Ordewell: Rewind Conversation**, **Fork
Conversation** and **Compact Conversation**, and **Resume Run** when a reload or
a stopped Ordewell left work owed; the window also offers it as it reopens.
Isolation can be configured under
`ordewell.worktreeIsolation` and related settings. `ordewell.worktreeIsolation`
and `ordewell.worktreeSetupCommand` are read from your user settings only; a
folder's `.vscode/settings.json` does not set them. The same holds for the
provider endpoint and API key settings.

### On Windows

The extension, its local daemon and the `ordewell` terminal UI run natively on
Windows. Ordewell finds npm-installed runners and starts what their shims name.
Install Git for Windows: the planner's research commands run in its shell.

For Codex tasks, set up Codex's own sandbox once: run `codex` in a terminal and
choose **Set up default sandbox** (it asks for Administrator), not the non-admin
one, under which Codex refuses a Guarded task's commands. Until then a Codex
task runs read-only by Codex's account, each write approved by Codex's reviewer
and run unconfined, and the task says so.

Every test suite runs on Windows in CI, and real plans have run there from goal
to merge with Claude Code, Codex and OpenCode as planner and as runner. Open
there: what Codex's Administrator sandbox enforces for a task, and, for a shim npm did not
write, `%VAR%` expansion on the `cmd.exe` route and a `"` on the PowerShell
one. The planner's shell has no OS sandbox on Windows and relies on its command
rules alone. See
[Windows support](https://github.com/ordewell/ordewell/blob/main/docs/adr/platform/0010-windows-support.md).

## What the extension sends

Once a day, the extension asks ordewell.ai whether a newer version is out. The
request carries the version you run and a random install ID, kept in
`~/.ordewell/version-check.json` and shared with the command line. The ID is
replaced every 30 days. Nothing else is sent: no code, prompts, paths, file
names or account details. Like any server, ordewell.ai sees the IP address the
request comes from.

The first time Ordewell starts on a machine, the extension shows a notice saying
this and sends nothing. If it cannot write that file, it shows no notice and
never sends anything. The Marketplace handles updates, so the extension shows no
update line.

Turn it off by turning off VS Code's telemetry (`telemetry.telemetryLevel`).
`ORDEWELL_NO_VERSION_CHECK=1` and `DO_NOT_TRACK=1` turn it off too. Turned off,
nothing is sent and no install ID is written.

## Also available

The same project ships a command line and a terminal UI:

```bash
npm install -g ordewell
```

## Links

- [Documentation](https://ordewell.ai/docs)
- [Source code](https://github.com/ordewell/ordewell)
- [Report a bug](https://github.com/ordewell/ordewell/issues)
- [How did your first run go?](https://github.com/ordewell/ordewell/discussions/115) Tell us what worked and where you got stuck.

Licensed under the [Apache License 2.0](https://github.com/ordewell/ordewell/blob/main/LICENSE).
The Ordewell name and logos are not covered by this license.
