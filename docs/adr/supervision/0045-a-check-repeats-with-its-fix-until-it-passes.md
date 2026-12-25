---
status: accepted
amends: ["0029", "0034"]
---

# 0045 — A check repeats with its fix until it passes

## Problem

"Until it passes" is a common shape of work: an adversarial review and a fix,
repeated until the review finds nothing; a test suite and a fixer; a benchmark
and an optimiser. The plan could not express it (#118).

- A failed task blocks its dependents
  ([ADR-0034](0034-a-failed-task-blocks-only-its-dependents.md)), so a task
  meant to run only when a check fails never ran.
- The supervisor at Act could add rounds by re-planning
  ([ADR-0029](0029-the-supervisor.md)), but that needs Act, spends a wake-up
  turn per round, and leaves it to the model whether to go on. At Off or Watch
  nothing happened at all.
- The only bounded loop in the code was conflict repair
  ([ADR-0015](../isolation/0015-conflict-repair.md)), which repeats one task's
  landing, not a piece of the plan.

## Decision

**A task may declare a loop: `loop: { body, maxRounds }`. It is the loop's
check, its body is the top-level tasks that fix what it finds, and Ordewell
runs the rounds itself: the check, and while it fails with rounds left, the
body and then the check again.**

The check is any task whose verdict is evidence: an AI task, which reports
through `task_complete`, or a script task
([ADR-0035](0035-effects-are-consented-and-recorded.md)), whose exit status
decides. `maxRounds` is the most times the check runs in one set of rounds:
3 when left out, from 1 to 10. Round *r* is the check's *r*th run; between
round *r* and round *r* + 1 the body runs once.

1. **Round 1** is the check's first run. The body waits for it.
2. **It passes**: the loop is done. Body tasks that did not run, or did not
   pass, end skipped ("not needed: its check passed"), and the check's
   dependents go on as usual.
3. **It fails, having found something, with rounds left**: the body runs, as
   new attempts, from the integration tip, so each round builds on what the
   rounds before it landed. Each body task gets the check's latest handoff as
   its *Prior task outputs*, told which round it is from. Once every body task
   has passed and landed, the check runs again as a new attempt: the next
   round. An AI check gets its own previous handoff and the latest handoffs
   of its body tasks, whose claims it is told to verify against the tree.
   Both directions use the summary and whole findings within the same
   4,000-character ceiling per handoff
   ([ADR-0047](0047-structured-task-handoffs.md)). There is no planner turn
   in between.
4. **It reports `blocked`**, or cannot otherwise be said to have run: no round
   starts, and it fails as any task does.
5. **Out of rounds** — it failed in its last round: the check ends failed, body
   tasks that have not run end skipped ("not run: the loop ran out of rounds"),
   its dependents are blocked (ADR-0034), and the supervisor gets one attention
   event that says how many rounds it ran.
6. **A body task fails, or a person or a supervisor skips one**: the loop stops there. The
   check stays failed and its dependents blocked. Retrying the body task until
   it passes resumes the loop where it stopped.

## Key properties

- **The loop is declared on its check (L1).** `loop` names its body by task
  id. The rules (`loopErrors`, part of `checkPlanInvariants`) keep the graph
  acyclic and the body its check's alone: the check is a top-level AI or
  script task; each body task is a top-level AI or script task in one loop
  only, never the check and never a check itself, and depends on the check
  and otherwise only on what the check depends on or on other tasks of its
  body; no task outside the loop depends on a body task, and the check never
  waits for its own body. A check and its body may read each other's handoffs
  with `read` without adding dependency edges (ADR-0047). No task in a
  loop has subtasks, since a round runs each again whole. Every route holds a loop to this: `submit_plan`,
  `edit_plan` (whose body references resolve like dependencies), the user's
  direct edits and a hand-added task. A loop written as `null` is dropped.
- **Only `failed` evidence starts a round (L2).** The verdict keeps what the
  evidence said, `Verdict.reported`: the status the `task_complete` call
  carried; for a script, `failed` on a non-zero exit, a signal or its time
  limit, and `blocked` when a step could not start. A check that reports
  `blocked`, a runner that exits without reporting, and a stopped script ask
  for no fix, so none of them starts a round. Ordewell tells an
  AI check so itself on every round, round 1 included and whatever the check's
  prompt says: the last block of its first message, right before its own
  prompt, says that its status is the verdict, `failed` with each confirmed
  problem in `findings` when it confirms any, `done` only when it confirms
  none, `blocked` only when it could not check or is not converging (its
  confirmed blocker and major problems have not fallen after two rounds), and
  which round of how many it is. A continue of it repeats the rule in one line.
  The runner's generic contract says `done` once the work is complete, and a review that finds
  problems and reports `done` passes the round with nothing fixed. A repair of
  the check's merge is not told: it checks nothing.
- **Between rounds the check is no failure (L3).** A check that failed with
  rounds left is stored as `failed`, verdict and report included, and its
  being *between rounds* is derived (`betweenRounds`), as a block is: nothing
  is stored that a path could forget to clear. While its loop goes on — no
  body task failed, skipped or blocked — it blocks none of its dependents,
  which wait for it as for work under way; it does not end the run; it wakes
  no supervisor; and the loop guards do not remember it as a failure
  (`planBlocks`, `repeatingChecks`, `RunSupervision.taskSettled`). The start
  rule says it waits `repeating`, as round *r* of *N*, for the body still to
  land.
- **A body runs only for its check (L4).** A body task's dependency on its
  check is met only while the check is between rounds. Before that it waits
  `loop-check` ("runs if #X fails"), not on a dependency to finish, and a
  force start of it queues behind the check as behind any work under way, and a
  retry or a continue of a body task that failed is refused until the check has
  decided; once the loop is over it has ended skipped.
- **The check runs again once its body has landed (L5).** At each tick, a check
  between rounds whose body has all passed and landed is made pending again as
  its next round (`PlanStore.repeat`): a new attempt, its verdict and report
  cleared from the task (they stay in its attempt's log), the round counted
  in `loopRound`. The round is saved on the check, and the loop's state is
  read from statuses at every tick, so a reload or a daemon restart resumes
  mid-round: a plan load changes no check, and a new run keeps one between
  rounds failed rather than giving it the fresh chance a failed task gets, so
  its body runs first. The rounds take the one start rule: approval, holds, the
  Merge-all exclusion of ops work, usage limits and the merge gate apply to them
  as to any start, a task not approved waits for approval (see *Consent*), and a
  Stop ends a round's running attempt as it ends any. A body task the user
  reverted ([ADR-0054](../isolation/0054-a-landed-task-reverts-on-the-integration-branch-before-merge-all.md))
  keeps its hold and its mark: the round runs the rest of the body, and the
  check goes on waiting for that task until they start it.
  They run however the check was started. A check that fails a round in a run
  the scheduler is not driving, started by `run_task` or a force start, is
  carried on by that run (`LoopRounds`, which owns a loop's rounds end to end): each tick starts
  what its loop owes, the body and then the next round with the count kept,
  and nothing else. Its other dependents and the rest of the plan do not start.
  The run stays open while the loop goes on, as a scheduled run stays open on
  what it waits for, so a task of the loop that waits on the user is listed
  ([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)),
  and when the loop ends it settles as a lone start does.
  What is carried is held in memory, not on the plan: a Stop ends it, one a body
  task stopped included, which is a run to stop though nothing of it starts by
  itself (`LoopRounds.anyCarried`). So does whatever else ends its run: a
  discard, a clean-up, a Merge all that clears the run up
  ([ADR-0013](../isolation/0013-worktree-isolation.md)) or the session's lease
  lost ([ADR-0049](../isolation/0049-a-session-has-one-live-host.md)); a Merge
  all the run goes on after
  ([ADR-0020](../isolation/0020-ops-tasks-and-merge-gates.md)) does not. A reload
  does not bring it back. After any of these nothing of that loop starts by
  itself, and a body task started by hand then runs alone. Such a check is
  not stranded: its row says nothing runs it, it is listed as `failed`, and a
  start of it runs its next round (L7), once what holds any start of it has
  finished.
  A check started again from outside while a fix of its body is still at work
  or has passed and not landed (a retry, a force start) waits for that fix to
  finish and land, as it waits on its dependencies, so it checks the fix
  rather than racing it. It then runs as round 1 of a new set of rounds (L7),
  or, with nothing else left to run it, as its next round.
- **A loop ends once (L6).** A pass, a Mark complete or a skip of the check, or
  its last round failing, closes the loop: what of the body has not run or did
  not pass ends skipped with why, and a body task at work is left to finish.
  Out of rounds, the one `task_failed` the supervisor hears says "its loop ran
  out of rounds: it failed all *N*", and so does the report of a check whose
  result a planner turn asked for (ADR-0037, R2), which is owed only now: a
  round's failure is no end it reports. An edit that leaves a check between
  rounds with no rounds left (lowering `maxRounds` to the round in progress)
  closes the loop as its last round failing does: the body task that has not
  run ends skipped ("not run: the loop ran out of rounds"), and the check
  settles once more, so the supervisor hears one attention event
  (`LoopRounds.planEdited`, through `TaskOrchestrator.planEdited`, called from
  `reconcilePlan` and from `PlanEditor.commit`).
- **What stops a loop, and what starts its rounds over (L7).** A body task that
  fails, is skipped or is blocked stops the loop: the check is then the
  failure it is stored as, and its dependents are blocked until what stopped
  the loop is retried and passes. A carried loop stops the same way: its run
  settles as a lone start does, and a retry that passes resumes the loop,
  unless a Stop or a reload came first. A retry of the check — the user's, a
  `rearm`, a force start after a failure, the fresh chance Execute gives —
  starts a new set of rounds: `loopRound` goes, and the body waits for the
  check again. So does a new attempt of the delegated task it checks, which
  takes the check back whatever its status (ADR-0055 D8). The loop's own run of
  the check is no retry: the retry limit
  and the identical-retry guard (ADR-0029) count none of its rounds. A resume
  after a usage limit goes on in the round it was in.
  A start of a check between rounds depends on whether anything will run it
  (`LoopRounds.runsOn`; `checkStart` is the one answer to what the start does,
  which the seam, the supervisor's escalations and a force start all ask): a scheduler, the one a usage-limit reset
  gives back, or its carried loop. While something will, a supervisor's or
  planner's start, and anyone's `run_task`, is refused with the line that the
  loop runs it again itself, and the supervisor does not skip it: it needs no
  one. When nothing will, after a Stop or a reload with no run open, the
  refusal would strand it. Once its body has passed and landed, a `run_task`,
  a supervisor's or planner's fresh `retry_task` or a force start runs its next
  round, keeping the count, and no guard counts it as a retry; its loop then
  goes on as any check started by hand does. Before that the same starts but
  the force start are refused with what it waits for, which says that nothing
  runs it on its own. A continue, which would start its rounds over, is refused
  to the supervisor and the planner, and points at the start. The supervisor
  may skip such a check as it may any failed task. The user's Retry still
  starts a new set, and so does a force start of a check whose body is neither
  landed nor at work.
  A new round revives only the skips the loop made itself, the body that went
  unrun when the loop closed; a body task the user or a supervisor skipped
  stays skipped, and keeps stopping the loop, until they retry it. Who skipped
  is stored on the task (`skipOrigin`: `loop`, `user`, `supervisor` or
  `resolver`), set where the skip is made, and the blocked rule and the round
  both read it: never the reason's words, which a person may write to read like
  the loop's. A plan saved before the field gets `loop` on load for a skip
  whose reason is one of the loop's four texts.
- **Removing a body task takes it out of its loop; a check is not removed
  (L8).** A body task removed from the plan leaves its loop's body, as it
  leaves dependency lists, and a loop left with no body is dropped. A check
  may not be removed while it has a loop: its body would be left as tasks that
  run whatever happens. Nor may a loop's tasks be merged or split.
- **A check outside a worktree waits for its body's work at its merge gate
  (L9).** An ops or script check acts on the user's checkout, which holds the
  body's fix only once it is merged, so its merge gate (ADR-0020) counts its
  body's landed work as it counts its ancestors'. A change-task check needs
  nothing: its next round's worktree is cut from the integration branch.

## Consent

Approval is not spent by a run. The plan's approval covers its loop's rounds,
so a body task approved once runs every round without asking again, and one
the user never approved waits for approval as any task does. A script task's
consent is to its body (ADR-0035): the loop re-runs it unchanged, so it needs
no new consent; an edit to its body takes it out of the approved set as
before.

## Testing decisions

- `LoopRounds.test.ts` holds the round, close, carried, forced-start and skip
  rules to tables over plain task shapes and a fake host.
- `TaskOrchestrator.loop.test.ts` drives the rounds through
  `FakeRunnerSession` (`reportComplete`, `reportScriptExit`) on a shared-root
  run and, for landing, on `FakeWorktreeIsolation` with `holdIntegration`, as
  the blocked and script orchestrator tests do.
- `sessionLoop.test.ts` uses the supervisor test kit to count wake-ups and the
  guards' memory under Act, and reloads a saved plan state mid-round.
- `loop.validation.test.ts` holds each L1 refusal to its wording through
  `validatePlanTasks` and `applyTaskOps`, and reads the derived state off plain
  task lists.

## Out of scope

Nested loops; a loop whose body is a delegated child plan (#33); a manual task
as check or body; a user editing a loop's `loop` field by hand from a surface.

## Considered options

- **Rounds the supervisor adds by re-planning.** Rejected: it needs Act,
  spends a planner turn per round, leaves it to the model whether to go on,
  and does nothing at Off or Watch. The loop is in the plan, so the rounds run
  at every level and the supervisor hears once, at the end.
- **Dependency back-edges: the check depends on its fix, the fix on the
  check.** Rejected: every consumer of the plan — the blocked rule, the start
  rule, a first plan's listing, every surface's tree — assumes an acyclic graph, and
  `checkPlanInvariants` refuses cycles. The loop is one declaration on one
  task over an acyclic graph.
- **Unrolling each round into new rows.** Rejected: the plan grows each round
  with work nobody planned (the reason ADR-0015 rejected added resolver
  tasks), while attempts already keep each round's log and report.
- **Only declared checks (#39) as checks.** Rejected: an AI check, such as an
  adversarial review, is the main use, and its `task_complete` report is
  already evidence. #39 itself was closed: a check is a task in the plan, so
  there is no separate declared check.
- **A stored `repeating` status.** Rejected for the reason ADR-0034 rejected a
  stored `blocked`: it has to be set and cleared on every path that fails,
  retries, edits, removes or reloads a task. Between rounds is read from the
  check's status, verdict and round.
- **Leaving the verdict rule to the planner's prompt for the check.**
  Dropped: the planner prompt asks for it, but a planner may leave it out and
  a user may edit it away, and the check then reads only the generic "call it
  with `done` once complete". Ordewell states it at runtime instead; the
  planner prompt still asks for it, and saying it twice is harmless.
- **Failing a `done` whose report reads like a failure.** Rejected: guessing
  a verdict from wording makes the model the tie-breaker. The contract is made
  explicit instead, and the status stays the evidence.
- **Telling `blocked` from `failed` by the reason text.** Rejected: the text is
  the runner's, and a script has no such word. The verdict keeps the reported
  status as a field.
- **The loop approving its body each round.** Rejected: approval is the user's
  word on a task, kept until the task changes or leaves the plan; a body task
  the user never approved must not run because a loop asked.
- **Making a hand start of a check a scheduled run.** Rejected: its loop would
  go on, but so would the check's dependents and the rest of the plan, and
  starting one task by hand starts that task alone. A tick with no scheduler
  starts the carried loops' tasks and nothing else.
- **Saving a carried loop on the plan.** Rejected: a reload would start work
  with nobody asking, which loading never does (ADR-0044), and a Stop would
  have a field to clear on every path. A check between rounds is already
  saved, so a start of it picks the count up.
- **Letting a body task started by hand after a Stop carry the loop on.**
  Rejected: a Stop ends the loop, and starting one task starts that task alone.
  The check's next round is one start away, with the count kept.
- **Leaving the refusal and pointing at a rearm.** Rejected: that is what ran,
  and a rearm starts the count again, so `maxRounds` stops bounding the spend.
- **Fixing up a loop whose check is removed.** Rejected: its body would become
  tasks that run unconditionally, which is not what anyone removed.

## Consequences

- An "until it passes" goal is one check and its fix in the plan, run to its
  end at any supervisor level, with one row per task and every round's log in
  its attempts.
- A run can spend up to `maxRounds` runs of a check and one fewer of its body
  with no one asked; the round limit is the bound.
- A body task whose landing conflicts waits on the user as any conflict does
  (ADR-0015): the loop neither stops nor goes on until it lands.
- Each round's body attempt is a fresh worktree: its earlier rounds' landings
  stay on the integration branch, while the run's record of the task, which
  the handoff lists, is its latest attempt's.
- Surfaces get `loop` and `loopRound` on every task and on status updates, and
  `reported` on a verdict, and draw "round *r* of *N*" and "runs if #X fails"
  from the one row view (`taskRowView`, `row.loop`), which reads the same
  `planBlocks` the scheduler does: a check between rounds shows as fixing, not
  as failed. A surface asks before a removal only where core will allow it, and
  quotes core's refusal of a check's removal (L8) rather than offering it.
- The conversation planner's prompt teaches a loop only for an explicit
  iterate-until goal or a specific acceptance condition that needs independent
  repeated checking and fixing, and has it give the reason in the outline when
  it infers one. Routine tests, type checks and self-review stay inside the
  implementation tasks, and tests that exist, a rerunnable command or changed
  code never make a loop. It prefers a script check and has the planner choose
  `maxRounds`; the one-shot planner's prompt does not.

## History

- 2026-10-21 — accepted; core implemented (#118).
- 2026-10-21 — surfaces draw the rounds and the planner prompt teaches loops (#118); implemented.
- 2026-10-21 — a check retried or force-started while a fix of its body is at work waits for it to land, then runs as round 1 of a new set of rounds (L5); a new round revives only the loop's own skips, never the user's (L7).
- 2026-10-22 — an edit that leaves a check between rounds with no rounds left closes its loop (L6).
- 2026-10-22 — decided, not built: handoffs run in both directions of a loop ([ADR-0047](0047-structured-task-handoffs.md), #120).
- 2026-10-22 — implemented handoffs in both loop directions and scoped reads between check and body (step 3, L1; ADR-0047, #120).
- 2026-10-26 — the planner prompt and the diagnose skill add a loop only for an explicit iterate-until goal or a specific acceptance gate, not for routine validation.
- 2026-10-30 — #39 closed: a check is a task in the plan, so no declared check is planned.
- 2026-10-31 — a load no longer starts a failed check's rounds over; Execute and a retry do (L5, L7; [ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)).
- 2026-10-31 — a loop's rounds run however its check was started, in a run carrying on the loop alone until it ends or a Stop (L5); a start of a check nothing will run keeps the count, and the refusal stands only while something will (L7).
- 2026-10-31 — a check nothing will run is drawn and listed as the failure it is, with its next round offered, and what a carried loop waits on is listed (L5; [ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)).
- 2026-10-31 — a check nothing will run offers its next round only once its dependencies have finished too (L5; [ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)).
- 2026-10-31 — a round leaves a body task the user reverted on hold (L5; [ADR-0054](../isolation/0054-a-landed-task-reverts-on-the-integration-branch-before-merge-all.md)).
- 2026-10-31 — a Stop ends a carried loop a body task stopped, which it found nothing to stop in before, so the retry that passes runs that task alone (L5, L7).
- 2026-10-31 — L4: a continue of a failed body task waits on its undecided check as a retry does.
- 2026-10-31 — what ends a run ends the loop it carried, as a Stop does: a discard, a clean-up, a Merge all that clears the run up, the lease lost (L5).
- 2026-11-01 — a script check marked `readOnly` runs in a worktree of its own, so L9 does not hold it at a gate (ADR-0055 D8).
- 2026-11-01 — a new attempt of a delegated task takes its check back, and its rounds start over (L7; ADR-0055 D8).
- 2026-11-01 — the task tool is `read` ([ADR-0057](0057-information-moves-by-reference.md) R11).
- 2026-11-07 — Ordewell tells an AI check on every round that its status is the verdict, not only through the planner's prompt for it (L2).
- 2026-11-13 — who skipped a task is a stored `skipOrigin`, not read off the skip's text; the blocked rule and a new round agree on which skips stop a loop (L7).
- 2026-11-13 — a loop's rounds, its close, the carried loops and what a start of its check does are decided in one module, `LoopRounds` (L5–L7).
- 2026-11-28 — a check that is not converging may report `blocked`, as the planner prompt already told it to, which ends the loop with no further fix (L2).
