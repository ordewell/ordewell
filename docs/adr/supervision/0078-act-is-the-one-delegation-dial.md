---
status: accepted
amends: ["0001", "0008", "0013", "0014", "0018", "0020", "0022", "0028", "0029", "0030", "0044", "0053", "0056", "0062"]
---

# 0078 — Act is the one delegation dial, and at Act no wait is left for a person who is not there

## Problem

A person who sets the supervisor to Act has handed it the run and walked away.
The run still stopped for them in many places: a runner's permission request,
which only a person could allow and which had no time limit; a checkpoint the
supervisor escalated; a dirty checkout at the first change task; a launch held
for runner configuration; an ops task that changed a tracked file; a failed
turn on a provider error or an empty account; a usage limit with no reset time;
a supervisor lowered to Watch by its own guard or lost after two failed turns;
an automatic merge a half-finished edit in the checkout stopped. Each was a
rule that made sense with a person at the keyboard, and together they made Act
mean "Act until the first of these".

## Decision

**The supervisor level Act is the user's delegation, and the only setting that
delegates. At Act every wait ends by itself: Ordewell decides it in code, waits
it out and tries again, or refuses it and goes on. What it cannot settle safely
it leaves undone and says, and the rest of the run goes on.**

Whether the run is delegated is one predicate, `actsForUser`, with
`mandateActsForUser` for where a mandate answers for the actor
([ADR-0056](0056-a-mandate-narrows-down-the-tree.md)).

### The settings

| setting | what it decides | what it does not decide |
|---|---|---|
| Autonomy: Full or Guarded ([ADR-0001](../routing/0001-autonomous-mode-resolution.md)) | the runner mode a task starts in, where nobody picked one; the planner's own approval mode; whether a start in a runner's Full mode is checked for configuration (ADR-0028) | who answers a wait |
| Autorun ([ADR-0030](0030-global-run-settings.md)) | whether a submitted plan starts without the user's review; with Full, whether any start asks | what happens once the run is under way |
| Supervisor level: Off, Watch, Act ([ADR-0029](0029-the-supervisor.md)) | whether anyone acts for the user during the run | the mode a runner starts in |
| Merge automatically (ADR-0029) | whether Ordewell merges at gates and at the run's end | the supervisor's own `merge_all`, which is Act's |

A mode the level chose is read again as each task launches, and a mode set on
purpose stays (ADR-0001), so a switch between Full and Guarded during a run
reaches the tasks not yet started, at every supervisor level.

### What Act settles

| wait | at Act | owner |
|---|---|---|
| A runner's permission request | The supervisor may allow it only when the request classifier allows that shape; anything unanswered for ten minutes is denied | ADR-0029 |
| An approval the supervisor's own wake-up turn needs | Denied at once, with a note | ADR-0029 |
| A checkpoint | The supervisor answers it; it never approves an irreversible or outward effect, and one unanswered for ten minutes is rejected | ADR-0029 |
| Privileged and system-level work | Not allowed to a runner's request; it goes in a script task | ADR-0029 |
| A supervisor that wakes too often | Pauses, and comes back at Act | ADR-0029 |
| A supervisor turn that keeps failing, or hits a limit with no reset time | Tried again on a growing delay, never given up | ADR-0029 |
| A task's turn that failed on its provider, its account's funds or a login, or a usage limit with no reset time | Retried from the saved session on a growing delay, never given up | [ADR-0018](../runners/0018-structured-runner-transport.md) |
| The planner's own usage limit with no reset time | Resent on the same growing delay | [ADR-0044](../planner/0044-the-planners-usage-limit-waits-and-resends.md) |
| A dirty checkout at the run's start | The run isolates from committed HEAD and says which repositories are dirty | [ADR-0013](../isolation/0013-worktree-isolation.md) |
| Runner configuration that differs at a launch | Kept where a brief names it; otherwise put back where that is safe and the task fails | [ADR-0028](../planner-envelope/0028-planners-never-run-repository-config.md) |
| An ops task that changed tracked files | Its own unrequested changes are put back after a patch is saved, and the work moves to a change task | [ADR-0020](../isolation/0020-ops-tasks-and-merge-gates.md) |
| An automatic merge the checkout stopped (merge automatically on) | Looked at again on a growing delay | ADR-0029 |

The growing delay is one: a minute, doubling, at most half an hour.

## Key properties

- **Code is the boundary, the model is the second check (D1).** The supervisor
  judges whether a request fits the user's request and the task's brief, and an
  allow still goes through only where `classifyRunnerRequest` allows the shape.
  The classifier fails closed: a command it cannot read is denied.
- **Silence is a no (D2).** A deadline denies a request and rejects a
  checkpoint; it never allows or approves.
- **Nothing of the user's is overwritten on a guess (D3).** In their folder or
  checkout a file is put back only when a task of the run is shown to have
  written it and it still holds what that call left. The record of writes is
  kept on disk beside the configuration baseline, so a restart keeps it.
  Ordewell never switches their branch or stashes by itself.
- **What cannot be settled is left and said (D4).** A change no task is shown
  to have written, a merge conflict, a revert that did not happen whole: each
  stays as it is, with a notice or an escalation
  ([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)).
- **Below Act nothing waits any less (D5).** Off and Watch keep the person's
  answer, with no deadline.
- **The root alone (D6).** A child plan keeps ADR-0056's rules: its
  configuration hold is its subplanner's to release, its planner's failures and
  limits are its parent's to answer, and it never reaches a person. A tripped
  wake-up rate pauses a child's supervisor as it does the root's.

## Known limits

- **Writes through shapes Ordewell does not parse are not attributed to a
  task.** `python -c`, `node -e`, `curl -o`, a script a shell reads from a
  heredoc, a Gemini shell call, a write made after its call returned (a
  backgrounded one) and a call that never got a result are not read. A
  configuration file written that way is left in place and reported, never
  reverted, and an ops task's file written that way counts as someone else's.
- **A shell comment is read as commands.** A comment holding `;`, `&&` or `>`
  can attribute to a task a file it did not write, so a revert can take the
  user's own edit of that file. The replaced bytes are kept (an ops task's
  patch, a configuration file's displaced copy).
- **A script task's tracked changes are never reverted.** It makes no tool
  call, so nothing attributes a write to it: a file its brief or script names
  is kept, any other is reported and left.
- **Naming is mention, not intent.** A brief that says "do not edit
  `.mcp.json`" names `.mcp.json` as much as one that asks for the edit.
- **The classifier allows little.** Removing, writing from a quoted
  here-document and staging, inside the task's own worktree. No temporary
  folder is the task's own yet, so a path outside the worktree is denied.
- **The waits live in memory.** A restart or a reload drops scheduled retries,
  the runaway pause, checkpoint deadlines and the merge re-check; what they
  were waiting on is then listed for the user. A command-line host with
  nothing else to do does not stay alive for a merge re-check.
- **A run's failed continuation can still be reported as merged.** When a
  continued task fails after its first attempt had been merged, closing the run
  may say that everything it landed is in the branch while the integration
  branch still holds a merge of that task, and the run is then forgotten.
- **A task saved before its mode's source was recorded** is read as following
  the level where its mode is one a level resolves to, even if a person picked
  it.
- **On Windows a hard-linked root configuration file is not put back**; it is
  left and reported.

## Folders that are not git repositories

There are no worktrees, so there is no isolation, no merge and no dirty start,
and ops tasks are not checked for tracked changes (ADR-0020 is git only). The
classifier has no worktree to allow anything in, so every runner permission
request that waits is denied at Act. The configuration check compares the
folder with the run's baseline, and only what a task of the run is shown to
have written is put back. Retries, deadlines and the supervisor's pause apply
as in a repository.

## Testing decisions

Whole runs with nobody at the keyboard, driven by a fake runner and a fake
clock over git and non-git folders (`scenarioKit`), assert on what the run
does: no wait is left open past its deadline, and what is not safe to settle
stays untouched. The classifier, the brief matcher and the write attribution
are pure modules tested by table.

## Out of scope

A temporary folder per attempt; delegation settings finer than the level (the
mandate, ADR-0056, is where they would go); resuming scheduled retries after a
restart.

## Considered options

- **The design until 2026-12-02: waits for a person at every level.** ADR-0029
  said "**`answer_approval` never allows.**" and "**A checkpoint that asks for
  the user's judgement on an irreversible or outward effect — a deletion, a
  push, a payment, a message to someone — is escalated to the user, not
  approved.**"; a tripped wake-up rate "drops the run to Watch, with a notice";
  and of a wake-up that failed twice it said "**Then the run goes
  unsupervised**". ADR-0018 said "a task's request waits for a person". ADR-0053 said "There is
  no deadline and no default answer." ADR-0020 said "**An ops task that changed
  files waits on the user.**" ADR-0014 rejected "**Isolating from HEAD
  anyway.**" Each is right with a person there; at Act nobody is.
- **Make Full the delegation, or autorun.** Rejected: Full says which mode a
  runner starts in and autorun whether a plan is reviewed first. A person may
  want Guarded runners and still walk away.
- **A new "unattended" setting.** Rejected: it would be a fourth dial that only
  ever agrees with Act, and Act with it off would still say "act for me".
- **Let the supervisor allow what it judges safe.** Rejected: a request's text
  comes from a runner that read untrusted material, so the model is not the
  boundary.
- **Allow at the deadline.** Rejected: silence is not consent.
- **Lower the supervisor to Watch when it spins or fails.** The design until
  2026-12-02: a run lowered overnight went unmanaged for hours.
- **Stash the user's edits to start or to merge.** Rejected: it moves their
  work without asking, and starting from committed HEAD touches nothing.
- **Revert everything that changed during an ops task.** Rejected: another
  session or the user may edit the same checkout while it runs.

## Consequences

- A run at Act can be left overnight. What it needs a person for is in the
  inbox and the notify command, and the rest of the plan has gone on.
- Tasks of a run over a dirty tree do not see the user's uncommitted work, and
  their landing may overlap it. A notice says so, and Merge all does not merge
  over those files.
- A runner that depends on a request the classifier denies must find a simpler
  form or end the task blocked; container and system work belongs in a script
  task, which the plan holds and shows.
- Retries that never give up spend a turn at most every half hour on an account
  that stays empty or signed out, until the user stops the run or cancels the
  retry.
- The supervisor at Act can allow a runner's request, which widens what that
  one call may do beyond the task's mode, something only a person could do
  before. It is held to the classifier's shapes, one request at a time, never
  for the rest of the task.
- A configuration file written through a shape Ordewell does not parse
  (`python -c`, `node -e`, `curl -o`) is not attributed to a task: it is left
  in place and reported, never reverted.
- After a failed continuation, closing a run may say everything it landed is
  merged when it is not (*Known limits*).
- `heldConfigStart.enumeration.test.ts`, which enumerates the configuration
  hold's cases, is too slow to run in the local gates on macOS. GitHub CI is
  what verifies it.

## History

- 2026-12-02 — accepted and implemented.
