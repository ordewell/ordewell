---
status: accepted
---

# 0092 — A session from another machine opens in full only by its approved fingerprint

## Problem

A session planned on one machine can be worth running on another: planned in
one CI job and run in the next, once a person has read the plan. A session file
Ordewell did not write on this machine opens without its approval,
conversation, planner choice and run settings (`distrustPlan`), since a file
can arrive with a folder and say anything in the user's name. Putting the
conversation back took three commands, load, stop and restore, and restore asks
the user to vouch for the file. Nothing compared it with the plan the person
had read, and the job that wrote it may have run an agent.

## Decision

**A person approves a session's fingerprint, and a session file from anywhere
opens in full if it has that fingerprint, or is refused with nothing written.**

`sessionFingerprint` is the one place it is made: a version, then a SHA-256
over the digests of the session's parts. `ordewell sessions fingerprint` prints
it for a saved session or any session file. `ordewell sessions take-over <file>
--approved <fingerprint>` checks the file and writes the session, sealed with
this machine's key. It needs no daemon and asks nothing.

`ordewell plan --full` and `--json` print it beside the plan.

The seal and its key are unchanged. The key never leaves its machine, and a file
with no matching fingerprint opens as it always did.

## Key properties

- **Everything is covered unless named.** The fingerprint covers the session's
  id, goal and every field of the plan and its tasks but four: `lastUpdated`,
  `plannerUsage`, `contextWindows` and `researchLog`. A field added later is
  covered without anyone remembering to. The conversation, the decision record
  and turns not yet sent are covered because the planner acts on them: at
  supervisor level Act it approves and starts work.
- **What is not covered does not come in.** A take-over writes the covered
  content, from the one read that was checked, and nothing else. Logs, a
  research trace or child plans already lying under the session's id are moved
  aside, since a load would read them.
- **What a person reads is what the fingerprint is made of.** `ordewell plan
  --full` and `--json` take both from one reading of the session's file, and
  show all that is covered: tasks, conversation, decisions, unsent messages and
  settings whole, and any field with no line of its own under its name (a
  task's id only in the JSON). Hidden characters are written as their code
  points.
- **Text is compared as it is.** Keys are put in one order and nothing else is
  normalised, so a zero-width character or a look-alike letter gives another
  fingerprint. Two tasks with one id are refused: one could hide the other.
- **A refusal says what differs.** One digest cannot say where two plans part.
  `--json` prints the digest of each part, and `--parts` takes that list back.
  It is held to the approved fingerprint first, so it may come from the same
  untrusted place as the file.
- **A match adds no approval.** The session's own approvals are covered and
  come with it. A plan nobody had started arrives not started, and starting it
  is what approves it
  ([ADR-0035](0035-effects-are-consented-and-recorded.md)).
- **Only a plan that has not started.** Work, logs, branches and runner sessions
  stay on the machine that ran them, so a session with an attempt or an
  isolation run is refused.
- **The user's own session is never replaced.** One already here and sealed is
  left as it is, whether it is the approved plan or has moved on since. Every
  file of the id is looked at, since a newer one that came with the folder
  would otherwise hide it. Such files are moved out of a load's way, each kept
  as a copy.
- **No seal, no take-over.** Where this machine's key can be neither read nor
  made, the session would open as a stranger's, so it is refused.

## Out of scope

The fingerprint says what the session holds, not what surrounds it: the commit
the repository is at, the text of skills the tasks name, the version of a
runner, and settings the session does not carry, which are this machine's (a
plan never started carries no run settings). Whoever moves a session pins those.
Files sent with a message are named by their hash and do not come along.

## Considered options

- **Export the seal key, or sign with one shared by both machines.** Rejected:
  the job that holds the key also runs an agent, which could then seal anything.
- **Compare the file's own SHA-256.** Rejected: every save changes the times in
  it, so opening the approved plan to read it would undo the approval.
- **Cover a list of the fields that matter.** Rejected: a field missing from the
  list, or added after it, changes what runs with the fingerprint unmoved.
- **Leave the conversation out, as text that runs nothing.** Rejected: it is what
  the supervisor decides from.
- **Let a match count as the approval to run.** Rejected: it would be a second way
  to approve beside starting the plan, past what this machine holds for a person.

## Consequences

- A build that covers something else needs a new version prefix, and refuses
  fingerprints of the old one.
- A message sent to the planner after the approval changes the fingerprint, even
  where no task changed: what was approved is no longer what would run.
- The fingerprint is only as good as its way here. One read from beside the file
  proves nothing.

## History

- 2026-12-29 — accepted.
