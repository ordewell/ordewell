---
status: accepted
amends: ["0009", "0013", "0020", "0022"]
---

# 0029 — The supervisor: levels, live planner turns, execution tools and auto-merge

*Pending:* [ADR-0084](../surfaces/0084-another-machine-drives-a-session-over-ssh-and-the-session-stays-where-it-runs.md)
leaves another client's waiting user messages queued when one client's Stop ends
planner work: that Stop no longer cancels every user message waiting for it.

**Amends:** ADR-0009 and ADR-0022 — the planner gains execution tools, a further
explicit exception to harness planners being read-only; ADR-0013 — "never
merged for the user" now has two exits the user opts into; ADR-0020 — the
"merge at gates automatically" setting it left to the autonomy work.

## Problem

Once a run starts, the planner only wakes when the user writes to it, and what
the user writes mid-run waits in a queue. `Session.processQueuedMessages` hands
that queue to the planner only when the scheduler parks behind it with no
attempt active (`TaskOrchestrator.tick`), so "stop task 4" or "why did task 5
fail?" sent during a long task is answered after it ends. Nobody but the user
notices a stuck, failing or off-track task, and only the user can start, stop,
retry or answer one.

Four issues approach this from different sides:

- **#27** decided the first stage: the planner that wrote the plan stays in the
  conversation, wakes on events that need attention, reads, and suggests. Its
  plan edits are refused in those turns.
- **#91** asks for planner tools to run and stop the plan or a task, behind one
  core command seam, before any supervisor exists.
- **#29** wants the supervisor to start, stop, retry and replan under limits,
  with guards against loops.
- **#23** is the mandate: grants, limits, inheritance, escalation. It is an RFC
  and the largest trust decision in the roadmap.

Waiting for the mandate before any of the rest ships leaves the run unwatched
for the whole of that design. Shipping each issue on its own gives three
entry points to the scheduler and three consent rules. This ADR settles the
part that does not need the mandate, in a shape the mandate can take over.

ADR-0013 says Ordewell never merges for the user; ADR-0020 kept that and left
merging at gates automatically to this work. #84 adds a pause that ends on its
own, the usage-limit reset, which a supervisor should hear about.

## Decision

**A run has a supervisor level: Off, Watch or Act. The supervisor is the
planner conversation that wrote the plan, taking turns while the run goes on.
What it may do is checked in core at one command seam, never only in its
prompt, and the run never depends on it.**

### Supervisor levels

- **Off** — the planner speaks when the user writes to it or a task returns
  a report it asked for (ADR-0037 R2).
- **Watch** — #27 as decided. The supervisor wakes on attention events, reads
  everything, and writes to the user. Execution tools and plan edits are
  refused in its wake-up turns, with a note telling it to suggest the action
  to the user instead.
- **Act** — Watch, and in wake-up turns it may also run, stop, retry and skip
  tasks, message runners, deny approvals, edit the plan and merge, inside the
  loop guards below.

The level is a global user setting, Watch by default, set in `/settings` (or
with `ordewell supervisor` headless)
([ADR-0030](0030-global-run-settings.md)). A change applies at once, in either
direction, to the session it is made in, and to other sessions from their next
run. Below Act, and in a child plan, a failed supervisor also lowers the level
for the rest of the run, with a notice; the user's change lifts that lowering,
the guards' memory kept. A lowering takes effect at once, in the wake-up turn
under way too: what that turn calls or edits next is checked against the lowered
level.

The levels are how the root reads its mandate
([ADR-0056](0056-a-mandate-narrows-down-the-tree.md)). Watch is its `observe`
grant, and Act adds `steer`, `control`, `replan` and `merge`. The seam checks
the grant a command needs, and a level's refusal is its own wording for a grant
it does not hold. A turn the user opened keeps the table below: the user is
present, and a person needs no mandate.

### Same conversation, its own message kind

The supervisor is the planner conversation that wrote the plan (#27). It
knows why each task exists, and its notes appear in the chat the user already
has. Compaction keeps a long run bounded. Supervisor messages carry their own
`kind` in `conversationHistory`, so every surface can tell them from a reply
to the user and style them apart. There is no second model, no second
transcript, no second process.

### What wakes it

A wake-up turn is opened by a batch from `WakePolicy`
(`packages/core/src/services/WakePolicy.ts`), the pure, tested decision #59
began and [ADR-0057](0057-information-moves-by-reference.md) R4 owns. The
attention events are:

- a task failed — a loop's check that fails a round with rounds left has not,
  and wakes it once, when its loop runs out of rounds
  ([ADR-0045](0045-a-check-repeats-with-its-fix-until-it-passes.md));
- a task is waiting for input;
- a task is waiting for approval;
- a task went idle;
- a task ran long, or its runner compacted its context on its own
  ([ADR-0018](../runners/0018-structured-runner-transport.md) W1), or it repeats
  a call that fails the same way;
- a plan below spends ahead of its work;
- a landing conflict (ADR-0015);
- an automatic Merge all at a merge gate that stopped;
- the run finished;
- **new:** a task paused on a usage limit, with the time it resumes (#84).
  Every task one runner's limit pauses is one entry;
- at Act, a task whose failed turn began retrying by itself, with its first try
  (ADR-0018). It is told once, however many tries follow.

A failure, a retrying task and a blocker reported in landed
work ([ADR-0073](0073-a-blocker-found-in-landed-work-reaches-the-supervisor-while-the-run-can-still-land-a-fix.md))
need nobody yet, so they are held until the plan says it is time or the
planner's prompt cache would go cold (ADR-0057 R4). Word of a task gone idle or
running long that points to no trouble opens no turn of its own: it goes with
the next update, or after two hours. Every other event wakes it at once.

An ordinary pass never wakes it. Passes ride along as "since last time: tasks
2, 3, 4 passed". A research task's end, passed, failed or blocked, is an
attention event at every level, Off included: the run update carries its
handoff or its reason. It uses the report path shared with `run_script`, and
acts with the authority of the turn that started it. A report turn may start
further research, whose report opens the next turn with no user message in
between: the chain is deliberately not bounded per user message
([ADR-0037](0037-research-tasks-wake-the-planner.md), R4). What bounds it is
the planner's judgement, the run's Parallel limit for concurrency, `mayReport`
after two consecutive failed automatic turns, and the user's Stop. Events
close together — within five seconds of the first due at once — are merged into
one wake-up; the run's end is delivered at once. The policy is code, not prompt
text, so when the supervisor speaks is testable without a model.

A due batch reaches the conversation as a **run update**: one line per event,
naming its task and a short detail — the verdict's reason and the first tasks
the failure blocks as the update goes out
([ADR-0034](0034-a-failed-task-blocks-only-its-dependents.md)), the question,
the request, the resume time — and a line per pass since the last one, all
within ADR-0057 R5's cap; the run's end counts what completed, failed and is
blocked. A finished task's handoff is
rendered as its summary and whole findings within 4,000 characters, including
omission and pull pointers; artifacts sit outside that text budget. The long
report stays in the attempt log, read with `task_output`
([ADR-0047](0047-structured-task-handoffs.md)). Never a log: the
supervisor reads more with `task_output` and `task_diff`. The run update is
the supervisor's input (`kind: 'wake_up'`), and what it says in the turn is
its note (`kind: 'supervisor'`). The rules of its level are told to it after
the run update, whole once a context and then in a line on a change
([ADR-0057](0057-information-moves-by-reference.md) R5), and never saved.

### Below Act, a wake-up's reply that ends the run waits on the user

Watch does not widen: a wake-up turn under Watch still edits nothing and
submits no plan, and a turn under Off has no wake-ups but a report's. A report
turn keeps the authority of the turn that started its research (ADR-0037), so
a research-only first plan the user started can still be extended from its
report. A wake-up the user's authority does not reach, such as the run's end
under Watch, can only talk. When nothing is left to follow it, that reply is
where the run stops, and the stop is listed as the user's to answer: below
Act, a `planner` escalation
([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md))
holds while the planner's latest reply answers wake-ups alone, with no message
of the user's among its inputs or since, and while nothing could move the run on
without the user: no run open or advancing, no planner turn busy or running, no
queued input, owed wake-up or resend. It is derived like every other
escalation (`wakeUpReply` in `packages/core/src/models/Task.ts`, the session's
`plannerWaits`) and ends when the user writes to the planner. At Act it is not
listed, since the supervisor carries the run, and neither is a subplanner's,
whose reply goes to its parent. Every Watch run that ends with a supervisor note
that left something to decide lists it, and so does an Off run whose last
report turn only talked. One that ended with everything passed and nothing left
to decide lists none, whatever its closing words
([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)). That is
deliberate: below Act nobody but the user answers the planner, and an
unattended run that stops there should say so where the user looks.

### A follower that cannot answer reads the run's end once it stands

`execution_complete` says the run ended, but at Act the closing turn it wakes
the supervisor to may retry or skip a task and continue the run. A follower
that cannot answer anything, such as `ordewell run` with nobody attached,
must not take that end as the run's outcome. So the session also sends
`run_concluded`, carrying the same summary, once no supervisor's turn can
continue the run: below Act at once, after `execution_complete`; at Act once
the run has ended, no wake-up turn is in flight or waiting, and no retry is
owed. A closing turn that leaves a task failed or held with work waiting on it
owes one more wake for it ([ADR-0057](0057-information-moves-by-reference.md)
R4's `failure_standing`), and that wake's turn counts as the closing turn's.
What it left is judged once the closing turn and any retry of it are over,
whichever turn ends it, and the user's Stop of the closing turn or of its retry
is their answer to it: no wake follows. That is a judgement of state, not a call made where a turn happens to
end: `RunSupervision.settle()` makes it, and every change to any part of it
runs it again (a turn settling, the planner's inputs persisted or dropped by a
Stop, a discard, the level changing, the failure that leaves the run
unsupervised, the plan being replaced or the session closing). A retry is
owed only while the failed turn's input still waits, so a Stop that drops it
owes none. A planner held on a usage limit or its context cannot take the
turn for as long as the hold lasts, and a closing turn queued behind a turn
the user then stopped goes only with the user's next message, so in either
case the run concludes at once and
`run_concluded` carries `supervisorHeld`, the reason, which `ordewell run`
prints. A turn that continued the run sends none: its next end does.
`ordewell run` follows the stream to `run_concluded` or `execution_stopped`
and exits by the summary's verdicts, and the surfaces a person watches ignore
it. As a backstop it waits at most `CLOSING_TURN_BOUND_MS` after each end, the
wake-up turn's limit and grace times its attempts plus the debounce, all from
`Supervisor.ts`. A user's planner turn the closing turn queues behind lasts as
long as the user's does, so the wait counts only while no user's turn is open,
and afresh from each planner turn's start or end; past that it says the closing
turn did not conclude and exits
by the tasks' outcomes. It changes nothing about when the supervisor is woken
or what any level may do.

### Live planner turns replace the between-batches queue

The pending plan edit queue is removed. **A user message during a run and a
wake-up are both planner turns taken at once, one at a time, while running
tasks carry on.** A planner turn already holds the conversation one at a time
(`PlannerTurn`); a wake-up that arrives during a user's turn waits for it, and
a user message during a wake-up turn is held as a queued prompt.

- **The scheduler holds new starts for the duration of a turn.** Running tasks
  are untouched; nothing new is spawned until the turn ends, a force start
  queued behind its dependencies included, though one finishes mid-turn. The
  hold is always released when the turn ends — settled, stopped, failed or
  timed out — so a planner that crashes cannot freeze the run, and its release
  looks again at what was queued, with or without a run. This is what keeps a
  turn's plan edits from racing a task that would otherwise start mid-turn.
- **Plan edits in a turn apply at once to tasks not yet started.** An edit aimed
  at a running or finished task is refused with a note the model can act on:
  "task 4 is running; stop it first, or retry it after". That is the planner
  side of ADR-0012's direct-versus-planner rule, now applied mid-run instead of
  deferred. A batch of edits still applies whole or not at all, so one refused
  op refuses its batch; a whole new plan is refused while tasks run, since only
  edits can leave running work as it is.
- **Inputs that arrive during a turn are taken together by the next one**, in
  order, through one entry (`PlanTurns.enqueue`) that names who the input is
  from. The hold also lapses after five minutes, after which the turn goes on
  without holding the run: an edit is checked against the tasks as they stand
  when it applies, so a task that started meanwhile refuses it.
- **Pending turns are persisted on the plan**, so a daemon restart neither
  loses a user's message nor a wake-up batch not yet delivered. The
  conversation's opening goal is one from the moment the planner gate admits
  it, the opening's own turn's to land and no other's: the session is saved,
  and listed on every surface, while its first turn runs, and an opening that
  fails or is stopped keeps the goal in the transcript, with the failure after
  it, for the next message to answer. A goal refused before any turn starts
  (the planner not ready) was never sent and saves nothing.

### Reads

- **`task_output` reads any attempt's saved task log**, not only the live tail:
  filtered by event kind and paged, so a supervisor can read why attempt 1
  failed while attempt 2 runs.
- **`task_diff`** is new: the attempt's changed files first, then one file's
  diff on request. A supervisor deciding whether to retry needs what the task
  did, not only what it said.
- **In a wake-up turn the per-message read cap is replaced by a per-turn read
  budget**, a global setting of 12 reads unless changed in `/settings`
  (`ordewell supervisor reads <n>` headless)
  ([ADR-0030](0030-global-run-settings.md)). The user's
  turns keep today's caps
  (`MAX_TASK_QUERIES`, ADR-0022 P3). A wake-up has no user message to bound it,
  and a supervisor reading three things before it must land would miss the one
  that explains a failure.

### Execution tools, through one command seam

All of these reach the scheduler through **one core command seam**, as #91
asked; no tool calls into `TaskOrchestrator` directly. The API planner reaches
the same seam through its own tool definitions.

| tool | does |
|---|---|
| `run_plan` | start the approved plan, or any plan under Full with autorun ([ADR-0030](0030-global-run-settings.md)); with work live or a run open, make it one scheduled run, under a usage limit from its reset. A planner's leaves what failed as it is ([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)) |
| `run_task` | start one ready task; refuses one whose dependencies or merge gate are not met, and says which |
| `stop_task` | stop one task, denying its open approvals as stop does |
| `stop_run` | stop every running task, keep the plan |
| `retry_task` | retry, continuing the saved session (ADR-0018, K1) or fresh; a model's fresh retry may carry a `message`, its note for that attempt, stored with the attempt and given to the runner with its brief; an amended prompt goes through `edit_plan` first, so the plan holds what runs |
| `message_task` | send a task message (ADR-0023) |
| `answer_approval` | deny a runner approval with a note, or escalate it to the user; at Act also allow one the request classifier allows, where an escalate denies |
| `answer_checkpoint` | approve the checkpoint a task waits at, or reject it with a required reason the runner acts on. In Act wake-up turns only |
| `merge_all` | Merge all, in Act wake-up turns only, and not while landed work of a delegated task waits on its check (ADR-0055 D9) |
| `skip_task` | end a task that failed, is blocked or is waiting for input as *skipped*, with a required reason; nothing of it lands, and its dependents go ahead, told the reason. In Act wake-up turns only |
| `run_script` | add a script task ([ADR-0035](0035-effects-are-consented-and-recorded.md)) and start it in one step; answers with its verdict and the tail of its output, or "still running" after a minute |

A planner's edit is in the plan as its `edit_plan` call answers
([ADR-0022](../runners/0022-ordewell-mcp-server.md), P2), so a start the turn
asks for after editing that task in the same reply goes through the seam at
once, against the plan as edited: the plan holds what runs, and the edit
counts as the change a retry after a failure needs. A task the edit added is
named by its id, its reference, its title or the handle the edit gave it. The
start is judged and consented to as any start is — a task the edit added is
approved only as the rules above say, and the user is asked on the card in
Guarded — and what it hands the run waits for the turn's start hold like any
start of the scheduler's. Nothing is queued behind an edit, so nothing is
replayed when the reply ends. In a wake-up
turn at Act the supervisor edits task by task; a whole new plan is refused,
since only edits let the user follow what changed.

**The user's Stop stands the supervisor down.** From it until the user starts
work again, by any start at the seam or a run they open, nothing gathered opens
a turn at any level, a report the planner asked for included, and a reload keeps
it so. What the policy held, what waited behind a turn and what arrives after
goes to the pending inputs and leaves them with the user's next message or the
first turn after their start, so nothing is lost: each task says the same in
the plan and the inbox. It acts at Off meanwhile, so a turn still open when they
pressed it cannot start anything, a report turn acting for the user's turn
included. Their start opens no turn on what was held; it goes with the next
one. The user's stop of one task leaves the run going, so it holds back only
that: an update wholly about tasks the user stopped opens no turn and rides with
the next one, and the supervisor's start of such a task is refused by a loop
guard until the user starts it. Both are the user's, or a turn acting for them.
A supervisor's own `stop_run` or `stop_task` stands nothing down, since it
may mean to follow it with a start.

**A Stop withdraws every start asked for before it.** A start is admitted
when it is asked for, and counts as live work until it claims its task:
waiting on its approval card, or still opening its run. The user's Stop — `stop_run` from any surface, or the Session's own stop —
stops these too, so it is never refused, or answered "stopped", while one of
them could still start, and it counts whatever it finds: one that stopped nothing
still withdraws what was admitted before it. None of them starts afterwards: each is kept in the
timeline as refused, and said as not done, "stopped before it could start";
a card still asking is cleared. A start asked for after the Stop is a new one,
and runs. Every start — the scheduler's, `run_task`, a retry, a continue, a
resume, a force start, a conflict repair — claims its task at
one point, which checks in one step that the user approved the task, that no
Stop came since the start was admitted, that Mark complete is not landing it
and that a slot is free, before anything is awaited. The claim takes the task
by id with the admission the start was asked under, and reads the task as it
stands then: a start that awaited first — its run opening, the user's answer —
runs what the plan holds, an edit made meanwhile included. Each attempt keeps
the admission it was claimed under, and the repair its conflict is owed claims
under that one, so a Stop since withdraws the repair as it did the attempt. Below
the root a claim reads its ancestors' Stop too, so a Stop reaches a whole subtree,
tombstone first ([ADR-0055](0055-a-delegated-task-is-a-child-plan-behind-the-runner-seam.md) D16).
Whether the task may start at all is the one start rule
([ADR-0034](0034-a-failed-task-blocks-only-its-dependents.md)), read before the
claim.

**`skip_task` never vouches for work.** Verdicts come from evidence, so the
supervisor cannot Mark complete: that lands the work as if someone had checked
it, and only the user does. What it may decide is that work will not be waited
for. A skipped task gets no verdict and lands nothing; its worktree and branch
are kept, as a failed task's are, so the user can still look at it, retry it
or Mark complete it. A skip releases the task's dependents
([ADR-0034](0034-a-failed-task-blocks-only-its-dependents.md)), and each is
told in its prompt that the dependency was skipped and why, so it does not
count on that work. The reason is required of the supervisor and shown in the
timeline; the user's own Skip goes through the same command, as the user,
with the reason optional. The supervisor skips only a task that already needs
someone — failed, blocked, or waiting for input — never one that is running,
completed, or has not started with nothing blocking it. The user may skip a
task that has not started too, and every surface offers it on a top-level
task that is pending or approved, manual, AI or script, besides a failed,
blocked or waiting one (`taskRowActions`). It is not offered where a skip does
more than let the run go on without the task: on a loop's check or body task
([ADR-0045](0045-a-check-repeats-with-its-fix-until-it-passes.md)), on an ops
or script task waiting at its merge gate, whose skip drops an outward effect
([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)),
or on a parent while a subtask of it has not completed or been skipped
([ADR-0034](0034-a-failed-task-blocks-only-its-dependents.md)). A skip of a task
not started asks the user once when tasks not started still wait on it, by
their own list or by "*" ([ADR-0077](../planner/0077-a-dependency-on-star-runs-a-task-after-every-other-task.md)),
directly or through tasks not started or skipped, as readiness walks through a
skip to what it waited on, naming them and saying they go ahead without it (`skipQuestion`), and asks
nothing otherwise. The seam has the last word: a task the scheduler started
while the user was asked is refused as running.

**Below Act, `answer_approval` never allows; at Act it allows one request, and
only one the code allows too.** A runner asks because its mode did not cover
the request, and allowing it widens what that call may do. At Act nobody else
is there to say yes, and denying everything leaves a task unable to remove a
build folder in its own worktree. So the supervisor allows a request only when
both hold: it judges that the request fits the user's request and the task's
brief, and `classifyRunnerRequest` allows its shape. The classifier reads shell
requests alone and fails closed; it allows `rm`/`rmdir` of literal paths, a
write from a here-document with a quoted delimiter, and `git add`,
`git rm --cached` and `git restore --staged`, each only inside the task's own
worktree (no temporary folder is a task's own yet, so a task with no worktree
is allowed nothing). Anything it does not allow is refused to the supervisor
with a hint, and a denial carries that hint to the runner: write a script to a
file, spell paths out, or put privileged and system-level work (`docker
--privileged`, `sysctl`, bind mounts) in a script task. Never *Allow for this
task*. An `escalate` denies, since there is nobody to hand it to. Below the
root nobody allows anything (ADR-0056 M8).

**At Act no request waits longer than ten minutes.** One nobody answered is
denied with "no decision in time, retry in a simpler form" and the hint
(`RunnerApprovals`, `ACT_DECISION_MS`): the supervisor may be down,
usage-limited or paused, and the task would hold its slot for good. Raising the
level to Act starts the deadline for what already waits. The planner's own
requests in a wake-up turn at Act are denied at once with a note instead of
raising a card nobody would see.

**A planner answers only what it was shown whole.** A runner can ask again
while the turn that read its last question still runs: a person turns the first
one down, and the planner's yes to it would approve the second, unread. So each
wait has an id of its own (the one [ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)
tells it from the next by), and `answer_checkpoint`, `answer_approval` and a
`message_task` to a task waiting for input are refused while this planner was
not shown that wait's words to their end: in a run update its turn was sent, by
`task_query`, or by such a refusal, which says them whole so that the planner can
answer again in the same turn. An update cut or left out for room, or still
waiting behind the turn, showed nothing, and what a tool's answer says counts
from the next round of calls (half a second, as after a compaction), not for a
call made beside it. What a subagent read, the planner has not. The refusal costs
nothing in the ordinary case, where the update that wakes the planner says the
question: a checkpoint's words, or what the runner of a task that ended its turn
said last, whole. In the user's own turn what waited as they wrote is theirs to
speak of, so only a later question is refused. The timeline keeps the refusal in
one line, without the question. A person's answer carries the question they
were shown, and lands on no other: from a task's card, the terminal and, at a
terminal, `ordewell checkpoint`, which shows it first; from Needs you by the
wait's id.

**`answer_checkpoint` is the supervisor's at Act, and the user's.** A runner at
a checkpoint asks a person to approve its work before it goes on, and the
answer is the user's judgement unless they let the supervisor act. In a
wake-up turn at Act the supervisor approves it, so the task goes on, or rejects
it with a reason, which the runner is told and acts on; either way the runner's
reply names the supervisor as answering for the user (ADR-0025). A rejection without a
reason is refused, since the runner would be left with nothing to act on. A
planner turn in the user's own turn is refused: the user is in the conversation
and answers it themselves, by their surface's control for it
([ADR-0030](0030-global-run-settings.md), "What the planner is told"), and the
refusal names that control and tells the planner to tell them what the runner
asks and what it would answer. The supervisor
below Act and autorun are refused the same way. A person may
also reply in words of their own, which are neither ([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md));
no planner can. A checkpoint is not answered
with `message_task`: that is refused too, and each refusal is worded for who
asked — the checkpoint tool to the supervisor at Act, the user's own answer
and their surface's control for it to a planner turn, Approve or Reject to the
user. **A checkpoint that asks for the user's
judgement on an irreversible or outward effect — a deletion, a push, a payment,
a message to someone — is never approved by the supervisor.** It rejects it,
telling the runner not to take that step and to go on without it or end the
task blocked, and says in its reply what was asked. A checkpoint nobody answers
within ten minutes at Act is rejected the same way; while the supervisor is
paused or waiting to retry its own turn, the ten minutes run from its return.
They do not run while the planner that must answer has asked the plan above it a
question of its own, and a subplanner's question has them from when the turn that
reads it runs (ADR-0056 M8). A retried task's checkpoint has ten minutes of
its own, whatever its last attempt left.
This is the escalation rule the mandate (#23) will enforce; until then it is
the Act brief's guidance, and Act is the user's statement that they accept the
supervisor's judgement on the rest.

**Consent depends on who started the turn:**

- **A user-started turn** follows #91. Stops and messages are always allowed —
  they only end or steer work. Starts and retries ask the user in Guarded and
  follow plan approval in Full. An unapproved task never starts, at any level,
  with one exception ([ADR-0030](0030-global-run-settings.md)): with autorun on,
  a plan the planner submits is approved and started as the user's standing
  instruction, and with autorun on and Full a planner turn, or a supervisor at
  Act, may start anything, on a first plan as on an approved one, which makes the
  plan approved.
  `merge_all`, `skip_task` and `answer_checkpoint` are refused: the user is in
  the conversation, and merges, skips the task or answers its checkpoint
  themselves, and the refusal names their surface's control for it. With
  automatic merging on, a refused `merge_all` says the merge happens by itself
  rather than asking the user for one. A skip decides that
  work will not be waited for, which only the user, or a supervisor they let
  act, decides. A `run_script` call asks the user on the approval card, shown
  the script as written, unless the effect allowlist covers it, or autorun in
  Full approves it ([ADR-0035](0035-effects-are-consented-and-recorded.md)).
- **A wake-up turn under Watch** refuses every execution tool with "suggest it
  to the user".
- **A wake-up turn under Act** allows all of them without asking, `run_script`
  included, which the timeline records as consented to by Act, or by the
  effect allowlist rule that covers it. Choosing Act is the consent.

**Tasks the supervisor adds under Act count as pre-approved and may start —
ops tasks and script tasks included.** A `run_task`, a fresh `retry_task` or a
`run_plan` it asks for in the reply whose edit adds the task waits for the edit
and then starts the task as a start of any approved task does, whether or not a
run is in progress: nothing else would start it once the run has ended. The
edit's approval is what lets the start through, so below Act the start is
refused in the words of the level, and a task the plan already holds that the
user has not approved stays refused, unless autorun and Full are both on
([ADR-0030](0030-global-run-settings.md)). A skip of a task the same edit adds is
refused instead. This is a deliberate choice, and it carries the risk
#23's comment describes: an instruction injected into something the planner
read — an issue body, a fetched page, a task's output — can become an ops task
that runs unattended on real systems, in the session's mode, with no one asked
after the first approval. Without it, Act would stop at every replan for a
person, which is Watch with extra steps. The answer belongs in the mandate:
changes after approval going back to the user unless granted, declared scope
per ops task, and escalation of irreversible or outward effects. #23 revisits
this choice; until then Act is the user's statement that they accept it, and
the level picker says so.

**Every action is recorded in the timeline with who asked** — the user, a
planner turn, or the supervisor — and surfaces draw it as they draw the
matching button press, so the plan pane looks the same whichever route acted.

**Mark complete and Mark not done on an AI or script task are a recovery
action, taken deliberately with the run stopped.** The user's vouch lands work
no verdict passed, so the seam holds the call to two rules whichever surface
sent it, and the surfaces only explain them. First, it is refused while
anything could still move the task on without being asked: the plan starting,
a scheduler driving it, an attempt starting, running or integrating, a start
admitted and not yet claimed, a force start queued, a start a dirty checkout
parked for the user's answer, or a usage-limit hold or scheduled resume. That holds for a task that has not started, failed, waits,
or already completed. The refusal tells the user to Stop the run first, and
the Stop makes the override possible once its attempts have settled. A run that
ended on a failure is not in the way, since nothing advances until a retry or a
skip, and overriding the failed task is how its dependents are released.
Second, it needs the user's explicit yes, carried on the command as
`confirmed`, with the `status` they were asked about as `seen`: a call without
the yes is refused in the words of the question, and one whose task has moved
on since is refused rather than overridden, so a stale click, the CLI and the
API cannot skip the acknowledgment. The question says that Mark complete
vouches for the work although no passing verdict said it was done, may land
what the task kept, and releases its dependents on a future run; Mark not done
clears the completion and holds the task until it is retried or started, and
undoes neither the work nor what already ran on it. While an override lands,
nothing starts and no second override is taken, so a run or a script requested
under it, and a skip that would start the run again, are refused until it has
landed. A manual task's sign-off is the user's own work:
it is never held up by a run and asks no yes of the seam, so it can release the
tasks that wait on it mid-run. The VS Code card puts the two controls last in
a task's expanded details, never on its status circle; the TUI's `m` and the
slash commands and the CLI's `--yes` follow the same asking, and a call with no
terminal to ask on is a no.

**The user's own controls are commands at the same seam.** Besides the tools
above, which the user's own controls reach as the user, the seam has a command
for each action only the user takes: `force_start`, `mark_complete`,
`mark_not_done`, `interrupt_task`, a force send (`message_task` with `force`),
`force_send_queued`, `remove_queued`, `cancel_resume` and `approve_review`.
Resume now is `retry_task` from `session` on a paused task. A planner turn,
the supervisor or autorun asking for one is refused: the user is in the
conversation and does it themselves, and the refusal names the action and their
surface's control for it. The checkpoint answer, `answer_checkpoint`, is
the user's control too, and the one the supervisor at Act may also press (above). The supervisor never Mark completes,
at any level. The user's `answer_approval` may allow, allow for the task, or
deny with a note; the supervisor at Act may allow what the request classifier
allows (above), and everyone else's only denies or escalates. Each command
is checked, claimed and recorded as the shared ones are, and saved before any
surface hears of it. What a command answers besides its line is a typed
payload: the id of a queued message, the line saying a force start waits for
its dependencies, and, for the user's Merge all, the whole merge result. A
Merge all that stops is refused with that result, so the Merge all card can
show why; whether the merge closed the run is the Session's word, `run_closed`
([ADR-0013](../isolation/0013-worktree-isolation.md)), never the payload's. A
user's Stop with nothing to stop is answered ok and kept off the timeline, since
the surface already shows the run stopped. So is a Merge all, from anyone
allowed one, once the plan's last isolated run closed with everything it
landed merged: by the automatic Merge all at its end, by an earlier Merge all,
or as a run of tasks started one by one settled in the middle of the turn that
asks. There is nothing left to merge, and saying "no isolated run" would read
as a failed merge. The plan saves that run's id (`mergedRun`) until a later
run decides how it executes, so a restart changes nothing; a plan that never
isolated, or whose last run shared the workspace root, is still refused. A refusal is worded for who asked,
in one place: a model is
told the tools it calls and what to tell the user, the user the controls they
press, and the supervisor and a planner turn are told apart where they differ,
as for a task waiting at a checkpoint. Every surface's control reaches these commands through the Session's one
`execute` as the user; the Session keeps no per-verb control method for them.
VS Code sends each of its controls — task cards, the plan bar, the command
palette and the task-log panel, a Deny with a note included — through these
commands as the user, and shows a refusal as the seam worded it; the chat writes
no note of its own for them, so the timeline's line is the only one.
The daemon takes these controls on one route, `POST /api/plans/:sessionId/execute-command`,
whose body is the `ExecutionCommand` and which runs it through `Session.execute`
as the user: it answers a refusal as the 400 that carries the seam's line, so
the CLI prints the same words the other surfaces show. It answers the command's
line as `message`, and a `payload` where a surface needs more: a task message's
`id`, a force start's queued line, a Merge all's result. Execute, Stop, the
review approval, a checkpoint's answers and Merge all keep routes of their own,
since each answers more than the seam does ([ADR-0006](../surfaces/0006-tui-pure-core-thin-driver.md) S3). A task named in
a route is resolved by the seam, so the CLI sends a reference as typed (an id,
`#order`, title, or the user's unique id prefix) and reads no plan first. The TUI writes no
notice beside the timeline's line for a control and shows a refusal as the
daemon worded it.

**A merge, and a run with nothing left, is said once.** The seam words it, for
the person who reads it ("your checkout", never "the user's"), with the next
step where there is one. A Merge all that merged, conflicted or was stopped is
the timeline's line, on every surface and after a reload; the run adds no
notice, the TUI no reply, and the handoff card repeats it only where no
conversation is beside it. The answer to the caller stays worded for who asked,
so a model is still told what to tell the user. An automatic merge is one line
too: the transcript's where it merged, the held-back or stopped notice where it
did not. The user's own run or Merge all that is refused before it does
anything is told in the reply alone: its record is marked `answered`, so no
surface draws it, and it stays in the transcript, where a planner reads that
the user asked and why nothing came of it.

### Loop guards (Act)

Checked at the seam, where the action executes, for the supervisor and for a
subplanner, which acts by itself as one does
([ADR-0056](0056-a-mandate-narrows-down-the-tree.md) M10; what differs for it
is below):

- **Retries per task**: a global setting, 2 unless changed in `/settings`
  (`ordewell supervisor retries <n>` headless)
  ([ADR-0030](0030-global-run-settings.md)). Past it,
  `retry_task` is refused, and so is an edit that puts a task that was tried
  and did not pass back to run, which a run under way starts by itself, a
  loop's check between rounds included, since that starts its rounds over. A
  retry is counted once for the attempt it asks for, however many calls ask
  before that attempt starts. A pass clears the task's retries and skips: the
  trouble they counted is over, so a task armed again on purpose, an hourly
  watch, does not carry them for days.
- **No identical retry**: a retry after a failure with the same prompt and
  model as the failed attempt, and no new note, is refused. Something has to
  change: a fresh `retry_task` with a `message` is a change in one call,
  since the note goes to the new attempt (below). The refusal says so, and
  that an edit with `edit_plan` must be followed by `retry_task` in the same
  reply, since an edit alone starts nothing.
- **No oscillating edits**: re-adding a task it removed this run, or reverting
  its own edit, is refused.
- **Skips count**: a skip of a task the supervisor retried this run counts
  against that task's retry limit, so past the limit the supervisor can
  neither retry nor skip it; the task is the user's. A task its own edit
  added has not started and nothing blocks it, so a skip of it is refused.
- **No un-skipping**: a skipped task is never run again by the supervisor —
  not by `retry_task`, `run_task`, `run_plan` or an edit that re-arms it.
  Whether it runs again is the user's to decide.
- **Wake-up rate**: more than six idle wake-up turns within 30 minutes with no
  pass in between pauses the supervisor, with a notice and a call of the notify
  command, and it comes back at Act by itself: after 30 minutes, then 1 hour,
  2 hours and at most 4 hours for each further trip with no pass between. The
  run's level is unchanged, and the user setting any level ends the pause.
  - *What is idle.* A turn is not when a new question opened it, or when it
    answered a checkpoint or a request, sent a task a message, raised a budget
    or asked the plan above. A retry or an edit does not save it: failing,
    starting again and failing is what spinning looks like. A turn a person or
    the plan above opened is no wake-up, and one only for waits that end by
    themselves (a usage limit with a resume time, a request with its deadline,
    a scheduled retry) is not counted. One only for a plan below that is
    paused is never idle, but the ceiling counts it.
  - *A ceiling on all of them.* More than 40 wake-up turns of any kind within 4
    hours with no pass (`TURN_RATE`) pauses it too, or an exchange of questions
    that never ends would go on for ever.
  - *A question gets through.* In a pause a new question opens one turn, once
    for each question, and that turn takes along what waited. Past the ceiling
    it is once for each task that asks, and no more in one pause than the
    ceiling itself. Everything else waits for the end, and
    a checkpoint's ten minutes run from there.
  - *A pause outlasts a restart*, with its count of trips: starting Ordewell
    again is no sign that a supervisor stopped spinning. The user's start of a
    run ends it, and so does the plan above continuing a child.
  - *Below the root* the plan above is told (`plan_paused`,
    [ADR-0057](0057-information-moves-by-reference.md) R4), and the guard's
    words name no setting, since nobody sets one there: a message is what has a
    paused subplanner act sooner.
- **A loop's rounds are no retries**: the loop runs its check again itself, so
  neither the retry limit nor the identical-retry guard counts a round. While
  something will run a check between rounds, a supervisor's start or skip of it
  is refused, since its loop goes on without anyone; when nothing will, its
  start runs the next round, uncounted, and it may skip it as any failed task
  (ADR-0045 L7).

A start of a task that failed is a retry however it is asked for — `run_task`,
a re-arm by `edit_plan`, or a supervisor's `run_plan`. So is one of a task
whose latest attempt neither passed nor failed: its start never reached a
runner, the supervisor stopped it, or it waited, on input, a checkpoint or a
failed turn, as the run was stopped. That counts towards the limit alone: with
no failure there is nothing an unchanged retry would repeat. Work that was
running as the run was stopped was only put off and counts for nothing, a retry
at work after an earlier failure included. Adding work with `edit_plan` that
was tried under another id and did not pass, the same by title or prompt, is one
more try too, and the new task carries the count on, until that work passes. A
`run_script` is not held so: running a check again to look once more is no
retry of it.

**Resuming a usage limit's pause is no retry**, since nothing failed, so a task
that needs it every day is resumed every day. What ends a resume that hits the
limit again at once is apart from the limit: at Act the task goes on trying by
itself, a minute later and then at most every half hour (`TurnRetries`), and the
supervisor is told only as that begins. Nothing in that stopped a planner from
resuming it again itself, over and over in one turn, so after two resumes in a
row that hit the limit within five minutes (`RESUME_RELAPSES`, `RELAPSE_MS`) the
next is refused for half an hour, however it is asked for, a move back to a
runner that hit its limit in that row included. The task is not failed: it
resumes at its own time. The guards look only at
what that `run_plan` would really start: in a run it joins, tasks not started
yet, since the run leaves a failure failed; in a new run, every failed task
too. A task already running is neither refused nor counted. A retry a guard
refuses is left as it is, a failed task failed and one waiting to start on
hold until it is retried or the user runs the plan, and the answer names it,
while everything else starts; a `run_plan` with nothing else to start is
refused. A re-arm that has the task wait for new work is a change, as a new
prompt is. What the guards
remember lasts from the user's start of a run to their next: a run the
supervisor restarts itself, or a usage-limit reset resumes, continues the one
before, its level as lowered included, or each restart would wipe the count.
A failure blocks only the failed task's dependents; independent work goes on,
and the run ends once nothing else can start (ADR-0034). A skip of the failed
task continues that ended run as a retry does, so what it blocked starts. An edit to the failed
task is reconciled into that ended run, keeping the task failed, so the
supervisor's retry after it continues the run and the tasks it blocked start
once it passes, rather than the one task running on its own.

A refusal is a plain note back to the model naming the guard and what would be
accepted. Each tripped guard also posts a supervisor message to the user.

**A subplanner's guards** are the retry limit and the identical retry, with the
same limit and rules, and no person is asked when one stops it: it finishes its
plan without the task, asks the plan above with `checkpoint`, or ends
`blocked`. So its skip is never refused for the limit, and running a skipped
task again is one more retry of it. Its edits are held to the same count, and not to
the oscillation guard: a task it removed may be added again, as a retry. A
Continue from above is to it what the user's start is here: the count begins
afresh, and the plan above has spent one of its own retries on it.

**A retry's note.** A fresh `retry_task` from the supervisor, or from a
planner turn, may carry a `message`: a note for that attempt, saying what to
do differently: for a task that failed or waits on a person, or one stopped
and on hold, whose next start is the attempt it is for. It is stored with the
attempt (`retryNote`) and given to the runner with its brief under a heading
that names it the supervisor's (or the planner's) note for this attempt, with
the task's prompt unchanged. The next attempt starts without it. A fresh
retry's answer, in an isolated run, says the attempt starts from the
integration tip and names the branch the earlier attempt's unlanded work was
kept on, since a note can only point at what the new worktree holds; a
stopped task's own answer says `retry_task` from `session` goes on with that
work in place (ADR-0018, K1). A user's retry reads no message, a session retry has no new attempt to
carry one, and a script or delegated task has no brief to carry it, so a note
there is refused. An `edit_plan` that changes the prompt of a failed or held
task answers that the task still stands that way and needs `retry_task` to
run as edited: a model ending its turn on an edit alone left a run held. A
`message_task` from a model to a task that has run and not started its next
attempt yet is refused, saying so and that the note goes with `retry_task`: a
runner's message queue lives in its session, which that attempt does not have
yet, and an Act supervisor's message right after its retry was refused with no
word of the note.

The Act brief also says what a retry is for when a task failed part-way. When
its report shows part of the brief working and committed, with evidence that
the rest cannot be done from what the workspace holds, the supervisor does not
retry the same goal: it edits the task so its done criterion is what works and
retries it. A rest the report shows cannot be done gets no task: it is
recorded as a known gap, in the brief of the task that checks the whole and in
the supervisor's message to the user. A follow-up task is only for a rest that
can be done, and is given only that scope; once the run's last task has
ended, no task is added for a rest shown undoable unless new evidence makes it
reachable, while a follow-up for a rest that can be done still may be. It never
gives a retry a done criterion the retry's own limits
cannot meet, nor calls the rest solvable without evidence from the report. The
verdict is still the runner's `task_complete` on what the plan holds, and
nothing lands without a pass. Seen live: a retry told both to cap its search
at 45 minutes and that done meant fully green ran 117 minutes, committed the
same files again and never called `task_complete`. And: a narrowed closing
check landed in a minute, but the remainder, 28 tests two reports had shown
could not be derived from the repository, went to a new task with the original
goal, which failed after 36 minutes, a fix loop spent 14 more, and a task for
the same search was added after the run had ended.

### Failure handling: the run never depends on the supervisor

- **A wake-up turn has a timeout** of ten minutes. On a crash or hang the
  planner is restarted by its saved native session id (ADR-0009's resume path)
  and the turn retried once. A turn that does not end when stopped has the
  conversation taken back from it, and nothing it held lands, as nothing of a
  failed turn does: a planner turn writes nothing to the dialogue until the
  save that lands it, so there is nothing to undo. Its end is announced as the
  conversation is taken back, and nothing it streams or settles afterwards
  reaches a surface: a vendor planner restarts nothing, so the hung call
  settles whenever it does, while the retry runs. A plan scope that ends
  first — a new plan, another session adopted — discards the wake-up turn,
  its timeout and grace with it, so taking the conversation back never
  reaches the next scope's turn and no failure is counted. A planner turn that ends without a reply — a dead agent — is a
  crash here, not a note.
- **An outage is waited out, not counted out.** A call of the turn that fails
  on the network (a name that does not resolve, a connection refused, reset or
  timed out, "Can't reach the API server") is a provider failure
  ([ADR-0018](../runners/0018-structured-runner-transport.md) E1): it is tried
  again in the same turn after 30, 60 and 120 seconds before the turn counts as
  failed, and the retry with the planner restarted waits the same again. The
  bound is the two attempts, about seven minutes of backoff; an outage longer
  than that leaves the run unsupervised.
- **At the root's Act it keeps trying.** Nobody is there to turn it back on,
  so after the two attempts the turn is tried again after a minute, doubling,
  at most half an hour, for as long as the run is at Act, and a planner limit
  with no reset time is waited out the same way. What happens meanwhile waits
  for it. A Stop, a level change or a turn that lands ends the wait.
- **Otherwise the run goes unsupervised**: it carries on as Off, with a notice
  that says so, that the setting reads Off for this run, and that setting the
  level again in `/settings` turns it back on. Wake-ups not delivered are
  persisted, and what happens from then on is kept with them as it happens, a
  turn of its own for each event that would have reached it; they are handed
  over whole at the next successful turn or user message, so nothing that
  happened is lost to the conversation. The user's level set again lifts the
  stop, opens a turn on them at once, and at Act names whatever failed or held
  work back that the supervisor was never told
  ([ADR-0030](0030-global-run-settings.md)). At an Off the user chose nothing
  is gathered. A child has nobody else, so there it ends `failed`, its tasks
  stopped first (ADR-0056 M8). A child's questions go to its parent, not to a
  person.
- **A planner usage limit waits for its reset** as a runner's does (#84): the
  turn's wake-ups wait with its other inputs and go again in the planner's
  resend ([ADR-0044](../planner/0044-the-planners-usage-limit-waits-and-resends.md)).
  A turn whose change took its inputs as answered (ADR-0022 P2) has nothing to
  resend, but with the reset known the wait is armed all the same, so what
  arrives meanwhile goes at the reset and supervision goes on. Below the root's
  Act, a limit whose reset cannot be read leaves the run unsupervised.
- **Loading a session never opens a planner turn or starts execution.**
  Undelivered wake-up batches and user inputs are preserved for a new input.
  What the wake policy saved goes out once due and joins them, opening no turn,
  so a held failure or a run's end reaches the next input however quiet the run
  is; a run event joining it first wakes the supervisor as usual. Autorun applies
  to a new plan submission, never to opening a saved session.

### Usage limits

A task paused on a usage limit wakes the supervisor with its resume time. Under
Act it may move pending tasks to another allowed runner. That is a recorded
plan edit, and it cancels those tasks' scheduled auto-resume and makes them
ready for the next scheduler slot. Direct user edits follow the same rule.
Other tasks on the old runner keep their shared wait. Changing only the model
on the same runner keeps the resume because the limit belongs to that runner's
account. Moving a running task is refused like any edit to a running task.
Once the user says the limit has reset early, it may resume the task in its
saved session with `retry_task` from `session` (ADR-0018, U1). A pause is not
a failure, so no prompt or model change is asked of it and the resume does not
count against the task's retry limit; one that hits the limit again at once
waits for the user below Act, and is retried on the growing delay at Act
(ADR-0018), where two of the supervisor's in a row pause the next (*Loop
guards*).

### Merge at gates automatically

A global user setting, merge automatically in `/settings`
(`ordewell automerge` headless) ([ADR-0030](0030-global-run-settings.md)),
**usable with the supervisor Off.** When a task reaches a merge gate with
nothing else holding it back — approved, off hold, its dependencies met — Ordewell
runs Merge all itself, through the same queue as landings and the user's Merge
all. A conflict, or a dirty overlap in the user's tree, stops it with the tree
untouched (ADR-0014's preflight, unchanged); the gate then waits, as below,
with one notice and, if a supervisor is on and the user has to act, one
wake-up. The timeline records "auto-merged for task N".

**A gate merges whatever drives the run, or nothing does.** The merge comes
for a task anywhere in the plan held back by nothing but its gate, whether the
scheduler drives the run, a usage limit holds it, its tasks were started one at
a time, or a script `run_script` added waits at its gate. A merge that ends, a
verdict while other work runs, the setting turned on and a close's own merge
each look for such a gate again. No merge comes without a gate: a pause alone
merges nothing. A usage-limit hold starts no plan task before its reset, on any
runner, so while it lasts a gate merges only for what starts anyway: a queued
start (a `run_script` or the user's Start) or a user task done by hand. Every
other task is merged for at the reset, not before, so landed work stays
revertable until a gate needs it or the run ends. A running ops task still holds the merge, and is named.

**An added task waits for the user's Start first.** A task added since the
user ran the plan is not approved, so no merge comes for its gate: needs-you
lists it as waiting for approval (ADR-0053), never as a gate the merge hides.
Start approves it, and its gate is then handled as any approved task's: merged
by itself with the setting on, or refused naming Merge all with it off. A reply
or the planner's facts say a merge comes by itself only where it does.

**A stopped automatic merge is looked at again, at every level.** One stop
never turns automatic merging off for the run: it holds gate and end-of-run
merges only until what stopped it clears, then both merge again. Where every
block is a wrong branch, a merge in progress or uncommitted or untracked files
in the merge's way (git's own refusal included, in a lone repo too), or an
index another git process held locked as the merge began,
`MergeBlockWait` reads git again after a minute, doubling, at most half an
hour, changing nothing, and merges once it clears; the supervisor is not woken
for it. A conflict, a partial landing or a git error waits for the user: the
needs-you entry names the repo, the files and what to do, and on the same
schedule Ordewell reads the user's checked-out HEAD in each repo of the run
(one `rev-parse` each, against the HEAD read just before the merge) and tries
again once one in a repo it stopped in has moved. A fix the user makes is
seen at the next look, up to half an hour later once the schedule has grown;
the user's Merge all goes ahead at once, as before. Each
stop is said once: a retry that stops on the same repos, reasons and files
adds no notice, `isolation_merge` or wake-up, and keeps the schedule it was on.
With the setting off nothing of this runs.

**At Act outside Full, nothing merges runner configuration nobody asked for.**
While the integration branch holds a runner configuration path that landed and
no brief of the run names (ADR-0028), no automatic merge runs, the supervisor's
`merge_all` is refused naming it, and a notice at the run's end says so. The
user's own Merge all is not held.

This is a second, opt-in exit from ADR-0013's "never merged for the user",
beside `merge_all` under Act. Both are switched on by the user, once; without
either, the user's Merge all stays the only path.

The setting reads "merge automatically": at merge gates and at the end of a
run, so that a user who turned it on is not stopped at the end of the run
either:

- **The setting also merges at the end of a run.** With it on, when a run
  settles with landed work that is not merged yet, Ordewell runs Merge all
  itself, by the same route as a gate merge: the `onAutoMerge` observer, the
  "auto-merged" timeline entry, a notice and the `isolation_merge` broadcast.
  If that merge stops (conflict, dirty overlap, failure) the run is handed off
  to the user, and a supervisor that is watching gets an `auto_merge_stopped`
  event when the user has to act; once what stopped it clears, as above, the
  run's merge is made after all. The settings key is `mergeAtGatesAutomatically`. The run update the
  run's end wakes the supervisor with says where its landed work stands:
  merged into the user's branch, with nothing to merge, or waiting for Merge
  all. A live planner hears of the merge nowhere else.
- **Surfaces do not open the handoff while a merge is coming,** so the overlay
  never asks about a merge Ordewell or the supervisor is about to make. With
  auto-merge on, no handoff is sent unless the automatic merge stops. With the
  supervisor at Act, the handoff is sent marked as deferred to the supervisor:
  the TUI prints only its transcript line, and the VS Code card says the
  supervisor may merge it but keeps its buttons. If the supervisor's wake-up
  turn for the finished run ends without merging, the handoff is sent again
  unmarked, and the TUI overlay opens then.

### Out of scope

Spending limits and harness distribution (a separate design), delegation and
delegated tasks (#33), mandate inheritance (#23, #92), the escalation inbox
(#30). Below Act an escalated approval goes to the user through today's
approval card.

## Considered options

- **Rejected: wait for the mandate.** The run stays unwatched for the whole of
  #23's design, and the mandate would arrive with no seam to enforce it at.
- **Rejected: one on/off toggle (#27's original shape).** Some users want to be
  told, not acted for. Two consents need two settings; three levels is the
  fewest that hold both.
- **Rejected: the word "autonomous" for the level.** ADR-0001 uses it for runner
  permission modes, and the autonomy level (Full, Guarded) is a different
  setting. A Guarded session can have an Act supervisor.
- **Rejected: keep the between-batches queue.** A question about a running task
  is answered after it ends, and a wake-up about a failure waits behind the
  task that is still running. A queue for wake-ups beside the one for user
  messages would be two paths for one thing.
- **Rejected: defer a start behind the turn's held edit.** Previously adopted
  while a tool's edit was held until its reply ended: a start of a task the
  edit changed or added was judged against a preview of the plan, queued, and
  run again through the seam once the edit landed, told as not done when it
  did not. It made one start two decisions apart in time, a Stop had a queue
  to withdraw, and a reply that failed after the edit dropped both. With the
  edit committed as its call answers (ADR-0022, P2) the start reads the plan
  it changed and needs none of it.
- **Rejected: pause running tasks during a planner turn.** Their work is not in
  question. Holding only new starts is enough to keep edits from racing a
  spawn.
- **Rejected: apply edits to running tasks by stopping them implicitly.** It
  hides a stop inside an edit. The refusal says "stop it first", and the stop is
  then its own recorded action.
- **Rejected: enforce the level in the prompt.** A prompt is advice. The model
  that wants to retry will try; the seam is where it learns it cannot (#29,
  ADR-0008's `refuse` tier).
- **Rejected: let the supervisor Mark complete.** It would land work no
  evidence vouched for, with the model as the tie-breaker on whether it was
  done. A skip lets the run go on without the work instead, and lands none of
  it.
- **Rejected: a skip that marks the task complete.** The user's Skip did this
  until 2026-10-14: it landed the work as if vouched for, so "skip this, it is
  not needed" and "this is done" were one action with one effect.
- **Rejected: let any planner turn skip.** A plain planner turn the user did
  not let act would decide on its own that work need not be waited for.
- **Rejected: let `answer_approval` allow on the model's judgement.** It
  widens a task's mode after the plan set it (ADR-0001, #92), on a request whose
  text a runner wrote after reading untrusted material.
- **The supervisor never allows, at any level.** The design until 2026-12-02:
  safe, but at Act a request for `rm` of a build folder waited for a person who
  had left, with no time limit. The classifier is the narrow exception.
- **Rejected: a rate guard that lowers the run to Watch.** The design until
  2026-12-02: a run lowered overnight went unmanaged for the rest of it.
- **Rejected: escalate a checkpoint about an irreversible effect and leave it
  waiting.** The design until 2026-12-02: the supervisor still approves none,
  but at Act a rejection lets the task go on or end instead of holding a slot.
- **Dropped: the supervisor stays within what the user approved under Full
  with autorun too.** It was the rule until 2026-10-31. A task started by hand on
  a first plan that then failed woke a supervisor at Act which could do nothing
  but tell a user who had asked not to be needed. At Watch and Off nothing
  changes, and under Guarded or with autorun off it still holds.
- **Rejected: added tasks under Act wait for the user.** Safer against
  injection, but Act then stalls at every replan. Recorded as a choice for #23
  to revisit, not as safe.
- **Rejected: checkpoint answers are the user's alone.** Until 2026-10-24 a
  planner turn, the supervisor and autorun were refused `answer_checkpoint`,
  like the user's other controls. A runner that stopped at a checkpoint after
  noticing another process editing its worktree then had no one to answer it
  at Act: the supervisor's only tool was `answer_approval`, which covers
  runner requests, and it could only tell the user it could not answer. Act is
  the user's consent to the supervisor's judgement, and a checkpoint is a
  judgement; what stays the user's is the one on an irreversible or outward
  effect.
- **Rejected: let a planner turn in the user's turn answer checkpoints.** The
  user is present and presses Approve or Reject from the card, as with Merge
  all.
- **Rejected: `merge_all` in user-started turns.** The user is present and can
  press it; a merge by proxy adds a route to the user's branch for nothing.
- **Rejected: a separate supervisor model or process.** It would not know why
  the tasks exist, and the user would have two conversations about one plan.
- **Rejected: let a wake-up under Watch submit a plan, or edit one that has
  only research in it.** It would let a level the user chose so as to be told,
  not acted for, change what runs, and Watch would become Act for any plan that
  starts with research. Listing the reply as waiting on the user keeps Watch's
  consent and still lets an unattended run say where it stopped.
- **Rejected: a supervisor the run waits on.** A planner crash, hang or limit
  would stop work that does not need it. The run degrades to Off instead.
- **Rejected: auto-merge only with a supervisor.** Merging at gates needs no
  judgement — the preflight decides — and users who want it may not want a
  supervisor.

## Consequences

- The pending plan edit, its queue and the drain go. Surfaces stop listing
  edits above the input; a mid-run message is a planner turn like any other.
- The scheduler gains a start hold scoped to a planner turn, with release on
  every way a turn ends. A test must cover the failure path.
- The planner's MCP server gains `task_diff` and the execution tools; the API
  planner gains matching tool definitions. Both go through the command seam.
- Harness planners can now change what runs, not only the plan. The file-write
  and shell invariants of ADR-0008, ADR-0009 and ADR-0026 are unchanged: the
  planner still edits no file and its commands run inside its envelope. An
  effect happens only in a task: a task runner's, or the script task that
  `run_script` adds ([ADR-0035](0035-effects-are-consented-and-recorded.md)).
- A plan gains pending turns — the user's messages and the wake-up batches not
  yet delivered — and the run's `runSettings`. The level, retry limit, read
  budget and merge setting are global ([ADR-0030](0030-global-run-settings.md));
  older plans' values are ignored.
- Act with ops tasks can act on real systems unattended. The level picker says
  so; #23 owns the narrower answer.
- ADR-0013's "never merged for the user" holds unless the user opts in, once (ADR-0030).

## History

- 2026-10-11 — accepted.
- 2026-10-11 — the command seam and the planner's execution tools (#91), less
  `merge_all`: user-started turns only; the supervisor is refused until its
  levels land. Plan approval is kept on the plan as the tasks the user
  approved — every task when they execute it, and each one they start or retry
  themselves — and a Guarded start asks on the planner's approval card.
- 2026-10-11 — live planner turns implemented (`PlanTurns`); the pending plan edit queue, its drain and `modifyDuringExecution` removed.
- 2026-10-11 — the Watch level (`Supervisor`): wake-ups from run events, `usage_limit` coalesced per runner, run updates, the wake-up read budget, refusals at Watch, failure handling and persistence. Surfaces offer Off and Watch; a plan set to Act runs as Watch until Act's rules land.
- 2026-10-11 — the Act level: every execution command without asking, `merge_all` as a planner tool (refused in user-started turns), edits in wake-up turns (a whole plan refused), tasks the supervisor adds approved and marked `addedBy: 'supervisor'`, a moved task's scheduled resume cancelled, and the loop guards (`LoopGuards`; retry limit `supervisorRetryLimit`, default 2). Added: the user may lower a running supervisor at once, a start waits for the same reply's held edit, and a start of a failed task counts as a retry however asked. Surfaces offer Act, saying what it allows.
- 2026-10-11 — moved tasks become ready on their new runner through the same resume decision as direct user edits; same-runner model changes keep the wait.
- 2026-10-11 — supervision survives a daemon restart: the loop guards' memory (retries, failed-attempt shapes, the supervisor's edits, reported trips) and the wake policy's undelivered events, passes and wake-up timestamps are saved on the plan (`supervision`) and restored when it is adopted, so a debounced batch is still delivered and the guards hold at the point they reached. A user-started run still clears them.
- 2026-10-11 — the surfaces' execution buttons reach the seam as the user, so
  their actions appear in the timeline as the planner's and the supervisor's do:
  Execute plan (`run_plan`), Run task (`run_task`), Retry (`retry_task` from
  `fresh`), Continue (`retry_task` from `session`), Stop/cancel (`stop_task`),
  Stop execution (`stop_run`), a task message (`message_task`) and a runner
  approval's deny (`answer_approval`). `approveReview` approves every task in
  the plan, as executing it does. Force start past a merge gate, Mark
  complete/incomplete, Skip and the user's Merge all were left on their Session
  methods, which the seam had no command for.
- 2026-10-11 — final verification of the merged slices. A planner edit adopted
  after a failure is reconciled into the run instead of reloading the plan. A start deferred behind a held edit
  that never lands is dropped with a notice. VS Code's task-log message and
  Continue, and its Retry and Cancel task commands, reach the seam as the user,
  as the other surfaces' buttons do. The defaults are stated in the body: retry
  limit 2, wake-up read budget 12, wake-up debounce 5 s, wake-up turn timeout
  10 min, start-hold lapse 5 min, wake-up rate more than 6 in 30 min.
- 2026-10-12 — amended by [ADR-0030](0030-global-run-settings.md): the level,
  merge at gates automatically, the retry limit and the read budget become
  global user settings changed by chat commands, applied at once to the
  session they are typed in; Watch is the default; autorun starts a submitted
  plan.
- 2026-10-12 — merge automatically also at the end of a run, and the end-of-run
  handoff is deferred while an automatic merge or an Act supervisor's merge is
  coming (see "Merge at gates automatically").
- 2026-10-13 — run supervision has one owner (`RunSupervision`), and who opened
  a run travels with the call that opened it rather than being read from what
  else was in flight: the user's Execute while a supervisor's `merge_all` was
  still merging had continued the run before, its lowered level and the
  guards' memory included.
- 2026-10-14 — a failure blocks only its dependents instead of halting the run; run updates name the tasks a failure blocks, and the run's end counts them ([ADR-0034](0034-a-failed-task-blocks-only-its-dependents.md)).
- 2026-10-14 — a start deferred behind a held edit is judged before it waits, against the task as edited, and one refused once the edit lands is told to the user and to the planner's next turn. Seen live: an Act supervisor's retry of a task added after the user approved the plan was answered "Queued", then refused after the turn with nobody told.
- 2026-10-14 — `skip_task`: a verdict-less `skipped` state that lands nothing and releases dependents, for the supervisor at Act with a required reason; the user's Skip goes through it as the user instead of marking the task complete. Skips count against the retry limit of a task the supervisor retried, and the supervisor never runs a skipped task again.
- 2026-10-14 — a task paused on a usage limit is resumed early with `retry_task` from `session`, outside the identical-retry guard and inside the retry limit (ADR-0018, U1).
- 2026-10-16 — plan approval is read only from the approval record, never from the plan's display status. The plan keeps its own `approved` mark, set by Execute plan, signing off a review and autorun's start, beside `approvedTasks`; a user's start of one task approves that task, not the plan. A plan saved before the mark existed is read from its status once, as it is adopted. Seen live: VS Code wrote its dock status (`draft`) onto the Session's plan after a run that ended with failures, after a stop and on reload, and every planner and supervisor start was then refused as unapproved. Surfaces keep their display status to themselves.
- 2026-10-16 — in Guarded, a planner start in a user-started turn of tasks the user has not approved asks instead of being refused: the approval card names the tasks a yes approves, a yes approves them as Execute plan does and starts the work, and a no is declined. Every other refusal still comes before the question, a plan the user never executed is still theirs to execute, and the supervisor's starts stay within what the user approved. A start deferred behind a held edit — `run_plan`, and a start of a task the edit adds — is judged against the plan as the edit leaves it, and one that will ask says so in its answer. Seen live: `run_plan` after `edit_plan` added tasks answered "Queued", and was refused once the reply ended.
- 2026-10-16 — the user's Stop of planner work cancels every user message waiting for it, at any stage — at the planner gate, behind a live opening or a live reply — each caller told it was stopped; before, it did so only at the gate, and the stopped turn's release opened the next one. Wake-ups waiting behind a stopped live turn are not what the user answered, so they stay undelivered and go with the next turn something else opens (the user's next message or the supervisor's next wake-up), never off the stopped turn's release; at the gate they are the stopped turn's and go with it. A force send still keeps the queue (ADR-0023). Seen live: a message sent while the opening ran was answered after Stop, its `submit_plan` landed, and autorun started a task.
- 2026-10-16 — approval covers exactly what the user consented to, and leaves the plan with its task. A start approves the tasks it was checked against, taken at its last check — after any question — and recorded before it acts, never read again after it awaits; a yes on the Guarded card approves the tasks the card names and no others. The record stays keyed by task id and is kept continuous with the plan: every rebuild of the task tree — an edit's remove, merge or split, a whole plan that leaves a task out, a reconciled edit, a load, a fork — drops the approval of each id no longer in it, so a removed task's id, written again by a planner later, names a new task nobody approved. `Session.isApproved` is the one read, for the seam and the scheduler alike. A creation identity per task was weighed and not taken: a task an edit adds already gets an id the planner cannot choose, and an id a whole plan restates is the same task by the rules that carry its status, verdict and runner session across the rewrite (`keepExecutionState`, `stampOrigin`), so an identity would only mirror id continuity, at the cost of a new saved field on every task and surface. The one gap, an id that leaves and comes back, is closed where it leaves. A saved session loads with its approvals; an id whose task is no longer in it is dropped as it is adopted. Seen in an audit: Execute's spawn held while a planner edit landed approved the added task; and a removed task's id, brought back as an ops task with a new prompt, started on `run_task` with nobody asked.
- 2026-10-16 — the Stop generation: the user's Stop withdraws every start admitted before it and not yet claimed — one queued behind a held edit, one waiting on its card, one still opening its run — each kept as refused and said as not done, and counts them as work to stop. Every start claims its task at one point that checks approval, the Stop generation and a free slot together. Seen live: a `run_plan` queued behind an edit started the plan after the user's Execute and Stop; a Run sent beside Stop left the task running after Stop answered "stopped"; with one slot, two Runs sent at once both spawned.
- 2026-10-17 — a planner usage limit keeps the turn's wake-ups with its other inputs and sends them in the planner's resend at the reset, instead of the supervisor holding its own wait ([ADR-0044](../planner/0044-the-planners-usage-limit-waits-and-resends.md)).
- 2026-10-18 — the claim takes the task by id with the start's admission and reads the task as it stands, so a start that awaited its run opening runs the task as edited meanwhile; a conflict repair claims under the admission of the attempt whose work it repairs, rather than whatever Stop generation is current; a force start queued behind its dependencies waits for a planner turn's start hold, and the hold's release looks at the queue with or without a run.
- 2026-10-18 — a planner turn holds what it writes — its inputs, the skills the planner loads, its research subagents — until the save that lands it, so a hung or failed turn has nothing to undo, whatever was saved while it ran.
- 2026-10-18 — the user's own controls get commands at the seam: force start, Mark complete and Mark not done, interrupt, force sending or taking back a task message, cancelling a scheduled resume, a checkpoint answer and approving the review, refused to anyone but the user; the user's `answer_approval` may allow; a typed payload carries the full Merge all result and a force start's queued line; the user's Stop with nothing running is a quiet no-op; refusals are worded per actor.
- 2026-10-18 — VS Code sends every control, the task-log panel's answers to a runner's request included, through the seam as the user, and the chat stops writing notices that contradicted the timeline's line.
- 2026-10-18 — a hung turn's end is announced once, when the conversation is taken back, and nothing it streams or settles afterwards reaches a surface; a run update is told again after a turn that did not land an answer.
- 2026-10-18 — the daemon, the CLI and the TUI send every control through the seam as the user: the daemon's routes answer each command's line and carry a refusal as the seam worded it, the CLI sends a task reference as typed and prints that line, and the TUI drops the notices that repeated the timeline's.
- 2026-10-18 — every user control reaches the seam through `Session.execute`; the Session's per-verb control methods (Execute plan, Run task, Retry, Continue, Stop, Mark complete and not done, Resume now, force start, interrupt, approving the review, Merge all, the task-message and queued-message controls, a checkpoint answer and cancelling a scheduled resume) are gone, so a surface, the daemon's routes and the CLI's commands all take the one path, and `TaskOrchestrator.runTask` goes with them.
- 2026-10-18 — the seam reads a task reference from the user's controls as the CLI and TUI do, a unique id prefix included; a model's references stay id, label and title.
- 2026-10-18 — a plan scope that ends while a wake-up turn is out discards it with its timeout and grace, so its grace never abandons the next scope's turn or counts a failure there.
- 2026-10-18 — the Merge all payload carries the merge result alone; whether the merge closed the run is the Session's `run_closed` ([ADR-0013](../isolation/0013-worktree-isolation.md)), and the payload cannot say it another way.
- 2026-10-18 — loading a session keeps saved planner inputs and supervisor batches idle, without rearming the supervisor debounce.
- 2026-10-21 — a loop's check failing a round with rounds left is no attention event and no failure the guards remember; it wakes the supervisor once, when its loop runs out of rounds, and the supervisor neither starts nor skips it between rounds ([ADR-0045](0045-a-check-repeats-with-its-fix-until-it-passes.md)).
- 2026-10-21 — `run_script` joins the execution tools: the planner performs an exact effect itself as a script task, consented to by the card, the effect allowlist, autorun in Full or Act, and refused at Watch ([ADR-0035](0035-effects-are-consented-and-recorded.md)).
- 2026-10-21 — research reports wake the planner at every level under the originating authority; all automatic report turns share the persisted message limit (ADR-0037 R2, R3, R4).
- 2026-10-22: the level and its guards are set in `/settings` in the TUI and VS Code; the one-value slash commands are gone there, and `ordewell supervisor` stays headless.
- 2026-10-22 — automatic report turns are not bounded per user message: a report turn may start further research, whose report opens the next turn, and the chain is held only by the planner's judgement, the run's Parallel limit, `mayReport` and the user's Stop (ADR-0037 R4).
- 2026-10-22 — decided, not built: run updates carry a task's handoff ([ADR-0047](0047-structured-task-handoffs.md), #120).
- 2026-10-22 — implemented handoffs in run updates, with whole findings and a pull pointer (ADR-0047, #120).
- 2026-10-24 — the supervisor at Act may answer a checkpoint with `answer_checkpoint`, a planner tool of its own; a planner turn in the user's turn, the supervisor below Act and autorun are refused, a rejection needs a reason, and one that asks for the user's judgement on an irreversible or outward effect is escalated to them.
- 2026-10-24 — the daemon's per-control routes are replaced by one `execute-command` route (ADR-0006 S3); the seam's lines and payloads travel as before.
- 2026-10-24 — the approval record's rules live in one module, `ApprovalRecord`, and run on each change to the task tree rather than inside a save: a task that leaves the plan takes its approval, and a save only writes. Approval taken from a task is announced to surfaces as a plan update with a status, wherever the change was made. `Session.isApproved` stays the one read.
- 2026-10-24 — a start the Act supervisor asks for of a task its own edit adds waits for the edit instead of being refused as "tell the user".
- 2026-10-25 — Mark complete and Mark not done on an AI or script task are refused while a run could advance the task and otherwise need the user's explicit yes, in both directions; a manual task's sign-off is never held up by a run.
- 2026-10-26 — a planner's edit commits as its `edit_plan` call answers (ADR-0022, P2), so a start asked for after it goes through the seam at once against the plan as edited; the starts deferred behind a held edit, their replay and their "not done" notices are gone.
- 2026-10-26 — the run update at the run's end says whether its landed work is merged or waits for Merge all, and a Merge all after the plan's last isolated run closed merged is answered ok as nothing to merge, recorded nowhere, across a restart too (`mergedRun`). Seen live: an Act supervisor woken after the automatic Merge all at the run's end called `merge_all`, and the timeline said "refused: This plan has no isolated run".
- 2026-10-31 — under Full with autorun a supervisor at Act is refused nothing for a plan or task the user has not approved, and its start makes the plan approved ([ADR-0030](0030-global-run-settings.md)); Watch and Off do not change.
- 2026-10-31 — a supervisor's start or skip of a check between rounds is refused only while something will run it (ADR-0045 L7).
- 2026-10-31 — the user's Stop withdraws what was admitted before it even when it finds nothing to stop, and a plan whose start autorun owes is a run to stop ([ADR-0030](0030-global-run-settings.md)).
- 2026-10-31 — `run_plan` joins a run that is open with nothing live rather than starting it over: its failures and its usage-limit pause stand.
- 2026-10-31 — a planner's `run_plan` leaves what failed as it is; a supervisor's is still the retry its guards count.
- 2026-10-31 — the seam reads the mandate in place of `SUPERVISOR_LEVELS`, and answers as it did at every level ([ADR-0056](0056-a-mandate-narrows-down-the-tree.md)).
- 2026-10-31 — `WakePolicy` holds a failure and a task gone idle, a run update has a size cap, and the level's rules go whole once a context ([ADR-0057](0057-information-moves-by-reference.md) R4, R5).
- 2026-10-31 — what the wake policy saved goes out once due after a load and joins the saved inputs, opening no turn, instead of waiting in the policy for a run event that a quiet or finished run never sends.
- 2026-10-31 — the user's Stop stands the supervisor down until they start work again, at every level and through a reload, and what was held waits on the plan; their stop of one task holds back only what is about it, and a loop guard refuses the supervisor's start of it. Seen in review: a held failure opened a turn on a stopped run, which at Act could start it again.
- 2026-11-01 — landed work whose check has not passed holds the supervisor's `merge_all` and the automatic merges (ADR-0055 D9); a child's questions go to its parent, and what lowers a root ends a child (ADR-0056 M8).
- 2026-11-01 — a Stop reaches a subtree, tombstone first, and a child's claim reads its ancestors' ([ADR-0055](0055-a-delegated-task-is-a-child-plan-behind-the-runner-seam.md) D16).
- 2026-11-09 — a refusal of the user's own action names the action and the user's surface's control for it rather than a card or button, and a refused `merge_all` with automatic merging on says the merge happens by itself ([ADR-0030](0030-global-run-settings.md)).
- 2026-11-14 — below Act, a wake-up's reply that leaves nothing to run is listed as a `planner` escalation until the user writes; Watch still changes nothing ([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)).
- 2026-11-14 — a task running long, or whose runner compacted on its own, is an attention event, held as a quiet task's is (ADR-0018 W1).
- 2026-11-17 — a follower that cannot answer reads the run's end from `run_concluded`, sent once no closing turn can continue the run; `ordewell run` returns there.
- 2026-11-17 — the supervisor's checkpoint answer reaches the runner as its own, "the supervisor said yes for the user" or "no" with the reason, not as the user's (ADR-0025).
- 2026-11-17 — `run_concluded` is derived from state in `RunSupervision.settle()` and judged again on every change to it, a planner held on a limit concludes with `supervisorHeld`, and `ordewell run` waits at most `CLOSING_TURN_BOUND_MS` per end. Seen in review: a Stop of the closing turn's retry left the end open forever.
- 2026-11-17 — a Stop that parks the closing turn behind the user's next message concludes the run with `supervisorHeld`, and `ordewell run`'s bound does not count a user's planner turn the closing turn waits behind.
- 2026-11-17 — a fresh `retry_task` from a model may carry a note for the new attempt, which the runner reads with its brief and the identical-retry guard counts as a change; the guard's refusal names that, and an edit to a failed or held task's prompt answers that it still needs `retry_task`. Seen live: an Act supervisor refused an identical retry edited the prompt and ended its turn, leaving twelve tasks held.
- 2026-11-17 — a stopped task on hold takes a note on its next start too, and the note is given to the runner only, not claimed as shown in the log.
- 2026-11-18 — the wake a closing turn owes for a task it left failed or held with work waiting holds `run_concluded` until its turn is over, so `ordewell run` waits for it too.
- 2026-11-18 — what a closing turn left standing is judged once its retry is over too, so a closing turn that failed once still owes the wake, and the user's Stop of the closing turn or its retry owes none.
- 2026-11-18 — the Act brief narrows a task that failed part-way, with evidence the rest cannot be done here, to what works before retrying it, and a model's `message_task` to a task not started since it ran is refused naming the retry's note.
- 2026-11-19 — the Act brief records a remainder shown undoable as a known gap, in the closing check's brief and the message to the user, with no task; a follow-up task gets only a reachable remainder, and none is added for an undoable remainder after the run's last task has ended without new evidence.
- 2026-11-21 — a blocker reported in landed work is a held attention event, `landed_blocker` (ADR-0073).
- 2026-11-22 — a wake-up turn's call that fails on the network is retried on E1's backoff; what happens once the run is unsupervised is kept rather than dropped; the stop notice says the setting reads Off and names `/settings`; a usage limit after the turn's change, with its reset known, waits for it instead of ending supervision; and the user's level set again catches the supervisor up (ADR-0030). Seen live: two wake-up turns failed on `EAI_AGAIN`, a check then failed with four tasks waiting, and nothing reached the supervisor once Act was set again.
- 2026-11-23 — a fresh retry's answer names the integration tip it starts from and the branch holding the earlier attempt's unlanded work, and a stop's answer names the continue that keeps that work (ADR-0018, K1). Seen live: a fresh retry's note told the new attempt to build on commits that were on a preserved branch.
- 2026-11-23 — a run end that follows the one the supervisor was just told, from a run its own turn continued (a skip or retry) with nothing gathered in between and the same summary, is not told again: it woke the supervisor twice in a row with the same line. A retried task failing or passing again is gathered, so its end is told. A reload keeps the wake policy as decided: it is restored, and what it held goes out into the waiting inputs, so the saved policy is empty after it.
- 2026-11-24 — the opening's goal waits on the plan from its admission, so a session is saved and listed while its first turn runs, and one whose first turn fails or is stopped keeps its goal and the failure. Before it, the file was first written when that turn landed, and a first turn that failed saved nothing.
- 2026-12-02 — at Act the supervisor may allow what the request classifier allows, requests and checkpoints are denied after ten minutes, the wake-up rate pauses instead of lowering, failed wake-ups retry, and a blocked automatic merge is looked at again ([ADR-0078](0078-act-is-the-one-delegation-dial.md)).
- 2026-12-09 — the surfaces offer the user's Skip on a top-level task that has not started, outside a loop, an ops or script task's merge gate and a parent with subtasks left, asking once when tasks wait on it; the supervisor's rule is unchanged.
- 2026-12-11 — a merge gate is merged automatically whether or not the scheduler drives the run (a usage-limit hold, single starts, a script queued at its gate), turning the setting on merges an open gate, and a task added since the plan was approved waits at its gate for the user's Start, which approves it. Seen: a gate in a held or single-start run waited until the run ended, an added task at a gate was listed nowhere, and replies promised a merge that did not come.
- 2026-12-11 — a stopped automatic merge no longer stops automatic merging for the run: below Act too, a block the user's checkout clears is waited out, and a conflict, partial landing or git error is tried again once the user's checked-out HEAD moves where it stopped, each stop said once. Seen: one refused merge (a dirty overlap on 2 Dec, a repo on the wrong branch on 24-25 Nov) left whole runs unmerged.
- 2026-12-22 — a checkpoint's ten minutes at Act wait while the planner that must answer it waits on the plan above, and end with the attempt that asked: a retry inherited what was left of its last attempt's ([ADR-0056](0056-a-mandate-narrows-down-the-tree.md) M8).
- 2026-12-25 — a planner's answer to a checkpoint, a request or a task waiting for input counts only for what it was shown whole, and a person's checkpoint answer only for the question they were shown. Seen: a person rejected a question, the runner asked "May I drop the users table?", and the approval meant for the first landed on it.
- 2026-12-26: a supervisor's `run_plan` counts and checks only the retries it would really start, leaves the ones a guard refuses and starts the rest; a re-arming edit counts as the retry it is; a pass clears a task's retries, skips and reverted-edit memory, and what the user was told of them. Seen in a run days long: a watcher that had failed, was fixed and was running made each `run_plan` one more retry of it, until nothing else could start.
- 2026-12-26: the retry limit and the identical-retry guard hold a subplanner too, as ADR-0056 M10 said and the code did not; a start by `run_task` or `run_plan` counts also where the last attempt never got the status failed (its spawn threw, or it was stopped with no result), which had let a planner start it without end; and resuming a task paused on a usage limit no longer counts, with two resumes in a row into a limit still in force pausing the next for half an hour.
- 2026-12-28: the wake-up rate counts idle turns, with a far higher ceiling on all of them; a new question opens a turn in a pause; a pause outlasts a restart; and below the root the plan above hears of it. Seen: a subplanner whose four long subplanners each asked it something was woken 7 times in 11 minutes, answered two, raised two budgets, and was paused as the fourth question came, which lay for the whole half hour with nobody told.
- 2026-12-28: an alert about a task that is getting on opens no turn of its own, and one that points to trouble wakes at once (ADR-0057 R4).
- 2026-12-30: a merge the user asked for, one that stopped, and a run with nothing left are each said once, by the seam, to the person who reads it. Seen in a walk through the app as a new user: a refused merge was said three times in the terminal, once about "the user's checkout", with no next step, and a merge that went through twice on Desktop.
