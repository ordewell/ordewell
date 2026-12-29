---
status: accepted
---

# 0093 — Ordewell in a GitHub issue splits who may write from what runs code

## Problem

A person with a phone and a repository, and no computer at hand, can still give
Ordewell a goal if GitHub's machines run it. A comment would then start a job that
holds the repository, and maybe a key, on text anyone in the issue could have
written. The agents run commands without asking there, and what they return is
published. A stranger's comment, a file in the repository or an agent it steered
must not be able to approve a plan, change what runs, or write to the repository.

## Decision

**`run-on-github.yml` is a reusable workflow in which every job either may write or
runs code, never both, and a plan runs only by the fingerprint a writing job made of
what it showed.**

| Job | May | Runs the repository's code or an agent |
| --- | --- | --- |
| `start` | write issues, read runs and their files | No |
| `plan`, `work` | read contents | Yes |
| `show` | write issues | No |
| `finish` | write contents and issues | No |

The scripts are in `scripts/run-on-github/`, fetched at the workflow's own commit.

## Key properties

- **GitHub says who may, each time.** `start` reads the comment and its author's
  permission from GitHub before it looks at a word. The event's own fields choose
  only whether a machine starts. `finish` asks again before it publishes.
- **Three words, none of them an ordinary remark.** `Ordewell:` as the first word, and
  `run` or `stop` as the whole comment. A change needs the name as well: in an issue
  people also talk to each other.
- **The approval names a plan.** The comment that shows a plan holds its fingerprint
  ([ADR-0092](../supervision/0092-a-session-from-another-machine-opens-in-full-only-by-its-approved-fingerprint.md)),
  its commit and its run. `run` is refused when that comment was edited after it or by
  anyone else, when the branch moved, or when the plan came from another workflow. Only
  this repository's own workflows can write as `github-actions`: one that repeats a
  stranger's text as the start of a comment of its own could forge a plan's.
- **Every task approved is shown.** `show` opens the session with an Ordewell of its own
  and prints each one whole. It refuses settings, approvals, another planner or model and
  a message nobody sent. A plan too long for one comment is refused, never cut. What the
  planner wrote to itself before, its earlier replies and decisions, goes along unshown.
- **Only the approved plan runs.** Nobody can be asked about more, so `work` starts
  Ordewell with `ORDEWELL_APPROVED_PLAN_ONLY=1`: a planner's change to the plan is refused
  where every one is checked, a script of its own too. It still answers, retries with a
  note and skips. `finish` compares the tasks that ran with the approved ones, which come
  from `start`, and publishes nothing when one was added, changed or taken out. An agent
  that broke into Ordewell on its own machine could still lie about what it did there: a
  person reads the change before it is merged.
- **What a job knows, it has from `start`.** People can edit a comment while a job works, so
  `show` and `finish` take its state from `start`'s outputs, and an edited one loses its plan.
- **An agent's words are only ever code.** GitHub links no name, issue or address
  there and formats nothing. Hidden characters are written out.
- **An agent's account holds no token.** The job's runner process has one that can
  write artifacts, and its user may become root. Agents work under another account,
  which may not, with an environment built from a short list. The runner's home is
  closed to it first, and the folders GitHub's image leaves open to every account are
  made read-only. Were that account to
  break out all the same, the job's token could still only read.
- **A key stays out of what is handed on.** Those files are public in a public
  repository, and GitHub masks a secret only in logs. An agent that lists its environment
  would publish it, so it is replaced in them, and a change that holds it is not published.
- **The result is made anew.** `finish` compares trees and commits the result's as one
  commit on the approved one, to a branch that must not exist. It checks out nothing.
  A change under `.github`, a link or a submodule is refused.
- **Nothing it depends on moves.** Actions, Ordewell and OpenCode are each held by a
  hash in the commit the caller pins.
- **No machine waits for a person.** A question or a plan ends the run. The next comment
  starts another, which takes the session over.

## Considered options

- **GitHub's *Run workflow* form, with a plan's number typed by hand.** It needs no check
  of who asks, since only writers see it. Rejected: clumsy on a phone, and it notifies
  nobody.
- **Trust `author_association` in the event.** Rejected: it says how a person relates to
  the repository, not whether they may write now.
- **Take any comment by the person as a change to the plan.** Rejected: a reply to a
  colleague would start a machine.
- **Update the comment as each task ends.** Rejected for the first version: the agents' job may not write, so a
  second machine would have to watch it for as long as it runs. The comment links to
  the live log.
- **Let the workflow open the pull request.** Rejected: it needs a repository setting that
  is off by default. The person opens it from a link.
- **Let the planner add tasks and name them in the result.** Rejected: a person would have
  approved less than what ran.
- **Push the agents' own commits.** Rejected: history can hold a file its last commit
  no longer shows, and any author's name.

## Consequences

- Tests that need Docker or `sudo` do not work in the agents' account.
- The agents can read a key of the person's own, and have open internet access. The guide
  says so ([Ordewell in a GitHub issue](../../run-on-github.md)).
- The branch carries one commit, not one per task.
- A release reaches those who use it only when they change the commit they pinned.

## History

- 2026-12-29 — accepted.
