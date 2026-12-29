# @ordewell/cli

The command line and terminal UI for **[Ordewell](https://ordewell.ai)**, task
orchestration for coding agents. One goal becomes an editable plan with a runner
and model assigned to each AI task. With worktree isolation enabled, code tasks
run in separate worktrees; ops and script tasks run at the workspace root.
Ordewell records task outcomes and combines code changes for review and merging.

See the [published releases](https://github.com/ordewell/ordewell/releases)
for versions available to install and their release notes.

## Installation

On Linux and macOS, install the standalone binary, which needs no Node.js:

```bash
curl -fsSL https://ordewell.ai/install.sh | sh
# or: brew install ordewell/tap/ordewell
```

Or install from npm (Node.js 20.3 or newer), which is also how to install on
Windows:

```bash
npm install -g @ordewell/cli        # or: npm install -g ordewell
```

To update, run `ordewell update`. It runs what this copy's install method
would: the installer again, into the folder the binary is in; `brew upgrade
ordewell`; or `npm install -g` with the package you installed. Add `--dry-run`
to print the command without running it. An npx run or a source checkout is told
how to update instead. The terminal UI names a newer release on every start, and
`/update` updates from there once no run is live.

Ordewell also runs as a [desktop app](https://github.com/ordewell/ordewell/blob/main/docs/desktop/README.md) for macOS, Windows and Linux, and as
a [VS Code extension](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell).
Both are clients of the same local daemon as this terminal UI.

**Requirements:** a supported coding agent such as Claude Code or Codex,
installed and signed in. git is optional: without it, tasks run directly in the
folder, and git 2.38 or newer is recommended for isolated worktrees, delegated
tasks and Merge all. See the
[full runner list](https://github.com/ordewell/ordewell#readme). Linux, macOS and Windows are supported;
on Windows, install with npm, the planner's research commands run in Git for
Windows' shell (required), and the terminal UI's mouse and paste need Node.js
22.17 or newer.

## See it first

```bash
npx ordewell demo
```

Watch a full run in about a minute: `npx ordewell demo` needs no agent or
sign-in. The agents in it are simulated; the plan engine, scheduler and git
worktrees are Ordewell's own. A plan of six tasks starts three at once on their
own branches, a check fails, its fix lands and the check passes in its second
round, and the work merges from the integration branch into `main`. It needs
Node and git 2.38 or newer and an interactive terminal, runs in a temporary
repository that is deleted at the end (Ctrl-C included), and uses no API key or
network. It reads none of your settings, touches none of your repositories, and
starts no version check. To run for real, install a coding agent and run
`ordewell` in your project.

## Usage

Run `ordewell` in your project to open the terminal UI: the conversation on the
left, the live plan on the right (or beneath it, below 100 columns). The first run lets you pick a planner and runners
with `/planner` (also typed `/model`; Harness › Model › Effort, each step saved as you go) and `/runners`, and no API key is needed if you plan with a coding
agent you already use.
By default, submitted build plans wait for you to run them (`/run`). Autorun can start them
automatically; research tasks and consented script tasks can start during planning.
Automatic merging is optional, and an Act supervisor can also merge.
The welcome screen lists the repositories and branches code tasks will use, and
whether they get isolated worktrees.

`/settings` walks autonomy, supervisor, merge automatically, autorun and parallel
in one panel and saves only what you changed. Parallel is how many tasks run at once in a run:
research tasks and its subplanners' tasks count, their planning and scripts that only wait
outside the checkout don't, and each open run has its own limit. With Subplanners on, Limit
is the limit for each subplanner, and `n` there is no limit; `ordewell delegation` sets the same,
with `no-limit` for none. `/planner` walks harness, model and
effort in one flow, so there is no separate model or effort command. Press `?` in
the plan pane for the full key sheet; the footer shows only the keys that apply
to the selected task.

On macOS and Linux a run outlives the terminal UI. Quitting during a run asks
whether to keep it running in the background or stop it, and a lost terminal,
such as a dropped SSH connection, keeps it running. Run `ordewell tui` in the
same folder to get back to it. On Windows, closing the terminal UI stops the run.

Most commands in the terminal UI are also subcommands. The exceptions: `/help`
is `ordewell --help`; `/quit`, `/new` (every `ordewell plan` starts a fresh
session) have no subcommand, and a session saves itself as the plan changes; `/delete` is
`ordewell sessions delete`, and `/sessions` picks a saved one to load (`ordewell sessions load`); a task's runner, model,
effort, mode, dependencies, skills and ops flag are the plan pane's `R o e M D K O` keys, and `d` removes a task
(`ordewell task-runner`, `task-model`, `task-effort`, `task-mode`, `task-deps`, `task-skills`, `task-ops` and `remove-task` are the
subcommands); `/open` opens a task's view
in the full-screen terminal, where a shell has no view to switch to
(`ordewell checkpoint` answers from one); `/inbox` lists everything waiting on you
and answers it in place, with a count on the status row while anything waits; `/mouse` configures that terminal; and
`/settings` is a panel over headless commands that remain for scripts
(`ordewell auto`, `supervisor`, `automerge`, `autorun`, `connectors` and `parallel`);
`ordewell supervisor reads` and `ordewell trailer` have no panel row. `/planner` has its own `ordewell planner`, and its model and effort
steps are `ordewell model` and `ordewell planner-effort`.

A delegated task is planned and run by a subplanner of its own. Enter on it opens that
plan, where you can write to the subplanner, open a task's log, message or answer a task,
and stop one task, that plan or the whole run; Esc goes back up. The plan
pane shows the tasks in four groups, Needs you, Running, Next and Done; `v` steps through them,
`→` unfolds a subplanner, and `/plans` shows the subplanners alone. When the row under the cursor goes away the
cursor is on none until you move it, so no key acts on another task. From a shell, `ordewell plans` prints them, `ordewell plans 1/2`
prints one with its tasks, and `ordewell cancel`, `continue` and `checkpoint` take a
task as it is printed there (`1/2:#3`); `checkpoint` shows the question before it approves one,
and `--yes` skips that.

```bash
export AI_PROVIDER=claude-code      # plan with Claude Code, Codex or OpenCode

ordewell plan --goal "Add rate limiting to the public API"
ordewell plan --full                # read every brief and script before you run it
ordewell run
ordewell merge review               # read the diff
ordewell merge                      # bring it onto your branch
ordewell decisions                  # what the planner recorded as standing (`all` adds the closed)
```

`ordewell plan --no-chat` plans in one pass, with no dialogue. When that plan's
longest chain of dependencies is long, the planner may make one extra call to
review its dependencies before the plan is kept.

`ordewell plan --full` prints a plan whole: each task's brief, agent, model, mode,
what it waits for, and a script's text. With `--goal` it prints the plan just made,
without it the last one, or the one `--session-id` names. The output is Markdown
that also reads well in a terminal: what a task says is always indented behind a
bar, so nothing a model wrote is formatted, and a character you could not see is
written as its code point, as is the bracket of a `##[...]` that a CI log would act on. Below the summary it says what else the session carries
into the run: its planner, agents and run settings, and after the tasks its recorded decisions, unsent messages and
conversation, whole. The `Fingerprint:` line stands for all of that: it is what
`ordewell sessions take-over --approved` takes on another machine. `--json` prints the same as one JSON document on stdout,
with the field names `ordewell status --json` uses.

When the planner asks a question it is read from the terminal, or from piped lines
(`printf 'SQLite\n5432\n' | ordewell plan --goal "..."`). With no input left,
`ordewell plan` prints the question, keeps the session and exits 3, not 1 as for a
failure. `ordewell plan --reply "SQLite"` answers it later, from another shell or
another job on the same files, and prints what the planner said and the plan, or its next
question. It reaches the last session, or the one `--session-id` names, and also takes
a change to a plan that is already made. When the planner cannot answer yet, at its usage
limit say, it exits 1: the message is saved and goes with the planner's next turn, so do
not send it again. In a job, name the session: another plan made in the same folder
becomes the last one.

`ordewell run` follows the run until its end stands: with the supervisor at
Act, that is after the closing turn the supervisor is woken to, and it keeps
following if that turn continues the run. It prints the run's supervisor level,
each action the supervisor takes, and, at a task waiting on a person, the
command that answers it and who can, and, at a task on hold or a manual task,
the commands that release it. Where the TUI's `/inbox` is the place to answer
a wait, the line also names the command that answers it without the TUI, if
one does: `ordewell continue <id> "<message>"` lands the kept work of a task
git refused to land and resumes one paused on a usage limit when that task
has a saved session of its own runner to resume (without one, the line names
the retry or skip that releases it, and no continue), while a landing
conflict (whose resolver task only the inbox adds) and an ops task that
changed tracked files name only the retry, complete or skip that releases
them. Below Act nobody answers such a wait unattended,
so the run waits until someone does, and nobody does a manual task unattended
at any level. `ordewell run --unattended` returns instead, with exit status 3,
once the run waits on a person (a checkpoint, an input, an approval, a task on
hold, a landing conflict, a landing git refused, an ops task that changed
tracked files, or a usage limit with no reset time) that nobody unattended will
answer: at Act after the supervisor's turn on it left it standing, below Act at
once, though other tasks of the run may still be running. A usage limit with a
reset time is no such wait: the task resumes by itself. A manual task, a merge gate, a task
waiting to be started or one with nothing to run counts too, but only once
nothing else can run: while a task is at work or another can start, it keeps
following. It prints what waits and leaves the run as it is in the daemon:
nothing is answered, stopped or skipped. It exits 0 when every task completed or was skipped, 2 when a task
failed or is blocked, 3 as above, and 1 when the command itself failed; a
stopped run exits 0.

On a usage limit the run waits for the reset. `ordewell run --stop-on-limit` is for
a machine that should not sit idle: once nothing in the run can go on before a limit
resets, it stops the run, prints when the limit resets if the agent said so, and exits 4.
While another task still works or can start, it keeps following. When every task has ended
and only the supervisor's closing turn waits for the limit, it exits as the tasks ended. What the tasks did is
kept, and `ordewell resume-run` goes on from it; `ordewell run` would start a paused task
over. A subplanner that was stopped is carried on with the `ordewell continue` command it
prints. It goes together with `--unattended`.

`ordewell run --json` prints one JSON document on stdout when it returns, and everything
else on stderr. `outcome` is `done`, `failed`, `stopped`, `waits` or `limit`. For a limit,
`limit.resetsAt` is the time from which the run can go on, or null when no agent said, and
`limit.runners` names each agent with its own reset time.

Run `ordewell --help` for the full list, or `ordewell setup` to write a
starter `.env` file.

Type `/name` in the conversation to load a skill, and use `ordewell skills` to
list the ones a workspace sees and `ordewell task-skills` to attach them to a
task. [Writing skills](https://github.com/ordewell/ordewell/blob/main/docs/skills.md) covers the format.

This package also installs `@ordewell/web`, the local API server that the CLI and
terminal UI talk to over `127.0.0.1`. It starts on demand. After an update, the
next command replaces an idle server the earlier version left running; one with
a run going is left alone, and the command says to stop it with
`ordewell stop --server` once that run is done.

## Documentation

Full documentation is at **[ordewell.ai/docs](https://ordewell.ai/docs)**, and the
source is at **[github.com/ordewell/ordewell](https://github.com/ordewell/ordewell)**.

## License

[Apache License 2.0](./LICENSE)
