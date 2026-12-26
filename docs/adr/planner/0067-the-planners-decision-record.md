---
status: accepted
amends: ["0002"]
---

# 0067 — The planner keeps a decision record, and a checkpoint is seeded with it

## Problem

A **Compaction** or an automatic **Context compaction** replaces everything
before its cut with one prose summary (ADR-0002). The summary is asked to keep
the goal, decisions, constraints and open questions, but it is the model's
paraphrase written at the moment of the cut: a constraint the user stated forty
messages ago comes back reworded or not at all, the reason behind a decision is
dropped as detail, and an option ruled out early is proposed again after the
restart. The longer a planning conversation runs, the more of what it settled
rests on summaries of summaries. Nothing the planner decided was held anywhere
but the conversation itself.

## Decision

**The planner writes a decision record as it goes, through a `record` tool, and
every checkpoint seeds the next context with the record, the user's constraints
verbatim, and a short "where we are" summary of only what the record does not
hold.**

The record lives on the plan (`decisionRecord` on `LegacyPlanState`), persisted
with it and broadcast with it. An entry is one of four kinds, each with an id by
kind and number:

| Kind | Id | Holds |
| --- | --- | --- |
| `decision` | D1, D2, … | What was decided, and its `why` (required) |
| `constraint` | C1, … | The user's own words, verbatim |
| `rejected` | R1, … | The option ruled out, and its `why` (required) |
| `question` | Q1, … | What is still open |

An entry may name the earlier ones it `supersedes`, one or several, so related
entries merge into one. A question is closed in the call that records its
answer, by a decision superseding it. The same tool also retires an entry that
needs no replacement, by its id and a one-line reason. Nothing is reworded or
deleted: a superseded or retired entry stays on the plan, a retired one with its
reason and the time, and drops out of what a fresh context is told. The planner
reads the closed entries on demand with `task_query`'s `closedRecord`.

A decision records what constrains future choices, and why. Status, statistics,
release announcements and lists of task numbers belong in the summary. The tool
description and the planner's prompt say so.

The planner is told the record the way it is told the plan block (ADR-0012
T10). It sees the standing entries whole once per live context, in a
`<decision_record>` block grouped by kind. After that it sees only the entries
and retirements it did not make itself in that context, in a
`<decision_record_changes>` block. What it recorded itself it was answered with.
An entry it holds is told as closed even where the one that superseded it was
closed since. An API planner's cleanup is not its context's own: where the
summary after it fails and that context goes on, the next turn tells what the
cleanup changed, and again what the planner recorded after it. A
checkpoint's notice restates the standing record whole, so the context the
checkpoint starts already holds the record. The checkpoint stores how many
entries the record had and how many of them were retired (`checkpoint.record`,
`checkpoint.retired`). The next turn tells only what came after those.

**Every checkpoint opens with a cleanup of the record**, in one turn with no
other job. It is shown the standing record with its ids, its size and the budget,
and is asked to retire what no longer shapes a future choice and to merge
related entries, aiming under the budget. It may add an entry only to supersede
others. An API planner's cleanup is a turn outside its live context, offered the
`record` tool alone and shown the current plan and the newest of the user's
messages. A harness planner's is a hidden turn of its agent, whose tool list was
fixed when its session opened, so Ordewell refuses each of its other tools for
that turn. The summary then follows of what the cleanup left.

Then the summary turn is given the record and told it is restated whole beside
the summary, which repeats nothing the record holds and covers where things
stand and what the record lacks. The checkpoint's notice is the record, then
`Where we are:` and the summary. The same steps make every checkpoint:
the user's `/compact` on any backend, and an API planner's automatic compaction
at 90% of the window. When nothing in the record stands there is no cleanup, and the notice is
the summary alone.

## Key properties

- **Below the root only a person's own message counts.** A child plan's goal and the answers
  it gets are the plan above's words, so they back no `constraint`; one a person watching it
  sent does. The user's constraints reach a child as pins, and need no entry there
  ([ADR-0057](../supervision/0057-information-moves-by-reference.md) R12).
- **A constraint is the user's words (R1).** A `constraint` entry is refused
  unless its text is, whitespace aside, one or more whole sentences or whole lines
  of one of the user's messages, the open turn's included, with an ellipsis only
  between whole sentences. A piece of a sentence can say its opposite: "skip the
  review" is cut from "You must never skip the review." A paraphrase must be
  recorded as a decision. What ends a sentence or a line is judged in
  `wholeSentences.ts`, and in doubt nothing does, so the longer unit is asked for:
  - A full stop, question or exclamation mark, or their like in other scripts,
    ends a sentence only before a space (CJK ones need none), outside quotes and
    brackets, and not after an abbreviation; with a small letter or a digit next,
    nor after a word of under four letters, nor past a closing quote. A mark
    standing alone ends one only before a capital. "..." ends none. A quote may
    leave off a final full stop or exclamation mark, never a question mark.
  - A line ends one, unless it ends at a comma, semicolon or dash, is a list item
    that runs on, or looks wrapped: it has no stop, and it is 60 columns wide or
    more, or a small letter follows it where it opens with a capital or the next
    line ends in a stop, or a letter with no capital form follows and ends in one.
  - A list mark may be left off, but not one that says something, "❌". A quote
    starts no further in than what it is said under: a line ending with a colon,
    a heading or bold title, or an unfinished line a list hangs from. That governs
    the list or paragraph after it, and further lone unfinished lines. A quote
    does not end on the lead-in either, which would leave out what qualifies it.
  - The refusal names the whole sentences the quote is cut from, to send instead.
  - The same holds for the quote that replaces a constraint. An entry recorded
    before stays as it is, a piece of a sentence or not.
  - A constraint holds up to 2,000 characters, other entries 600, since a sentence
    cannot be shortened.
- **A batch lands whole or not at all (R2).** One call may add several entries.
  If any one is refused, none is kept and the answer names each fault by its
  position, so the planner never reconciles a half-written batch.
- **The record is the open turn's (R3).** Only a planner tool call bound to the
  open turn records. Each entry carries `at`, the transcript index where that
  turn's user message lands. A rewind or fork cut before that index drops the
  entry with the turn (`recordBefore`), and a fork copies the whole record.
- **No secret's value is kept (R4).** Text and `why` go through the summary
  redaction (`redactSummaryText`, ADR-0061 P1) after R1's check has read the
  raw words. A constraint's `source` holds a length and a fingerprint of its
  message, never words of it, and stays in the session's file.
- **The record is bounded (R5).** It holds at most 150 live entries. Past that,
  an addition is refused, judged on what its call would leave live, and the planner is told to supersede or retire what no
  longer stands: a superseding entry replaces a live one, so it is never refused,
  and closed entries, which no fresh context is told, do not count. This is the
  last backstop behind the budget.
- **The record writes nothing but the plan's own notes (R6).** It changes no
  task and needs no consent, so every planner is offered it: harness planners
  as an Ordewell MCP tool with the read-only hint the other planner tools
  carry, API planners beside the task-read tools. A wake-up turn at Watch
  may record too.
- **Only the user's words or the end of the work close a constraint.** A
  constraint is never merged, nor superseded by anything but another constraint
  quoting a later message of the user's, never the message it came from (the
  next property). It is retired only with a cause:
  `replaced`, whose reason must quote a later message of theirs, or `ended`,
  whose reason names the work it governed. The quote is checked; that the work
  ended is the planner's judgement, kept with its reason.
- **A constraint remembers the message it came from.** That message, its source,
  is the last one that holds its words as it is recorded: the message the turn is
  answering, or the older one it quotes, also in a wake-up turn or a cleanup,
  which answer none. The entry keeps a mark of it (`source`,
  `constraintSource.ts`): its place, and the length and fingerprint of its text
  with whitespace squeezed. A failed turn drops its message, and a usage limit or
  a context pause sends it again elsewhere, so neither its place nor its words in
  the transcript can tell it afterwards. The source sent again never closes the
  constraint. Any other message in its place or after it is later, even one that
  repeats the constraint's words. Later means later in the conversation, not by
  the time it was sent: a message that waited while a newer one was answered
  counts as the later of the two.
  - *Several messages in one turn.* Messages that waited together are answered as
    one, so all of them are the source, and none is later than another. Each is
    marked by itself, since one may be sent again without the others, but only
    when the constraint is recorded in that turn: recorded in a later one, it is
    marked with the joined text as one message. Going back to an earlier message of
    the same joined turn needs new words, since that message sent again is the source.
  - *The source joined with others.* What waited on a limit goes with what the
    user sent meanwhile, as one message. A quote that lies wholly in the lines that
    are the source sent again closes nothing. Any other quote of it does, one that
    runs from those lines into the rest included, so a correction that repeats the
    source as a line of its own can be quoted whole.
  - *An edited copy is another message.* The user said it anew.
  - *An entry without the mark*, from an older Ordewell, came from the last message
    up to its turn that holds its words. Where none does any more, a message sent
    after it was recorded is later.
- **The budget is soft.** `RECORD_BUDGET_TOKENS` (4,000, by core's estimate of
  four characters to a token) measures the record as it is told. Passing it
  refuses nothing. The `record` answer says so once and marks the plan
  (`decisionRecordOverBudget`), and the next checkpoint clears the mark.
- **No upkeep during a run.** Nothing in a normal turn asks the planner to review
  or tidy the record. That is the cleanup's job alone.
- **A cleanup never stands in a checkpoint's way.** It is bounded to one turn and
  to `CLEANUP_LIMITS`, and runs once in a user's turn however often an automatic
  compaction is tried in it. If it fails, runs out of time or changes nothing, the
  checkpoint is written of the record as it stands. A stop during it stops the
  compaction, and what the cleanup had recorded by then is kept.
- **The mark is additive.** `source` is an optional field of a constraint, saved
  with the plan and carried by a fork or a rewind with its entry. The planner is
  never told it, and it is taken off every plan sent to a surface. An older
  Ordewell keeps it on the entries it holds and writes none.
- **Closing is additive on the wire.** `retired` and `alsoSupersedes` are optional
  fields of an entry, and `supersedes` stays one id, so an older client or daemon
  still reads the record. It shows an entry it does not know to be closed as
  standing.

## Testing decisions

- What closes a constraint is one table: how the recording turn ended, by what came
  next, by how the constraint is closed. The session's own resends, after a limit,
  a pause and a restart, are driven through the real queue.
- `decisionRecord.ts` is a pure module (change, live, before, render, measure)
  tested through its functions, and on a synthetic record of 100 entries as a
  long session leaves one, before and after a scripted cleanup. `PlannerConversation` is tested with a fake AI service
  whose turns call `recordFromTool` while they run, as a real tool call does.
- Each backend's restart is driven end to end with only the agent's binary
  faked: `bench/pipeline/fake-claude` for Claude Code and `fake-acp` for Copilot
  CLI over ACP. The planner records, the user compacts, the cleanup retires and
  merges, and the first prompt of the fresh agent session must carry what stands,
  the constraint quoted and `Where we are:`, and nothing that was closed. The API planner's automatic compaction is driven at 90% of
  the window by the SDK-level fake provider of `plannerAutoCompaction`'s tests.
- Codex and OpenCode have no planner fake. They replay through the same
  harness opening message (`CliAgentAiService.openingMessage`) the Claude Code
  test covers.

## Out of scope

- Drawing the record in the TUI and VS Code. Surfaces get it as
  `decisionRecord` on the serialized plan (`SerializedPlan`), on
  `plan_generated` and every plan broadcast.
- Letting the user edit the record directly. They correct it by telling the
  planner, which supersedes or retires the entry.
- Showing on a surface why an entry was retired.

## Considered options

- **A better summary prompt alone.** Rejected: a summary written at the cut is
  still a paraphrase of the whole conversation, and each later compaction
  paraphrases it again. What must survive verbatim has to be captured before
  the cut, when it is said.
- **An `edit_plan` op for record entries.** Rejected: `edit_plan` refuses
  without a plan, and recording starts before there is one. On an API planner a
  task-ops reply ends the turn. The op would also pass through the plan-change
  checks, the mandate and Watch, which judge task changes, and it would report
  "Tasks updated" for a note.
- **Extracting the record from the transcript at compaction time.** Rejected:
  it is the same model paraphrasing at the same moment, so it has the faults of
  the summary it was meant to fix.
- **Resending the whole record every turn.** Rejected: it grows with the
  conversation, and an unchanged record tells nothing. It follows the plan
  block's rule instead.
- **Asking the planner to keep the record tidy as it goes.** Rejected: it spends
  attention in every turn on a chore that matters only at the cut, and a record
  that depended on that discipline kept growing.
- **Entries that expire by age or count.** Rejected: age says nothing of whether
  a decision still binds, and dropping one silently is the loss the record exists
  to prevent.
- **Refusing entries past the budget.** Rejected: it stops the planner in the
  middle of its work, and what it would have recorded is lost to the next cut.
- **Working out a constraint's source when it is closed.** Rejected: its place and
  its words in the transcript are both lost or doubled by a failed turn and a
  resend, and each case fixed that way left another.
- **A tool of its own for the closed entries.** Rejected: they are rarely needed,
  and a parameter of a read every planner has costs its prompt less.
- **Telling the planner its own entries back.** Rejected: the tool's answer
  already carries them, ids included.

## Consequences

- A restart keeps what was settled in the words it was settled in. Getting the
  record right is the planner's job, prompted in WHO EXPLORES, and a record the
  planner never wrote leaves the summary-only checkpoint ADR-0002 describes.
- An API planner's automatic compaction both seeds the record in the notice and
  resets the plan block's count, so the next call is told the record twice.
  This is redundant but correct, and it happens once per compaction.
- Every planner's tool set grows by one tool, which counts against the tool
  definition sizes `toolSetSize.sent.test.ts` holds. Retiring, merging, the rule
  for a constraint, what a decision never holds and `closedRecord` add 720
  characters to it. They are what lets a record shrink, and a record that cannot
  is restated in every fresh context at many times that size.
- Each checkpoint makes one more turn, and `/compact` takes that much longer.

## History

- 2026-11-10 — accepted and implemented: the `record` tool, the record on the plan, and the seeded checkpoint for `/compact` and automatic compaction.
- 2026-11-13 — R5 counts live entries only, so a superseding entry is accepted at the limit; counting superseded ones froze a full record for good.
- 2026-12-23 — entries can be retired and merged, every checkpoint opens with a cleanup under a soft size budget, a constraint is closed only by the user's later words or the end of its work, and closed entries are read with `task_query`.
- 2026-12-23 — a review's fixes: a held entry whose successor closed is told as closed, "later" is judged from the message a constraint came from, a context that outlives a failed summary is told its cleanup's changes, and the limit is judged on what a call leaves live.
- 2026-12-23 — a second review's fix: where a failed or stopped turn dropped the message a constraint came from, "later" is judged by when a message was sent, so the next one can replace it.
- 2026-12-23 — a constraint keeps a mark of the message it came from, in place of working it out from the transcript: that message sent again after a limit or a pause no longer closes it, and a correction that repeats its words does.
- 2026-12-23 — a review's fixes: a correction that repeats its source as a line of its own can be quoted whole, and a message keeps one place before and after it lands, also after a rewind to a message a wake-up rode with.
- 2026-12-25 — a compaction in the middle of a turn has the record said again in that turn, and a turn that fails after one no longer counts as having told it ([ADR-0002](0002-planner-as-conversation-loop.md)). Before it, the record came back only with the next turn, and not at all after a failed one.
- 2026-12-25 — from review: a child plan's goal no longer passes for the user's words.
- 2026-12-26 — a constraint, and the quote that replaces one, must be whole sentences or lines: a piece of a
  sentence had passed for the user's words.
