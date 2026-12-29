---
status: accepted
amends: ["0013", "0014"]
---

# 0042 — Merge all lands only on the branch the run started on

## Problem

Merge all merges each repo's integration branch into whatever that repo has
checked out. A run forks from the branch the user was on and a handoff says
"landed on top of `<commit>`", so the user reads the merge as going back where
it came from. If they switched branch during the run, or a rebase left HEAD
detached, the work landed on a branch they never meant, in one repo or in some
of a group, and the surfaces named only a commit, not the branch the merge
would change.

## Decision

**Merge all refuses unless every repo it merges into is on the branch it
started on, and every surface names that branch.**

- The run record keeps, per repo, the branch it started on (`baseBranch`) or
  that it started on a detached HEAD (`startedDetached`). A record saved before
  the branch was noted has neither and is not checked.
- The check runs first, for **the repos with work**, those whose integration
  branch holds commits their base does not, which are the ones the merge
  changes. One on another branch answers `blocked` with the reason
  `wrong-branch`, the branch expected and the one checked out, and nothing is
  merged anywhere. A repo the run never landed in takes nothing, whatever is
  checked out there, and the confirmation says "each repository it merges
  into". A group of one is blocked by this, by a partial landing and by the
  user's own tree ([ADR-0014](0014-multi-repo-workspaces.md)).
- With automatic merging on, at every supervisor level, a merge stopped by this
  check is looked at again by itself ([ADR-0029](../supervision/0029-the-supervisor.md));
  nothing switches a branch.
- A repo in the middle of a rebase is told apart from one the user detached on
  purpose (`rebasing`): the notice says to finish or abort the rebase. A run
  that started detached names no branch, so any checkout is as good as it was;
  its merge is always a merge commit, the only thing that tells it from a review
  of the integration tip (ADR-0054).
- The handoff, the Merge confirmation, `ordewell status` and the VS Code card
  say where the run forked as `<branch> @ <commit>` (or `detached at <commit>`)
  and which branch the merge will change.
- The refusal's notice says how to fix it ("Check out `main` and press Merge
  all again"), for a group naming every repo.

## Key properties

- A merge never lands on a branch the run did not fork from.
- A group is all or nothing here as everywhere else (ADR-0014): one repo with
  work on the wrong branch keeps the others from merging.
- The base ref is still the commit the review diff is taken against, with what the
  run took in from the branch since on it (ADR-0013); the branch is where the
  merge goes, and the only one a run takes anything in from.
- A live run keeps its repositories where it lands them
  ([ADR-0062](0062-user-git-actions-are-confirmed-at-a-host-and-a-live-run-holds-only-its-landing-branch.md)
  G7): a host refuses to switch a repository away from its landing branch, to
  detach it, or to delete that branch while an attempt is in progress, a start
  is pending, or a landing or Merge all is under way, and names the run. A run
  that settles with work unmerged no longer holds it; a switch is then allowed
  with a warning, and this check is what catches it.
- A preflight precedes Merge all (G8): it names each repository's branch and the
  user's uncommitted files the merge also changes, and offers to commit or stash
  those first. `wrong-branch` stays the backstop for anything that changes
  between the preflight and the merge, and for a terminal or another git client,
  which no host sees.

## Considered options

- **Merge into whatever is checked out.** The earlier behaviour; it silently
  changed a branch the user had moved to.
- **Check out the base branch for the user.** Rejected: Ordewell never moves a
  user's checkout or resets their branch (ADR-0014), and they may have
  uncommitted work there.
- **Check every repo of the group.** The design until 2026-12-02, because the
  confirmation promised each was on its starting branch. Dropped: a repo the
  run never touched, left on another branch, stopped every merge of the run
  for a change that could not reach it. The confirmation's words changed
  instead.
- **Warn and merge anyway.** Rejected: a merge is hard to take back, and the
  user may not see the warning before pressing.

## History

- 2026-10-17 — accepted and implemented: the `wrong-branch` block, the rebase case, and the branch named in the handoff, the confirmations, `ordewell status` and VS Code.
- 2026-10-31 — a run with no base branch merges with a merge commit, never a fast-forward (ADR-0054).
- 2026-11-03 — a live run holds its landing branch against a host's switch, detach or delete, and Merge all is preceded by a preflight over overlapping uncommitted work (ADR-0062 G7, G8).
- 2026-12-02 — the branch check covers the repos with work, not every repo of the group.
- 2026-12-11 — an automatic merge this check stopped is looked at again below Act too, and a group of one is also blocked by the user's own tree (ADR-0029, ADR-0014).
- 2026-12-28 — a run takes in new commits from this branch while it is checked out, and merges with a merge commit once it did (ADR-0013).
