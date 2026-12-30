---
status: accepted
---

# 0053 — What waits on a person is derived, listed once and answered in one call

## Problem

A run that needs a person says so in many separate places: a runner approval
in a task's log, a checkpoint card, a task waiting for input, a merge gate on a
task's row, a Merge all offered at the run's end, a user task, a landing
conflict, a failed task, a loop out of rounds, a dirty checkout. Each has its
own card or command, and each surface shows some of them. Someone who walked
away has no single list of what is waiting on them, and nothing to answer it
through.

Issue #30 first proposed an `Escalation` record persisted with the plan, created by mandate rules and by
supervisors that are unsure, with a deadline or default answer.

## Decision

**What will not move without a person is derived from what the run already
holds, listed once, and answered through one call that dispatches to the
existing command for that wait.**

- **An escalation is derived, never stored.** `escalations`
  (`packages/core/src/services/escalations.ts`) is a pure function, as
  `planBlocks` and `startWaits` are, over the plan, the start rule's waits, the
  pending approvals and what the run is doing. Nothing sets one and nothing
  clears one: whatever ends a wait ends its escalation. The one thing saved
  for its sake is a count on the task, `Task.waitsEnded`, a fact about the task
  and no form of the escalation: see [What an id names](#what-an-id-names).
- **The list holds only what will not move without a person.** What resolves
  itself is left out, and a task whose cause is listed is left out in favour of
  that cause, listed once. The tables below are the exact kinds.
- **An escalation says what is waiting and what may be answered.** A stable id
  that names the wait and not just its attempt, so that a later wait is another
  escalation and a stale answer can be told from a live one; its kind; the task
  it belongs to, which is the link to the evidence; a reason
  in plain words; and the options a user may choose, which are what that wait's
  own card or command offers, as the seam would take them now. An option carries
  the question its card asks first, where there is one. The list gives no
  deadline and no default answer. With the supervisor at Act two of its waits
  have one of their own, and only to say no: a runner's request is denied and a
  checkpoint rejected after ten minutes
  ([ADR-0029](0029-the-supervisor.md)).
- **One answering call.** `answerEscalation(id, option, note?, confirmed?)` on
  the command seam (`ExecutionCommands`) derives the list afresh, refuses an id
  that is no longer live in plain words, and dispatches to the existing command
  for the option, as the user, so every check that command has still applies.
  It adds no authority. It takes no actor: it is a user action, no planner tool
  reaches it, and the planner's envelope
  ([ADR-0008](../planner-envelope/0008-planner-exploration-envelope.md)) is
  unchanged. The supervisor keeps its own tools.
- **Nothing else changes.** Existing cards and commands, and what blocks what,
  stay as they are. A waiting task waits and the rest of the plan goes on.

## What is listed

Kinds on a task come first in the plan's order, each runner approval ahead of
its task's own wait; `blocked-run` comes ahead of them, then `merge-all` and
`planner` after.
Mark complete is offered on an AI or script task only while nothing could move
it on, since the seam refuses it otherwise
([ADR-0029](0029-the-supervisor.md)); a user task's is always offered.
`by-hand` offers Mark complete alone, though the task's own row also offers
Skip: the wait is for the user to do the task, which only Mark complete
answers. Giving it up is the row's Skip, which asks first when tasks wait on
the task ([ADR-0029](0029-the-supervisor.md)).

| Kind | What it reads | Options | Dispatches to |
|---|---|---|---|
| `approval` | A pending runner approval of a task in the plan | Allow, Allow for this task where the runner proposed it, Deny | `answer_approval` |
| `checkpoint` | `awaiting_user`, `checkpoint`, runner there; a delegated task's is its subplanner's question, its reason naming the child that asks (ADR-0056 M8), listed at Act only once the planner has read it and left it, or half its ten minutes are over | Approve, Reply, Reject, Skip; Approve may carry a raise (ADR-0056 M5) | `answer_checkpoint`, `skip_task` |
| `checkpoint` | One a task of a child plan waits at, at any depth, that its subplanner leaves to a person: see [A wait below the root](#a-wait-below-the-root) | Approve, Reply, Reject with a reason | That plan's own `answer_checkpoint`, as a person's |
| `checkpoint` | The same as the first, no runner left to hear it | Retry, Skip, Mark complete | `retry_task`, `skip_task`, `mark_complete` |
| `checkpoint` | `awaiting_user`, `question-lost`: a restart took a delegated task's parked question (ADR-0055 D17), which its reason quotes | Retry, Continue, Skip, Mark complete | `retry_task`, `skip_task`, `mark_complete` |
| `input` | `awaiting_user`, `input` or no saved reason, runner there | Reply, Skip, Mark complete | `message_task`, `skip_task`, `mark_complete` |
| `input` | The same, no runner left to read a reply | Retry, Skip, Mark complete | as above |
| `conflict` | `awaiting_user`, `conflict`, no resolver out to it | Add a resolver task, Retry, Skip, Mark complete | `Session.resolveConflictAsTask`, then as above |
| `conflict` | The same, with a resolver nothing will start | Start its resolver task, Retry, Skip, Mark complete | `run_task` on the resolver, then as above |
| `files-changed` | `awaiting_user`, `files-changed` | Retry, Skip, Mark complete; where Ordewell reverted the change at Act (ADR-0020), Move the change into a change task first | as above; a plan edit and a retry |
| `input` | `awaiting_user`, `turn-failed`, no `resumeAt` | Resume now, or Retry with no session to resume; Skip, Mark complete | `retry_task`, as above |
| `usage-limit` | `awaiting_user`, `usage-limit`, no `resumeAt` | Resume now, or Retry with no session to resume; Skip, Mark complete | `retry_task`, as above |
| `failed` | `failed`, no loop going on | Retry, Continue, Skip, Mark complete | as above |
| `failed` | A loop's check between rounds nothing will run ([ADR-0045](0045-a-check-repeats-with-its-fix-until-it-passes.md) L5), its body landed | Start its next round, Retry, Continue, Skip, Mark complete; while a dependency holds any start of it, that wait is named and none of Start, Retry and Continue is offered, with its body landed or not | `run_task`, then as above |
| `out-of-rounds` | A loop's check, `outOfRounds` | Retry, Continue, Skip, Mark complete | as above; a retry starts its rounds over ([ADR-0045](0045-a-check-repeats-with-its-fix-until-it-passes.md)) |
| `merge-gate` | Not started, held by nothing but its gate | Merge all; Force start, or Mark complete for a user task | `merge_all`, `force_start`, `mark_complete` |
| `on-hold` | Not started, held by nothing but its hold | Retry, Force start; Force start alone for a reverted task behind a dependency, whose retry the seam refuses until that has finished; Mark complete alone for a user task, which no runner starts | `retry_task`, `force_start`, `mark_complete` |
| `unapproved` | Not started, nothing else holds it, added since the plan was approved ([ADR-0035](0035-effects-are-consented-and-recorded.md)), or waited on by a loop carried on; with Ordewell merging at gates by itself, its merge gate too, which merges once it is started | Start | `run_task` |
| `no-prompt` | Not started, nothing to run | Skip | `skip_task` |
| `by-hand` | A user task nothing else holds | Mark complete | `mark_complete` |
| `merge-all` | Landed work, nothing moving and no gate listed | Merge all | `merge_all` |
| `blocked-run` | A run a dirty checkout turned away, below Act (ADR-0013) | Start from my last commit (where ADR-0013 offers it), Run without isolation | `Session.continueFromLastCommit`, `continueWithoutIsolation` |
| `planner` | Below Act, the planner's latest reply answers wake-ups alone ([ADR-0029](0029-the-supervisor.md)), none of them the end-of-run wake-up alone (its reply is the wrap-up and asks nothing), the run did not end with everything passed and nothing left to decide (below), and nothing is left to follow it: no run advancing, no planner turn, queued input, owed wake-up or resend, and no act of the user's on the run since (an `execution` entry of theirs: merge, run, retry, skip); a run left open by a failure still lists it, beside the failed task; never a subplanner's | None: the user answers by writing to the planner or by acting on the run, which ends it | the conversation |

A task whose attempt ended, listed as `failed`, `out-of-rounds`, `conflict`,
`files-changed`, or a `checkpoint` or `input` with no runner left, offers no Retry
and no Continue while a dependency, a merge gate or its loop's undecided check
holds any start of it: the seam would refuse both, so its reason names that wait
instead. A `usage-limit` pause with a session keeps Resume now: a resume goes on
with the attempt the limit cut short, which no such wait holds.

`merge-gate`, `on-hold`, `unapproved`, `no-prompt` and `by-hand` are listed only
in an open run: one scheduling, held, or ended on a failure a retry continues.
Outside one nothing was going to start them, so nothing is late. A loop carried
on with no scheduler
([ADR-0045](0045-a-check-repeats-with-its-fix-until-it-passes.md) L5) is an open
run for its own tasks alone: the rest of the plan does not start, so nothing
there is late. In a plan nobody approved, its task is `unapproved` all the same,
since the loop's next step waits on it. A reverted task
([ADR-0054](../isolation/0054-a-landed-task-reverts-on-the-integration-branch-before-merge-all.md))
is the exception: it is `on-hold` in any run, because the user took it back,
usually after the last task landed, and whether it runs again is theirs to say.
It is listed behind a dependency, a blocked one or its loop's check too: a chain
revert leaves each task behind the one before it, and none of that lifts a hold
only the user can.

The three options that dispatch past the seam's commands are the ones that have
no command: adding a resolver task is a plan edit, and a blocked run's two answers
replay a parked start. Each keeps the operation behind its button, with that
operation's own refusals, and leaves the timeline as it does today.

## What a surface shows

A guide (`escalationGuide`) puts each wait in plain words: why it stopped, which
option is advised, what each option does, and whether the run goes on by itself.
At rest a surface shows the first in one line, the options by name, and the
advised one as the filled button (a word beside it in a terminal), none where no
option is better than another: a plain retry of a failure is not advice. The rest,
error output included, is behind one Details line. What a runner asks to do and
what a task asks at a checkpoint are always shown whole (`waitWords`).

A checkpoint is answered with a yes, a no, or the person's own words: a name, a
choice, a question back. Words are a **reply**, neither a yes nor a no, so what a
person types is never taken for leave to do something they did not agree to: the
runner reads them as the whole answer, which approves nothing they do not say. The
card has one line to type in, and with words in it the button sends them instead of
the yes; with none, Approve is one click. A subplanner's question is answered the same
way; only words written beside a raise go with the approval that gives it. The task's own box in its log shows the question and answers
it the same way, as `enter` does in the terminal; behind a tool request it does not,
since the question is not what it shows. Where the question changed over words already
in that box, the first send only says so, and sends nothing. Every surface sends one command,
`answer_checkpoint` with `reply`, and the question the person read, so an answer that
comes second, or to a question that has gone, is refused and its words are given back.
It travels as a rejection marked `reply`: a daemon from before it reads a no with those
words, never a yes. Only a person replies; the supervisor's answers stay a yes, or a no
with its reason.

A runner that waits for a reply asks in its last message: every adapter refuses a
runner's structured question, so there is no other source. `Escalation.question`
holds it (`escalationQuestion.ts`): `ask`, the last question and those asked just
before it in at most four lines, and `whole`, the message up to a bound, where `ask` is not all of it. A
person's own task has its first step still to do there. A surface shows `ask` in
place of the sentence, and `whole` under Details. It is another's text: cleaned of
control characters and direction overrides, then redacted with every invisible
character out of the way, then cut, and drawn as text, so no markup, link or image in it loads. `reason` and the guide
stay as they were, for a surface that does not know the field, and a list
without it reads as before. A turn that failed has none, since the failure is
what its wait is about. No notification reads it, `ORDEWELL_ESCALATION_REASON`
included: a locked screen may show one
([ADR-0088](../surfaces/0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md)).

## What is left out

Every `StartWait` is decided in one table, `ONLY_A_PERSON`, so a new one fails
to compile until someone decides it. `start-hold` alone is not in it: the list
does not read a planner turn's hold, because the hold changes nothing about whose
wait a task is, and no status update marks where it starts or ends. Nothing leaves
the list for the length of a turn, and an answer given during one is taken as it
would be after, Retry and Force start included.

| Left out | Why |
|---|---|
| A usage-limit pause with `resumeAt` | It resumes by itself at the reset, or at Act at its next try (ADR-0018). |
| A failed turn waiting with `resumeAt` | It retries by itself at Act. |
| A conflict repair that will start by itself | It waits for a slot, a planner's turn or a usage limit ([ADR-0015](../isolation/0015-conflict-repair.md)). A Stop or a reload leaves its conflict waiting, which is listed. |
| A conflict with a resolver out to it | The resolver moves it on, or is listed in its place. |
| A loop's check between rounds whose loop goes on | Something will run it again: a scheduler, the one a usage-limit reset gives back, or its carried loop ([ADR-0045](0045-a-check-repeats-with-its-fix-until-it-passes.md) L3, L5). After a Stop or a reload nothing will, so it is listed as `failed`, and its row says so. |
| A loop's check stopped by a body task that failed or is blocked | Retrying that task lets the loop go on, so the task is listed and the check would be the same wait twice. A check stopped by a skipped body task alone is listed as `failed`: nothing else speaks for it. |
| A blocked task | Its cause is listed, once ([ADR-0034](0034-a-failed-task-blocks-only-its-dependents.md)). |
| A task being redone | The planner linked a task to redo it, which is still to pass: see [A task being redone](#a-task-being-redone). |
| `dependencies`, `queued` | Work still at work, which ends by itself, or a cause listed in its place. |
| `loop-check` | A body task runs only if its check fails. |
| `usage-limit`, `merging`, `completing`, `resolver` | Each clears by itself, or its cause is listed. |
| `started`, `repeating` | A task under way, or a check between rounds, listed above by whether anything will run it. |
| A task with any of these besides a wait of its own | Its turn comes once they clear: it waits on a person only then. |
| A merge gate while Ordewell merges at gates by itself | It is merged with nobody asked, whether or not the scheduler drives the run, unless a merge stopped, which lists it again, or an ops task running in the checkout holds the merge, which lists it until that task ends ([ADR-0020](../isolation/0020-ops-tasks-and-merge-gates.md)). The gate of a task waiting for approval is no such gate: it is listed as `unapproved`. |
| Landed work while anything could still land more | Merge all is offered at a gate or once nothing moves. |
| Landed work the run's close merges by itself | The run says it has ended just before it closes, and nobody has to answer that merge. A Stop, or a merge that stopped, leaves the work to the user, and it is listed. |
| A planner reply once the run ended with everything passed | Every task completed or was skipped, nothing is scheduled, no stopped merge is waited on, no task handed over a blocker, no delegated task left an item open, and research was not the last work to finish: the reply closes the run, and landed work still to merge has its own entry. Read from the plan, never from the reply's words, which may be in any language. In doubt the reply is listed. |
| A planner approval | It times out by itself into a denial, and belongs to the conversation the user is told of it in, not to a task. |
| A planner paused on its context or its usage limit | A wait of the conversation, shown there, with no task and no command at the seam. |
| The plan's review | Nothing records that one is waiting: `review_needed` is an event, and a plan nobody executed is no run waiting. |

A supervisor at Act takes nothing off the list but a child plan's question it
has still to read. Whether it will act is a model's choice, and the user may
still answer first; the seam refuses whichever answer comes second.

A failed task, or a loop out of rounds, says when it is with the planner
(`withPlanner`): at Act, while the wake-up turn that was told of it by name is
under way. It stays listed under the same id with the same options, but asks for
nothing: a surface says the planner is on it, keeps the answers under its
Details, and leaves it out of its count. A person is told of a wait once, as
ever: one not told of before that turn is told of when the turn leaves it.
It is read off the turn, whose start and end each send the list, so it is the
person's again the moment that turn ends without dealing with it, fails or is
stopped, or the level is lowered. Everything not certain is the person's: a
failure no turn has taken yet, which may wait for a wake that the rate guard,
a usage limit or a signed-out planner holds; one that failed again under the
turn, which was not told of that; and one told together with the run's
end, since that input names no task.

## A wait below the root

A subplanner answers what its own tasks ask, so a question in a child plan is
not the user's to do while that subplanner has it: until a turn has read it,
through that turn, and through the one reminder it gets of a question it left
([ADR-0057](0057-information-moves-by-reference.md) R4). After that the question
is a person's, and stays theirs through the subplanner's later turns; so is one
no turn will read before its ten minutes at Act are over
([ADR-0056](0056-a-mandate-narrows-down-the-tree.md) M8): the subplanner is
paused on its context, wakes for nothing, or waits out a usage limit that ends
later. A pause of its wake-up guard makes no question a person's: a new one
opens a turn in it, the ten minutes run from its end, and it ends by itself. Nor
does a pause keep one from a person: one read and left is theirs, before the
pause or in it, unless its reminder is still to come, at the latest as the pause
ends. Other news of its task is no reminder. Half-way through those ten minutes it is a
person's too, whatever keeps the planner from it: a full tree, a long turn, a
planner that is signed out. That holds in a pause as well, but for what the pause
itself holds back, which has its whole time from the pause's end. No question ends with nobody having seen it. The
root's list then holds it, once. It is read off the question, never off how
busy its planner is, nor off when it read it. A row whose question a planner has says "Its planner
answers", and in a pause until when, in every surface's plan list.

- One rule at every level: a delegated task's question at the root, with the
  supervisor at Act, is left out for as long. Its card and the child plan still
  take an answer from the user, who may come first.
- One its subplanner took to the plan above in its own words waits there, and
  the one it came from is left out.
- It carries `plan`: the child's session, its place in the tree and the titles
  that lead to it. Its `task` is that plan's, and no command of the root's takes
  its id. It is answered by its escalation id like any other, on the plan that
  holds it and under what that plan's subplanner may do (ADR-0055 D20), so it
  carries no raise. The answer is taken while the task still waits at that very
  question, on the list or not, so a person who read it may still come first.
- It goes out with the root's status updates, so the notify command hears of
  it once and a session's count of what needs the user includes it.

## A task being redone

When the planner adds or re-arms a task to redo a failed one, it says so in
the same edit: `replaces` names the tasks it redoes, by id, `#order` or
handle, on a task an `add`, `merge` or `split` makes, in a `rearm`'s changes,
and on a task of a whole plan. Ordewell never guesses the link.

- **What may be named.** A task that failed, waits on the user, or has not
  started and cannot: blocked by a failure ([ADR-0034](0034-a-failed-task-blocks-only-its-dependents.md))
  or held after a revert ([ADR-0054](../isolation/0054-a-landed-task-reverts-on-the-integration-branch-before-merge-all.md)).
  The change is refused, saying why, for a task that is running, not started
  and free to start, passed or skipped, for the task itself, and for a link
  that would make a cycle. An `update` cannot set it: only a task that runs
  afresh redoes another.
- **While the replacement is running, or ready to start right now** (not
  started, with no start wait at all by the scheduler's own reading) the task
  it redoes is left out of the list, a live runner's request apart. In every
  other state of a replacement still to pass (waiting on anything, waiting on
  the user, between a loop's rounds, on hold) the task stays listed as it is,
  and its row says "Being redone by #X" either way. One rule, not a graph
  analysis: nothing has to prove that a replacement can start for the link to
  be safe, because a task that cannot start never hides what it redoes.
- **When the replacement passes**, each task it redoes ends skipped, origin
  `replaced`, reason "Replaced by #X": a skip in every other way, so none of
  its work lands and its dependents go ahead without it, told why.
- **When the replacement fails or is skipped**, the link is dropped and each
  task it would have redone is listed again, unchanged. A retry or re-arm of
  a replaced task takes it out of every link.
- **It is saved with the plan** (`Task.replaces`), so it holds through a
  restart; a plan without it reads as before, and a client that does not read
  it shows the plan as before. Every other failure is listed as before: a
  failed task nothing redoes stays in the list, with or without dependents.

## What an id names

An attempt can wait many times: every turn that ends without `task_complete`
waits for input, and a runner can reach several checkpoints. So the attempt is
not enough to name a wait, and each kind says what tells it from the next. A
task's id is `kind:task:attempt`, then whatever of these it has.

| Kind | Told from the next wait by |
|---|---|
| `approval` | The request's own id, unique to it. |
| `merge-gate` | A digest of the attempts it waits to have merged, as a `merge-all`'s id: a Force start confirmed past one task's work says nothing of another's. |
| Any other kind on a task | `Task.waitsEnded`, when it is not 0. |
| `merge-all` | The run, and a digest of the attempts it would merge, in place of a task and attempt. |
| `blocked-run` | Which of the session's starts a dirty checkout turned away, in place of a task and attempt: a replay can be turned away again in the same run. In memory, as the parked start is. |
| `planner` | The reply's timestamp, in place of a task and attempt: the next wake-up's reply is another wait. |

`Task.waitsEnded` counts the waits ended since the task's latest attempt
started: `PlanStore` adds one as a task moves off any status but `in_progress`,
and as its approval is withdrawn, since it then waits on something the user has
not seen. A new attempt starts it over, the number having moved on. The first
wait of an attempt adds nothing to its id. A hidden wait that comes back, a
usage-limit pause whose resume was cancelled, was never left, and keeps its id.

Saved with the plan, the count holds an id across a reload, so a surface that
held one can still answer it and a stale one is still refused. A `no-prompt`
task keeps its id through an edit that fills its prompt and one that empties it
again: no run moved, and the wait's only answer means the same in both.

## What a reload keeps

**A load changes no outcome, so what waits on a person is still listed when they
come back to a host that restarted.** The list survives a reload as the waits it
reads do.

- **A failed task stays failed.** `PlanStore.load` leaves it as it was saved, with
  its verdict and report. Its dependents stay blocked by the derived rule
  ([ADR-0034](0034-a-failed-task-blocks-only-its-dependents.md)), and it is
  listed with its usual options. A loop's check keeps its round, so one out of
  rounds is listed as `out-of-rounds`, and one between rounds is read as it was
  before the load
  ([ADR-0045](0045-a-check-repeats-with-its-fix-until-it-passes.md) L5), and
  listed, since no run comes back to run it.
- **The fresh chance is given where the user asks for it.** A retry starts that
  one task: a load brings no run back, so what its pass unblocks waits for
  Execute. Execute readies every failed task (`PlanStore.resetForRun`), a loop's
  failed check with its rounds started over (L7), and leaves one between rounds
  for its body to run first. With tasks started by hand at work it does the same
  as it takes them into the plan's run (`PlanStore.readyFailed`), and so with a
  usage limit holding them, which takes no resume back: that run goes on at the
  reset ([ADR-0018](../runners/0018-structured-runner-transport.md) U1). A
  scheduled run keeps its failures, with work live or not, one waiting on a person,
  parked by a dirty checkout or held by a usage limit included: a retry continues
  them ([ADR-0034](0034-a-failed-task-blocks-only-its-dependents.md)), and Execute
  only approves what waits in it, and replays a parked start, which reads the
  checkout again. A planner's `run_plan` does not ask: it joins a run that ended
  on a failure, which a retry continues, and a run it begins leaves what failed
  as it is. Autorun does not ask either: a join leaves a failure as it is, and a
  run it begins leaves what failed in the reply it follows
  ([ADR-0030](0030-global-run-settings.md)). A supervisor's `run_plan` is the retry
  its guards count ([ADR-0029](0029-the-supervisor.md)). An edit outside a run does not ask,
  and leaves a failure and a wait as they are (`resetForRun({ edited: true })`).
  The one exception is a task an edit made manual, by the planner or by hand, in a
  run or not, failed or waiting on the user: it has nothing to retry, so it is the
  manual task it now is (`releaseMadeManual`, as the edit lands), and a pause it
  was under holds nothing. A runner still at a question keeps its wait while it
  lives, to be answered; its end releases what it left, and so does a load, where
  both saved forms are read. A usage limit that ends that runner holds nothing:
  no resume is promised, and the rest of the run goes on.
- **A task running when the host died is failed, unless its attempt reached a
  verdict.** Nothing runs when a plan comes off disk. A session's load first
  settles a task saved in progress whose latest attempt's log holds the verdict
  it reached, or a script's exits, by that verdict: a pass that owed its landing
  waits as a landing git refused does
  ([ADR-0081](0081-saves-survive-a-host-crash-work-is-resumed-never-re-attached.md)).
  Then `failInterruptedTasks` fails the rest, where both saved forms are read,
  `loadSession` and `loadState`. Its reason says it was interrupted when
  Ordewell stopped, it is listed as `failed`, and a retry or Execute starts it
  again. Its verdict reports nothing, as a runner's that exited without
  reporting, so it starts no round (L2). Its attempts and logs stay.
- **The other saved waits.** A checkpoint or a task waiting for input is saved,
  and is listed with no runner behind it. A delegated task's checkpoint says its
  question is lost, and quotes it (ADR-0055 D17). A usage-limit pause loses its saved
  resume on load
  ([ADR-0044](../planner/0044-the-planners-usage-limit-waits-and-resends.md)), so
  it is listed. A loop's rounds and the merge the run owes are saved. A reverted
  task's hold is saved on the task, so it is listed after a load. A task saved
  waiting for a conflict repair loads waiting on its conflict
  (`settleOwedRepairs`): nothing starts that repair now, and Execute still does.
- **What stays in memory, which #31 decides.** Other holds, runner approvals and
  a blocked run's parked start go with the process. Tasks not started are listed
  only in an open run, which a load does not bring back. Resuming an interrupted
  task, rather than starting it again, is #31 as well (ADR-0081's Resume run).
- **The notify command is told nothing of it.** What waits at a load counts as
  already told, a failed or interrupted task included, so a restart sends no
  storm: see [Telling a person](#telling-a-person).

## Reaching a surface

The list travels as run state does: whole on every `status_update`, so a client
learns of a change as it learns of a task's, and in `RunView.escalations`, so
`run_snapshot` and the session routes carry it to a client that joins late. The
daemon adds `GET /api/plans/:id/escalations`, and
`POST /api/plans/:id/escalations/answer` beside `execute-command`
([ADR-0006](../surfaces/0006-tui-pure-core-thin-driver.md) S3), answering in the
same shapes.

**VS Code draws it as a control on the usage line.** The line is the one strip
already between the conversation and the composer, so the list costs the panel
no height. The control sits at its right end and reads `3 waiting` with a
chevron, is drawn only while something waits (or a refusal is still to be read),
and is the one part of the line that does not shrink: the usage measures
ellipsise first. The list is a dropdown upward from it, over the conversation,
with a capped height and its own scroll, and it does not move the plan dock, the
composer or the Settings bar. It starts closed, remembers open or closed across
reloads in the webview's own state, and closes on Esc, after an open question's
own Esc. It is closed with `hidden`, never unmounted, so an answer being written
is kept. `/inbox` in the VS Code chat turns the view off and on, remembered the
same way and on by default (`INBOX_VIEW_DEFAULT`,
`packages/vscode/src/views/chat/inboxView.ts`); turning it off says once in the
chat how to bring it back. Off, nothing of the view is drawn, and core's list,
the notify command, the task rows, the approval cards and the terminal's
`/inbox` are untouched. The chat keeps the composer, the usage line and the
Settings bar's toggle inside the panel at any height: the plan dock and the
Settings panel are what give way, and below a short panel's floor so does the
conversation.

**`ordewell run` says each wait, and `--unattended` stops following one.** The
follower prints a line for each checkpoint, input, approval, task on hold,
landing conflict, landing git refused, ops task that changed tracked files,
usage limit with no reset time and manual task as the list names it: the task,
why, the command that answers or releases it, and who can. By default it keeps following for as long as the wait
lasts. `ordewell run --unattended`, which a script opts into, returns with exit
status 3 once such a wait stands that nobody unattended answers: at Act once a
supervisor turn begun after the wait was listed has ended and left it standing,
below Act at once. The CLI classes every escalation kind in one table, so a
kind added to the list does not compile until it is decided: a task's wait is
counted at once, a task's end (failed, out of rounds) ends the run by itself,
and the run's own (a blocked start, Merge all, the planner) is not counted.
What alone keeps a task from starting (a manual task, a merge
gate, a task waiting to be started, one with nothing to run) is listed while
other work still runs, so it counts only once the status update says the run
waits on the user (`activity.waitsOnUser`: nothing at work or on its way, no
planner turn or Merge all holding a start, nothing able to start). No
supervisor is woken to one, so at Act it waits only for a turn in flight, one
owed to a person's wait beside it, and the merge window of a wake the idle run
owes. A wait has to stand for two seconds first, since the update that drops an
answered one may trail the answer. It is the follower that stops, not the wait:
nothing is answered, stopped or skipped, the run stays in the daemon as it was,
and a person answers it there as before. So it is neither a deadline nor a
default answer. A usage limit that resets by itself is no such wait; a script
that would rather stop than wait it out says so with `--stop-on-limit`
([ADR-0018](../runners/0018-structured-runner-transport.md) U1), whose status, 4,
is its own.

**`ordewell plan` ends on a planner's question with status 3 too.** With no input
left to answer from, it prints the question, keeps the session and returns the
status a run that waits on a person has, since a failure's would have a script
throw the plan away. `ordewell plan --reply` sends the answer to the saved
session's planner and ends the same three ways: a plan, another question, a
failure. A turn that a usage limit ended asked nothing and stays a failure, and so
does a reply the planner's limit or its context pause holds back, which is saved and
said to be. A session answered later may have other turns, and other people at it:
the command answers the approvals its own turn asks for and no others.

## Telling a person

**The user may name one command, and Ordewell runs it once for each new
escalation,** and once for each of two things Act does that nothing lists: a
supervisor its wake-up guard paused (`supervisor-paused`) and a task whose
failed turn began retrying by itself (`turn-retrying`). It covers a desktop
notification, a chat message or a webhook,
whichever they want, and core sends nothing out by itself. A surface answers the
list; this reaches someone who is not looking at one.

- **One optional setting, an argument vector.** `ORDEWELL_NOTIFY_COMMAND`, a
  JSON array with the program first, or VS Code's `ordewell.notifyCommand`,
  which wins. With neither, nothing runs. It is read as each new escalation
  appears. A plain string is refused with a warning, not split: splitting one
  is a shell's job, and there is none.
- **Nothing Ordewell reads for a workspace sets it.** A repository that could
  set it through Ordewell could run a command on the user's machine (#92). The
  variable is in `SETTINGS_ENV_REFUSED`, as the effect allowlist is
  ([ADR-0035](0035-effects-are-consented-and-recorded.md)), so a workspace's
  `.ordewell/env`, what direnv exports for its runners and a settings update are
  all refused it, and VS Code's setting is application-scoped and read from the
  user's value alone.
- **The environment Ordewell started in is the exception, and is read as the
  user's.** `ORDEWELL_NOTIFY_COMMAND` comes from `process.env`, as
  `ORDEWELL_EFFECT_ALLOW` does, so an `.envrc` that direnv has exported into the
  shell Ordewell is started from can set it, and that value cannot be told from
  the user's own. It adds no authority: `direnv allow` is already consent to run
  that file's code as the user, every time they enter the directory.
- **No shell, and the escalation in the environment only.** Part of an
  escalation's text comes from runners, so it is untrusted. The command runs as
  written, and the escalation reaches it in `ORDEWELL_ESCALATION_ID`, `_KIND`,
  `_TASK` (the task's ref and title, empty for a wait of the run itself) and
  `_REASON`, each always set, with control and format characters replaced and
  its length capped. Nothing is interpolated into the command. It runs in the
  user's home with the host's environment, never the workspace's. A shell the
  user writes into the command is theirs to quote.
- **Once per id, remembered in memory.** `EscalationNotifier`
  (`packages/core/src/services/escalationNotifier.ts`) keeps the ids it has
  seen, for the plan the Session holds and no longer. When a plan is adopted,
  what already waits counts as told, so a restart sends nothing it may have sent
  before; what appears after that is new. While a plan is on its way out nothing
  is told: a run stopped by leaving its session can raise a wait nobody is there
  for. An id seen while no command was set counts as told too.
- **It can never affect a run.** It is started and left, with a short time limit
  that stops it and what it started. Two run at a time and up to 32 wait in
  order, so a stop that lists many tasks starts no storm of processes. Past
  that an id is dropped, logged once per Session: it counts as told, and the
  list still holds it. A failure is logged once per Session and otherwise
  ignored, and it is not retried. It leads a process group of its own but is
  kept out of the runner groups a session lease records
  ([ADR-0049](../isolation/0049-a-session-has-one-live-host.md)), which would hold
  the session against another host while a hung command lived. It does not keep
  a host from exiting, and it does not outlive one: the limit's timer goes with
  the host, so the host's teardown (`onHostTeardown`) stops a command still
  running on an exit or a signal, as it stops the runner groups.
- **It runs where the run runs.** The notifier reads the list as each status
  update goes out, so after what the update says is saved, and it needs no
  surface attached. Its seam is `SessionDeps.runNotifyCommand`, wired in
  `createSession`.

## Testing decisions

Three seams, each through the public interface. `escalations` with the real
start rule over a table of states against the expected ids, kinds and option
ids, every case left out among them (`escalations.test.ts`).
`answerEscalation` with a host, one row per option against the command it
reaches, as the user (`escalations.answer.test.ts`). A real Session driving a
fake runner to each wait and answering it, which also folds the stream through
`reduceRun` and holds it to what the Session derives
(`sessionEscalations.test.ts`), and each way a wait can come back under the
same task (`sessionEscalations.reuse.adversarial.test.ts`), and holds a client to
a fresh read through a planner turn with no run to send an update
(`sessionEscalations.plannerTurn.test.ts`). What a reload keeps
is held to a real run's plan through a real save and load into a new Session:
failed tasks, a loop's checks and interrupted tasks, answered and executed
afterwards (`sessionReload.test.ts`).

The notify command is tested at the notifier, with real processes for what only
a process can show: the text staying out of the command line, the limit stopping
a hung command, a host ending with one still running
(`escalationNotifier.test.ts`). A real Session drives it with a
fake command through what a run leaves waiting, a reload, a plan left, and a
command that fails, throws or never answers
(`sessionEscalationNotify.test.ts`). A workspace's value is refused where each
reader takes it (`workspaceEnv.test.ts`, `VsCodeConfig.test.ts`).

## Out of scope

- Surfaces, which build on this.
- Escalations raised by a supervisor, or by mandate rules (#23). Neither can be
  derived from what a run holds, so they would need a stored form, decided then.

## Considered options

- **A stored `Escalation` record, as #30 first proposed.** Rejected for the
  reason ADR-0034 rejected a stored `blocked`: it has to be set and cleared on
  every path, and the two would drift from the waits they describe.
- **A deadline or a default answer on the list.** Rejected: answering for the
  user on a timer is a consent decision, and belongs to the mandate (#23). At
  Act the user has made it by delegating, and the timers there only deny
  ([ADR-0078](0078-act-is-the-one-delegation-dial.md)).
- **An `answer_escalation` command at the seam.** Rejected: a name any actor can
  ask for, needing its own refusal for each, and a second timeline record beside
  the command it dispatches to.
- **A block of its own above the composer, in the VS Code chat.** Tried and
  dropped: open, three entries took 268px, which pushed the composer past the
  panel's bottom edge and squeezed the Settings bar to 1px, and a panel 500px
  tall lost the composer altogether. Collapsing it or capping its body only
  moved the shortfall; the control on the usage line takes no height.
- **A planner tool to read or answer the list.** Rejected: it adds a route to
  the user's answers for nothing, since the user is there, and the supervisor
  already has tools for what it may do.
- **Taking the choice of an option as the user's yes.** Rejected: Mark complete
  needs an explicit yes a call cannot imply (ADR-0029), and a list is exactly
  where one keystroke would otherwise land unchecked work. `confirmed` is the
  one thing the call adds to `answerEscalation(id, option, note?)` as first
  drawn. Force start past a gate, where a surface asks and the seam does not,
  is held to the same question.
- **The run's id alone as a `merge-all`'s id.** Dropped: a run that holds a record
  keeps its id past a Merge all, so work landing later would be told as the first
  wait, and the notify command would stay silent for it.
- **The task ids themselves in a `merge-all`'s id.** Rejected: the id is capped
  where the notify command reads it, and a long run's would not fit.
- **The attempt alone in a task's id.** Dropped: an attempt waits many times, so
  a second checkpoint took the first one's id, heard the first one's stale
  answer, and the notify command stayed silent for it.
- **Counting waits in the notifier.** Rejected: it remembers in memory, so after
  a reload a stale id would be answered as a live one, and a surface that asks
  for the list would see other ids than the notifier told.
- **The run's end merged before the status that says it ended.** Rejected: the
  surfaces would not hear the run was over for as long as git took, and a Mark
  complete or a cancel closing a run has the same gap with no such status to
  move. `TaskOrchestrator.mergesAtClose` answers for all of them, and is what
  decides the merge.
- **Leaving Merge all out while the setting is on.** Rejected: a Stop leaves
  landed work the run will not merge, with the setting still on, and that wait
  is real.
- **Listing every blocked dependent.** Rejected: one failure reads as many
  decisions, and every one of them has the same answer.
- **One escalation for all the tasks at a merge gate.** Rejected: Force start is
  answered task by task, and a gate names different unmerged work per task. A
  Merge all from one makes the others stale, which the id says.
- **A message of its own for a change of the list.** Rejected: a status update
  already goes out on each change the list reads, and says everything about
  what it covers.
- **A status update as a planner turn's start hold begins and ends.** Rejected: the
  list would keep agreeing with a fresh read, but what waits on a person would
  leave it for the length of every turn, and an answer to one would be refused
  as stale while the turn ran.
- **A built-in webhook.** Rejected: it makes core send data out with no egress
  guard yet (#88, #90). A command the user wrote is theirs to point anywhere.
- **A built-in desktop notifier.** Rejected: per-platform code that the command
  already covers.
- **The command from a repository or a workspace's environment files.**
  Rejected: that lets a repository run a command on the user's machine (#92).
- **Reading the command from a source only the user owns, not `process.env`.**
  Rejected: it would close the `.envrc` exception, but a repository the user
  allowed direnv for can already run anything as them, so nothing would be
  protected, and the command would be read unlike the effect allowlist beside it.
- **A shell string, or the text as placeholders in the command.** Rejected: the
  text is partly a runner's, and either would turn it into something run.
- **The command in `settings.json`, as the run settings are
  ([ADR-0030](0030-global-run-settings.md)).** Rejected: it sits with the other
  values a repository must never set, under the refusal that already covers
  them, and in the settings page VS Code users set those in. It is no run
  setting: nothing about a run reads it.
- **A process that watches the host and stops the command, or the command's own
  group in the lease.** Rejected: a watcher is a second process for every
  notification, and needs a Node to run on in a VS Code host; the lease would
  hold a session by a command that has no say in a run. A host killed outright
  is the one case either would cover.
- **Saving the ids told with the plan.** Rejected: counting what waits on load as
  told already stops a storm after a restart, without a stored form of something
  that is otherwise derived.
- **Running it on a surface.** Rejected: it would run only with one attached,
  and the person it is for has walked away from it.
- **A load giving a failed task a fresh chance as pending.** The design until
  2026-10-31. Dropped: a restart took the failure out of the list, unblocked its
  dependents and left nothing to say what went wrong, so the person who most
  needed the inbox lost it. Execute already gave that chance, and it was only a
  second one the user had not asked for. An edit needed a `keepFailed` option on
  the load to escape it.
- **A task saved in progress going back to pending.** The design until
  2026-10-31. Dropped for the same reason: outside an open run a pending task is
  not listed, so work that stopped halfway read as work never started.
- **A status or field of its own for an interrupted task.** Rejected: a failed
  task is already listed, blocks its dependents and is retried, and a new status
  would have to teach every surface and rule the same things. The reason says
  what happened.

## Consequences

- Anything that adds a wait adds a row here and a case in the derivation, or the
  run has a wait the inbox does not show. A new `StartWait` is caught at compile
  time; a new way for a run to wait outside the start rule is not.
- The list is derived on every status update, reading each waiting task's
  attempt; a script's after a reload comes off its log directory.
- An option can be refused after it is offered, when the run moves between the
  list and the answer. That is the same refusal the card meets.
- A stale id is refused, however close the new wait is to the old one: a client
  reads the list again rather than retrying.
- Each new id runs the command once, so a stop that lists many tasks runs it many
  times, two at a time, and one past the queue's bound is told only by the list.
  A command that hangs holds its turn until the limit.
- A host killed outright runs no teardown, so a command it left running ends only
  when it ends by itself. It holds nothing against another host.
- A wait that appeared just before a host died is counted as told on load, though
  its command may never have run, and a task the host died running is too, so
  no command says it stopped. A restart staying quiet is worth that miss.
- A saved session read without being adopted, for a host that is not the one
  running it, shows that run's tasks as interrupted: the read cannot tell a dead
  host from a live one, and only a claim of the lease can
  ([ADR-0049](../isolation/0049-a-session-has-one-live-host.md)). A claim is
  refused while the other host lives, so nothing is saved from such a read.
- After a restart a failed task's dependents wait for the user's answer, and a
  retry starts only that task: Execute is what carries on with the rest.

## History

- 2026-10-30 — accepted.
- 2026-10-30 — a reverted task is listed outside an open run (ADR-0054).
- 2026-10-30 — an optional notify command, run once for each new escalation (#30).
- 2026-10-30 — a `merge-all`'s id names the attempts it would merge, and a merge the run's close makes itself is left out (#30).
- 2026-10-31 — an id names the wait, not the attempt; a user task on hold offers Mark complete; the Decision names the `.envrc` exception (#30).
- 2026-10-31 — a load keeps a failed task failed, and a task saved in progress loads failed as interrupted; the fresh chance is Execute's alone (#30).
- 2026-10-31 — the notify command runs through a bounded queue, two at a time, and a host's teardown stops one still running (#30).
- 2026-10-31 — a repair that will start by itself is left out, a conflict with a resolver nothing will start offers to start it, and a load lists what waited for a repair (ADR-0015).
- 2026-10-31 — a reverted task is listed behind its dependencies, with what the seam takes then (ADR-0054).
- 2026-10-31 — a check between rounds nothing will run is listed, a carried loop is an open run for its own tasks, Execute gives its fresh chance to hand-started work it takes in, and an edit keeps every wait and frees a failed task it made manual (#30).
- 2026-10-31 — a task an edit made manual is released from a wait with no runner behind it too, at the edit or at a load, and a check whose dependency holds its next round names it rather than offering a start that refuses.
- 2026-10-31 — a stranded check behind a dependency offers no Continue either, and the seam refuses one; a task made manual is released when the runner it kept its wait for ends; a reverted task is listed behind its loop's check too.
- 2026-10-31 — an ended attempt's entry names what holds any start of its task and offers no Retry or Continue the seam would refuse; a usage limit that ends a task made manual holds nothing.
- 2026-10-31 — a task an edit made manual is released as a direct edit lands too; a scheduled or held run keeps its failures and pauses through Execute with nothing live; a conflict, changed files and a pause with no session offer no Retry the seam would refuse, and a seam Continue is refused behind a loop's undecided check.
- 2026-10-31 — Execute on a scheduled run a dirty checkout parked replays its start instead of beginning a new run, and a planner's `run_plan` joins a run that ended on a failure and leaves what failed in a run it begins.
- 2026-10-31 — the list does not read a planner turn's start hold, which no status update marks, so a client's list stays what a fresh read says.
- 2026-11-01 — a subplanner's question reaches the list as its delegated task's checkpoint, naming the child, and Approve may carry a raise (ADR-0056 M5, M8). Merge all names a check that has not passed in its confirmation (ADR-0055 D9).
- 2026-11-01 — a parked question a restart lost is listed, quoting it, and a delegated task's check that waits on approval says its delegated task has ended (ADR-0055 D8, D17).
- 2026-11-01 — VS Code draws the list as a control on the usage line with a dropdown upward, closed by default, and `/inbox` turns the view off and on (#30).
- 2026-11-14 — a planner reply to a wake-up below Act that leaves nothing to run is listed as `planner`, answered in the conversation (ADR-0029).
- 2026-11-17 — `ordewell run` names a task on hold with the commands that release it, and `--unattended` returns with exit status 3 on a wait nobody unattended answers, leaving the run as it is.
- 2026-11-24 — `ordewell run` names a manual task, and `--unattended` returns on one, or on another wait that alone keeps a task from starting, once the run waits on the user.
- 2026-11-24 — the planner's reply to the end-of-run wake-up alone is no wait, a reply to a failure's still is, and the user's own act on the run clears it as a message does.
- 2026-11-24 — `--unattended` returns on a landing conflict, a landing git refused, an ops task that changed tracked files and a usage limit with no reset time, and the CLI classes every escalation kind in one table.
- 2026-12-02 — at Act a request and a checkpoint have a deadline that only denies, ops reverts and failed turns have their own entries, and the notify command also hears a paused supervisor and a first retry ([ADR-0078](0078-act-is-the-one-delegation-dial.md)).
- 2026-12-02 — a task saved in progress whose attempt reached a verdict loads settled by it, not interrupted (ADR-0081).
- 2026-12-07: a merge gate is listed while a running ops task holds its automatic merge.
- 2026-12-09 — `by-hand` keeps Mark complete as its only option while the task's row offers Skip too ([ADR-0029](0029-the-supervisor.md)).
- 2026-12-11 — with Ordewell merging at gates by itself, a gate is hidden only where that merge comes: a task added since the plan was approved and waiting at its gate is listed as `unapproved`, and Start approves it ([ADR-0029](0029-the-supervisor.md), "Merge at gates automatically"). Seen: such a task was listed nowhere, and Start was refused at its gate.
- 2026-12-17 — a task the planner links to redo a failed one (`replaces`) takes that task out of the list only while it is running or ready to start right now, and closes it as replaced once it passes; waiting in any other way it leaves the task listed, its row saying it is being redone; a failure or skip of the replacement lists it again (#507).
- 2026-12-22 — a planner reply is no wait once the run ended with everything passed and nothing left to decide, whichever run update it answered. Seen at Off while recording a demo: the last update there is a report the planner is owed, never the run's end, so its closing statement was listed as a question.
- 2026-12-26: a wait for a reply carries what its runner asks, and a person's own task its first step, in `question`. Until then both said only that they waited, and answering one meant finding its question in the log.
- 2026-12-25: a question in a child plan that its subplanner read and left is listed at the root, with the plan it is in, and a subplanner's question at Act only once the planner above left it, or half its ten minutes are over. Until then a wait two levels down reached nobody's list or notify command, and a surface showed as the user's what a planner was about to answer.
- 2026-12-25: a failure says when the planner's wake-up turn is on it, and asks for nothing meanwhile; a wait shows one line and its options, the rest behind Details, and a plain retry is no longer advised. Seen: a card said the same thing three times, claimed tasks waited on one nothing depended on, and asked a person to decide what the planner was already deciding.
- 2026-12-26: a script the user has not approved shows what it runs on its card (`Escalation.script`), above its answers; one their `!` exclusion holds names the rule, or says Ordewell cannot tell whether one excludes it, and no start is advised. A script no exclusion holds no longer says it was added after the run, which nothing records. Seen: a held `git push` waited behind "It was added after you ran the plan" and a filled Start.
- 2026-12-27: a run a dirty checkout turned away may also be started from the last commit, where ADR-0013 offers it.
- 2026-12-28: a question a planner has says that its planner answers it, and while the wake-up guard has that one paused, until when, instead of being listed as the person's; one it left stays with it through its one reminder. Seen: a question to a paused subplanner stood in the app as the person's, who took the main planner to have stopped.
- 2026-12-28: a question read and left in its planner's pause is the person's at once, as outside one, and only a reminder still to come keeps it the planner's. Found while looking into a test that failed on slow machines: one first read in the pause, or with other news of its task waiting, stood as the planner's until the pause ended, up to four hours, though nothing would tell the planner of it again. So did one whose reminder was skipped for another question's turn, one in a turn that went on, and one behind a turn the user stopped: a reminder counts only while one is really to come, and half-way holds in a pause.
- 2026-12-29: landed work that waits to be merged is counted for a session no host holds too: `sessions.list` says `needsYou` for it from the run's saved record (`unmerged`), so a restart no longer hides it. Seen: Desktop said "Needs you (0)" on day two, and its Left over section merged the work at one click. Desktop opens the session and asks there as any Merge all does.
- 2026-12-29: a Merge all under Needs you, or in the chat's list of what waits, that carries no question of its own is asked for as the plan card's is, on every surface with a window: one of several buttons of the same name on one screen merged at a click. The answering call is unchanged.
- 2026-12-29: `ordewell plan` exits 3, not 1, on a planner's question nobody is there to answer, and `--reply` answers it from a script; `run --stop-on-limit` has a status of its own (ADR-0018 U1). Seen in a trial on a build server: a question could not be told from a failure.
- 2026-12-30 — a checkpoint also takes the person's own words, a reply that is neither a yes nor a no, from its card, Needs you and the task's own box on every surface.
