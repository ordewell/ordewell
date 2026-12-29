# Writing skills

A skill is a folder with a `SKILL.md` file: a short frontmatter block, then
instructions in Markdown. Ordewell uses the [Agent Skills](https://agentskills.io)
format, and one loader serves every skill. The design is recorded in
[ADR-0024](adr/planner/0024-unified-skills.md).

A skill is for one of two audiences:

- A **planner skill** guides the planning conversation: how to interview you,
  how to write a spec.
- A **task skill** guides a runner working on one task: how to write tests,
  how to follow a house style.

## Format

```
my-skill/
  SKILL.md
```

| Field | Meaning |
| --- | --- |
| `name` | Should match the folder name. The **folder name** is the skill's identity: it is what you type as `/name`, what a plan lists, and what `ordewell skills` shows. |
| `description` | What it does and when it applies. Models choose skills from this line, so state when it applies. |
| `applies-to` | `planner` (the default) or `task`. |
| `disable-model-invocation` | `true` means only you can invoke it. |
| `user-invocable` | `false` means only a model can invoke it. |

A skill's name is lowercase letters, digits, `-` and `_`, starting with a letter
or digit. A folder whose name is anything else is skipped, not listed, and
`ordewell skills` reports it. Names in a plan are lower-cased before they are
checked, so `TDD` becomes `tdd` (with a not-found warning if no such skill
exists); a name still invalid after that gets a warning and is dropped. Lookup
is case-exact on the folder name on every OS, so a `Review/` folder is never
found as `review`.

Leave the two invocation fields out and both you and a model may invoke the
skill. Of the built-in skills, `tdd` and `land-pr` are open to the planner, which
attaches `tdd` to tasks that implement or change behaviour and `land-pr` only
to the one task whose done criterion is a merged pull request; `diagnose` and
`explore` are open to it as planner skills, which it loads itself; the other
three are user-only.
To keep one of these from being offered, add `disable-model-invocation: true` to
your copy in `~/.ordewell/skills/<name>/SKILL.md`; Ordewell will not overwrite
it.

A skill folder may be a symlink to a folder elsewhere, as may the `skills/`
folder or a `SKILL.md`. A link that cannot be followed, because its target is
gone or unreadable or the links loop, is skipped, as is a `SKILL.md` that cannot
be read, and `ordewell skills` reports it. On
Windows, git checks a symlink out as a plain text file unless `core.symlinks` is
on, so prefer real folders in skills you commit.

## Size cap

A skill body may have at most 2,000 words (the frontmatter is not counted). The
body goes whole into a runner's prompt or the planner's context, so one large
skill would bloat everything it is attached to. Ordewell never truncates a
skill; one over the cap is refused:

- attaching it to a task is an error at plan check, naming its size and the
  cap, and a task that still names it fails before its runner starts;
- `load_skill` returns the same message instead of the body;
- the planner's catalog marks it `(too large to load: …)`, and
  `ordewell skills` marks it the same way (`words` and `tooLarge` in `--json`).

Split a large skill into several, or move reference text into files the skill
points at.

## Built-in skills

| Skill | For | Who invokes it |
| --- | --- | --- |
| `diagnose` | A planner skill for a failure to explain: reproduce it, test competing hypotheses as parallel research tasks, decide from evidence, then fix inside a loop checked by the reproduction. | You (`/diagnose`) or the planner |
| `explore` | A planner skill for an open problem: plan the first round of deliberately different research tasks, try to break each promising claim, and extend the plan as reports come back. | You (`/explore`) or the planner |
| `tdd` | A task skill: work test-first in red-green slices. | The planner attaches it, or you (`/tdd`) |
| `land-pr` | A task skill for the task that lands a GitHub pull request: push, wait for the checks in the foreground, fix real failures, merge the tested head (directly or through a merge queue) and confirm the merge. It never uses `--admin` or bypasses a rule. | The planner attaches it, or you (`/land-pr`) |
| `grilling` | A planner skill that interviews you about a plan or idea. | You |
| `to-spec` | A planner skill that turns the conversation into a spec. | You |
| `improve-codebase-architecture` | A planner skill that finds refactors worth doing and turns them into tasks. | You |

A planner skill:

```markdown
---
name: threat-model
description: Walk through a threat model before planning work that touches authentication or user data.
---

Before proposing tasks, list the assets involved, who can reach them, and what
could go wrong. Ask about anything you cannot tell from the code.
```

A task skill. Its description states when it applies, because the planner
reads it to decide which tasks get the skill:

```markdown
---
name: migration-safety
description: Attach to tasks that add or change a database migration; not to tasks that only read data or change application code.
applies-to: task
---

Write migrations so they can run twice without error. Never edit a migration
that has already been committed; add a new one.
```

## Try it: a planner skill in five minutes

This walkthrough creates one workspace planner skill, lists it, and invokes it.
The example, `release-notes`, interviews you about what changed since the last
tag and who will read the notes, before a plan is written. A skill body may have
at most 2,000 words; this one is far under that cap (see [Size cap](#size-cap)).

In a git repo (any project, not only this one), create the skill folder and
`SKILL.md`:

```sh
mkdir -p .ordewell/skills/release-notes
```

Put this in `.ordewell/skills/release-notes/SKILL.md`:

````markdown
---
name: release-notes
applies-to: planner
description: Before planning a release-notes task, ask what changed since the last tag and who will read the notes.
---

# Release notes

Use this skill when the user wants to write or plan release notes.

Before you draft a plan:

1. Ask what changed since the last git tag (or since a date they name).
2. Ask who will read the notes (customers, operators, or other developers) so the tone and the level of detail fit the audience.
3. Ask whether the notes should cover breaking changes only, or every user-visible change.

Keep the interview short. Then propose a plan that gathers the changes, groups them for that audience, and produces a draft the user can edit.
````

From the repo root, list skills:

```sh
ordewell skills --workspace .
```

The new skill is printed on its own line, like this one for a repo at
`/tmp/demo`:

```
release-notes                  workspace  planner     both        /tmp/demo/.ordewell/skills/release-notes/SKILL.md
```

In your repo the `SKILL.md` path will be that workspace's
`.ordewell/skills/release-notes/SKILL.md`. Built-in skills are listed as `global`
in the same table; see [Listing skills](#listing-skills).

To use it, type `/release-notes` in a message to the planner. Your text is kept;
the skill's instructions are sent with it (see [Using a skill in the planner](#using-a-skill-in-the-planner)).

A workspace skill is shared by committing the `.ordewell/skills/release-notes/`
folder. If a global skill has the same name, the global one wins; that rule is
in [Scopes and precedence](#scopes-and-precedence).

## Scopes and precedence

| Scope | Location | Notes |
| --- | --- | --- |
| global | `~/.ordewell/skills/` | Built-in skills are copied here. You write these; tasks do not. |
| workspace | `<workspace>/.ordewell/skills/` | Committed to git, so a team shares them. |

The rest of `.ordewell/` (plans, sessions, worktrees) stays ignored; only
`skills/` is carved out in `.ordewell/.gitignore`, which ignores itself: you
do not commit it, and each machine's Ordewell writes its own. A `.gitignore`
you have edited yourself, or one git already tracks, is left alone, so if you
customised it, add `!skills/` and `!skills/**` there.

When a global and a workspace skill share a name, **the global one wins**. The
workspace copy is reported as shadowed, so it is never silently lost. Rename
one of them to use both.

Built-in skills are refreshed when you have not edited your copy
([ADR-0024](adr/planner/0024-unified-skills.md)).

## Using a skill in the planner

Type `/name` anywhere in a message to the planner. Your text is kept exactly as
you wrote it; the skill's instructions are sent to the planner with it. The
conversation shows a one-line notice with the skill's name and path. The skill
is saved as it was when loaded, so a resumed or forked conversation hands the
planner the same text even if the file changes later.

In planner chat, a `/word` that names no skill, or a skill that is not
user-invocable, is ordinary text. In the TUI task view an unknown `/word` is
refused as an unknown command, and a skill name there points to the `K` key in the plan pane.

When the planner has tools attached, it is also told which model-invocable
planner skills exist (name and description) and can load one itself with the
`load_skill` tool. A skill marked `disable-model-invocation: true` is never
offered to it. With subplanners on, the same tool gives it `delegation-rules`,
Ordewell's own text on handing work to one. It is part of Ordewell rather than
a skill in a folder, so `ordewell skills` does not list it.

## Attaching task skills

A runner receives a task skill only if it is attached to its task in the plan.
The planner is the only model that attaches them:

- It sees the model-invocable task skills with their descriptions, and is told
  to attach one only where the description says it applies.
- Type `/name` for a task skill and the planner is told to attach it to the
  tasks it fits. Its body is not shown to the planner. For example, `/tdd`
  asks for the built-in `tdd` skill. TDD applies to a task only when that skill
  is attached.
- In VS Code, skills appear as chips on task and subtask cards. Add or remove
  them there; they are locked while the plan executes, like a task's model and
  mode.
- In the TUI, press `K` on a task.
- From a shell, run `ordewell task-skills <id> [a,b|none]`. With no names it
  lists the task skills and marks the attached ones.

The TUI and CLI do not lock a running plan: an edit is saved to the plan and
applies the next time the task spawns.

When the task starts, Ordewell puts the skill's text into the task's prompt, so
this works the same on every runner. The skills a task attempt was given are
recorded on the attempt. For tasks run on a runner's structured transport, which
is the one that keeps a task log, they are also shown at the top of the log.

A plan may name a skill that does not exist yet, with a warning, because a
task it depends on may create it. If the name still does not resolve when the
task starts, the task fails before its runner is spawned, and the message lists
the directories searched. Only `applies-to: task` skills can be attached.

A workspace skill that exists but is not committed gets a warning too, when
tasks get worktrees (isolated runs): a worktree receives only what is
committed, so commit its `.ordewell/skills/<name>/` folder.

In a multi-repo group, the group folder's own `.ordewell/skills/` is read in
place and needs no commit. Each repo's committed `.ordewell/skills/` is read as
checked out in the task's worktree, or in the workspace when tasks run without
worktrees. The planner's catalog, `/name`, the chips, `ordewell task-skills` and
`ordewell skills` all list the same skills. When names clash, global wins, then
the group folder, then the repos in the order the group lists them.

## Tasks that create skills

A task can write `.ordewell/skills/<name>/SKILL.md` in its worktree. When it is
merged, the skill is part of the workspace, and later tasks in the plan can
have it attached. The task that writes it needs no special handling; it goes
through the same merge gate as any other change
([ADR-0020](adr/isolation/0020-ops-tasks-and-merge-gates.md)).

## Listing skills

```
ordewell skills [--workspace /path] [--json]
```

Prints each skill's name, scope, `applies-to`, who can invoke it, and the path
to its `SKILL.md`, then any workspace skill shadowed by a global one and any
skill folder skipped for an invalid name or a link that cannot be followed
(`shadowed` and `invalid` in `--json`). It only reads; it changes nothing.
