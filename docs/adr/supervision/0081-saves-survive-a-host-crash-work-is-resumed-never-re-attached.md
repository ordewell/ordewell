---
status: accepted
implemented: partial
amends: ["0053", "0018"]
note: "The durable saves are built; Resume run waits on #31. Recovery at host start is proposed only, pending a decision."
---

# 0081 — Saves survive a host crash; work is resumed, never re-attached

## Problem

A host that dies unasked (a crash, a kill, a reboot) leaves only what reached
the disk. Its runners die with it: each process group a host starts is stopped
as the host goes, however it goes
([ADR-0049](../isolation/0049-a-session-has-one-live-host.md) L3), so a new host
has no live runner to attach to. On load, a task saved in progress fails as
interrupted ([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)),
its worktree is kept when it holds work, and Continue resumes its saved native
session by hand ([ADR-0018](../runners/0018-structured-runner-transport.md) K1).

Three gaps made a crash cost more than the attempt it cut short (#31):

- A passed task lands its work before its verdict and handoff are saved. A
  crash in between failed the task as interrupted, the load's sweep rolled the
  half-done landing back, and Retry or Continue spent a model turn again on
  work that had passed.
- A runner's session id, noted on its task as the runner reports it, changes
  no status, so its save waited for the usage timer. A crash in that window
  left nothing for Continue.
- `writeFileAtomic` renamed atomically but synced neither the file nor its
  directory, so a power loss could lose a save the process had finished.

A script that had run to its end before the host died was failed as
interrupted as well, though its log held every exit.

## Decision

**A verdict is written to its attempt's log before anything acts on it, and a
load settles the task by it; a host that comes back resumes work through the
commands a person already has, and never re-attaches to a runner.**

- **The verdict reached.** `Attempts.decide` writes the attempt's handoff
  and then a `verdict` entry into its task log, both in one append, before
  Landing or the plan's save acts on the verdict: no crash keeps the one and
  loses the other. The entry holds the
  verdict, its output summary and what still followed it (`owes`): the
  landing of its work, the check of the checkout an ops attempt worked in, or
  nothing. Once the task settles, the handoff is written again only if
  settling changed it (what landed). A passed verdict owed a landing that
  the log could not keep is not landed: its work waits on the user as a
  landing git refused does, since a crash during that landing would leave
  nothing to settle the task by.
- **A report accepted is written as accepted.** A runner's `task_complete`
  call is told "Recorded" before its turn closes and its verdict is reached.
  As the call is accepted, the attempt writes a `reported` entry: the verdict
  that report reaches, what would follow it, and its handoff. A turn the
  runner opens or a message it reads after it voids it, as it voids the report
  (ADR-0023 D6), and so does any other tool it calls after it in the same
  turn, whose effects no verdict covers; these are written at once rather
  than batched. Ordewell's own `task_complete` is told from another server's
  tool of a like name by its server's name and the tool's together, in the
  form each runner logs the call under (`isOrdewellReportCall`), never by how
  the name ends. A load
  with no `verdict` entry settles by a `reported` one still standing. A
  delegated task's report, checked again as it is published, is not written.
- **A load settles by it.** `settleReachedVerdicts` runs before
  `failInterruptedTasks`, on each task saved in progress, reading the latest
  attempt's log, and only when that log is the attempt's the ledger names (an
  attempt that died before its log opened leaves the one before it latest). A
  script keeps no ledger: the attempt number saved with its claim
  (`scriptAttempt`) names its log, and a script saved without one settles
  nothing. A
  failed verdict fails the task with that verdict. A passed one that owed
  nothing completes it. A passed one that owed its landing waits on the user as
  a landing git refused does (`awaiting_user`, `landing-failed`), its verdict
  marked `landingCutShort` so the inbox, its report and the supervisor say
  Ordewell stopped before it landed rather than that git refused (the mark is
  dropped once the landing is tried again), its work kept
  by the load's sweep, so `retry_task` from `session` lands it with no model
  turn; one whose run record was saved merged completes. A passed ops attempt
  is failed with a reason that says the check never ran: what it did to the
  user's checkout is theirs to look at. Its verdict's reason stays in its
  output summary. A surface's restore snapshot is settled the same way, from
  the logs of the session it names, so a snapshot written after the verdict
  cannot fail the task.
- **A script settles by its exits.** A script task with no `verdict`
  entry is settled from its `script_exit` entries: the first step that failed
  fails it with that step, and every step exiting 0 passes it, then owes as
  above (a script that is not read-only runs as an ops task). One cut off
  between its steps stays interrupted.
- **A noted session is saved as a status is.** `onRunnerSessionNoted` owes
  the save a changed status owes: at once, or at the end of the second when one
  came in the last second. A burst of starts stays one write.
- **A save reaches the disk.** `writeFileAtomic` syncs the temp file
  before the rename and the directory after it. Where a directory cannot be
  opened to sync (Windows, some filesystems) the rename stands without it. On
  Windows it is not even tried, so there the save survives a crash of the
  process but a crash of the machine just after it can leave the previous copy
  in place; the new file's bytes are synced on every platform.
- **Nothing is redone by itself.** No load, now or in the phases below,
  runs a script, an ops task, a merge into the user's checkout or a push again
  on its own: each goes to the user, or the supervisor, as a wait or a failure
  with its reason.

## Resume run

A host that comes back offers one act, *Resume run*, rather than each task's
own. It goes through the commands each wait already has: an owed landing is
landed (`retry_task` from `session`), a task with a saved native session is
continued (K1), and what is left starts as Execute starts it. A script, an ops task, a
merge into the user's checkout and a push are left listed, with their reasons. It is accepted and not yet built (#31).

## Recovery at host start (proposed)

A host could do what Resume run does as it starts, for a run that was open,
with nobody asking. That would amend the supervisor's wake rules
([ADR-0029](0029-the-supervisor.md)) and the usage-limit resend
([ADR-0044](../planner/0044-the-planners-usage-limit-waits-and-resends.md)): a
restart would spend model turns no one asked for. It is proposed only, and
waits for an explicit decision; neither ADR carries a *Pending* line until then.

## Testing decisions

- The seam is the Session over a real disk: `crashPoints.test.ts` freezes
  every save and log line at a crash point (as the landing starts, while it
  merges, once a runner reports its session, after a script's last exit), loads
  the session from the files alone into a new Session, and asserts the task's
  state and that nothing spawned. `sessionReload.test.ts` is the prior art.
- `settleFromLog.test.ts` covers each settling over a hand-written plan and log.
- `fsHelpers.durable.test.ts` checks the order of syncs and the rename by
  spying on `fs`, with the directory sync expected everywhere but Windows.

## Out of scope

- A typed field naming why a task was interrupted. ADR-0053 rejected a status
  or field of its own for an interrupted task, and settling needs none: the
  verdict and the waits that exist say it.
- Syncing task-log appends. A process crash keeps every appended line; only a
  power loss can take the last ones, which then fall back to interrupted.
- A repair attempt's verdict, which decides only whether work may land
  ([ADR-0015](../isolation/0015-conflict-repair.md)): a crash mid-repair leaves
  the conflict waiting, as before.

## Considered options

- **Re-attaching to a live runner after a restart.** Rejected: a runner dies
  with its host by design (ADR-0049 L3), since one left running writes in
  worktrees a new host would prepare. Its saved session is what survives.
- **Saving the plan before landing.** Rejected: it writes the whole plan once
  more per passed task, while the log line is one append the attempt's log takes
  anyway, and the plan would still say the task was running.
- **An immediate save for every noted session.** Rejected: a wide run notes a
  session per start, and each save writes and syncs the whole plan. A status's
  pacing bounds the window to a second.
- **Settling a passed ops attempt as complete.** Rejected: the check of what it
  changed in the user's checkout is the evidence its pass rests on
  ([ADR-0020](../isolation/0020-ops-tasks-and-merge-gates.md)), and it never ran.

## Consequences

- A passed task no longer costs a model turn after a crash, and a landing is
  never earned twice.
- Every save pays for two syncs, whatever the file's size, and is paced as
  before: the syncs add no save.
- A read of a session another host is running, which already shows its tasks
  interrupted (ADR-0053), may also show one settled by a verdict that host is
  still landing.
- An owed landing whose worktree the load's sweep found empty has nothing left
  to land, and fails its landing; Mark complete is the way out.

## History

- 2026-12-02 — accepted: the durable saves built, Resume run accepted and
  not built, recovery at host start proposed (#31).
- 2026-12-02 — amended after review: a report accepted is written as accepted,
  a verdict and its handoff in one append, a restore snapshot settled from its
  session's logs, and an owed landing said as Ordewell's stop (#31).
- 2026-12-02 — amended after the second review: a tool call after a report
  voids it, a script settles only by the log of the attempt saved with its
  claim, and a verdict its log could not keep lands nothing (#31).
- 2026-12-02 — amended after review: Ordewell's report tool is told by its
  server and tool names together, not by a name's ending (#31).
