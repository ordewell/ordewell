---
status: accepted
---

# 0012 — The task-query read channel: reading a task before rewriting it


## Problem

The plan block (`PlannerConversation.planView`), which a turn's message
carries whole or as what changed (T10), deliberately carries only short
fields — id, order, title, status, type, runner, model, mode, effort,
autonomy, deps. A twenty-task plan sent with every field would burn thousands
of tokens on content the model is not touching, so the block was built to be
cheap by construction: it never
carries a task's `prompt`, its `description`, its `userSteps`, a completed
task's `verdict` or `outputSummary`, or `userStoriesCovered`.

That left the planner with no way to ground an edit in what a task actually
says. "Tighten task 3's prompt" or "does task 5 still make sense given what
task 2's verdict says" name content the model has never read — the plan
block shows task 3 exists and what runner it is on, nothing about what its
prompt contains. A model asked to rewrite a field it cannot see either
fabricates plausible-sounding content (ADR-0001: the plan is supposed to be
the source of truth, not a guess dressed as one) or the user has to paste the
current text back into chat by hand, which defeats having a plan the model
can already see at all.

The same gap sits behind the runner/model catalog.
`PlannerConversation.catalogBlock` already states the *ids* in a turn's
message — once per live context, and again when they change (T10) — so an
edit can pick a valid `assignedModel`/`taskMode` without scrolling back to the
system prompt, but it caps at 100 models per runner and never carries a model's label, its
thinking-effort variants, or a mode's description — detail a query answer
carries in full, once, on the turn that actually needs it.

## Decision

**For API planners, a `taskQuery` reply kind** — `{"taskQuery":{"tasks":[...], "fields"?:[...],
"catalog"?:true}}` — structurally alongside the plan and `taskOps` envelopes
Ordewell already parses. `classifyPlannerReply` (`PlanRepair.ts`) recognizes
it and a malformed attempt (`broken_task_query`) the same way it recognizes a
botched plan or a botched edit: worth a corrective re-emit, not silence.
`TaskQuery.ts` owns the wire shape and the rendered answer, resolving each
reference through the one task-reference grammar every op and tool shares
(`resolveTaskRef`: id / `#order` or dotted `#order.sub` / bare order / exact
title); `PlannerConversation.drainTaskQueries`
owns the loop, the budget, and the injection.

A query is answered **outside** `repairLoop`, in its own small loop, before a
settled turn is ever handed to `applyTaskOpsTurn` or `applyConversationTurn`:

1. The planner replies with a `taskQuery`.
2. `Session` renders the answer — the full body of each named task, filtered
   to the requested `fields` (or every field, unfiltered), plus the full
   catalog if asked — from **live state**, and sends it back as the next
   user turn.
3. The planner reads it and replies again — with another query, with the
   `taskOps`/plan JSON for the edit it came to make, or with prose.

Steps 1–3 repeat until the planner stops asking. Nothing is written to the
plan by a query and nothing is persisted to `conversationHistory` — the
answer is context for the very next reply, not a fact worth keeping once the
turn moves on, so it is rebuilt from scratch on every single query rather
than cached or replayed.

## Key properties

- **One read contract, two transports (T1).** API planners use the `taskQuery`
  text envelope taught by `TASK_QUERY_PROTOCOL`. They also receive
  `task_query`, `task_output` and `task_diff` as function tools backed by the
  session handlers. Coding-agent planners use those MCP tools (ADR-0022,
  ADR-0025). Both
  read the same live state through the same validation and query budget.
- **Reads are free of the repair budget (T2).** `drainTaskQueries` runs before
  `repairLoop` is entered for the first reply, and is threaded through
  `first`/`resend` so a retried turn keeps draining too. A planner that reads
  a task and then fumbles its `taskOps` JSON still gets the two corrective
  retries that mistake is owed; charging the read against that budget would
  cost the model its chance to fix the edit it was trying to make correctly.
- **Reads settle even mid-run (T3).** A query mutates nothing, so it is
  answered mid-run as at any other time, before the turn settles. The edit it
  informs is checked when it applies against the tasks as they stand then: one
  aimed at a running or completed task is refused with a note (ADR-0029).
- **Budgeted, not unlimited (T4).** `MAX_TASK_QUERIES` (3) is the point past
  which every answer also carries `TASK_QUERY_ANSWER_OR_OPS`, an instruction
  to land the turn; `MAX_TASK_QUERIES_HARD` (6) is where the loop gives up
  and returns a message turn instead of answering again. Both budgets are
  per **user turn** (a fresh `ReadBudget` per `continueConversation` call),
  not per conversation, so a long chat is not throttled by its own history.
  A repeated identical query (`taskQuerySignature`) is treated the same as
  hitting the soft cap early — asking the same thing twice is a loop, not a
  read, and gets the landing nudge on the very next answer rather than
  waiting for three genuinely new questions to also arrive. A wake-up turn
  (ADR-0029) has no user message to bound it: it gets the wake-up read budget
  whole (`wakeUpReadBudget`, a user setting, 12 by default,
  [ADR-0030](../supervision/0030-global-run-settings.md)), and only its last read
  is told to land.
  One answer is bounded too: it stops at the task past `OUTPUT_TAIL_MAX_CHARS`
  and names what it did not read, so a long read costs a second question and
  loses nothing. The first task reads whole at any length, since a planner
  rewrites what it reads. A task named twice is read once. Both channels share
  this, in `readsInCap`.
- **Refusing to answer was rejected as the backstop (T5).** Unlike a `bash`
  tool call (ADR-0008, T5: "absent is denial"), a read that stops being
  answered is not a safe default here — the planner has no other way to get
  the detail, so silence just relocates the fabrication problem this channel
  exists to remove. The hard cap still answers the detail; it only forces
  the *next* reply to be an edit or prose, never a silent refusal.
- **Checked before the plan key, deliberately (T6).** `classifyPlannerReply`
  tests for `taskQuery` before it tests for the `tasks` envelope key, because
  a query's own body is `{"tasks":[...]}` too — an unguarded plan check would
  read every query as a botched plan attempt and spend a corrective retry
  fixing a reply that was never wrong.
- **Answered against the same catalog an edit is checked against (T7).** The
  full-catalog answer (`renderTaskQueryAnswer`'s `<runner_catalog>` block) is
  built from the allowlist-filtered models and the manifest modes — exactly
  what the assignment resolver (`resolveAssignment`) checks a following
  `taskOps` edit against. A refusal on the edit that follows can therefore
  never name something invalid that the read just told the planner was fine,
  or vice versa.
- **One validator, an actor parameter, not two rulebooks (T8).**
  `TaskEditValidator.validateTaskEdit(actor, ...)` is the shared checker
  behind both `applyTaskOps` (`actor: 'planner'`) and `Session.updateTask`
  (`actor: 'direct'`). The lock rule (no touching an `in_progress` or
  `completed` task) applies only when `actor === 'planner'`; well-formedness
  rules — dependency validity, the AI↔MAN type-coherence check — describe the
  task rather than who is editing it, so they run for both. See CONTEXT.md,
  "Direct edit vs planner edit."
- **Works before a plan exists (T9).** `catalog: true` needs no `tasks` array
  and no committed plan — it is legal on the very first planning turn, so a
  planner unsure what a runner offers can ask instead of guessing from the
  capped `<available_models>` block, before task 1 is even drafted.
- **The plan goes whole once per live context, then as what changed (T10).**
  A vendor planner keeps its message list and a harness planner its session
  ([ADR-0009](0009-coding-agents-as-planners.md), T3), so every block a turn
  sends stays in the model's context. The plan block — its `<current_plan>`
  lines and the read and edit protocol after them — goes whole to a live
  context that holds no intact copy. Past `PLAN_BLOCK_MAX_TASKS` it lists every
  unfinished task, then the 12 that ended last (`PLAN_BLOCK_RECENT_FINISHED`),
  counts the rest and points at `task_query`
  ([ADR-0057](../supervision/0057-information-moves-by-reference.md) R5). Every later turn sends a `<plan_changes>`
  block instead: the line, in the same format, of each task added or whose
  line changed since the turn before, a line naming each task removed, what
  runs and is locked now (or that nothing runs), and one line pointing to the
  protocol in the last whole block, and to `task_query` for a planner that
  has lost it. With nothing changed it says so in one line. A
  finished task that only leaves the list to make room gets no line, since
  nothing about it changed; one that has just finished, or was just skipped, is
  named once, listed or not. A whole block that does not list every task names
  above it each one it leaves out that differs from what the context may hold,
  and each removed. The fixed wording
  of a change block, what a running plan allows, how to read a task not listed
  and that last line, goes whole to a context once and in a few words after,
  the count of tasks not listed among them; that execution runs and which
  tasks it locks is said every turn. The whole block
  goes again when the list stands in another order than the planner would read
  out of its own copy (a reorder, or a new task put between others: a change
  block names no place), when a task's reference changed (one moved under
  another parent) and when saying what changed would take longer.
  The catalog block follows the same rule: once per live context, and again
  when it changes. A planner with Ordewell's tools gets the tools reminder in
  its place by that rule too, once per live context, since the reminder never
  changes and its system prompt already says to read the catalog just before
  submitting ([ADR-0022](../runners/0022-ordewell-mcp-server.md), L3).
  `PromptBlocks` owns what the live context holds of the blocks. A turn's
  blocks count as held only once it lands normally, so the turn after one
  that failed, was stopped, cut off or abandoned, ended on the planner's usage
  limit and is sent again
  ([ADR-0044](0044-the-planners-usage-limit-waits-and-resends.md)), or landed
  only after a corrective retry is sent the whole plan: its message may stay
  in the context unread. A new live context holds none of them: the opening, a
  replay from the transcript (after a reload, a planner switch, a harness
  planner's model or effort switch, a backend reset by a settings change, a
  refused resume), Ordewell's own compaction, a session reset. Nor does a
  context compacted in place: a harness agent's own compaction, which its
  adapter reports for the planner's context and never for a subagent's or
  another thread's, and a vendor planner's pruning or condensing of its
  history, a turn's own rounds included (`IAiService.compactions`). A vendor
  planner's model switch keeps its message list, so it is none of these.
- **A task's number is its own for good (T11).** `#order` is how the planner, a
  task's brief, a handoff, a message and the user name a task, so a number that
  comes to mean another task misleads all of them with no error. A number is
  therefore given once, never again, and says nothing of where the task stands
  in the list. `TaskNumbers` owns it:
  - *One rule for every change.* A task that stays under its parent keeps its
    number through an add, a remove, a merge, a split, a re-arm, a reorder, a
    rewrite, a reload and a fork. A new task takes the next number its parent
    never gave, and so do the result of a merge and the parts of a split, in the
    place of what they came from. Subtasks (`#2.1`) count within their parent,
    and a plan below (`1/2:#3`) within itself. Gaps, and numbers out of sequence
    after a reorder, are accepted.
  - *A plan that starts over goes on counting.* A `submit_plan` in the same
    session starts from the highest number used, since the conversation, the
    logs and the handoffs above it name the old tasks. A rewrite keeps the task
    whose id it restates. Planners give every plan the same ids (`task-1`), so
    where no task it shares an id with keeps its title or its prompt, the plan
    is a new one and its tasks get new numbers. A task that ran stays beside them.
  - *Nothing written is lost under a task that is over.* A rewrite leaves a
    finished, skipped or running task as it stands. So where the plan edits the
    old one and a task written with such an id differs from it in both title and
    prompt, it is a new task too. One that differs only in case, articles,
    plurals or punctuation is the old task, which does not run again;
    one word more or other keeps both. The reply names each new task that stands
    beside an old one, and each written one that was not taken, will not run or
    landed nowhere, since telling tasks apart is a guess. A loop's body goes the
    way of its check, and one added to a loop whose check passed lands skipped.
  - *A task kept as it stands holds no link to one that left.* Its dependencies
    and its loop's body lose what the rewrite left out, as at a removal, since
    the planner wrote neither.
  - *Nor is an id given twice.* What a task did, handed over and was approved
    for is kept by its id, so a new task written with a used one lands under
    another (`task-1--2`), and takes over nothing of the old task. So does one
    whose id reads as a number, since `5` must name one task whoever says it.
    The reply says which, and a plan that writes `task-1` again means the latest
    task it was written for. A saved task that has such an id keeps it, and the
    id is read first. In a plan written as text over another, `#5` is the number
    that was shown, never the id `task-5`.
  - *Place is the list's.* The order of the saved `tasks` is what a reorder
    changes, what the scheduler starts first and what the surfaces draw. Where a
    list is sent in two parts, finished and not, each task carries its
    `position`. A rewrite that keeps any task lands in the order it was written;
    only a plan that keeps none is listed dependencies first
    (`PlanGraph.listDependenciesFirst`). A task may be listed ahead of what it
    waits for.
  - *A number whose task is gone is answered.* The plan saves `taskNumbers`: the
    highest number given, and for each number no task has now its title and what
    became of it. `wait_for`, `read`, `apply_patch`, a handoff's references,
    every planner tool and edit, the execution commands and the CLI and TUI say
    `#3 was "Deploy", which was merged into #7 "Ship".`, never "not found" alone.
  - *Old data and old readers.* `order` stays the saved and sent field, so an
    older app or phone shows and resolves the right task, listed by number. A
    session with no `taskNumbers` keeps every number it shows and is listed by
    them once, as every surface listed it. A daemon older than this numbers a
    plan by its places again as it edits it.

## Live output field

A query's `fields` may include `output`: the
recent clean-rendered tail of a task that is running right now, answered from
`Attempts.liveTail` (the in-memory capture every runner session
feeds; the same render the VS Code task card reads). The query carries two
top-level options — `outputLines` (default 80, hard cap 400) and `outputSince`
(an offset a previous answer's `nextOffset` reported, so a follow-up read
covers only what came after it) — and the answer is kept within a character
budget, with an over-long tail trimmed from its oldest lines and the trim
stated. A task that is not running is answered with a pointer to its
`outputSummary` and `verdict` instead of a stale tail, because those fields
already own how an attempt ended. The protocol prose (`TASK_QUERY_PROTOCOL`)
teaches the field and names its use: diagnosing a task that looks stuck
mid-execution, before the planner spends a turn guessing or re-prompting the
user.

The read channel keeps these boundaries:

- **ADR-0008's envelope is unchanged.** No new filesystem path or path
  carve-out. API planners use the task-query envelope and coding-agent
  planners the MCP read tools, sharing one read contract (T1), answers through the
  same budget machinery (T4), and hands the planner only output Ordewell
  itself captured — nothing on the filesystem the planner's confined
  `bash`/`read_file` surface would otherwise reach.
- **The file-path approach from issue #3 was rejected.** Disclosing a per-task
  log file's path to harness planners (the issue's pragmatic path) would have
  (a) pointed a confined planner at `.ordewell/`, an explicit carve-out of
  ADR-0008's path confinement that needed its own stated decision and would
  have leaked log paths to a model that then reads them with its own un-audited
  tools; (b) made file reads diverge from the shared captured-output channel;
  and (c) put the read
  outside the query budget, which is what keeps a planner from paging output
  forever on the user's tokens. The envelope answer is bounded by construction;
  the file answer was bounded only by convention.

The `nextOffset` in an answer is the total output received so far, so a
planner that pages with `outputSince` never re-reads; lines older than the
tail's line cap (or trimmed for budget) are not recoverable through this
channel — the tail read is a diagnostic window, not a log archive, and
`outputSummary.logTail` remains the durable record.

Under worktree isolation (ADR-0013) nothing about the read changes: the capture
is kept per task, not per working directory, so a task running in its worktree
reads exactly as one in the workspace root, and one whose merge conflicted has
ended its attempt and is answered like any other task that is not running — a
pointer to its `outputSummary` and `verdict`, with `[awaiting_user]` in its
header. The answer does not name the conflict; the user's surfaces do.

## Saved logs and task diffs

`task_output` keeps its live-tail/outcome answer when `attempt` and `kinds`
are absent. Either option selects the saved structured task log: `attempt`
names its saved number (default latest), and `kinds` filters by `TaskLogEvent`
type, including tool calls and results, messages, errors, approvals and usage.
The answer lists available attempts and renders events as compact text. `since`
and `nextOffset` are character offsets within that filtered text. Line and
character caps bound each page; a truncation marker names the next offset,
including when one event spans several pages. Content already omitted when a
tool result was saved cannot be recovered.

`task_diff` lists files with change stats and a repository path on every entry.
`path` reads one literal repo-relative file patch, with optional `repo` selecting
its repository. File lists and patches use the same bounded pages. An isolated
task records each repository's starting integration tip and its task branch tip
before landing removes the branch; comparison uses those commits, or the live
worktree while it remains. Predecessor and concurrent landing changes therefore
do not enter the task's diff. Untracked files are included while the worktree
exists, and linked/shared paths and Ordewell state paths are excluded. Older
records without a starting commit report the missing evidence. Shared runs
without task-specific recorded changes report that a diff is not available;
the workspace's current diff is never attributed to one task.

Once a run has closed, its records and task branches are gone, and a completed
task is read from the merge commits that landed it, which its handoff keeps
([ADR-0013](../isolation/0013-worktree-isolation.md)): each against its first
parent. They are read only while the checked-out HEAD holds them. A landing
discarded, reset away or left on another branch is named, with the command that
shows it, and never shown as the user's. A verdict reads none of this.

Only a read that failed is a failed call. A task with no diff to give, because
its run is shared, it is read-only or ops, it has not started, or its landing
cannot be attributed, answers `available: false` with a `cause` and a `reason`
and no error, so no surface shows an expected state as a failure.

Both tools use the same handlers and read budget for MCP and API planners.
These reads disclose captured logs and task-owned git changes, never log file
paths or an arbitrary filesystem read. Git reads disable external diff,
textconv, clean/process filters and fsmonitor, and do not update the index.
ADR-0008's exploration envelope is unchanged.

## Considered options

- **A separate API-only `read` tool (M1).** Rejected: a backend-specific
  read contract would split what each planner can inspect. Both transports now
  use `task_query`, `task_output` and `task_diff` with shared handlers and
  validation; the API text envelope remains on the same budget.
- **Only text envelopes for coding-agent reads and edits (M2).** Previously
  adopted while MCP injection was absent; rejected now because the injected
  server provides `task_query`, `task_output`, `task_diff`, and validated edits (ADR-0022).
  The text read channel serves API planners; coding-agent planners require
  their connected tools (ADR-0025).
- **Silently coerce an invalid model/mode instead of refusing (M3).**
  Rejected. The resolver's landing pass (`resolveAssignments`) is the safety
  net for a plan that lands with nobody to answer a refusal (a plan committed
  with a stale catalog, for instance) — replacing a bad id with the
  allowlist's model, its effort carried to the nearest level, and naming the
  change is the right move *there*, where there is no model on the other end
  of a repair loop to ask. For an edit, a planner mid-edit gets the refusal
  instead: it names the runner and the bad id and comes back
  through the same corrective retry every other rejected edit uses. Coercing
  quietly would let a plan drift onto a model the user's allowlist forbids
  without either side ever being told it happened.
- **Require every task referenced inside one batch to carry a real UUID,
  including tasks the batch itself creates (M4).** Rejected. An `add` op's
  task does not have an id yet when a later op in the same batch wants to
  point at it — "add a task, then make the next one depend on it" is one of
  the most ordinary edits a planner makes. Forcing the model to invent an id
  up front (and Ordewell to trust an LLM-minted UUID isn't already taken) or
  forcing a round trip to learn the generated id after the `add` op is
  smaller and slower than the model an ordinary edit needs to be. Batch
  `handle`s solve exactly this: any unused name, valid only forward-declared
  within its own batch, resolved before any op runs and rejected outright if
  a later op tries to reference one that has not been defined yet.
- **Inline every task's full body in the per-turn plan block, always (M5).**
  Rejected — this is the cost this channel exists to avoid. A twenty-task
  plan resending every prompt, every set of user steps, and every verdict on
  every single turn is thousands of tokens paid on turns that touch none of
  it. The query channel pays that cost only on the turns that actually need
  the detail, and only for the tasks named.
- **No budget on reads (M6).** Rejected: a planner that misreads the protocol
  or gets stuck in an edit it cannot resolve would otherwise read forever
  with nothing to stop it. The escalating-insistence design (soft cap nudges,
  hard cap forces a landing message) was chosen over an outright refusal
  past the cap specifically because refusing reads as a hang the model has no
  way to escape (T5) — the alternative of simply cutting the model off was
  rejected for the reason ADR-0008 already established for `bash`: an
  unanswered request is worse than an answered one that comes with a nudge.
- **Send the whole plan block, and the catalog, in every turn (M7).** The
  design until 2026-10-23. Dropped: the live context keeps every copy, so the
  planner's context grew with turns times plan size, and every supervisor
  wake-up ([ADR-0029](../supervision/0029-the-supervisor.md)) and research
  report ([ADR-0037](../supervision/0037-research-tasks-wake-the-planner.md))
  added another whole copy while a run went on. A change block costs a turn
  only what changed, and the whole block still goes wherever the planner's
  view may be stale (T10).
- **Sort dependencies first after every edit (M8).** The design until
  2026-12-25. Dropped: adding "Resolve" ahead of a waiting "Release" gave
  "Release" the number 500 and "Resolve" the 499 it had held; a park then
  moved tasks again, and a task that called `wait_for` with "#499" waited for a
  third one. The sort also refused any edit it could not make without moving a
  task that had started.
- **Renumber on a removal, a merge, a split, a rewrite and a reorder, and
  refuse a number that moved (M9).** The design of 2026-12-25 for the changes
  T11 did not cover then. Dropped within a day: only a running task's `wait_for`
  could be guarded, from memory, and a brief written before such a change and
  started after it still named another task.
- **A second field for the permanent number, `order` left the place (M10).**
  Rejected: every older app, phone and saved reference reads `order` as the
  number, so each would show a number that names another task.

## History

- 2026-09-24 — live output field added.
- 2026-10-09 — aligned with [ADR-0025](../runners/0025-structured-only-runners.md).
- 2026-10-11 — saved attempt log reads and task diffs, paged through the shared read budget on both planner transports.
- 2026-10-11 — mid-run edits are applied or refused at once, with no queue for a read to wait behind ([ADR-0029](../supervision/0029-the-supervisor.md)).
- 2026-10-11 — T4: a wake-up turn spends the plan's wake-up read budget in place of the per-user-turn caps ([ADR-0029](../supervision/0029-the-supervisor.md)).
- 2026-10-13 — references resolve through the shared `TaskRefs` grammar, which reaches subtasks by their dotted label.
- 2026-10-18 — an edit's model and mode are checked by the assignment resolver, which every writer calls, rather than by `TaskEditValidator` (T7, M3).
- 2026-10-23 — T10: the plan and catalog blocks go whole once per live context, then as what changed (M7).
- 2026-10-25 — T10: a vendor planner condensing its context in the middle of a turn ([ADR-0002](0002-planner-as-conversation-loop.md)) counts as a compaction, so the next turn is sent the whole plan.
- 2026-10-31 — T10: the plan block has a size cap, past which it lists live and waiting tasks, a count of the rest and a pointer (ADR-0057 R5).
- 2026-11-01 — the runner's tool is `read`, with `read_task` an alias at the call ([ADR-0057](../supervision/0057-information-moves-by-reference.md) R11).
- 2026-11-02 — T4: one answer is bounded, stopping at a task and naming what it left unread, and a task named twice is read once.
- 2026-12-08 — a completed task is still read after its run closes, from its landing merges, and a task with no diff to give answers `available: false` instead of an error. Seen live: an Act supervisor asked after the automatic Merge all, and the user was shown a red "this session has no isolated run".
- 2026-12-23 — T10: a change block's fixed wording goes whole once per context, then in a few words.
- 2026-12-25 — T11: adding a dependency moves no task, so a number keeps its meaning (M8).
- 2026-12-25 — T11: a number is given once and never again, and a task's place is kept apart from it (M9, M10).
- 2026-12-28 — T10: past its cap the plan block lists the unfinished tasks and the 12 that ended last, not the oldest finished ones, a finished task leaves the list without a line, and how to read one not listed is said once per context. On a long plan the oldest finished tasks filled most of the list, and each new task pushed one out and each finish pulled another in, a line each time.
- 2026-12-30 — a completed task's read says where its landed work is (`landed`: waits to be merged, merged, discarded, reverted, or merged and taken out again; absent where git cannot tell), as the line a turn carries does (ADR-0013).
