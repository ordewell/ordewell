---
status: accepted
amends: ["0013"]
---

# 0049 — A session has one live host: the session lease

*Pending:* [ADR-0084](../surfaces/0084-another-machine-drives-a-session-over-ssh-and-the-session-stays-where-it-runs.md)
lets a TUI's daemon outlive the TUI, keeping its run and its lease, and has a
later `ordewell tui` in that folder rejoin it: the private daemon per TUI no
longer stays as it is.

## Problem

Nothing stopped two Ordewell processes from running one session at once.
Every TUI launch gets a private daemon on a free port, so two TUIs, or a TUI
and a daemon started by `ordewell run`, are two **hosts** in one checkout.
Each adopts a saved session when asked — the daemon's `POST
/api/sessions/:id/load`, the client's automatic re-adoption on
`session_not_found`, VS Code's session load and restore — and none of them
asked whether another live process was already running it.

On 2026-10-24 two hosts ran one session for about a quarter of an hour. Both
continued its isolation run, so a task whose order had not changed got the same
worktree path and branch in both: the second host's `prepare` removed the
"previous" worktree, which was the first host's live attempt, and re-created it,
leaving two runners in one directory; where the first still had the branch
checked out, `git worktree add -B` failed. Both wrote the session file, and the
last writer dropped the other's isolation records, orphaning its worktrees.
Both wrote the same task logs. The first host's task logs then stopped at one
instant while at least one of its Claude Code runners went on editing its
worktree for another ten minutes: a host that goes away can leave its runners
alive and writing.

## Decision

**A host holds a session's lease while it has the session open; another host
is refused that session while the holder lives, and takes the lease over once
the holder and every runner it started are gone.**

The lease is `lease.json` in the session's own directory under
`.ordewell/sessions/` (beside its task logs). It records the holder's pid, a
host id minted once per process, what kind of host it is when known (a daemon
and its port, the TUI a private daemon serves, a VS Code window), when it took
the lease, a heartbeat, and the process groups of the runners it has started.

The **Session** holds its own lease through a `SessionLease`, built by
`createSession` from the process's `LeaseHost`, so every host that runs a
Session — the daemon, the VS Code extension host — is covered at one seam.
Only a root Session holds a file. A child Session's lease is a view of its root's
([ADR-0055](../supervision/0055-a-delegated-task-is-a-child-plan-behind-the-runner-seam.md)
D13): the root's covers the tree, runner groups included, and a child takes and
lets go of nothing.

## Key properties

- **Claim before adopting (L1).** `Session.loadPlan` of a different plan claims
  the lease of the session it adopts before it drops anything it holds, so a
  refusal leaves the plan held now as it was. A load that saves writes the
  adopted plan while it holds both leases, for the same reason: a disk that
  refuses it leaves the session open here as it was and lets the other lease
  go, since the run the load would stop could not be started again. The plan
  held now is dropped while both are held too, so what it saves as it goes
  never takes the lease it is leaving back from the one just claimed. A new
  session's lease is claimed at its first save, a host-assigned id's as its
  planning starts. The pool destroys a Session whose adoption was refused; the
  live one keeps running.
- **A refusal names the holder (L2).** `SessionHeldError` carries the holder as
  data (`SessionHeld`) and says it in plain words: who, by pid and kind, and
  since when. The daemon answers it with `409` and the code `session_held`,
  with `sessionHeld` in the body. The client's automatic re-adoption hands that
  refusal to the caller instead of the `404` before it, and the TUI, `ordewell
  sessions load` and VS Code show its words.
- **Takeover needs the holder gone, and its runners (L3).** A lease may be
  taken over when its holder's pid answers no signal, or its heartbeat is older
  than `LEASE_STALE_MS` (a pid that answers may have been handed to another
  process). Even then it is refused while any process group the holder recorded
  still has members: a host killed outright never ran the teardown that stops
  its runners, and they go on writing in the worktrees a new holder would
  prepare. The refusal names those groups and how to stop them. A host does not
  leave its runners to that: each group it starts has a small shell waiting on a
  pipe only that host writes, which the kernel closes as the host dies, however
  it dies, and the shell stops the group as a Stop does, SIGTERM and, after the
  grace, SIGKILL. A host going politely has asked already, so it says so down the
  pipe and the shell owes only the SIGKILL. So the refusal covers the moments
  that takes, and Windows, which has no such group.
- **Every write holds the lock (L4).** Taking the lease, its heartbeat and
  letting it go each run holding `lease.json.lock` (`withFileLock`, the settings
  file's lock), and write by rename. A takeover and the old holder's heartbeat
  therefore cannot both write, and no reader sees half a lease.
- **No lease, no save and no run (L5).** `Session.persist` saves nothing while
  another host holds the session, and says so once. The orchestrator's
  isolation is wrapped (`leasedIsolation`) so that every change to the run —
  start, prepare, reopen, land, release, prune, merge, discard, sweep — is
  refused without the lease; reads of git go through, and a host reads the
  files, diffs and branches of a held session's run from its saved record
  without the lease
  ([ADR-0064](../surfaces/0064-a-host-reads-files-and-git-for-the-user-confined-to-the-workspace.md)). VS Code's own direct
  save checks too. A planner turn on the session is refused the same way, and
  so is resolving a conflict as a task: a turn runs the user's agent and writes
  a PRD into their checkout, and the task would start work the host could not
  save. A turn live when the lease is lost is abandoned, so nothing it answers
  lands, and a cleanup or discard of the run is refused before its children's
  nodes close. A child's turns go by its root's hold. A new goal is judged by the
  session it writes: under a host's fixed id that is the held session, and
  under a minted id it is a new one, so a Session that lost its lease may still
  plan. One write is the exception: a host that does not hold a session may
  append one line to its `user-actions.jsonl` under the file lock, naming the
  user's action on the run's landing branch, for the holder to fold into the
  timeline ([ADR-0062](0062-user-git-actions-are-confirmed-at-a-host-and-a-live-run-holds-only-its-landing-branch.md) G6).
- **A lost lease stays lost (L6).** A holder whose heartbeat finds another host
  in its lease file has lost the session: it is told so, stops its run, and
  saves nothing more. What it holds is older than what the new holder has saved,
  so it never claims the lease back on its own; opening the session again is
  the user's.
- **Released on close and shutdown (L7).** `Session.destroy` lets the lease go
  and the Session never takes it again: a save that settles afterwards is
  dropped, not a reason to hold the session from every other host. What the run
  has under way goes first, its ticks, attempt ends and a Stop's releases, every
  change to git among them, and `gone` says so; a change asked for past that is
  refused, since the lease no longer stands behind it. A new plan
  under a fresh id lets it go too; the daemon's shutdown destroys its sessions,
  VS Code's deactivation its Session, and the process lease host lets every
  lease go on exit. A host in one process holds a lease once for all its
  Sessions of that session, so a daemon replacing a live Session under its id
  keeps it.
- **A run at work elsewhere refuses a delete (L8).** Deleting a session is
  refused while another live host's lease says its run is live (`runLive`),
  isolated or not, its child plans' included since the root's lease speaks for
  the tree, and with `discardUnmerged` too. The run would otherwise carry on
  and save the session back, its logs gone. The refusal names the holder, and
  nothing here stops first. It is asked again before anything is removed, and
  once more before the files go. One whose holder is gone, judged as a
  takeover judges it (L3), can be deleted, so a killed host's last lease blocks
  nothing.
- **A holder with no run at work closes a session deleted elsewhere (L9).** A
  session another live host merely holds open, idle or planning, can be
  deleted. Under the lock, and only if its run is still not live, the deleting
  host writes its own record over the holder's, marked `deleted`, and leaves
  that one file when the session's files go. The holder finds it at its next
  save, start or heartbeat: it has lost the session (L6), says that it was
  deleted and where, stops, and drops it, and once all it had under way has
  gone it removes the file. VS Code drops its restore snapshot too, which would
  bring the session back in the next window. A run starting there as the
  session is deleted either refuses the delete or finds the mark and stops,
  since both go through the lock. A holder that predates the mark reads a
  takeover, which stops its saves as well; it, or one that dies first, leaves
  the one small file behind.
- **A clean-up asks more of a dead holder than a takeover does (L10).** A
  run's sweep reads its session's lease
  ([ADR-0013](0013-worktree-isolation.md)) and takes nothing while the holder's
  pid, or a runner group it recorded, still answers, however old the heartbeat
  is: a computer that just woke, or whose clock moved, has a stale heartbeat
  and a live host. Only a heartbeat a week from now, past or future, outweighs
  a pid that answers, since that pid is another process's by then. A sweep
  takes no lease to ask.
  The clean-up of an opened workspace takes the lease of each session whose
  run it removes, for as long as that takes.

## A TUI's daemon

Each TUI starts a private daemon, and on macOS and Linux that daemon outlives
it ([ADR-0084](../surfaces/0084-another-machine-drives-a-session-over-ssh-and-the-session-stays-where-it-runs.md)
M7), still holding its sessions' leases.

- It is detached, in a session of its own, so a terminal hangup does not reach
  it.
- Quitting a TUI while the daemon has a live run asks whether to keep the run
  going or stop it, keeping by default. A signal or a crash takes that default,
  and a hangup always leaves the daemon. With no live run, a quit stops it. A
  TUI asks nothing of a daemon it neither started nor rejoined, which goes on
  without it.
- Left behind, it exits by itself once no run or planner turn is under way and
  no client is at it: neither the TUI that started it nor one that rejoined it
  lives, and no socket follows it.
- A later `ordewell tui` in the folder finds it by its leases there and rejoins
  it and its session instead of starting another: a holder that is a TUI's
  daemon, whose TUI is gone, that no other TUI has rejoined, that answers as the
  lease's process and speaks the same daemon contract. While the first TUI
  lives, a second starts its own. A rejoining TUI names itself in
  `~/.ordewell/server-<port>.tui`, since the lease keeps naming the TUI that
  started the daemon.
- On Windows the daemon shares the TUI's console and goes with it. Detached
  there it has no console, and each runner it started opened a window of its
  own. Runners start hidden now, but a run without its TUI is untried there. As
  a host exits on Windows it ends its runners' trees with `taskkill`, since a
  hidden runner no longer goes with the terminal.

## The lease file

| Field | What it is |
| --- | --- |
| `hostId` | Minted per process, so a restarted process at a reused pid is not the holder. |
| `pid` | Probed with signal 0; `EPERM` counts as alive. |
| `host` | `{ kind: 'daemon', port, ownerPid? }` or `{ kind: 'vscode' }`; absent when unknown. `ownerPid` is the TUI that started the daemon, which may be gone. |
| `since` | When this host took the lease. |
| `heartbeatAt` | Refreshed every `LEASE_HEARTBEAT_MS` by a timer that never keeps the host up. |
| `runnerGroups` | `runnerGroups()` from `processTree`: the groups this host leads that still have members, refreshed with every heartbeat and as each runner starts. |
| `runLive` | Whether the holder's run is live (ADR-0062 G7), written with every heartbeat, as a run starts or merges, and as any control of the user's begins and ends, a single task's start or retry among them; a Session that cannot say counts as live. Absent from a holder that predates it. |
| `deleted` | Set by a host that deleted the session while another held it (L9); then `hostId` and `pid` are the deleting host's, and the session is no one's. |

A record naming this very pid under another host id is a host that died and
whose pid this process was given, unless that id is another `LeaseHost` alive
in this process, as a test makes.

## Testing decisions

Two hosts are two `LeaseHost`s with different ids in one test process, over
one real temporary workspace: two Sessions built with `makeSession({ leaseHost
})`, or two `OrchestratorPool({ leaseHost })`s. Liveness (`alive`,
`groupAlive`), the clock (`now`) and the recorded runner groups are injected,
so a dead holder, a stale heartbeat and orphaned runners need no process. A
session given its own `saveSession` holds no lease unless given a host, so the
suites that never touch disk are unaffected. The surfaces are tested at their
own seams: the daemon route's code and body, the client's re-adoption against a
throwaway HTTP server, the TUI effect and the CLI command against a refusal.

## Out of scope

- Locking across machines or over network filesystems.
- Cleaning up the worktrees the incident orphaned.
- Read-only viewing of a held session beyond what `GET /api/sessions/:id`
  already serves from the file.

## Considered options

- **Build on the daemon's port ownership (`ensureDaemonOwned`).** Rejected: it
  answers whether a daemon listens on a port, and every TUI's private daemon is
  on its own port; VS Code is no daemon at all.
- **One daemon per workspace.** Rejected here: it changes which daemon every
  TUI uses, and still leaves VS Code as a second host.
- **The in-process isolation locks (`IsolationLocks`).** Rejected: promise
  chains in one process; the hosts are two processes.
- **A pid file with no heartbeat.** Rejected: a dead holder's pid can be handed
  to another process, which would hold the session for ever.
- **An OS lock held by an open descriptor (`flock`).** Rejected: Node has none
  without a native addon, and it would not carry the holder's words.
- **Exclusive create of the lease file alone, no lock.** Rejected: taking over
  a dead lease means removing it first, and two takers, or a taker and an old
  holder waking to beat, can each remove the other's.
- **Kill the dead holder's runners on takeover.** Rejected: a recorded group id
  is recyclable once the group empties, and signalling a stranger's group is
  what `killTree` refuses to do. The refusal names the groups instead.
- **End a runner from its Ordewell binding when its host is gone.** Rejected:
  the binding is a server the runner calls; a runner whose calls fail goes on
  editing.
- **Record only the session's own runners.** Rejected for now: the spawn is
  several layers below the Session. A host records all its groups in every
  lease it holds, which can refuse a takeover over a runner of another of its
  sessions, and never lets one through beside a live runner.

- **Refuse a delete while any live host holds the session.** Rejected: a host
  commonly holds sessions nobody is looking at. A daemon keeps every session it
  adopted until it stops, a CLI command's among them; the desktop app keeps every
  one clicked in it, and offers no way to close one; VS Code reopens its last.
  "Close it there first" would often mean stopping a daemon, or quitting the app.
- **Take a lease file that has gone as the word that the session was deleted.**
  Rejected: a `git clean` removes it too, and the holder then writes the session
  again from memory, which is what saves it.

- **Stopping a killed host's runners only from the next host.** Dropped: a real
  run's runner went on for as long as its turn lasted, committed to its task's
  branch and spent tokens no ledger heard of, with nobody starting a next host. A
  runner ends its turn when its stdin closes, so nothing it does by itself is
  soon enough.

## Consequences

- A second TUI, CLI daemon or VS Code window opening a running session is told
  who runs it instead of running it again.
- A crashed host's sessions reopen once its pid is gone, or a minute after its
  last heartbeat, and only once its runners are stopped.
- A host suspended past the stale age (a debugger, `SIGSTOP`) can be taken over
  if its runners have ended; when it resumes it finds itself lost and stops.
- On Windows a runner has no process group of its own, so no groups are
  recorded and a killed host's runners are not detected there.
- Every save reads the small lease file first.

## History

- 2026-10-24 — accepted.
- 2026-10-24 — L7 states that a destroyed Session never takes its lease again: a late save claimed it back and held the session from every other host.
- 2026-10-31 — L1 covers a load the disk refuses: a Session that kept the plan after its save failed would run tasks the user never saw.
- 2026-10-31 — L1 holds both leases until the plan held now has gone: its last saves re-claimed the old lease and let the picked one go, and a host opening it then won.
- 2026-10-31 — the root's lease covers its tree, and a child session holds none of its own (ADR-0055 D13).
- 2026-11-01 — L5 covers planner turns and resolving a conflict as a task: neither read the lease, so a host that had lost a session ran its planner and wrote its PRD.
- 2026-11-01 — L5 reaches a turn already live at a takeover, and a cleanup's write to the tree log: both ran on past the lease.
- 2026-11-01 — from a real run: L3's runners no longer wait for a next host, a small shell stops a group whose host has gone.
- 2026-11-01 — L7 waits out what the run has under way: a release still in git as a Session closed ran with the lease let go, in a tree a next host could hold.
- 2026-11-03 — L5 lets a host read a held session's run files, diffs and branches without the lease (ADR-0064).
- 2026-11-03 — the record carries `runLive`, for ADR-0062 G7's interlock in another host.
- 2026-11-03 — L5's one exception: a non-holder appends a user-action line to `user-actions.jsonl` under the lock (ADR-0062 G6).
- 2026-12-07 — a TUI's daemon outlives it, retires once idle, and a later TUI in the folder rejoins it (ADR-0084 M7).
- 2026-12-23 — L8: a delete is refused while another live host runs the session. A run in a shared folder leaves no isolation run to judge by, so it was deleted from under its host.
- 2026-12-23 — L9: an idle holder closes a session deleted elsewhere: it had saved it back, its task logs gone. `runLive` is written as a single task starts or is retried too, which a delete and ADR-0062 G7's interlock read up to a heartbeat late.
- 2026-12-31 — L10: a run's clean-up goes by its session's lease, and by the holder's pid over its heartbeat (ADR-0013).
