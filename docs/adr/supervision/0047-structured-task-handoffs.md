---
status: accepted
implemented: full
amends: ["0022", "0029", "0037", "0045"]
note: "Settles #120 for flat plans; the hierarchy half stays with #34."
---

# 0047 — Every task ends with a handoff: a short summary, atomic findings and a way to pull the rest


## Problem

What one task found reaches the next as a freeform *Report*: the `summary` of
the *Completion call*, cut to 4,000 characters per direct dependency in the
dependent's *Prior task outputs*
([ADR-0022](../runners/0022-ordewell-mcp-server.md) V4). That has four faults,
found running adversary → fix → adversary plans
([#120](https://github.com/ordewell/ordewell/issues/120)):

- **The cut is blind.** It lands mid-sentence, usually inside the last of
  several findings, and the text it points at ("see the full report") is
  something a runner cannot read: a task token carries `task_complete` and
  `checkpoint` (and `run_command` on a read-only task), while `task_output`,
  `task_query` and `task_diff` belong to the planner's token.
- **Only direct dependencies are included.** A task three steps down never
  sees what the first task found, so the planner copies findings into later
  prompts by hand, which costs a planner turn and loses detail.
- **A finding is not addressable.** Nothing says "F3 of task 12", so a fix
  cannot say which finding it answers nor a later review which it re-checked.
- **A loop's check starts blind.** A check does not depend on its body
  ([ADR-0045](0045-a-check-repeats-with-its-fix-until-it-passes.md) L1), so
  the second round of an adversarial review never sees what the fix claims to
  have changed, nor what the review itself said last round.

## Decision

**Every task ends with a handoff: a short summary written for the next reader,
optional atomic findings and artifacts, a change task's commit message, and
an optional long report that is stored and pulled, never pushed. An AI task
authors it in `task_complete`; Ordewell derives one for a script task and a user task. A dependent is given
the summary and as many whole findings as fit; the rest is read with a new
`read` tool.**

### The envelope

`task_complete` takes `status` and `reason?` as before (ADR-0022) and a
handoff:

- **`summary`** (required, at most 1,500 characters): written for the next
  agent, not as a log. With a `commit`, it no longer repeats what changed and
  why: it holds the exact specifics the next agent needs (paths, symbols,
  decisions, interfaces, assumptions) beside the artifacts, what is left or open, and may be
  empty when there is nothing to add. Without one it says what changed too.
- **`commit`** (`{subject, body?}`): the commit message, written for a human
  reviewer: what changed and why. The subject is one line of 1 to 100
  characters (the contract asks for 72 or fewer, in the imperative mood), the
  body at most 500 characters, one to three lines on why. It counts only with
  `done`: with `blocked` or `failed` nothing lands, so it is dropped and the
  summary carries everything. Such a handoff is kept like any other and
  labelled with how the attempt ended, so a reader knows none of its work
  landed. Ordewell, not the author, decides a landed
  commit's trailers, so trailer lines in the body are removed, not refused: an attribution line in
  git trailer form with a hyphenated token (`Co-Authored-By:`,
  `Signed-off-by:`) or a `Generated with …` line wherever it stands, and a
  closing paragraph made only of `Token: value` lines, as git would read a
  trailer block. A body of one `Why: …` line is prose and stays. Only a change
  attempt's contract (fresh, continued or carried over) asks for it: an ops,
  read-only, research or script task commits nothing, and a repair resolves a
  merge. The commits Ordewell writes to land the task are written from it by
  `landingMessage` ([ADR-0013](../isolation/0013-worktree-isolation.md)).
- **`findings`**: atomic items, each with a `severity` of `blocker`, `major`,
  `minor` or `info`, a one-line `title`, a `detail` of at most 2,000
  characters, and optional `evidence`. Ordewell assigns the ids `F1` … `Fn` in
  the order given, so the author's order (most important first) is the
  rendering order and a finding is cited as `#12/F3`, which Ordewell pins to
  its attempt, `#12@2/F3` ([ADR-0057](0057-information-moves-by-reference.md)
  R1). Severity is
  advice to the reader. It is never evidence: it reaches `VerdictEngine`
  nowhere, and a `done` with a blocker finding is a `done`.
- **`artifacts`**: typed references to what the task produced, of the same
  four kinds as evidence. A read-only task's saved patch is a fifth kind,
  `patch`, which Ordewell adds from its own capture and the author never states
  ([ADR-0050](../planner-envelope/0050-a-read-only-task-can-hand-off-its-prototype-as-a-patch.md));
  it comes after the author's artifacts and outside their limit.
- **`report`** (at most 20,000 characters): the long form, for the reader who
  needs it all. It is stored in the attempt's log and is never put in a prompt,
  so the contract asks that a number a later task may need (a timing, a count,
  a size) sit in the summary or a finding, not only here.

**Evidence** is a typed reference, so a reader can check a claim rather than
trust it:

| kind | carries | checked |
|---|---|---|
| `file` | a path in the repository, optionally a line | lazily, when read |
| `commit` | a sha, optionally the repo (a group has several) | lazily, when read |
| `task` | a task reference, optionally a finding id | at the call |
| `url` | `http` or `https` only | at the call |

A `task` reference must resolve to a task of the plan, and a finding id to a
finding that exists of a task the producer may read (the readable set below);
the call is refused otherwise. A citation alone reads nothing, so it may name
any task: a slice names the sibling whose landed work it found broken, which is
how that reaches a fix
([ADR-0073](0073-a-blocker-found-in-landed-work-reaches-the-supervisor-while-the-run-can-still-land-a-fix.md)).
It is stored with the attempt it read, or that task's latest, since F numbers
restart per attempt (ADR-0057 R1). A `url` of any other scheme is refused, so no surface
renders a `javascript:` or `file:` link. A `file` or `commit` is a claim about
a tree the producer saw: the worktree may be gone when someone reads it, and a
commit may land after, so Ordewell does not check it at the call and a surface
shows one it cannot resolve as unresolved, not as an error.

Each reference string (path, repository, task reference, finding reference or
URL) is at most 2,000 characters, so the digest remains bounded even when
artifacts are outside the pushed text budget. Commit shas remain 4–64 hex
characters.

A handoff outside these limits (for a summary, title or detail, more than a
tenth over, since most were over by a few characters and up to there it is taken
whole) is refused at the call with a result naming the field and the limit, and the attempt stays open for the runner to resend it
(nothing is cut for the author: an author who is told learns, one who is cut
silently does not). Each refusal costs the runner a model call, so the
`summary` parameter's description, which it reads as it writes one, states the
limit, a target of about 1,100 characters well inside it, that a longer one is
refused, and that what to act on goes in `findings` and the long form in
`report`. Every limit is stated there alone, in the description of the field it
bounds: the completion contract says what a handoff holds, and the tool's
description that a call over a limit is refused whole. A refused summary is told its length, the limit, and to move the
detail into `report` or `findings`.

### What a dependent is given

Each direct dependency contributes at most 4,000 characters to the dependent's
*Prior task outputs*, built so: the commit first, its subject then its body,
then the summary, then the findings **whole**,
in the producer's order, each with its evidence references, stopping before a
finding that would pass the ceiling, reserving room for the closing pointer.
When findings remain, one line closes the block:
`+N more findings; read task #x`. Ordewell never cuts a finding, and never cuts the summary (it cannot exceed what a call is taken at). Artifacts are not part of
the budgeted text; a task that wants the next reader to start from one says so
in its summary. A task whose saved state has no handoff (a plan saved before
this decision, an attempt that ended without a completion call) falls back to
`outputSummary.report`, cut as it is today.

### Pulling the rest

A task token gains **`read({task, attempt?, include_report?, whole?})`**: the full
handoff of one task, from its attempt log, and its `report` when
`include_report` is true. Of a handoff the task's own first message carried it
answers with what that left out, the findings past the ceiling and the report,
and one line saying where the rest is; `whole: true` sends it all. A part is
left out only where the first message holds it word for word. It answers whole
once the session was compacted or cleared, for another attempt, for a delegated
task's report, in a continued session, and on a runner that does not itself say
when it compacts (an ACP agent), since the first message may be gone. It reads a handoff and nothing else: no transcript,
no tool calls, no diff, no command output.

The **readable set** of a task is itself, its transitive dependencies, and
every other task of its loop (ADR-0045): a check reads its body tasks, and a
body task reads its check and its fellow body tasks, whatever round each last
ran, since a round's fix builds on what the last round's review and fix found.
A task outside the set is refused, so the
read is scoped by the graph the plan already holds and a task cannot read a
sibling's work it was never given. Every call is recorded in the reader's task
log, with what it asked for, like any tool call. A read-only task's token has
it too (ADR-0046): it reads Ordewell's own record, not the tree. What it
returns is the producer's words, untrusted content for the reader as every
report is (ADR-0037 R3), and labelled so (ADR-0057 R3).

The planner is unchanged in kind: `task_query` returns the digest and
`task_output` the full handoff and the report, both under the planner's
existing read budget (ADR-0022 P3). `read` is not a planner tool, so the
planner's envelope (ADR-0008) does not widen.

### Where it is stored

The full handoff is one **`handoff` event** at the end of the attempt's
`.jsonl` task log ([ADR-0018](../runners/0018-structured-runner-transport.md)), so it is as durable as the attempt and goes with
the session. The plan keeps a **bounded digest** on the task: the summary, the
first 25 findings, the artifacts, the commit and `findingCount`, enough for
every surface and for a dependent's prompt without reading a log. The full findings and the
report stay in the log. `+N more` counts from `findingCount`. A retry or a
loop round is a new attempt with its own handoff, and the digest is the
latest attempt's. A restarted task clears its previous digest and output
summary before it runs; older handoffs remain readable by explicit attempt.
A `read` that names no attempt, of a task not running whose latest attempt
left no handoff (cut off by a stop, or retried and then skipped), returns the
newest attempt that did, and says so; a running task's old handoff is read only
by explicit attempt, never as if it were current: a skipped or failed task's last words
stay readable to its dependents and its loop.

### Script and user tasks

A task with no model still hands over. A script task's handoff is derived by
Ordewell from the evidence it holds: the exit status (or signal, or time
limit, or that it could not start) and the end of its output as the summary,
the bounded output as the report. A user task's is derived from the user's
action: that they marked it complete, and their note if they gave one. Neither
has findings, since Ordewell does not parse output into findings it cannot
vouch for. Both are rendered, stored and pulled as an authored one is.

### Loops close in both directions

ADR-0045's body task is given the check's handoff as its *Prior task outputs*
(the same rule and ceiling). The check's next round, if the check is an AI
task, is given **its own previous round's handoff** and the **latest handoffs
of its body tasks**, and is told that the body's claims are claims: it is to
verify them against the tree, not to repeat them. Its verdict still comes from
its own `task_complete`, never from a handoff (ADR-0022 V1). A script check has
no prompt, so it is unchanged.

### On the surfaces

The handoff is drawn, not just stored: the TUI and VS Code task views show the
summary, the findings with their severity and evidence, the artifacts and
`+N more` in expanded task details and task logs, not in collapsed plan cards
or rows; `status`, `run` and `status --json` carry the digest; the
planner's `task_query` and `task_output` return it; and the supervisor's run
update and a research task's report wake carry it rendered by the rule above,
the commit before the summary
([ADR-0029](0029-the-supervisor.md), [ADR-0037](0037-research-tasks-wake-the-planner.md)).
Wake-ups use the same 4,000-character ceiling, including omission and report
pull pointers; artifacts remain outside it. A surface reads the digest from
the plan and the rest through the same task log read as everything else.

Beside the author's words, a done task shows what its work changed as it
landed, which Ordewell counts from git and never takes from the author: the
files, and the lines added and removed, worded as a patch's row is
(`1 file, +1 -1`). Each landing merge is counted against the tip it merged
onto, per repository, in the isolation record; the landing hands the total to
the handoff as `change`, which only Ordewell sets, as it does a `patch`, with
the merge commits that landed the task, which its diff is read from after the
run closes ([ADR-0012](../planner/0012-the-task-query-read-channel.md)). The
row's handoff peek, the handoff in task details and logs, and the run
handoff's list of what landed (each repository's share in a group) show it;
a task that landed nothing shows none. Nothing compares the change with the
brief, since no model is the judge of one: the contract instead tells the
runner to leave content its brief does not name as it is, and to say so in
its handoff if it removes any.

## Key properties

- **Two readers, two texts.** The commit is for the human who reviews the
  change, the summary for the agent that builds on it; neither repeats the
  other.
- **The author writes it; Ordewell never summarises.** A
  second model summarising a first model's work is a second author whose
  mistakes nobody wrote, and a cut is no summary. The cost is that the author
  must write well: the prompt teaches the envelope and a refused call says why.
- **A handoff is not a verdict and not a report.** The verdict is the status
  `VerdictEngine` derives from the completion call. The report is the long
  form. The handoff is what the task tells its readers, and a reader weighs it;
  it is never evidence of the task having passed.
- **The push is bounded and the pull is scoped.** The prompt carries a fixed
  amount per direct dependency; anything more is asked for through the graph the
  plan already holds.
- **Compatibility is read-side.** A task saved before this has no handoff and
  is rendered from `outputSummary.report`. A runner told the old contract and
  sending only `summary` still completes: a summary within the limit is a
  handoff with no findings.

## Testing decisions

- The renderer is a pure function of a digest: tested for the cut falling
  between findings and never inside one, the `+N more` line, the fallback to
  `outputSummary.report`, and the ceiling per dependency.
- The `task_complete` handler is driven through the MCP server test seam and
  `FakeRunnerSession.reportComplete`, as the verdict tests are: the limits, id
  assignment, reference validation and that a refused call leaves the attempt
  open.
- `read` is tested against the readable set from plan graphs with a loop,
  asserting the refusal outside it and the task-log entry for every call.
- Loops are driven as `TaskOrchestrator.loop.test.ts` does, asserting what a
  second-round check and a body task are given.

## Out of scope

Hierarchy: reports across levels, references across plans and a board's sharing
are [ADR-0057](0057-information-moves-by-reference.md)'s. Cohorts (#38); raw transcripts as a
handoff or as readable through `read`; a model that rewrites, scores or
merges findings; and any new setting.

## Considered options

- **Hand runners the planner's `task_output`, `task_query` and `task_diff`.**
  Rejected: those reach transcripts and diffs of any task, and the planner's
  confinement (ADR-0008) is an envelope the runner's token does not have. One
  scoped read of a bounded record is the whole need.
- **Raise or remove the 4,000-character cut.** Rejected: every ancestor's
  words would then grow every descendant's prompt, and a larger limit still
  cuts blindly.
- **Cut a long report at the ceiling, as today, and point to the rest.**
  Rejected: the pointer led nowhere a runner could go, and a finding cut in two
  is worse than a finding left out with a count.
- **Parse findings out of the freeform report.** Rejected: reading structure
  from a model's prose is guessing, and a wrong parse is invisible. The author
  states the structure.
- **Let a model summarise, or rank findings.** Rejected for the reason above.
- **One summary for both readers, and a commit message made from it.**
  Rejected: an agent needs paths and symbols, a reviewer needs what changed
  and why, and one text serves neither; a message cut from the summary is a
  blind cut again.
- **Refuse a commit body with trailers.** Rejected: an attribution line is a
  harness habit, not a mistake worth a resend, and the trailers a landed
  commit carries are Ordewell's to decide.
- **Ask every task for a commit.** Rejected: an ops, read-only, research or
  script task lands no commit, and a field it is told to fill but nothing
  reads teaches it to write noise.
- **Push every ancestor's report.** Rejected: the prompt grows with depth. The
  push stays at direct dependencies and the rest is pulled when it is needed.
- **Keep the planner as courier.** Rejected: that is the fault, a planner turn
  and a lossy copy for what the graph already knows.
- **The author numbers its findings.** Rejected: authors miscount and collide
  across rounds; an id Ordewell assigns can be cited.
- **Severity decides the verdict, or retries.** Rejected: that makes the model
  the tie-breaker (AGENTS.md, "Verdicts come from evidence").
- **The whole handoff in the plan.** Rejected: a 20,000-character report per
  attempt per task grows the plan file the surfaces reload on every change. The
  log already keeps it at full fidelity.
- **Check `file` and `commit` references at the call.** Rejected: the worktree
  may be thrown away when the reader gets there (ADR-0046) and a commit may
  land after the claim; a call refused for a tree Ordewell cannot see would
  punish an honest author.

## Consequences

- A dependent three steps down can pull what the first task found with no
  planner turn, and a fix can answer "F2 of task 12".
- The completion call is no longer one free string: the prompt, the tool's
  schema and the surfaces change together, and a runner that sent a long
  `summary` is told to move it to `report`.
- A plan holds a bounded digest per task; the log holds the rest. Anything that
  reads a task's result should read the digest, not the log.
- CONTEXT.md's *Isolation handoff* keeps its meaning (the end of an isolated
  run); the new term is *Handoff* alone for a task's end, and each is named by
  its qualifier where both could be meant.
- `read` joins the task token's tools, so the tools table of ADR-0022
  changes, and a task's reach grows by exactly its readable set.

## History

- 2026-10-22 — accepted. Not yet implemented (#120).
- 2026-10-22 — `read`'s switch for the report is named `include_report`.
- 2026-10-22 — bounded reference strings to keep artifacts and the plan digest bounded.
- 2026-10-22 — implemented the completion envelope, scoped reads, loop context, derived handoffs and all surfaces (#120).
- 2026-10-23 — a change task's handoff carries its commit message, and its summary stops repeating it.
- 2026-10-24 — a fifth artifact kind, `patch`, which only Ordewell adds, for a read-only task's saved patch (ADR-0050).
- 2026-10-26 — task handoffs appear in expanded task details and task logs, not collapsed plan cards or rows.
- 2026-10-31 — a `task` reference is pinned to its attempt, and renders as `#12@2/F3` ([ADR-0057](0057-information-moves-by-reference.md) R1).
- 2026-11-01 — the tool is `read`, `read_task` an alias at the call; a runner's stated failure reason says whose words it is; a handoff across levels is ADR-0057's ([ADR-0057](0057-information-moves-by-reference.md) R2, R3, R11).
- 2026-11-01 — a board's sharing is ADR-0057's, as a handoff across levels is.
- 2026-11-09 — the contract asks a summary for decisions, interfaces, assumptions and what is open, and tells a runner to keep its own context lean.
- 2026-11-10 — the readable set is the whole loop across rounds; `read` falls back to the newest attempt that left a handoff, labelled with how it ended; measured numbers go in the summary or findings.
- 2026-11-17 — the `summary` parameter's description says a longer one is refused and where the rest goes.
- 2026-11-21 — a `task` reference may cite any task of the plan; a finding id stays within the readable set (ADR-0073).
- 2026-11-24 — a done task shows what its landing changed, counted from git; the contract tells a runner to leave content its brief does not name and to say if it removed any.
- 2026-11-28 — a summary is given a target of about 1,100 characters beside its limit, and its refusal says to move the detail into `report` or `findings`.
- 2026-12-08 — `change` also names the task's landing merge commits.
- 2026-12-28 — a handoff in `task_query` and `task_output` opens with the mark that its words are data, not instructions, as `read` already did, and gives each reference as text (`src/a.ts:42`, `#4@2/F3`) in place of an object. The sentence on where the report is went with each one: the tool's description says it, and only findings left out are named.
- 2026-12-28 — each limit is stated once, in the description of the field it bounds, and no longer in the completion contract or the tool's description too.
- 2026-12-28 — a summary, title or detail up to a tenth over its limit is taken whole; the limits told, and named by a refusal, stay.
- 2026-12-28 — `read` leaves out what the task's first message carried, unless `whole` is asked for or the session was compacted.
