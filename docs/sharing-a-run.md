# Sharing a run

`ordewell report` prints a Markdown summary of a finished run, to paste where
the work is discussed: a pull request, an issue, a chat. It is the "tell
someone" step after a run passes.

```bash
ordewell report                         # the latest run in this workspace
ordewell report --run 1a2b3c4d          # a run by the short id `ordewell status` prints
ordewell report --output run-report.md  # write the Markdown to a file
```

The terminal UI and the desktop app mention it once per workspace, after the
first merge there, and not before Ordewell has asked how a run went on this
machine, so the two never show together; `ordewell run` and anything that
prints JSON never do.
`ORDEWELL_NO_FEEDBACK_NOTICE=1` turns that line off.

## What it holds

- The goal.
- The counts: how many tasks passed, failed, were blocked or skipped.
- The elapsed time, from the first attempt's start to the last one's end.
- Each task, with the agent and model it was assigned.
- The checks each task's verdict rests on (for example `task_complete`,
  `exit_code`, or a script's `script_exit`), and the commit message it handed
  over.
- A last line, `Planned with Ordewell`, with the repository link.

It states what the plan recorded and nothing more: no speed, saving or cost
figure.

## What it does not do

- It sends nothing. It reads the run from your local session
  ([ADR-0075](adr/platform/0075-the-first-run-that-passes-asks-for-feedback-once-per-machine.md)
  likewise sends nothing), and the Markdown goes to your terminal or the file
  you name. Sharing it is you pasting it.
- It adds no telemetry, and it does not change the `Planned-with: Ordewell`
  commit trailer ([ADR-0030](adr/supervision/0030-global-run-settings.md)).
- It leaves out secrets and your machine's paths. Credentials are redacted,
  paths inside the workspace are shown relative to it, and any other home
  directory becomes `~`. Read the report before you share it all the same: it
  holds your goal and your task titles, and those are your words.
- An `@name` in it is broken with an invisible character, so pasting a report
  into a pull request does not notify anyone.

## A README badge

Paste into your README to say a project was planned with Ordewell:

```markdown
[![Planned with Ordewell](https://img.shields.io/badge/Planned_with-Ordewell-blue)](https://github.com/ordewell/ordewell)
```

The badge image is drawn by shields.io when someone views your README. Ordewell
itself sends nothing for it.

## A pull request body

Paste the report under your own description, or this short form:

```markdown
Planned with [Ordewell](https://github.com/ordewell/ordewell): <N> tasks, <N> passed.
Each task's evidence and the agent and model it ran on:

<paste the output of `ordewell report` here>
```
