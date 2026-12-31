---
status: accepted
---

# 0013 — Worktree isolation: one checkout per task, one branch per run

## Problem

Every AI task ran in the same working directory — the workspace root. With
`maxParallelSessions` above one, several Runners edited that one tree at once.
The planner was told to keep parallel tasks on different files, but that is
advice to a model, not a boundary: it costs parallelism when two useful tasks
touch one file and get serialized by an invented dependency, and it fails
silently when they overlap anyway. Runner B rewrites the file Runner A just
changed, A's attempt-bound completion call still appears, and A verifies `pass` against a
tree that no longer holds A's work. There is no per-task record of what changed,
no way to undo one task, and — because Runners write straight into the user's
tree — nothing stops a run trampling uncommitted work.

## Decision

**When the workspace forms a repo group — a git repository, or a folder of them
(ADR-0014) — each change task runs in its own worktree, and the results are
integrated deterministically on a per-run branch.** A change task is every AI
task that is neither an ops task nor read-only; an ops task runs at the
workspace root, behind a merge gate (ADR-0020), and a read-only task runs in a
worktree of its own that lands nothing
([ADR-0046](../planner-envelope/0046-a-read-only-task-reads-natively-runs-sealed-and-lands-nothing.md)).
A `WorktreeIsolation`
module in core owns every git and filesystem operation for this. The
orchestrator gets a `cwd` from `prepare`, spawns the Runner there, and after the
evidence-based Verdict lands the work. A single repository is a group of one;
everything below applies per repo of the group.

### Key properties

- **One seam, and it is not the runner's.** A Runner is handed a `cwd` and
  nothing more (ADR-0025 D1). Git never enters `IRunner`, `RunnerRegistry`
  or a runner adapter, so Claude Code, Codex and OpenCode cannot produce three
  different git behaviors. The module is injected into the orchestrator the way
  `IRunner` and `PlanStore` are.
- **Isolation is run-scoped.** An `IsolationRun` is minted when a run's first
  change task starts:
  an id, per repo the base ref resolved to a commit *then* and the integration
  branch name, and per-task branch/worktree/status. It is plain JSON so it can
  be persisted with the plan state. Because task ids are only unique within one
  plan and one daemon serves many (ADR-0025 D2), operations that act on a task
  take the run — `release(run, taskId, …)`, not a bare id.
- **A run continues the plan's record while anything has landed on it.** After a
  failure, the next Execute preserves completed tasks, and a fresh integration
  branch cut from the checked-out commit would hand their dependents a tree
  without the work they depend on. So a run continues the plan's `IsolationRun`
  (same integration branches, same base refs) while it has a `merged` task,
  while its ledger names a landing whose record has gone (a held start of the
  task that landed leaves an `active` record in its place), or once it has
  reverted one
  ([ADR-0054](0054-a-landed-task-reverts-on-the-integration-branch-before-merge-all.md)):
  its branch then holds commits no record names, and a retry starts from its
  tip. A run is spent once git finds every repository's integration tip in
  the user's branch, checked out on a branch of theirs, and nothing else is
  left in it: no task live, no record but landed ones and attempts left
  `active` whose branch and worktree git finds empty, as a start held at
  launch leaves one, none that seats a child or keeps branches a conflict's
  fall-back left, and no landing cut short. The held task's own work counts:
  a Continue keeps it, and with it the run; a fresh start discards it and is
  held once more, and the next start finds the run spent. A run that reverted
  a task is spent the same way: its reverts are on the tip git finds, and the
  later attempt a revert leaves is kept, which keeps the run. Records alone
  do not say a run is spent: a retry drops a landed task's record, and its
  landing stays on the branch. A detached HEAD, an integration branch gone,
  a tip only a review or another branch holds, a squash merge or a rebase,
  or git unable to say, keeps the run. Of the starts that decide a run, a
  spent run is replaced by a person's own of a task that works in a worktree
  and whose launch the configuration check reads (their Run, Start now,
  retry or Continue of a change or delegated task), and it mints the run
  from HEAD, the old run going as a replaced run does. Continued, the old
  run's base would stay behind the user's branch, and a start held for
  configuration one of its tasks landed would be held again at each start,
  where a person's start of a run whose base holds it is how they consent to
  it ([ADR-0028](../planner-envelope/0028-planners-never-run-repository-config.md)).
  Such a hold is Guarded's, and Full's for a task outside its runner's Full
  mode: in Full a start in that mode goes ahead and says what differs
  (ADR-0028), and who replaces a spent run is decided as this paragraph
  says at either level.
  The release is the run's: the new run's base holds that configuration, so
  no worktree of it is held for it, whoever starts the task. The planner's,
  the supervisor's and autorun's starts, a dependent's Ordewell drains from
  its queue, and a person's start of an ops, read-only or script task, alone
  or before one of those, continue the old run, where such a hold stands; so
  does a start in a run already decided, whoever opened it. That is how a
  run a Stop ended is cleared up, since a Stop hands nothing over and no
  close follows it. A record that seats a child keeps the run whatever git
  finds in its worktree, which is the child's code root
  ([ADR-0055](../supervision/0055-a-delegated-task-is-a-child-plan-behind-the-runner-seam.md)
  D17). In a child plan the hold says what its subplanner can do instead.
  A record with nothing landed holds only superseded attempts and is
  discarded whole before a new one is minted. `discardRun` is how a user
  starts over.

  This concerns configuration a worktree's tree has and its run's base
  lacks. It leaves as they were before 2026-11-24 (History) the other ways
  configuration reaches a task with no person's start. A start is held for
  what differs in the checkout, and in the `.claude` and `.opencode` a
  worktree links from it, from what they held when the run first launched a
  task, which is the run's own look: the next run anyone opens after a Stop
  takes its own (ADR-0028), and such a hold says, as it did before, to
  remove the configuration or start a new run once the user's branch holds
  it. Configuration that reaches HEAD before a dependent task has any
  record, as automatic merging at a run's end brings it, is in the base of
  the run that task's next start mints, whoever makes it. A reload or a
  daemon restart adopts the saved run, and adopting it and `pruneOrphans`
  clear a run whose work is merged, so the next start, anyone's, mints a run
  from HEAD.
- **Naming and location.** A task's worktrees are made by `prepare` when the task
  starts, not when the run opens. They live together in one *task
  workspace*, `.ordewell/worktrees/<run-id>/<order>-<slug>/`, each at its repo's
  relative path, all on one branch name `ordewell/<run-id>/<order>-<slug>`; the
  integration branch is `ordewell/<run-id>/integration` in each repo.
  `.ordewell/` is git-ignored and skipped by every workspace scan, so worktrees
  stay out of git's view; cleanup is directory removal plus `git worktree
  prune`. A run may nest in a delegated task's worktree, its code root: its
  worktrees and Ordewell's own files stay under the root's `.ordewell/`, its *state
  root*, and it refuses any code root that is not a task's workspace there
  ([ADR-0055](../supervision/0055-a-delegated-task-is-a-child-plan-behind-the-runner-seam.md)
  D10 to D12). A merge needs a checkout, and the user's is off limits, so the
  integration branch has its own worktree, released at handoff so the user can
  check the branch out.
- **Integration happens inside the attempt.** A passed verdict does not end the
  attempt: it moves to an `integrating` phase and the task stays `in_progress`
  until the landing answers. Only `merged` completes it, so "a dependent waits
  for its predecessor to be *integrated*" is not a second rule in
  `getReadyTasks` but what `completed` means in an isolated run
  (`readiness.landed` checks the record too, for completions that did not come
  from a verdict). Keeping the attempt live also keeps the identity rule: a
  cancel, retry or stop during the merge wins, and waits for the merge before
  it tears the worktree down. Mark complete is a passed verdict the user
  vouches for, so it integrates too — the way out of a stuck task whose work is
  sitting in its worktree, and of a conflict resolved by hand.
- **Integration is a serialized queue.** Verdicts can land concurrently. The
  module merges one task at a time with `git merge --no-ff` — a merge commit per
  task preserves any commits a Runner made itself, makes attribution visible, and
  makes the task branch an ancestor so it is safe to delete. A landing is atomic
  across the repos a task changed (ADR-0014). Messages name the change, not the
  plan, and are written by one function (`landingMessage`): from the commit the
  task's `done` handoff stated
  ([ADR-0047](../supervision/0047-structured-task-handoffs.md)), kept on the
  task's run record, so a conflict repair (whose own handoff states none) and
  every later landing reuse it. The sweep-up commit (for work a Runner left
  uncommitted) is that subject and body; the merge commit is `Merge: <subject>`
  with the same body, the same in every repo the task changed. Without a stated
  commit, the task title's first line stands in for the subject. A conflict
  repair is told to merge the integration tip in with
  `Merge: <subject> (resolve conflicts with integration)`. A continued task's
  kept work comes back into its branch with
  `Merge: <subject> (resume its kept work)`, and the rescue commit that kept
  it is `WIP: <subject>` with a line on why; both land with the task. Merge
  all's merge into the user's branch is `Merge: <subject>` of the one task it
  brings there, or of the first in plan order with `and N more` and a line
  per task. So git's default `Merge branch 'ordewell/…'` or
  `Merge commit '<sha>' into ordewell/…` never reaches history. A multi-line message goes
  to git as one `-m` per paragraph, never through a shell, and lands as written
  whatever the user's `commit.cleanup` (whose `strip` would drop a `#42 …`
  subject); a commit the Runner made itself is never rewritten. Each message Ordewell writes ends with the
  git trailer `Planned-with: Ordewell` unless the user turned that off with
  `ordewell trailer` or in `settings.json` ([ADR-0030](../supervision/0030-global-run-settings.md)); the
  setting is read as the message is written, so a change reaches the next
  landing. The plan's task `order`, the run id and
  Ordewell's branch names are internal and never enter a message that can
  reach the user's branch. Among tasks already waiting, the lowest plan `order` merges
  first. It never waits for a task that has not finished: a dependent cannot run
  until its predecessor integrates, so blocking on a lower-order task that is
  waiting on the queue would deadlock. Ordering is therefore deterministic for
  what is ready, not a promise about what is not. The `Landing` module
  (`services/Landing.ts`) lands a passed attempt and answers `landed`,
  `nothing-to-land`, `repair-needed` or `awaiting_user` (`conflict`,
  `landing-failed`, `repair-failed`); it never marks a task, starts an attempt
  or emits — the orchestrator applies what it answers.
- **A landing that does not go through waits on the user and never fails the
  task.** A conflicting merge is aborted with the worktree and both refs kept; it
  first gets a bounded, evidenced conflict repair on the task's own attempt
  (ADR-0015), and only a conflict repair does not clear is left `awaiting_user`,
  dependents waiting. A delegated task's check runs after its landing and cannot
  hold it back, so what it holds is every merge but the user's (ADR-0055 D9). A
  landing git refuses (a hook, for instance) leaves the task
  `awaiting_user` with its verdict `pass`, its worktree and branch kept (the
  record is `failed`, which surfaces show as `kept`) and the error naming what
  git stopped on; Mark complete lands it once the cause is fixed. Other ready
  tasks go on starting either way; only a failed *verdict* fails a task, and
  that blocks only its dependents
  ([ADR-0034](../supervision/0034-a-failed-task-blocks-only-its-dependents.md)). The work is
  finished, its completion call the evidence, and it sits intact in its
  worktree.
- **A person's git settings shape their branch, not Ordewell's.** Every merge
  between Ordewell's own branches, one a runner is told to make included, goes
  as git does out of the box (`OWN_MERGE`): over `merge.ff`,
  `merge.verifySignatures`, `merge.log` and `rerere.autoUpdate`, each of which
  refused it, wrote internal names into it or hid its conflict. What Ordewell
  reads, git is asked for in a form no setting changes. Merge all goes into
  their branch, so a setting that would refuse that merge or leave it
  uncommitted (`merge.ff=only`, `merge.verifySignatures`, or the branch's own
  `mergeOptions` with `--ff-only`, `--verify-signatures`, `--squash` or
  `--no-commit`) is named before anything merges, and never overridden. That
  holds too where Merge all needs a merge commit because the run took in
  commits from their branch: under `merge.ff=only` it stops.
  A child plan's Merge all goes into its delegated task's branch, which is
  Ordewell's own. Commit signing and commit hooks stay the person's everywhere.
- **What happens to a worktree.** `merged` removes the task's worktree and branch
  and keeps its record, which is what the handoff's `landed` list is read from.
  A failed verdict, a stop and a cancel keep the worktree (`keep: true`) — a
  runner is often cancelled because it looked stuck after finishing, and the
  finished work must survive. Retry, removal from the plan and a failed spawn
  remove it. A fresh attempt's `prepare` replaces a kept worktree from the
  current integration tip. A continue restores the previous attempt's work
  on top of that tip, with a conflict fallback naming its preserved branches
  ([ADR-0018, K1](../runners/0018-structured-runner-transport.md)), so the saved runner
  session sees the edits it remembers. A carry-over to another runner after a
  usage limit restores it the same way (ADR-0018, U1). A read-only task's
  worktree is the exception (ADR-0046): it is never integrated, and every
  release removes it whole, kept or not, with nothing preserved on a branch
  and no git run inside it.
- **A running task takes in what lands beside it, itself.** A worktree is cut
  from the integration tip as its task starts, so a sibling that lands later
  is not in it. A change task with work of the plan that may land while it
  runs (another change, not finished, that neither it waits for nor waits for
  it, its parent and its own subtasks included, which start with it under
  ADR-0034) is told, in its first message, the integration branch, how to list what
  landed since (`git log HEAD..<integration>`), and the exact merge that takes
  it in: `git merge --no-edit`, with the options below, of the integration branch with
  `Merge: <subject> (take in landed work)`, written by `landingMessage` like a
  repair's. It merges only when its own work calls code a sibling owns and
  that work has landed, and once more before it finishes; a conflict it cannot
  resolve it aborts, and goes on without that work. It never writes a stand-in
  for a sibling's code or builds a scratch copy with one, and it does not wait
  for work that has not landed: the checks that fail only for that are named
  in findings. Ordewell never merges into a running worktree itself: the
  runner owns its tree for the attempt, and a merge under it would land
  mid-edit. A task's own work is read from its fork point, the newest
  integration commit its branch holds of those the run recorded, its landings'
  merges and the commits its reverts made, and never one before where it was
  cut (`taskForkPoint`): a take-in past a sibling's revert holds that commit,
  and what the revert took out is not the task's own deletion. The
  integration branch itself is never read for it: a runner shares the
  repository's refs and could move the branch onto its own tip to empty its
  diff. So what it took in, or
  a repair merged in, is never its diff, nor what a verdict checks against
  protected paths, nor what the host shows as changed by the task (ADR-0064).
  The start-configuration hold still compares a worktree with the run's base
  (ADR-0028): runner configuration a task took in was no more consented to
  than if it had never been merged. A take-in lands with the task like a repair's merge, and the
  landings it took in are kept in `landedOn` as it lands, so a revert of the
  sibling takes the task with it; while the task is at work, a revert of what
  its branch took in is refused (ADR-0054).
- **A run takes in what is new on the user's branch.** Several sessions work in
  one repository and the user commits beside them, so a run that stayed on the
  commit it forked from built on stale code and met every difference at Merge
  all. It was so until 2026-12-28, on purpose: a branch that moved on did not
  retarget the run. Now, before a fresh worktree is cut and before Merge all
  merges, each repo whose base branch has new commits has them merged into its
  integration branch (`takeInBase`). Each repo of a group on its own.
  - *Only where it is clean.* `git merge-tree` tries it with no tree touched. On
    a conflict nothing changes and the run goes on as it did before; a Merge all
    that meets it has it repaired (ADR-0015). No merge driver or filter the repository's own
    config names runs: nobody asked for this merge.
  - *Never under anything.* It holds the landing turn, so no landing is under
    way, and it touches no task's worktree: a running task takes in the
    integration branch itself, as above. A restored attempt is cut without one,
    since new commits below kept work could only make it conflict.
  - *Only the branch the run started on*, checked out, with new commits on top of
    what the run last knew there. Renamed, deleted, reset, rebased or not
    checked out, it is left alone. A run that started detached, and a child
    plan's, take in nothing.
  - *Not runner configuration.* New commits that add, change or remove a path the
    launch check knows (ADR-0028) are not taken in, since that check would then
    hold every later start of the run, or at Act fail it. The consent stays what
    it is: a person's start of a new run from a branch that holds it.
  - *Never the run's work.* Each merge is on the run's record (`baseTakeIns`), and
    the commit the run's own work is read against moves with it: the base ref
    with all that came in on it, and nothing the run did (`ownWorkBase`). So the
    review diff and the host's integration view show only the run's work, work
    the user merged part-way included, unless what came in changes that very
    work. A task's fork point knows the merges as it knows landings, so a task's
    diff and the protected-path check leave them out. "Has work", a clear-up and
    a discard ask for the run's newest own commit (`ownTip`), so a take-in alone
    is nothing to merge or keep.
  - *Safe across a crash.* The merge is a commit made off to the side and saved
    on the record before the branch moves onto it, in one step, as a revert's
    is. One the branch does not hold counts for nothing and is dropped at the
    next look.
  - *Beside other sessions.* The base branches are read under the checkouts' turn
    (below), so a group another session is merging is never read half merged.
    Where that session holds it, nobody waits: the next start looks again.
  - *The user's line stays theirs.* A run that took something in is merged with a
    merge commit, as a branch that had moved on always was; a fast-forward
    would take their own commits off the first-parent line of their branch.
  - *What the user took back stays away.* A commit taken in can be reset, amended
    or rebased away before Merge all, whose merge would then put it back with
    nobody saying so, where before the run never had it. So Merge all compares
    what git would merge with the run's own work alone on their branch
    (`wouldBringBack`): the same, as after a rebase or a new message, and it
    merges; anything more, and it is `blocked` with `dropped-commits`, naming them,
    with nothing changed. Rejected: merging the run's own work alone, since the
    dropped commits would still enter their history, a removed secret among them;
    and rewriting the integration branch without them, under tasks that run on it.
  - *Quiet.* One line in the timeline, never a notification, and never in the
    transcript, which a replay sends to the planner whole. The planner's next
    turn has the same line, once, however often it happened; no turn opens for
    it, and no prompt or tool mentions it.
  - `ORDEWELL_NO_TAKE_IN=1` is the emergency stop: no run takes anything in, no
    conflict with the user's branch is repaired (ADR-0015), and
    what one took in before still counts as none of its work.
- **A landing can be taken back until it is merged.** One merge per task is what
  makes a landing undoable on its own. Until the user's branch holds it, the user
  can revert a task on the integration branches: a revert commit, never a
  rewrite, with its landed dependents, in every repo or none, on the landing
  queue, leaving the task pending and held. Work already in their branch is
  refused with the exact `git revert` to run (ADR-0054).
- **Dirty trees.** Modified tracked files in any repo of the group make
  isolated execution unavailable for that run (`dirty`); untracked and ignored
  files do not, because the bootstrap accounts for them. `isActive` returns the
  reason (`disabled`, `git-missing`, `not-git`, `no-commits`, `dirty`, the last
  two possibly naming repos) rather than a boolean.
- **Activation.** A run opens with Execute Plan, Run task, or Force start with
  nothing running, and decides whether it isolates when its first change task
  starts, by asking `isActive` (ADR-0020): an ops task needs no worktree, so a
  run of only ops tasks never asks. `not-git`, `git-missing`, `no-commits` and
  `disabled` run in the workspace root with one notice. Below a supervisor at
  Act, `dirty` starts no change
  task: an `isolation_blocked` message names the dirty repos, and the start is
  parked until `Session.continueFromLastCommit` (below) or
  `Session.continueWithoutIsolation` (each this run only, the whole group) replays it,
  or Execute does, which reads the tree again and keeps the run and what failed
  in it ([ADR-0053](../supervision/0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)).
  Ops tasks already running carry on meanwhile. Continuing a run on a dirty tree
  is not blocked — its base is already fixed, so the user's edits could not
  reach it either way.
- **Below Act the user may start from their last commit.** The parked start's
  first answer isolates the run from each repo's committed HEAD, by the path Act
  takes, and leaves the user's files, index and untracked files as they are. It
  is the one every surface highlights, since it alone can take nothing away, and
  is never taken for them: the choice says that the agents
  do not see the edits. Where it is not offered, Cancel is highlighted. No start
  stashes: a stash left the folder with nothing to bring it back, and the run
  starts from the same commit without one. It is offered only where no repo that is shared live, its
  files open to every task, holds their work: one of the group with no commit, or
  one nested in a lone repo with tracked changes (`isolation_blocked`'s
  `fromLastCommit`, absent from an older daemon, whose surfaces keep the other). What the user was promised is held to where Act's
  notice only informs: where git gives no worktree the start is refused rather
  than run in their checkout, and its tasks are not linked an artifact (`.env*`,
  `.claude`) that is new and not ignored, which is an edit too. What Merge all
  keeps of theirs it keeps in every run
  ([ADR-0014](0014-multi-repo-workspaces.md), Handoff). The choice is the run's (`IsolationRun.fromLastCommit`): a retry that needs
  a new run before the work is merged keeps it, and the next run asks again.
  What every isolated run shares live (linked ignored artifacts, repositories
  nested in a lone one, a group's loose files) is shared here too, and an ops
  task still works in the checkout ([ADR-0020](0020-ops-tasks-and-merge-gates.md)).
- **At Act a dirty tree does not block.** The run isolates from each repo's
  committed HEAD, as `isActive` reports it would (`fromHead`), with one notice
  naming each dirty repo and its count of uncommitted tracked files; nothing is
  stashed. At each landing, files it brought that the user's checkout holds
  uncommitted edits to are said, once per repo and run. That is advice only:
  Merge all's own preflight, which aborts on such an overlap, stays the hard
  stop ([ADR-0078](../supervision/0078-act-is-the-one-delegation-dial.md)).
- **The repository's git config is the user's.** Every worktree shares it, so an
  agent's `git config` there outlives the task. A run whose commits git would
  refuse for want of an identity starts nothing, and task instructions say
  never to set one. As an attempt's agent is done, before its work lands,
  `GitConfigWatch` compares the file with what it held before the first of the
  tasks then running. The file does not say who wrote it, so the agents' own
  calls do: `user.*`, `author.*`, `committer.*`, `gpg.*` and the signing switches
  are put back where a call names the key and the value it was left with. An
  identity no call shows, such as one the user set meanwhile, stays, and so does
  any other key but `branch.*`; each is told in the task's result and as a
  notice. The texts and those calls are kept beside the config
  (`.git/ordewell-config-<pid>.json`, readable by the user alone) until the last
  of the tasks ends, so where a process dies first, the next session opened there
  puts the identity back. Commits the agent made are never rewritten. Ops, script
  and container tasks are not watched. The user's global config is never
  written.
- **Bootstrap makes a worktree runnable.** Ignored artifacts — `node_modules`,
  `vendor`, `.venv`, `.env*`, `.envrc`, `.claude`, `.opencode`, `.codegraph` —
  are linked from the main worktree per repo, only where the checkout does not
  already provide the path, plus any `worktreeLinks` matches. `.ordewell/` is
  never linked: Ordewell's session state stays at the main root where a runner
  cannot corrupt it. `.ordewell/skills/` is the one committed part — the
  generated `.ordewell/.gitignore` ignores everything in the state directory
  except `skills/`, itself included — so a project's skills reach a worktree through
  git, as its own checked-out copy ([ADR-0024](../planner/0024-unified-skills.md)). A
  runner only ever edits that copy, which lands through the merge gate and the
  user's handoff merge; the main root's state is never written by a runner. In
  a multi-repo group (ADR-0014) the group root is no repository, so its own
  `.ordewell/skills/` is read from the main checkout and needs no commit, and
  each repo's committed folder is read as checked out in the task's worktree.
  The links are recorded, and the commit step keeps
  them out of the task's commit: an ignore rule such as `node_modules/` does not
  match a symlink, so without that they would be committed. A configured
  `worktreeSetupCommand` replaces the linking for a repo, run once per repo with
  `ORDEWELL_REPO` and `ORDEWELL_MAIN_REPO` set.
- **`node_modules` is mirrored entry by entry.** It is a real directory in the
  worktree, for the repo root and for each workspace package the root
  `package.json` lists under `workspaces`, or `pnpm-workspace.yaml` under
  `packages` (the globs of `worktreeLinks`, and `**` for any number of folders),
  that the main checkout has installed and the worktree has the folder for. Its entries are linked one by one, going one level into `@scope`
  directories and `.bin`. A real package is linked to the main checkout's copy,
  so the install stays shared. Tools' own caches at its top level (`.cache`,
  `.vite`, `.vite-temp`, `.vitest`) are not linked, so each tool makes its own
  in the worktree: Vite and Vitest take `node_modules/.vite` under the nearest
  `package.json` and read no environment to say otherwise, a link would have a
  task writing the main checkout's cache, and a sealed run cannot (ADR-0046). A
  link is recreated: a relative one keeps its
  text, so a workspace link (`node_modules/@scope/pkg -> ../../packages/pkg`)
  resolves to the worktree's own package and a `.bin` link through the
  worktree's `node_modules`; an absolute one into the main checkout outside any
  `node_modules` (what npm writes on Windows, as a junction) is moved to the same
  place in the worktree; any other keeps its text. On Windows a relative link
  becomes a junction or hard link to its target resolved in the worktree, and one
  that resolves to nothing there is skipped; the platform rules stay in
  `worktreeLink.ts` (ADR-0010). The mirrored directory is recorded like a link
  and excluded from the task's commit; removal unlinks every link inside it
  before anything deletes the worktree, and finds the workspace packages'
  directories again from those files when a crash left no record. Removal
  fails closed: it unlinks (never `fs.rm`, which may walk a junction), and if
  any link is left, or would not unlink, `git worktree remove` and the
  directory removal do not run. The worktree stays, its record with it, and
  the refusal names the path, since Git for Windows empties what a junction
  leads to. A package
  manager's record of the install, any file at its top level whose name starts
  with a dot (`.package-lock.json`, `.modules.yaml`,
  `.pnpm-workspace-state-v1.json`, `.yarn-integrity`), is not linked: an
  install in the worktree rewrites it, and through a link it would rewrite the
  main checkout's, so the user's next install would trust a tree that is not on
  disk. An install the user keeps elsewhere, behind a link at `node_modules`, is
  mirrored the same way.
- **A package manager's store is never reachable by its own path.** pnpm keeps
  the packages in `node_modules/.pnpm`, Yarn's pnpm linker and npm's linked
  strategy in `.store`, Bun's isolated installs in `.bun`, and every install
  writes there: hoisted links, the commands inside the packages, its records.
  pnpm 12 installs before a mere `pnpm run`. Linked, that folder was the user's:
  pnpm pointed its hoisted links at the worktree, which broke once the worktree
  was removed, and neither `pnpm install` nor `--force` repaired them (#756). So
  the store is left out, and each link that led through it leads to the user's
  package itself. A manager replaces such a link and never writes through it, so
  an install in the worktree makes a store of the worktree's own, and the
  user's stays as it was whatever the command. A command's shim that finds its
  program by a path into the store (pnpm 12's) is replaced by one that runs the
  user's. The folder of a repo group is mirrored too when it holds a
  `node_modules`, that of a pnpm workspace its repositories are packages of
  (ADR-0014).
  An attempt whose links lead into a pnpm install also starts with
  `pnpm_config_verify_deps_before_run=false`, so `pnpm run` uses the links at
  once, a sealed task's included, instead of installing first; and, where the
  nearest `pnpm-workspace.yaml` up from its worktree is one outside it (git does
  not track the user's, or it belongs to a larger workspace around the
  repository), with `NPM_CONFIG_WORKSPACE_DIR` naming the worktree, as pnpm 10
  would work in the user's checkout. A variable the workspace sets itself wins.
  What this does not cover: a linked package's folder is still the user's, so a
  program that writes into a package writes theirs.
- **The shared install is checked, never repaired.** When a run starts, and
  after each attempt, each repo's install is checked: every name in the
  dependencies and devDependencies of the root and workspace manifests, optional
  ones aside, must resolve as Node resolves it to a folder holding a
  package.json, upward past the workspace when it is a subfolder of its repo.
  A probe makes at most 5,000 reads, file lookups and folder listings to read
  the manifests and look the names up; deciding which folder the install is
  made in (a lookup per lockfile name in each folder up, that folder's manifest
  and workspace globs, and a PnP check) and naming the install command cost a
  few more. One that runs out
  before it has looked at all says the install is unchecked, never whole. Yarn
  PnP is not checked, and a node_modules holding only tools' caches is no
  install. Every name can resolve while pnpm's hoisted links, which packages
  that load what they do not declare depend on, are broken: one in
  `.pnpm/node_modules` that leads nowhere or into a task's worktree, as #756
  left them, makes the install damaged, and the notice says to delete
  `node_modules` and install again, the one repair pnpm has. A miss is a warning notice
  that names the packages and the install command for the user to run, that
  of the folder the install is made in: the workspace's own when it holds a
  lockfile, else the nearest one up holding one whose workspaces take it in.
  Ordewell never installs into the user's
  checkout and never holds a run for it. The notice is given once each time an
  install goes from whole to incomplete; one that goes during a run lists every
  task running since it was last whole and blames none, since a task beside the
  one that ended, or the user's own install, empties it as well
  (`sharedInstall.ts`). A run the user goes on with from a dirty tree, without
  isolation, is checked as it starts too.
- **A task is told the install is the user's.** A task whose worktree links an
  install is told the install is the user's and shared by every task. It must
  never install into it or link it whole elsewhere, never delete through a
  link, and remove the links in its own worktree before installing there, from
  the repository's own worktree in a group. A task in the user's checkout is
  told to install only where its brief says, from the folder the install is
  for. In a child plan the checkout is its delegated task's worktree, whose
  installs are links: its tasks are told so, and named the user's workspace.
  In a worktree the links named are every install entry Ordewell's record says
  it linked. In a child plan, which holds no such record, only the install
  directories that still link out of the delegated worktree are named: one a
  task made there in their place is its own.
- **A start over what no record holds.** `prepare` prunes git's stale
  registrations, then keeps and removes whatever the task's own path and branch
  still hold when no live record does — a crashed attempt's, or one whose record
  was lost — by the rules a retry follows, and refuses when that work cannot be
  kept. A path or branch another record of the run holds is never touched.
- **Windows needs no privilege (ADR-0010).** Directories become junctions and
  files hard links, copied only when a hard link is impossible (a different
  volume), with a notice. Copies are what make the recorded link list matter
  there, since a copied `.envrc` is a plain untracked file.
- **Merge into the user's branch requires consent.** Ordewell merges into the
  branch the run started on, and only while it is checked out
  ([ADR-0042](0042-merge-all-lands-only-on-the-branch-the-run-started-on.md)),
  when the user presses Merge all, or has opted into one of two settings:
  *merge automatically* (in `/settings`; `ordewell automerge` headless), and the
  supervisor at Act (also in `/settings`; `ordewell supervisor act` headless),
  which may call `merge_all` in its wake-up turns
  ([ADR-0029](../supervision/0029-the-supervisor.md)). Both are global user
  settings, opted into once rather than per plan, and a change applies at once to
  the session it is made in ([ADR-0030](../supervision/0030-global-run-settings.md)).
  Without either, Ordewell never merges on its own.

  When an isolated run settles, `handoff` runs and `isolation_handoff`
  (integration branches, base refs, what landed) is broadcast *before*
  `execution_complete` — the TUI closes its execution stream on the latter, so
  anything after it is lost. What follows is the user's: review the diff against
  the base refs, with what the run took in on them (one section per repo), *Merge all* (preflighted in every repo,
  merging all or none, ADR-0014; a normal `git merge`, aborted on conflict so
  the user's tree is left as it was), clean up, or discard. Two cases hand the
  merge to Ordewell instead. With *merge automatically* on, a task that reaches
  a merge gate runs Merge all, and so does the end of a run that settles with
  landed work not yet merged; the handoff is sent only if that merge stops. With
  the supervisor at Act, the handoff is sent marked as deferred to the
  supervisor, who may merge it. Every automatic merge goes through the same
  queue and preflight as the user's: a conflict or a dirty overlap aborts with
  the user's tree untouched, and the gate, or the handoff, waits: looked at
  again by itself where the user's checkout alone stopped it, otherwise tried
  again once the user's checked-out HEAD moves there (ADR-0029).
  Merge all is available whenever a run has unmerged landings, including to open
  a merge gate during a run (ADR-0020); it takes turns with the landing queue,
  so it never reads an integration branch mid-landing. Preparing a task
  workspace takes its turn too: a group's integration tips are consistent only
  between landings, and a branch cut from one a landing had merged into some
  repos but not yet the others would keep that merge after its rollback.
- **Sessions take turns at a checkout.** The queue above is one session's, and
  several may merge into the same checkout, from one process or from several (the
  desktop app, a terminal, VS Code). So Merge all holds `ordewell-merge.lock` in
  the git directory of every checkout it merges into, from its preflight to its
  last merge and for nothing else. They are taken in one order, so two groups
  that share repositories cannot wait on each other. A session waits ten seconds
  at most, so a git command that hangs in one never stops another. It then
  answers `merge-in-progress`, which an automatic merge looks at again by itself
  (ADR-0029). The lock names its process and is touched while that lives: one
  whose process died is taken at once, one not touched for a minute after a short
  watch, whatever its date says. The machine's sleep is no part of that watch,
  since the holder slept too. And Merge all aborts only a merge it began: git
  did not refuse it over another or over the index lock, and `MERGE_HEAD` is this
  run's integration tip.
  Any other merge there is the user's or another session's, and is left as it is.
- **Integration branches go once their work is merged, never before.** Ordewell
  never deletes landed work the user has not merged, and never touches a branch
  it does not own. A Merge all that answers `merged` on a settled run clears it
  up: it is discarded as clean-up does — worktrees and task branches, a kept or
  conflicted attempt's included — and each repo's integration branch is deleted
  where the repo's checked-out HEAD contains it (`git merge-base --is-ancestor
  <branch> HEAD`, then `git branch -d`, which adds git's own refusal for a branch
  a worktree has checked out). The orchestrator then forgets the run, so the
  plan's record, every surface's handoff and every task mark go with it, and the
  next run starts from a HEAD that holds the work. What outlives the record is
  the merge commits that landed each task, which its handoff keeps per
  repository: once the record and the task branches are gone, they are where the
  task's diff is read ([ADR-0012](../planner/0012-the-task-query-read-channel.md)).
  A Merge all during a run
  leaves the run going (ADR-0020): its branches stay for the tasks still to
  land, each landed task whose tip HEAD now contains is marked merged, and a run
  that settles with all of its landed work merged that way is cleared up as
  above instead of handed over. So is a settled run whose session is loaded
  after the user merged it: the saved record cannot know what was merged since,
  so adopting a run asks git again, and a run still holding kept or conflicted
  work the user's branch lacks stays. A stopped, failed, skipped or cancelled
  attempt's kept worktree is judged by what git finds, not by its status: one
  with no uncommitted edit, no live attempt, and its tip in HEAD, on a branch,
  as a commit or as a trial merge (`git merge-tree --write-tree`) that would
  change nothing, as a squash merge leaves it, holds nothing and goes with the
  run, keeping no branch. So does one with an attempt left `active` and nothing live in it,
  as a start held at launch leaves one, whatever git finds in its worktree:
  cleared up, the run would leave the next start of anyone's a run from HEAD,
  which a spent run's replacement leaves to a person's own start of a task in
  a worktree (above, ADR-0028). Adopting a run
  prunes such an attempt when git finds nothing on its branch or in its
  worktree, and keeps one that seats a child as kept work, so a reload can
  clear a merged run (above). A handoff names
  only landed work not yet merged; a repo whose
  integration branch is gone has nothing Merge all could merge, so its landed
  work counts as merged there, while a repo git cannot read at all counts as not
  merged. A surface's handoff shrinks with each status update, which says what
  landed work is still unmerged.
  `blocked`, `conflict` and `failed` — part-way or not — delete nothing. Clean-up keeps the integration
  branch for a user who has not decided; discard deletes it. `discard` takes
  `integration: 'keep' | 'delete' | 'delete-merged'`; `delete-merged` is the
  only mode that decides per branch, and is how a replaced run is discarded,
  whatever its records say: a retry drops a landed task's record, and the branch
  alone still knows what landed.
- **Every run start sweeps.** Once a run is minted or continued, `sweep` deletes,
  in each repo of the group, every `ordewell/<run-id>/…` branch of another run
  that HEAD contains, after a `git worktree prune`. It never touches the current
  run, a branch checked out in any worktree, anything outside the
  `ordewell/<run-id>/<name>` shape, or any branch of a run alive anywhere in the
  group. A run is one unit across the group: it is alive while it has a worktree
  registered in any repo, its folder `.ordewell/worktrees/<run-id>/` holds
  anything but the snapshots its tasks read (which outlast every task), an
  integration branch of it in any repo is one that repo's HEAD
  does not contain (or git cannot say), or its session may still need it
  (below). A run with nothing landed in a repo has
  its integration branch there at HEAD, and since a task holds a worktree only in
  the repos it declares, only the rest of the group says it may be live in
  another plan. A dead run — merged everywhere, or with nothing landed and no
  worktree or folder left, and no session that needs it — is swept. A repo git cannot list stops
  the sweep from deleting anything, since it may be where a run is alive. A
  child plan's run never sweeps: its HEAD holds the tip its siblings start
  from. A sweep that fails is a warning notice; the run starts regardless.
- **A run's life is its session's.** A run that has just started and one that
  is over look alike in git: a branch at HEAD, no worktree. So the integration
  branch says whose it is. Git writes the session, and the state root it is
  saved under, in the branch's own reflog in the step that makes the branch
  (`update-ref --create-reflog -m`, which works with `core.logAllRefUpdates`
  off), so no sweep ever finds the branch without it, from whatever workspace
  it sees the repository, and nothing is left behind when the branch goes. A
  child's run names its root's session, whose lease speaks for the tree, and
  its own. The sweep then reads that session's lease
  ([ADR-0049](0049-a-session-has-one-live-host.md)), which the host took
  before the run was made:
  - No lease, or a holder that is gone with its runners: nobody needs the run.
    So a crash right after the start leaves a branch only until the next start.
    One in the middle of it can leave the integration worktree the start tries
    git with, and no session names that run; the sweep removes that too, where
    the branch says whose it is and never moved.
  - A holder that may live: the run is needed. Once its branch has moved, the
    saved session decides instead, since a run is saved before its first
    landing: one that no longer names the run let it go at Merge all or Discard.
    A branch that never moved is kept whatever is saved, as its start may not
    have been saved yet.
  - The sweeping session's own earlier runs are over: a session has one run.
  - A branch with no such line, from an older Ordewell or with its reflog
    expired, may be any open session's of the workspace, so each of those is
    asked the same. A run whose integration branch is gone is no new one, so
    there only a session that still names it keeps its task branches.

  An older Ordewell reads none of this and can still sweep a newer one's fresh
  branch. Each branch goes by `update-ref -d` with the tip HEAD was found to
  hold, so git itself refuses one a commit reached meanwhile. A run is judged
  and cleared before the next is looked at.
- **A gone integration branch.** A branch deleted by hand or by an older
  sweep, in a repo the run landed nothing in (by its landing ledger), held only
  the base: a task's start and the review diff make it again at that repo's
  recorded `baseRef`, never at HEAD, whose commits since are the user's, and
  Merge all, its gate and the automatic merge count that repo as having no
  work. Where the run landed work that HEAD holds, every commit the ledger
  names there in HEAD (the user merged it by hand, and a sweep then took the
  branch as merged), nothing is lost either: the branch is made again at the
  newest of those commits, so the next task stands on that work, and Merge all
  counts the repo as having no work. Where the run did land work HEAD lacks,
  or may have, the branch took it: each of them refuses,
  naming the repo and the branch, and changes nothing: no other repo's gone
  branch is made again, and a retried task keeps its earlier attempt. A run
  saved before its ledger kept every landing cannot say it landed nothing, so
  it is refused too.
- **Opening a workspace sweeps what earlier runs left.** The daemon's first
  socket on a workspace starts one `LeftoverSweep`, in the background a few
  seconds later, a saved session at a time. Once each open: a workspace no
  socket has named for half a minute is closed, and its next first socket
  sweeps again; a window moving to another session is the same open. It looks only at the runs saved
  sessions name as their own (`run.session`), and only where nobody holds the
  session, here or by a live lease, and the session does not still answer for
  its run: a landing never finished, a task in progress, a record left
  `active`, a seated child or work to recover. A run the whole-run
  `holdsUnmergedWork` clears (the kept-worktree rule above) goes as a delete
  of its session would take it, worktree folders and branches both, and its
  session forgets it with its header untouched, so the list keeps its order.
  The sweep, and a user's Merge or Discard of a listed run, hold the session's
  lease while they work, so another host opens the session before or after and
  never meanwhile; one whose process still answers is not taken from.
  A run holding work the user's branch lacks is listed, naming the tasks that
  landed but are not in that branch and those that never landed, with Merge
  (Merge all's `mergeIntoCheckedOut`, then freed once nothing is left) and
  Discard (unlanded work kept on a branch first). Merge is held as Merge all
  is (ADR-0055 D9): while a delegated task's landed work has a check that has
  neither passed nor been skipped, it answers `merge_past_check`, the checks
  named, and merges only with the user's `pastChecks` yes. In a run it lists,
  the sweep still frees the disk of each task whose verdict passed and whose
  record landed, yet whose worktree is still there (a landing whose clean-up
  failed): `removeLandedWorktrees` removes that worktree and git's link to it
  only when, in every repo, it has no uncommitted edit and no untracked file
  but ignored output, its tip and the task branch's are on the integration
  branch, the task folder holds nothing beside the repos but links, and the
  record is no child's code root with no work to recover. The task branch,
  its commits, the integration branch and the record stay, so Merge, Discard,
  Revert and Retry find the run as a landing that removed its worktree
  leaves it: a revert reads the integration branch, and a retry's `prepare`
  cuts a new worktree from its tip. A failed, stopped or skipped task's kept
  worktree is never one of these. A worktree folder git can no longer read is
  listed apart, with Remove, and holds its run back: nothing removes it but
  the user. Each sweep and action tells the workspace's sockets
  `leftovers_swept`, with the bytes, runs and landed worktrees freed and what waits. The same
  pass trims the raw logs of each session unopened for the configured number
  of days (60 by default; 0 turns cleanup off), unpinned and
  held by nobody ([ADR-0018](../runners/0018-structured-runner-transport.md)
  P1), counted in the frame's `trimmed`, and a sweep that trimmed any says
  `sessions_changed` (`trimmed`) so every list reads its sizes again. Where the
  user turned it on, it deletes a session unused for their chosen days instead,
  one whose plan names no run
  ([ADR-0030](../supervision/0030-global-run-settings.md)), counted in the
  frame's `deleted` and said as `sessions_changed` (`deleted`).
- **Crash recovery.** `pruneOrphans` runs when a session is adopted, in every
  repo: it drops worktrees of tasks that were `active` when the process died,
  directories and branches under the run that no record owns, and stale
  registrations. Kept, failed and conflicted worktrees are what the user may
  want, so they stay, and so does an empty one whose task has a saved session
  to continue: the folder is named after the run, and a runner may tie the
  session to it ([ADR-0018](../runners/0018-structured-runner-transport.md) K1). `release(..., { keep: true })` exists so a task whose
  verification failed is moved off `active` and survives that sweep. Only the
  host holding the session's lease adopts it, continues its run or changes it
  in any way ([ADR-0049](0049-a-session-has-one-live-host.md)): a second host
  continuing the same run id names the same worktrees, and its prune and
  `prepare` would remove a live host's. The lease is keyed by session id, so
  the run names the session that minted it (`IsolationRun.session`), and a
  session adopts only a run of its own: a copy of another session's plan opened
  under a new id (a saved file a script loads, a second checkout on the same
  state root) prunes, continues and discards nothing of that run, drops the
  record and starts clean, as a fork does. A record saved before runs named
  their session is named, as it is read, after the session whose own file
  (or restore state) holds it, but only when no other session's file holds
  the same run. Builds before then saved an adopted run into the adopting
  session's file, a VS Code window reload restored under a fresh id among
  them, so of several holders any may be a copy, and a copy's stale record
  would prune worktrees the run's maker is still working in. The sole holder
  adopts it after an upgrade and the stamp is saved with it; a holder that
  already names this session confirms it. A record that still names no
  session came from no session's file or from one of several, nothing shows
  whose it is, and a session with an id adopts none of it either: it removes
  nothing, says so, drops the record and starts clean. Once the copies have
  dropped theirs, the one file left holding the run is its sole holder. Saying
  whose a record is reads every session file, so only a load that may adopt
  asks: a sweep that only reads every saved session (the landing interlock, a
  branch listing's owners) takes each record as saved, unnamed or not, as it
  keys on the session's own id.
- **Persistence.** `LegacyPlanState.isolation` holds `{ run, resolvers }`,
  written from the orchestrator at persist time like `tasks`, and saved on every
  change to it rather than at the end of the run — the record is what lets a
  crashed process's worktrees be found again. Adopting a saved plan is not
  itself saved: the prune is never written, and what git shows merged since is
  saved only where the load may save — VS Code's restore adopts with
  `persist: false`, and without the session's id a write there would fork a new
  session file on every reload, so it keeps the change for its next save. A fork of a
  plan must not carry the field; the branches it names belong to one plan.
- **Resolve as a task.** `resolveConflictAsTask` adds an AI task on the
  conflicted task's runner and model whose prompt is to `git merge --no-ff` the
  conflicted branch in its own worktree (which starts at the integration tip)
  and resolve it. A script or delegated task has no mode to hand on, so its
  resolver takes its runner's default for the plan's autonomy, never the
  spawn's `build`, which is no mode at all on some runners. A script never
  spawns, so its runner need not be one of the plan's; its resolver's runner
  is admitted to the plan, as a script turned into an AI task by an edit is. When that task lands, the conflicted task is integrated again
  through the same queue: its branch is an ancestor by then, so it merges clean
  — and if the resolver did not really bring it along, it conflicts again rather
  than being taken at its word. A resolver lands only a task that is still
  conflicted: a retry in the meantime replaces the conflict with a new attempt,
  whose half-done worktree must not land through the resolver. Nothing adds the
  task but the explicit call, which is refused while a repair or another
  resolver has the conflict, and starts the resolver where no scheduler would
  (ADR-0015). Conflict repair is the automatic version, run as a new attempt of
  the task itself.
- **Discard does not rewrite the plan.** Discarding a run leaves completed tasks
  completed. Whether their work was kept (merged by hand, or with Merge all) is
  something only the user knows; Mark not done is how they say it was not.
- **A run closes however its last attempt ends.** Cancel, Mark complete or a
  failed spawn close a manual task run, which the scheduler is not driving, as
  a verdict does; an idle `tick` closes it. Left open, the next run would
  inherit its mode. A run paused at a merge gate is not closed: it waits on the
  user, as one waiting on a user task does. Nor is a run held on a usage limit:
  the reset continues it
  ([ADR-0034](../supervision/0034-a-failed-task-blocks-only-its-dependents.md)).
- **The planner is told.** `PlannerModes.isolatedExecution` (one-shot and
  mid-run edits) and `ConversationVariant.isolatedExecution` (the conversation)
  swap the overlap-avoidance rule for one that allows same-file parallelism and
  keeps dependencies for genuine ordering. The shared-workspace text is the
  original, word for word. Below Act a dirty tree counts as *not* isolating:
  the user may still choose to run without isolation, and the ordering rule is
  the safe one then. At Act it counts as the isolated run it starts. The planner and its research subagents never execute in a worktree: they
  start at the workspace root, and read-only planning keeps its existing envelope
  ([ADR-0008](../planner-envelope/0008-planner-exploration-envelope.md)).
- **The planner is told what became of landed work.** With its next turn, in one
  line of counts, once per change: "Landed work: 2 tasks merged into the user's
  branch; none waits to be merged." It is read off the run's own record as git
  last marked it, never told by each merge, so Merge all, automatic merging, a
  merge by hand, Discard, a revert (ADR-0054) and another session's clean-up all
  count (`landedFates.ts`). The plan keeps each task's fate past the run record a
  merge or a discard clears. Before a turn git is asked in one call which landed
  merges no branch of the user's holds, and of each task only where that changed. A
  merge of a closed run that no branch of theirs holds any more is told as taken out
  or rewritten, never as merged. Where the integration branch is gone and git finds the work nowhere
  else, a squash merge and a lost branch look alike, so the planner is told nothing
  of it, and not that nothing waits. A task that landed in several repositories
  counts as merged once each holds it. Work that only waits gets no line, nor does
  a merge the planner made itself. A new live context, and one compacted since, is
  told the counts once more; a task read says the same of one task
  ([ADR-0012](../planner/0012-the-task-query-read-channel.md)).
- **Output belongs to the attempt.** The completion call supplies the durable
  summary; the captured plain-output tail is the fallback for summary text.
  No transcript-directory search determines completion or binds an output to
  a worktree (ADR-0025).
- **A checkpoint needs a live attempt.** A conflicted task is `awaiting_user`
  like a checkpoint is. Approving or rejecting a checkpoint with no attempt
  behind it is ignored, so a conflicted task is never put back to `in_progress`
  with no runner.
- **Surfaces.** The daemon passes `isolation_blocked` and `isolation_handoff`
  through unchanged and has routes for the handoff steps (`/isolation/diff`,
  `merge`, `cleanup`, `discard`), the blocked run's ways on
  (`from-last-commit`, `run-without`, and an older app's `stash-and-continue`,
  which starts from the last commit), `resolve-conflict` and
  `revert-preview`. The TUI marks a
  conflicted task in the plan pane and shows a branch and worktree only in a
  task's expanded detail; the handoff overlay (`/merge`) opens on
  `isolation_handoff` when nothing else is open, and a blocked run asks with a
  picker. The CLI has `ordewell merge
  [review|discard|cleanup]` (`ordewell handoff` is its deprecated name) and `ordewell run
  --from-last-commit` / `--without-isolation`. VS Code shows the same marks on its task cards, a
  handoff card, and a host modal for a blocked run; merge and discard are
  confirmed first everywhere. Each surface offers Merge all mid-run whenever
  landed work is unmerged, with a quiet count; a gated task still waits for
  Merge all (ADR-0020). The stream reports isolation only as it changes,
  so a surface that was not listening is re-told by `Session.runSnapshot()`,
  which carries the marks and the handoff: the socket greets with it, and the
  session routes' load and read answers carry it, so no surface rebuilds them
  from the saved record (`Session.isolationView` still reads the record, for
  the handoff a VS Code merge confirmation names, and the CLI's `status` and
  `handoff` read the saved plan). Whether a merge or a discard ended the run is
  the Session's word, `run_closed`, which `reduceRun` folds into dropping the
  marks, the handoff and the merge view; no surface infers it from a merge
  result.
- **Config.** `worktreeIsolation` (default on), an `ORDEWELL_WORKTREE_ISOLATION`
  environment override, an optional `worktreeSetupCommand`
  (`ORDEWELL_WORKTREE_SETUP`), and `workspaceRepos`
  (`ORDEWELL_WORKSPACE_REPOS`) and `worktreeLinks` (`ORDEWELL_WORKTREE_LINKS`)
  (ADR-0014), following the `BaseConfig`/`EnvConfig` pattern. A repo with hooks
  or submodules that assume one worktree opts out with the setting rather than
  by not being a git repo. In VS Code, `worktreeIsolation` and
  `worktreeSetupCommand` are machine-scope settings read from the user's
  settings only, as `notifyCommand` is (ADR-0053): a folder's
  `.vscode/settings.json` neither turns isolation off nor supplies a command
  that runs in each new worktree.

## Testing decisions

A good test here observes externally visible behaviour: git state at the
porcelain level (worktrees listed, branch contents, whether a merge is reported
as conflicted, whether artifacts and cleanup exist), the `cwd` a Runner was
spawned with, and the task statuses the orchestrator settles on — never the
literal git command lines or private fields.

- **`GitWorktreeIsolation` runs against real temporary repositories**
  (`GitWorktreeIsolation.test.ts`), built the way `sessionStore.test.ts` and
  `workspace.test.ts` build real temp directories. It covers activation and its
  reasons, detection, dirty trees, the task workspace, the bootstrap, atomic
  landing (with a crash mid-landing, and git older than 2.38), the handoff,
  `pruneOrphans`, `sweep` and merged branches. Assertions read `git worktree
  list`, branch tips and file contents, not strings. These are the real-git
  files `npm run test:quick` skips.
- **`TaskOrchestrator` runs against a fake isolation collaborator**
  (`FakeWorktreeIsolation`, in `TaskOrchestrator.isolation.test.ts`), the way
  its existing suite fakes `IRunner`, with `fakeConfig` and the shared test kit
  (`packages/core/src/testing.ts`). It asserts the seam, not git: what `cwd` a
  Runner is spawned with, when a dependent may start, in what order work
  integrates, and what a conflict, a cancel, a retry and a workspace without git
  do to a task.
- **Tests do not run git by accident.** `fakeConfig` has
  `worktreeIsolation: false`. An orchestrator built without an injected
  isolation falls back to git, and the suites run inside this repository; with
  the setting on, they would create worktrees in it.
- **Config and the planner prompt** are covered beside the existing config and
  prompt tests: the `worktreeIsolation` default and its environment override,
  and the overlap rule present or absent depending on whether isolation is
  active.

## Out of scope

- Isolation for non-git version control (Mercurial, SVN). The fallback is
  shared-root execution; only git worktrees are in scope.
- Overlap-aware scheduling from a declared per-task file scope. The concurrency
  policy trusts the dependency graph; conflicts are handled, not predicted. A
  delegated task may declare an advisory scope, which is answered at plan time
  and sends one line on a landing, and gates nothing
  ([ADR-0057](../supervision/0057-information-moves-by-reference.md) R6).
  File-scope-gated scheduling is the obvious follow-up if conflicts prove
  frequent.
- Pushing, pull requests, or any remote operation on Ordewell's own account. A
  person's fetch, pull and push to the tracking remote, at their own request
  through a host, is [ADR-0062](0062-user-git-actions-are-confirmed-at-a-host-and-a-live-run-holds-only-its-landing-branch.md)'s;
  no run starts one.
- OS-level sandboxing of runners. A runner is scoped by its mode
  ([ADR-0001](../routing/0001-autonomous-mode-resolution.md));
  [ADR-0011](../planner-envelope/0011-sandboxing-the-planners-shell.md)
  sandboxes the planner's shell only.
- Redefining how Runners themselves use git; they continue to receive a `cwd`.

## Considered options

- **Full clones per task.** Rejected: a clone duplicates the object store for
  every task and severs the shared ref namespace, so integrating means fetching
  between clones and a crash leaves whole repositories behind. A linked worktree
  shares objects and refs with the main repository, so integration is a local
  merge and cleanup is `git worktree remove`.
- **One shared worktree per batch of parallel tasks.** Rejected: it moves the
  same-file problem rather than removing it. Tasks in a batch would still edit one
  tree at once, a `pass` could still be won by work a sibling later overwrote, and
  there would be no per-task branch to inspect, retry or undo.
- **Auto-merging the result into the user's branch by default.** Rejected: it is
  the one irreversible step, and it would land work in a tree that may hold
  uncommitted changes. Ordewell produces one reviewable branch and the user
  chooses to review, merge or discard. A user who wants the merge made for them
  opts in once, as above.
- **Model-resolved merge conflicts, unbounded and unverified.** Rejected:
  resolving a conflict is deciding which of two changes wins, and handing that to
  a model silently rewrites a merge nobody reviewed, with the verdict depending
  on a model against the rule that verdicts come from evidence. What runs instead
  is ADR-0015's repair: bounded, on the task's own runner and model, and judged
  by evidence — the Verdict still decides, not the model's say-so.
- **Excluding links with a shared `info/exclude`.** Rejected in favor of
  recording the links per task: that file is shared by every worktree of the
  repository, so it would edit the user's repository configuration and leak the
  exclusion into their own checkout.
- **A new record for every run.** It was the first design. Rejected: it is wrong
  for a resumed plan, whose dependents would start from a tree without the work
  already landed.
- **`release(…, { keep: false })` after `merged`** — the obvious wiring.
  Rejected: it drops the record, and the task vanishes from the handoff it
  landed in.
- **Merge all ends the run.** It did, until ADR-0020. Rejected: a merge gate
  needs the user's merge while the run still has work to do, and ending the run
  there would stall parallel work no one asked to stop.
- **Decide isolation when a run starts.** It did, until ADR-0020. Rejected: an
  ops task needs no worktree, so a run of only ops tasks would be parked on a
  dirty tree for nothing.
- **A failed landing fails the task and halts the run.** It did, until
  2026-09-28. Rejected: a red X contradicts the attempt-bound completion call, and halting
  stops every other task over one git problem the user has to fix anyway.
- **Cancel removes the worktree.** It did at first. Rejected: a runner is often
  cancelled because it looked stuck after finishing, and removal took the
  finished work with it.
- **Keep the integration branch until explicitly given up.** It was the first
  rule. Rejected: it left one behind for every run that landed anything, even
  after Merge all had put all of it on the user's branch.
- **Delete the integration branch whenever its run is forgotten.** Rejected:
  `cleanupRun` exists to keep that branch for a user who has not decided, and a
  branch that holds unmerged work is the one thing never given up unasked.
- **Link `node_modules` as one folder.** It was. Rejected: npm, yarn and pnpm
  install a workspace package as a link inside `node_modules`, and through a
  folder link that resolves from the main checkout — a task changing
  `packages/core` built and tested its dependents against the main checkout's
  `core` and its stale build.
- **Link each workspace package's folder into `node_modules` by name from
  `package.json`.** Rejected: the installed links already say which package goes
  where, for every package manager that writes them; reading them avoids a
  second, drifting model of the workspace. Links inside a real package (pnpm's
  `.pnpm` store) still resolve to the main checkout.
- **Turn pnpm's own install before a script off, and link the store.** Rejected
  as the protection: an install typed in the worktree, or a shell that drops the
  variable, still writes the user's. Kept as the second line.
- **Give the worktree a store of its own: a clone, or its folders one level
  deeper with links in them.** A clone is safe, and a large one takes seconds
  and tens of thousands of files for each task; links one level deeper still
  lead into the packages, where an install writes commands.
- **Link nothing for pnpm and install from its store.** Rejected: each task
  waits for an install, which a sealed one has no network for.
- **Install for the user when the check finds damage, or name the task that
  did it.** Rejected: an install reaches the network and changes the user's
  checkout unasked, and races their own; and a check at one attempt's end sees
  what a task beside it, or the user, did as well.

## Consequences

- Non-git workspaces, a missing git binary, `no-commits` and a disabled setting
  run every task in the workspace root, as before isolation existed.
- Integration serializes, so the throughput gain is bounded by the dependency
  graph the planner emits. Isolation makes overlap safe; it does not predict it.
- A linked `node_modules` package is shared, so concurrent installs from two
  worktrees race. The setup command is the escape hatch.
- Git hooks run on the per-task and merge commits as they would for the user. A
  hook that assumes a single worktree refuses the landing, and the task waits on
  the user with its work kept; the user can opt out with the setting.
- Open: a Codex task's `workspace-write` sandbox is rooted at its worktree, and a
  linked worktree keeps its git directory in the main repository, outside that
  root, so a git command the task runs that writes there may be refused.
  Ordewell's own per-task commit and landing run in core, not in the runner, so
  integration does not depend on it. Not checked against a real Codex.
- A take-in is the runner's own `git merge`, outside the landing turn that
  keeps `prepare` from cutting a worktree mid-landing. In a lone repository a
  landing that fails commits nothing, so there is nothing half-done to take
  in. In a repo group, one repository's merge is rolled back when a later one
  conflicts, and a take-in between the two can carry that merge, part of a
  task that has not landed, into the taking task's branch, which then lands
  it; `carriedIn` records what it brought. A take-in that took the landing
  turn, a tool of Ordewell's rather than the runner's merge, would close it.

- An amend of the very lines a run took in stops its Merge all, which merged before
  take-ins: the user commits or merges with git. After any rewrite of what it took
  in, the run takes in nothing more.
- A run whose user changes runner configuration on their branch takes in nothing
  of that repo from then on, silently, until a new run starts.
- A long-lived group whose user commits often takes a snapshot of a repo a task
  only reads for each take-in it reads it at; one no task has linked any more
  goes as the next is taken.

## History

- 2026-09-25 — accepted; wired into the orchestrator, Session, planner prompt and
  surfaces; integration branches deleted once merged; extended to repo groups
  (ADR-0014).
- 2026-09-26 — `node_modules` mirrored entry by entry; conflict repair before a
  conflict reaches the user (ADR-0015).
- 2026-09-28 — a landing git refuses waits on the user instead of halting the
  run; cancel keeps the worktree.
- 2026-09-30 — nested repositories shared live instead of refused (ADR-0019).
- 2026-10-02 — commit subjects name the change, not the plan's task number or run
  id; only change tasks are isolated, isolation is decided at the first change
  task, and Merge all can run mid-run (ADR-0020).
- 2026-10-03 — a blocked run's execution stream stays open for the ops tasks still running; the choice's stream replaces it.
- 2026-10-09 — `.ordewell/skills/` committed and reaching worktrees through git (ADR-0024).
- 2026-10-09 — aligned with [ADR-0025](../runners/0025-structured-only-runners.md).
- 2026-10-11 — Merge all exposed throughout a run for unmerged landings (#85).
- 2026-10-11 — merge at gates automatically, and the supervisor's `merge_all` at Act, as opt-in exits from "never merged for the user" ([ADR-0029](../supervision/0029-the-supervisor.md)).
- 2026-10-11 — implemented the automatic gate setting and core merge_all action.
- 2026-10-11 — `merge_all` reaches the planner as a tool through the command seam, allowed only to a supervisor at Act ([ADR-0029](../supervision/0029-the-supervisor.md)).
- 2026-10-11 — a continue restores the previous attempt's preserved work (ADR-0018, K1).
- 2026-10-12 — the merge consents become global user settings ([ADR-0030](../supervision/0030-global-run-settings.md)).
- 2026-10-12 — the end of a run is a handoff unless the user opted in to automatic merging, which now also merges at the end of a run, or the supervisor at Act merges ([ADR-0029](../supervision/0029-the-supervisor.md), "Merge at gates automatically").
- 2026-10-14 — a failed verdict blocks only the task's dependents instead of halting the run ([ADR-0034](../supervision/0034-a-failed-task-blocks-only-its-dependents.md)).
- 2026-10-14 — a carry-over restores a usage-limit-paused attempt's work for its new runner (ADR-0018, U1).
- 2026-10-17 — the pre-implementation spec this ADR was built from is retired: its testing decisions and out-of-scope list moved here, and the merge paragraph states the global settings and the end-of-run merge that only History held.
- 2026-10-17 — Merge all merges only into the branch the run started on (ADR-0042).
- 2026-10-18 — the Session says when it closed the run (`run_closed`), and a surface re-told by a load or refresh takes `runSnapshot()` instead of reading the run record.
- 2026-10-18 — a run held on a usage limit is no longer closed when its last attempt ends; it stays open for the reset (ADR-0034).
- 2026-10-19 — adopting a saved run asks git what the user merged since and clears up a settled run left with nothing to hand over; a gone integration branch counts as merged.
- 2026-10-21 — a read-only task's worktree lands nothing and is never kept, and removing a worktree follows no link a task put on the way (ADR-0046).
- 2026-10-22: merge automatically and supervisor Act are set in `/settings`; the one-value slash commands are gone from the TUI and VS Code.
- 2026-10-23 — landing commits and merges are written from the commit the task's handoff stated, falling back to its title; a conflict repair's merge names the task, not Ordewell's branches.
- 2026-10-23 — the commits and merges Ordewell writes end with a `Planned-with: Ordewell` trailer, which the user can turn off (ADR-0030).
- 2026-10-23 — Merge all's merge, a continue's merge of kept work and the rescue commit are named for the tasks and carry the trailer, like the landing.
- 2026-10-23 — the messages Ordewell writes land as written, whatever the user's `commit.cleanup`.
- 2026-10-24 — preparing a task workspace takes its turn, and a replaced run's integration branch is deleted only where HEAD contains it, never on the word of its records.
- 2026-10-24 — only the host holding the session's lease adopts, continues or changes its run (ADR-0049).
- 2026-10-24 — preparing a task prunes stale worktree registrations and clears an unrecorded leftover at the task's path or branch, keeping its work first.
- 2026-10-30 — one task's landing can be reverted on the integration branch before Merge all, and a run that reverted one continues (ADR-0054).
- 2026-10-31 — `resolveConflictAsTask` adds one worker per conflict and starts it where no scheduler would (ADR-0015).
- 2026-10-31 — tools' caches in `node_modules` are left out of the mirror, so a task keeps its own and a sealed run can run vitest.
- 2026-10-31 — Execute on a run a dirty tree parked replays the parked start rather than beginning a new run (ADR-0053).
- 2026-10-31 — a run may nest in a delegated task's worktree, with its worktrees under the root's state directory, and a child refuses the user's checkout (ADR-0055).
- 2026-10-31 — `prepare` and the runner's cwd sit behind an execution lease, local by default (ADR-0059).
- 2026-11-01 — a subplanner starts in its delegated task's worktree (ADR-0055 D5).
- 2026-11-01 — landed work whose check has not passed holds the automatic merges (ADR-0055 D9).
- 2026-11-01 — a delegated task may declare an advisory scope: overlap is answered at plan time, and a landing that touches one sends one line (ADR-0057 R6).
- 2026-11-03 — *no remote operation* is about Ordewell's own account: a person's fetch, pull and push through a host is ADR-0062's.
- 2026-11-05 — a script task's resolver takes its runner's default mode, and its runner is admitted to the plan when it is not one of its runners.
- 2026-11-08 — every exit of a spawn lets go of its workspace once, as its end decided: a cancel and a Stop keep the worktree, a removal does not.
- 2026-11-09 — the terminal's command is `/merge`, as the other surfaces say
  "Merge all"; `/handoff` stays a deprecated alias.
- 2026-11-18 — a run names the session that minted it, and a copy of a plan under another session id adopts none of its run: one pruned a live session's read-only worktree.
- 2026-11-18 — a record saved before runs named their session is named after the session whose file holds it, not taken by its first adopter: a copy of a pre-upgrade plan still pruned its owner's worktrees.
- 2026-11-18 — a pre-upgrade record is named after the file holding it only when no other session's file holds the same run: a VS Code reload copy was named after itself and pruned its original's live worktree.
- 2026-11-18 — a sweep that only reads saved sessions leaves a pre-upgrade record unnamed: naming it in every load read every session file once per session.
- 2026-11-18 — a running change task is told where its siblings land and takes in what it needs with `Merge: <subject> (take in landed work)`; a task's diff and its host view start at its fork point, past what it took in.
- 2026-11-18 — the fork point is read from the run's recorded landings, never the integration branch; a parent and its subtask are told of each other; a take-in counts as dependence for a revert.
- 2026-11-18 — the commits a revert makes are kept per repository and the fork point reads them beside the landings, so a take-in past a sibling's revert does not read that revert as the task's own change.
- 2026-11-24 — the generated `.ordewell/.gitignore` ignores itself, so it is no longer swept into a landing (the hazard ADR-0055 recorded) or listed by `git status`.
- 2026-11-24 — a run git finds wholly in the user's branch, with nothing live, unlanded, kept or seating a child left in it, the held task's own work included, is replaced rather than continued when a person's own start of a task in a worktree decides the next run, reverted or not; the planner's, the supervisor's and autorun's starts continue it, as they do a run whose ledger names a landing no record speaks for, and a merged run a held start is in stays at its clear-up; a hold for configuration in the checkout or linked from it, and the other ways configuration reaches a task with no person's start, are as they were (ADR-0028).
- 2026-11-25 — a start is held for configuration where ADR-0028 still checks it, in Guarded and in Full outside a runner's Full mode; a start in Full in that mode goes ahead and says so; who replaces a spent run is as it was.
- 2026-12-02 — at Act a dirty tree starts the run from committed HEAD, with a notice and an overlap advisory at each landing ([ADR-0078](../supervision/0078-act-is-the-one-delegation-dial.md)).
- 2026-12-04 — Two tasks emptied the shared node_modules: an ops task's `npm ci` in the user's checkout, and a task's `npm ci` through a whole-folder link. Tasks are told the install is shared; package managers' records are no longer linked; the install is checked at run start and after each attempt.
- 2026-12-08 — a landed task's handoff keeps the merge commits that landed it, so its diff is read after the clear-up forgets the run record.
- 2026-12-11 — a stopped automatic merge is looked at again below Act too, and one that stopped for the user is tried again once their checked-out HEAD moves (ADR-0029).
- 2026-12-11 — a kept worktree no longer keeps a merged run back by its status: one that is clean, not live, and whose tip the user's branch holds, squash merges included, goes with the run.
- 2026-12-12 — opening a workspace sweeps the runs of saved sessions nobody holds: merged ones go, folders and branches both; unmerged runs and unreadable folders are listed for the user to merge, discard or remove. A listed run's Merge asks first past a check that has not passed, and each open of a workspace sweeps it again.
- 2026-12-12 — the same sweep trims the raw logs of sessions unopened for 60 days (ADR-0018 P1), counts them in `leftovers_swept`, and says `sessions_changed` once it trimmed any.
- 2026-12-12 — in a run the sweep keeps for the user, a passed, landed task's worktree still left is removed once it is clean and its commits are on the integration branch; its branch, commits and record stay, and `leftovers_swept` counts it in `freed.worktrees`.
- 2026-12-12 — a file a group task wrote in its task folder outside every repo, which no git status sees, is work: a kept record holding one keeps a merged run from clearing up and from the sweep, as it keeps a landed worktree (the run's own shared links aside). The sweep also judges all else a discard would keep on a branch: a landed task's worktree left behind holding an edit or a later commit, and a task folder or branch of the run no record names. Such a run is listed for the user's Merge or Discard, which names the branches it keeps, rather than freed with that work moved to a branch no one is told of, or deleted.
- 2026-12-22 — the days before that trim are the user's `logCleanupDays`, 60 unless changed and 0 for off (ADR-0030), and a session pinned or opened while a sweep runs keeps its logs.
- 2026-12-23 — where the user turned it on, the same sweep deletes sessions unused for their `sessionDeletionDays` (ADR-0030), counts them in `leftovers_swept` as `deleted`, and says `sessions_changed`; a session whose plan still names a run is never one.
- 2026-12-24 — the packages of a pnpm workspace get their `node_modules` too: only `package.json`'s `workspaces` was read, so in a pnpm monorepo a task found no package's dependencies.
- 2026-12-24 — a package manager's store (`.pnpm`, `.store`, `.bun`) and records are out of the mirror: pnpm 12 installs before `pnpm run`, and through the linked store a task rewrote the user's hoisted links, which broke with its worktree (#756). The install check sees that damage.
- 2026-12-27 — below Act the user may start a run from their last commit, their edits left alone: the rejection was of doing it unasked. Such a run never falls back to their checkout, and Merge all stops on a file they deleted or ignore. Seen: git merged over both in silence, a failed `git worktree add` ran the tasks beside the edits, a task wrote a staged `.env.example` through its link and an edited nested repository, and an autostash lost a staged version.
- 2026-12-28 — what Merge all keeps of the user's in a run from their last commit it keeps in every run ([ADR-0014](0014-multi-repo-workspaces.md)).
- 2026-12-28 — sessions take turns to merge into one checkout, across processes, and Merge all aborts only a merge it began. Seen on real git: a session whose merge was refused over another's aborted that one, so neither landed or each reported the other's conflict, and a merge the user had just begun by hand lost its half-made resolution.
- 2026-12-28 — a run takes in what is new on the user's branch before a fresh worktree is cut and before Merge all, where it merges cleanly and brings no runner configuration. This reverses the rule that a branch that moved on does not retarget the run: with several sessions in one repository, runs built on stale code and met at Merge all. The base ref still never moves; what came in is recorded beside it and is never the run's work.
- 2026-12-28 — a person's git settings no longer reach the merges between Ordewell's own branches, and one that stands against Merge all is named. Seen on real git: `merge.verifySignatures` kept every task from landing, `merge.log` wrote internal branch names into history, `diff.ignoreSubmodules=all` dropped a task's moved submodule from its landing, `merge.ff=only` merged half a group, and a branch's `--squash` left a merge uncommitted that was reported as done.
- 2026-12-29 — a start no longer offers to stash: the edits left the folder and nothing brought them back or reminded the user, while a start from the last commit isolates from the same commit and leaves them. The check for a git identity reaches a Session's run, which its lease wrapper had kept it from since it was made, so no released build refused; and an identity an agent writes to the shared git config is put back, by its own calls as the evidence, while the user's own change stays. Seen in 0.20.0 on Linux: an agent's made-up name and address stayed in the user's repository.
- 2026-12-29 — a reopened run keeps the worktree of a task it can continue even with nothing written in it, as a Stop does. Seen live: it was dropped, and with it the run, so the task was continued in a new folder its runner's session did not belong to.
- 2026-12-30 — the first screen says what is uncommitted in one line (`uncommittedNotice`): the branch, or the repositories of a group, and what a run does about it at the supervisor's level as it is set. It named both levels' answers, the commit and the ops rule before; those stay on the plan's own card.
- 2026-12-30 — `**` in the workspace globs takes in packages at any depth, as in npm and pnpm: it was read like `*`, so a task found no dependencies of a package in a deeper folder.
- 2026-12-30 — the planner is told, once per change, what became of landed work. Seen in a walk through a release: after Merge all it said the work still waited to be merged, and after Discard it advised reverting tasks whose work was gone; a merge was only a transcript line, which a live planner never reads, and a discard left none.
- 2026-12-31 — a sweep asks the lease of the session a run belongs to, which the integration branch names from its first moment, and no longer takes a branch at HEAD with no worktree for an old one. Seen: of two sessions started at once in one repository, the second deleted the first's new branch, and its tasks could not start. A mark in memory, or a file beside the branch, would each leave a moment or a crash uncovered. A branch is deleted only at the tip it was judged by, and the sweep of an opened workspace holds a session's lease while it removes its run. Killing a start at each of its git calls showed one more leftover, the worktree it tries git with, which nothing cleared. Eight sessions starting at once showed another: git stops over a worktree entry a second git process has not filled in yet, so a git call refused over one is asked again for under a second.
