---
name: land-pr
description: Attach to the one task whose done criterion is a merged GitHub pull request, or a green one it may not merge. It pushes, waits for the checks, fixes real failures, merges the tested head and confirms the merge. Not to tasks that only open, review or fix-and-push a PR.
applies-to: task
---

Land one pull request with `gh`: the one your brief names, or one you open from your branch. Other forges: the same rules hold with other commands; this skill does not cover them.

Your turn ending ends the task. Never wait in the background, schedule a wake-up, or stop to "check back later". Every wait is one foreground command; act on its result in the same turn. Type values in literally: no `sleep`, `timeout`, `perl`, loops or `$(...)`, which are blocked or missing on some systems.

Never use `--admin`, approve your own PR or bypass a rule, even when gh suggests `--admin` and you have the rights.

1. Push, open the PR if there is none (`gh pr create --fill`), then record its head: `gh pr view <pr> --json headRefOid,baseRefName,url,isDraft`. That SHA is what CI tests and what you merge. A draft cannot merge: run `gh pr ready <pr>` only if your brief asks you to merge it.
2. Wait for every check: `gh pr checks <pr> --watch --fail-fast --interval 180`, with your shell tool's timeout at its maximum (Claude Code: 600000 ms).
   - If your tool returns while gh still runs, never start a second wait beside it. Claude Code ("moved to the background"): stop it with TaskStop and the ID it gives, then run the same command again. Codex (a session ID): keep reading that session with an empty `write_stdin` and the longest wait until it exits. A runner that killed it at its timeout: run it again.
   - "no checks reported": they have not registered yet, or the repo has no CI. `gh run list --commit <sha>`: a run means wait on it with `gh run watch <id> --exit-status --compact --interval 180`, then step 2 again. No run: `gh run list` sees only Actions, so ask whether any CI reports on the base branch (`<base>` is its `baseRefName`): `gh api 'repos/{owner}/{repo}/commits/<base>/check-runs' --jq .total_count` and `gh api 'repos/{owner}/{repo}/commits/<base>/status' --jq .total_count`. Both 0: the repo has no CI; go to step 5. Otherwise its checks have not reached your head yet: run step 2 and these again, at most 10 times, then end `blocked`, naming the base's checks. Never merge a head no check ran on.
3. When the wait ends, see what gates: `gh pr checks <pr> --required`. gh lists a required check only once it has started, so "no required checks reported" does not mean none are required: step 5 asks GitHub.
   - A failed or cancelled check listed as required: step 4.
   - A failed check not listed: if its log shows your change broke it, step 4. Otherwise name it in your handoff; it no longer stops you. If `--fail-fast` cut the wait short, run step 2 once without `--fail-fast` so the rest finish. A failure you already named sends you on to step 5, never back to step 2.
   - A check in `ACTION_REQUIRED`, or a run waiting for approval: a person must approve it; end `blocked`.
4. A check failed. Read only the failure: `gh run view <run-id> --log-failed`.
   - Infrastructure or known flake (runner lost, network error, cancelled before any step ran, a test the repo lists as flaky): `gh run rerun <run-id> --failed` once, then wait again. A second failure is real.
   - Failing on the base branch too (`gh run list --branch <base> --workflow <workflow> --limit 3`): not your change; end `blocked`, naming it.
   - Real: reproduce it locally, keep a failing test, fix, run that test and the touched package's tests, commit, push, and go back to step 1. Follow `tdd` if it is attached.
   - If the cause is still unclear after one fix, or the third push is still red, end `blocked` with the check, a log excerpt and your best hypothesis.
5. Ask GitHub before merging.
   - `gh pr checks <pr> --json name,bucket` lists a `pending` check: more registered since the wait; go back to step 2, without `--fail-fast` once you have named a failure. Read the list, not the exit code: with a failed check gh exits 1 even while others are pending.
   - The PR's state (gh prints nothing when it queues a PR instead of merging it), with `<owner>` (its `login`) and `<repo>` from `gh repo view --json owner,name`: `gh api graphql -F n=<pr> -f o=<owner> -f r=<repo> -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){state,headRefOid,mergeStateStatus,isMergeQueueEnabled,isInMergeQueue,mergeQueueEntry{state,position}}}}'`
   - `headRefOid` is not your SHA: someone pushed; fetch and go back to step 2, at most twice, then end `blocked`.
   - By `mergeStateStatus`: `CLEAN`, `UNSTABLE` or `HAS_HOOKS`: merge. `BLOCKED`: a required check has not reported, or a review or rule is missing; wait once more (step 2), and if it stays `BLOCKED` with nothing pending, you may not merge (below). `BEHIND` where the repo requires it up to date, or `DIRTY`: merge the base in, resolve, test, push, go back to step 1, at most twice. `UNKNOWN`: ask again.
6. Merge exactly the head you waited on, by `isMergeQueueEnabled`:
   - No queue: `gh pr merge <pr> --squash --match-head-commit <sha>`, or `--merge` or `--rebase` where the repo's guide asks for it or squash is not allowed (`gh repo view --json squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed`).
   - Queue: `gh pr merge <pr> --auto --match-head-commit <sha>`. If gh says "Auto merge is not allowed for this repository", enqueue directly: `gh api graphql -f id=<id> -f sha=<sha> -f query='mutation($id:ID!,$sha:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$sha}){mergeQueueEntry{position}}}'`, with `<id>` from `gh pr view <pr> --json id`.
   - In the queue, wait on its runs: `gh run list --event merge_group --limit 20` (their branch holds `/pr-<pr>-`). A group may start one run per workflow: watch them one at a time with `gh run watch <id> --exit-status --compact --interval 180`, under step 2's rules. A run's result is not your PR's: a PR ahead of yours can fail it, and the queue then rebuilds yours with new runs. After each run, ask step 5's query again. If no run holds `/pr-<pr>-` yet, the queue has not built your group: watch a run ahead of yours that has not completed with `gh run watch <id> --exit-status --compact --interval 180`, then list again. With none, GitHub usually starts your group's runs within half a minute of queueing: ask step 5's query and list again, at most 10 times, then end `blocked`, naming the entry's state and position (the queue merges it on green without you).
7. Confirm: step 5's query shows `MERGED`. Only then end `done`, with the PR URL and merge commit (`gh pr view <pr> --json mergeCommit`). `OPEN` with `isInMergeQueue` false after it was queued: it was removed. Read why on the PR, treat a failure as step 4, and enqueue again at most once. `autoMergeRequest` does not tell you whether it is queued.

If you may not merge (your brief or the repo's guidance says so, a required review is missing, or gh refuses for permission), leave the PR green at the recorded head and end `blocked`, naming what a person must do. If your brief asked only for a green PR, end `done`.

Keep it cheap: never print a whole log, and never poll in a tight loop. One wait per ten minutes is enough. gh may suggest `gh event listen`; do not use it here.
