# Ordewell — Domain Glossary

The shared vocabulary for Ordewell. When code, issues, plans, or refactor proposals
name a domain concept, use the term as defined here. Synonyms listed under *avoid*
are deliberately not used — they blur a distinction the project cares about.

This file is the vocabulary the rest of the documentation is written in (see
[AGENTS.md](AGENTS.md)), and it grows as terms get resolved during design.

---

## Planning & execution

**PlanStore** — the deep module owning all plan-shaped state: the task tree
(`planTasks`), the flattened index (`allTasks`, `taskMap`), and `planRunners`.
Owns structural CRUD (`add`/`remove`/
`update`), status mutations (`markCompleted`/`markFailed`/
`markInProgress`/`retry`), the named run-preparation op (`resetForRun` — flip
AI tasks to approved, preserving completed ones unless the plan was freshly
generated; it is what gives a failed task a fresh chance, which a load never
does), runner-set validation, and the `rebuild` internal seam. Completed
and failed are read from `task.status` alone — there is no second record — so
`isCompleted`, `completedCount`, `isAllComplete` and the scheduler's
dependency checks always agree. The store owns its task objects: `load` copies
what it is given, the getters return readonly views, and `snapshot()` is the
detached copy a caller may keep or persist. The TaskOrchestrator is a
pure scheduler that calls `store.markCompleted(id)` instead of mutating task
state directly; Session owns the store and routes plan mutations through it.
*Avoid:* "the task list", "the plan state" — PlanStore is the module; the
plan is the artifact.

**Session** — the deep module owning one plan's full lifecycle: generation,
execution, mutation and persistence. It
*hosts* the planner conversation but does not own it: `startPlanning`,
`continueConversation`, `isConversationActive`, and the **Planner turn**'s
`isPlannerBusy` and `abortPlannerTurn` are thin delegations to a
**PlannerConversation**, which reaches plan state, persistence and scheduling
only through the host interface Session hands it.
**`createSession(deps)` is the composition root**: hosts pass injected adapters
(`config`, `runner`, `registry`, `fsAdapter`, `broadcast`, `modelResolver`,
`settings`, and optionally `aiService`/`planner`/`isolation`/`taskOutput`/
`saveSession`) and it builds every collaborator — PlanStore, the
TaskOrchestrator, the **SessionCatalog**, the approval chain, the web fetcher, the
**SessionEventRelay**, the live planner transport — and wires them, so the
Session constructor only receives them. The deps are the test seam
(`makeSession` builds through `createSession` with a persistence fake); no test
reaches into private fields, and none spies on a module export. The Session is
transport-agnostic. The orchestrator's observer is subscribed once for the
session's lifetime (not per-operation), killing the double-subscribe class of
bug — and it is the orchestrator's *only* notification channel: refresh
signals travel over it and become `status_update` broadcasts (there is no
separate `onRefresh` callback for a surface to wire). **Live planner turns**
are the Session's alone: every reply goes through its **PlanTurns**, which
holds the scheduler's new starts for the turn and lets them go when it ends,
so no surface is told or has to act.
The Session adds to the relay's observer only the saves some events owe, each
made before the event is announced: a task that settles on its own
(`onTaskSettled` — completed, failed or awaiting the user) is saved as it
settles, in one save with what supervision took from it, so a shared run does
not wait for its end to record a verdict. Any other changed status is saved
within a second, and at once when no save came in the second before: a save
writes the whole plan, so a burst of starts shares one. A crash inside that
second loads such a start as not yet started, which is why a script's start,
whose effects do not wait, is saved before the script runs.
Any save may land in the middle of a planner turn, and none settles it: the
turn holds what it writes until the mutation that lands it (see
*PlannerConversation*), so there is nothing of it for another save to write.
Mutation is an internal seam — every structural plan mutation *and every
settled conversation turn* (plan commit, task-ops apply, planner message) runs
one `mutatePlan` ritual (store op → persist → broadcast). The ritual covers plan
edits only. User controls that change task state through the orchestrator
(execute, approve the review, reschedule, stop, retry, cancel, mark complete or
not done, force start, run one task, continue a task, the two ways past a dirty
tree, Merge all, clean up or discard a run, a task message, force sending or
withdrawing a queued one, interrupting a structured turn, a checkpoint answer,
cancelling a scheduled resume)
are saved before any surface hears of them too: a synchronous one holds its
`status_update` until the save, and an asynchronous one (`SessionSaves.control`) saves
before each `status_update` announced while it runs, and once more when it
ends — a hold across its spawns and git work would stall every task's status
and let an `execution_complete` it causes overtake the update held back. All
but reschedule, the two ways past a dirty tree and clean up or discard have a
command at the *Command seam*, which records them; every surface's control
reaches it through `Session.execute` as the user, and the Session keeps no
per-verb control method beside it. The
run going on when a planner turn lets its start hold go is saved before its
statuses go out the same way. `loadPlan` persists the plan it adopts
directly, and `generatePlan` through the ritual. Direct (non-planner) edits go one step further
through `editPlan`, which adds the reschedule they owe an armed scheduler:
nothing else wakes one after a hand edit, because no planner turn ends to let
a start hold go, so a task the edit unblocked would sit ready and never start. PlanStore is the single source of truth for task
state; `LegacyPlanState.tasks` is written from it (a `snapshot()`, never the
live tree) at persist and status-broadcast time and never read back into it,
except by `loadPlan`, which adopts a plan from outside (a saved session, a
restored window) and so is the one load a surface makes. The old
`syncStoreFromPlan` (plan → store direction) is removed — there is only one
direction (store → plan, at persist). Emits
**SessionMessage** (the plan-lifecycle events) through the `broadcast` seam;
catalog/config messages (`setModels`, `setRunnerList`, …) stay on the host.
The web pool and the VS Code extension are the two real adapters that justify
the seam. Planner progress is broadcast-only: `ResearchProgress` is translated
to SessionMessage by the Session's relay, and there is no
per-call progress override for a surface to bypass it with. The web pool
itself holds only what earns its keep — the session registry
(`Map<sessionId, Session>`), the WS fan-out, and the session-creating
operations; routes reach a session's interface via `pool.session(id)` instead
of per-verb forwarders, and the pool never caches plan state (the Session is
the plan's owner).
Every save goes through one save seam, `SessionSaves`: a save an act depends on
refuses the act when the disk refuses it, while a save made after the act has
happened never throws and the user is told once per failing stretch that the
disk is behind. Each save is made before the announcement it is owed for:
`SessionSaves` alone holds the relay's status updates, and one table of its
own says what each orchestrator event owes the disk before the relay or the
Session announces it.
A Session is one *tree node* (see there): its funds, its reading of the plans
around it and its seat under a parent are chosen once, at construction.
Session boundaries are hard: every way a plan stops being the Session's ends
its **plan scope** in one place (see there). `loadPlan` of a *different* plan
then adopts the new one (the first user send reseeds from the adopted plan's
own transcript, and inputs the adopted plan still holds wait for a new input),
and hosts call `Session.reset()` on "new session" for a full wipe with a freshly
minted identity. Nothing from one session may surface in another — a
long-lived Session (VS Code hosts exactly one) otherwise presents the previous
session's tasks to the planner as the current plan.
*Avoid:* "the pool" (that's the web transport host), "the session manager" —
Session is the lifecycle owner, not a registry.

**Task execution state** (`models/TaskExecution.ts`) — which of a `Task`'s fields
are the plan's, which are execution's and which belong to one attempt. Every key
of `Task` has exactly one kind (a new field without one fails to compile). A
planner's rewrite is laid over the execution fields of the task it replaces. A
fresh attempt (`freshAttempt`) is the one reset a retry and a rearm share; a rearm
alone keeps the revert mark, since that hold is the user's.

**Task-kind policy** (`TaskType`, `models/TaskKind.ts`) — the shared rules for
ai, user, script and delegated tasks: the fields forbidden at intake and at the
planner-edit boundary, the fields cleared on a type flip, where a task may sit
under another, and which runner and mode capabilities it has.

**Start ledger** (`StartLedger`) — the orchestrator's one record of what is owed
a start: holds (`chosen` or `failed-start`), queued starts, owed repairs, kept
resumes, owed reopens, kept children and carried checks; the carried loops are
`LoopRounds`'. A path reports
what happened (retried, forced, completed, skipped, left, a Stop, a plan load) and
the ledger decides what that event ends; nothing edits an entry by hand. One
drain (`offer`) offers every owed start to the orchestrator, which answers that it
waits, is full, ends, or starts. A user Stop withdraws queued starts, reopens and
kept children; a restart does not.

**Tree node** — the one kind of node a Session is at every depth. Its side of the
budget ledger is `NodeFunding` (a root opens the tree's log and is charged
nothing; a child is held to every cap over it), what it reads of its own plan,
the plans below it and its board is `NodeReading` (each read made afresh), and
where it sits under its parent is `NodeSeat`. Each has a root and a child variant
chosen at construction, so the Session never asks its depth. The choice is made
once, by `createSession`, as the node's `NodePosition` (`RootPosition` or
`ChildPosition`): it builds those three, and owns the state root, the save
target, the lease, the refusals a start meets at the node, and how a child is
seated, opened and discarded. Building the child Session itself stays
`createSession`'s, which the position is handed.

**StreamOrder** (`utils/streamOrder.ts`) — the pure, per-session record of which
stamped broadcasts a client has delivered (a 256-number window), which run frames
a snapshot covers, and where a gap or daemon restart means the client must read
the session again. The TUI and the desktop share it; the TUI reads the session
back on a gap while no turn of its own is out.

**Daemon stream** (`DaemonStream`, `utils/daemonStream.ts`) — one daemon socket
followed behind a REST read: its frames are ordered by StreamOrder, held while
the read is out, and the read is made again on a gap or a restarted daemon. The
read names its **stream position** (`SessionResponse.position`,
`AdoptSessionResponse.position`, `ChildPlanResponse.position`), the last
broadcast it accounts for, and every held frame at or below it is dropped, so
nothing the read holds is drawn twice. A read made while a planner turn runs
also carries what the conversation has shown since the turn started
(`plannerTurn`, from `Session.plannerTurn()`'s `OpenTurnRecord`, read in the
same tick): until the turn's reply lands the surface draws the transcript only
to where the turn started (`beforeOpenTurn`), then these frames, then the held
frames past the position (ADR-0017 R1). A surface subclasses it with what it
draws; when it follows the socket again after a drop is **ReconnectBackoff**
(`utils/reconnectBackoff.ts`), the one wait every surface uses. ui's
`DaemonSessionStream` is the desktop's, and `tui/inbound.ts`'s is the TUI's: it
batches streamed deltas into one repaint and opens a session or child plan from
its own read.

**Session link** (`tui/sessionLink.ts`) — the TUI's one socket per (client,
session): it owns the follow socket, its reconnect with backoff, the run's end and
a lost run. A planner turn the TUI did not send (a wake-up, a resend, another
window) therefore streams too, and copies are told apart by seq.

**Session scope** (`STATE_SCOPE`, `leaveSession`) — the classification of every
field of the TUI's state as session, workspace or screen. Leaving a session
(`/new`, load, fork, clear, close) resets the session fields in one place. The
*opening session* is the one whose opening turn is on screen; it survives a clear
so its refusal lands on the welcome it left, but a `/new` drops an abandoned
opening's failure.

**Plan scope** (`Session.dropPlanScope`) — everything a Session holds that
belongs to the plan it holds, and goes with it: the run (stopped, with its
agents), the planner turn in flight (abandoned with everything it held, so a
subagent of it that reports afterwards reaches nothing that is saved), what that turn deferred (its **turn effects**,
reported as not done), the waiting turns' callers, the conversation,
the **Planner briefing**, supervision and loop-guard memory, the planner usage
ledger, the execution log and the planner's open prompts. It ends in one teardown, used by all four ways
a plan stops being the Session's: a new plan (`startPlanning`/`generatePlan`),
another session adopted (`loadPlan` of a *different* plan object), `reset`,
and `destroy`. The scopes the user granted end with it at a session boundary
(adopt, reset, destroy — ADR-0008), and are kept by a new plan started on the
same Session. A host never stops the run or the runners itself around these
calls. Re-adopting the *same* plan object (approval) is not a scope end, and
keeps what the Session holds live — supervision's memory, the usage ledger with
what a turn in flight has spent — over the plan's saved copies.
*Avoid:* "session reset" for the adopt or new-plan cases — only `reset` also
mints a new identity and clears the model cache.

**Host** — the process that runs Sessions: a daemon (the local daemon a CLI
command or a TUI's private one drives) or the VS Code extension host. Several
can run in one checkout at once, which is why a session has a **session lease**.
A surface is not a host: the TUI and the CLI drive a daemon, which is.
*Avoid:* "client" for the host (the TUI is the daemon's client), "instance".

**Session fingerprint** (`utils/sessionFingerprint.ts`, ADR-0092) — one line
that stands for everything a saved session would run, made the same way on any
machine: its tasks, settings, planner and conversation, not the times it was
saved or what planning cost. A person approves it where they read the plan.
_Avoid_: seal (that is this machine's own mark on its files), checksum.

**Take-over of a session** (`utils/sessionTakeOver.ts`, ADR-0092) — opening a
session file from another machine as this one's own, conversation and all,
because its fingerprint is the approved one. _Avoid_: import; restore (that puts
back this machine's own copy); a lease's takeover, which moves a session between
two hosts of one machine (ADR-0049).

**Session lease** (`services/sessionLease.ts`, ADR-0049) — the claim a host
holds on a session while it has it open, in `lease.json` in the session's
directory: the holder's pid, a host id minted per process, what kind of host it
is, since when, a heartbeat, and the process groups of the runners it started.
A Session claims it before adopting a saved session and before its first save,
and lets it go when it closes; without it a Session saves nothing and changes
nothing of its isolation run. Another host is refused the session
(`SessionHeldError`, daemon code `session_held`) with the holder named, while
the holder lives; it takes the lease over once the holder's pid is gone or its
heartbeat is stale, and none of the holder's runner groups is still running. A
holder that finds its lease taken has *lost* the session: it stops its run and
never claims it back on its own. One that finds its session deleted elsewhere
closes it, saving nothing back.
*Avoid:* "session lock" (the lease outlives no holder, and is taken over
rather than waited for), "owner" for anything but the holder.

**Execution lease** (`services/executionLease.ts`, `LocalWorktreeLease`,
ADR-0059) — where a session runs, taken in two steps: `reserve`, synchronous and
inside the claim, and `open`, asynchronous, where an attempt's workspace is made
and around a planner's adapter. Every attempt, planner turn and merge holds one.
A *backend* answers both and proves what it guarantees by a probe at open, never
declaring it: the default, local worktrees, proves nothing, since a local runner
reaches what the user reaches. `release` gives back what was reserved as the
attempt ends; `letGo` decides its worktree, which can outlive the lease. A result
is the task's branches and the runner's session, which a Continue resumes; a
backend that keeps the work elsewhere brings it to the worktree with `collect`.
The claim fixes the *isolation decision* in the workspace spec, and opening
validates it before and after the workspace is prepared, so a stale or closed
decision is refused before a workspace can open. An attempt ended while its
workspace opens lets go of what its own open made, once, as its end decided
(a cancel or a Stop keeps the worktree; a removal does not), and a later end's
decision wins when two land in one spawn.
*Avoid:* "lease" alone where the *session lease* could be meant: that one says
which host holds a session, and this one where a session runs.

**Container lease** (`services/container/`, ADR-0059 L5 to L7) — an *Execution lease*
from `DockerExecutionBackend`, opt-in by the `containers` setting, for a change task
of a runner proven there, Claude Code, Codex at Full access or OpenCode, and for every script task. The host's worktree stays where
a task's result lives; a copy runs in one container per attempt, reached by exec. A
script of the workspace root runs on a copy of what that root has committed, and
nothing of it comes back. What a lease cannot be it refuses: nothing runs on the host
in a container's place. Its parts: a **mirror**, one bare repository per repo in a
volume of the engine, read-only to an attempt; a **task volume**, which keeps the
task's clone, its package caches and the runner's home across attempts; a **relay**,
the container's idle entry, which carries connections over its stdio both ways — this
host's listeners reached from the container, and a server the runner starts there
reached from here — and ends the container when its host goes; an **egress sidecar**,
a lease's one way out; a **model gateway**, which holds its API key; and a **push
gate**, the only way work comes back, which takes one ref of one attempt as a bundle.
*Avoid:* "sandbox" (a *Sealed run*'s word: that holds a read-only process on this
host, and this moves a writing one off it), "push" for anything but the gate.

**Container runner** (`services/container/containerRunners.ts`, ADR-0059 L5, L7) — a
runner whose change tasks have been proven in a container: its id, the binary its
image must carry, and its **sign-in**: the volume a person signs in to, where a helper
mounts it, the copy a task gets, what tells the runner to read that copy, and the
hosts its own login talks to. It is the runner's connector that says so (`container`,
null for the rest). Claude Code, Codex and OpenCode are the three; a task on
another runner refuses rather than running with a login or a home it was not given.
*Avoid:* "supported runner" (every runner is supported; this is the narrower fact that
it has been proven in a container).

**Egress sidecar** (`services/container/egressSidecar.ts`, ADR-0059 L7) — the one
container of a lease on both its internal network and the bridge: a proxy that opens
port 443 of the hosts on the lease's list, and reads none of what passes. A client
that ignores it reaches nothing, which the probe proves as `net.allowlist`.
*Avoid:* "firewall": it is a route, and a host on its list is a way out.

**Model gateway** (`services/container/modelGateway.ts`, ADR-0059 L7) — the listener
on this host, reached through the relay, that carries a broker lease's model traffic
under the real key. The runner holds a token that means nothing past it, so an API
key never enters the engine. Claude Code reads its address from `ANTHROPIC_BASE_URL`;
OpenCode is given a provider block in its own configuration, since it does not read
that variable for a provider's base. A subscription's token never reaches it.
*Avoid:* "broker" for it: the *Credential broker* decides what a lease gets, and this
is where a key goes instead of the runner.

**Credential broker** (`services/container/credentialBroker.ts`, ADR-0059 L7) —
what hands a *Container lease* API keys and cloud-provider credentials, from this
host's environment: an API key to its *Model gateway*, and what a cloud provider signs
with to the runner by name, and a runner the key for its own model API alone. It never
holds a Claude subscription's token. A person chooses a lease's login, `broker` or
`own-sign-in`, the person's own sign-in made inside a container, in a volume no task
mounts and this host never reads, of which each task gets its own copy, a Claude Code
one replaced only by a new sign-in, and it has no default.
*Avoid:* "login" for an API key held here, except as the setting names it.

**Slot pool** (`services/SlotPool.ts`, ADR-0055 D18) — the Parallel limit across a
tree, the root's and shared by every Session under it. It counts every working
task and no planner's turn. A delegated task, a merge and a script that
works outside the checkout hold no slot; a tree runs at most 16 such scripts at
once (`MAX_WAITS_AT_ONCE`). A flat run
has a pool of its own with one node, which is the Parallel limit over attempts
alone. Refused, a Session is kept and ticked when a slot frees in another. Apart
from the slots it runs at most 8 subplanners' turns at once (`MAX_TURNS_AT_ONCE`),
a planner that was asked something first, and 4 of the commands they run
themselves (`MAX_COMMANDS_AT_ONCE`).
*Avoid:* "semaphore", "queue" (readiness stays each Session's own, and a task the
pool refused stays ready).

**SessionCatalog** (`services/SessionCatalog.ts`) — what one session may
assign, behind one interface: the enabled runners, their manifest modes, the
models discovery found for them, and the allowlist narrowing those. Built in
`createSession` and handed to the Session and the *PlanEditor*, so the
planner's per-turn block (`queryCatalog`), its tools (`live`), a user's direct
edit (`edit`, `runner`) and planning (`planning`) all read the same state —
settings are read live at each call, never captured, so a runner enabled or an
allowlist edited mid-session counts (#69). Its enabled runners are the
*session runner list* where the session holds one, else the default (ADR-0086). A child's reads the runners and models
of its **Mandate** too, so settings can narrow what it assigns and never widen it
(ADR-0056 M3). The per-runner discovered models are
**merged into, never replaced**: discovering one runner must not forget
another's, because coercion clamps thinking efforts against whatever was last
found. `admit(runner, models)` is how an admitted runner keeps its models there
(an empty discovery never displaces what is known), which `PlanEditor.admitRunner`
calls alongside adding the runner to the plan. `reset()` drops it all at a
session boundary. The default runner set (`DEFAULT_RUNNERS`, `models/Task.ts`)
is defined once for the store, the orchestrator and the Session.
*Avoid:* "model cache" for the whole thing — the cache is one part of it, and
the *ModelResolver*'s own cache is a different one that this overlays.

**SessionEventRelay** — the one place a surface's view of a Session is made:
it turns orchestrator events (task changes, ticks, review, checkpoints,
isolation, execution complete) and planner progress into **SessionMessage**
broadcasts, and holds status updates back while a mutation is in flight. Status
updates that report progress go out about once a second; the first in a second
that changes what waits on a person, and the last of a run, goes at once, and a
wave of such changes keeps to the same pace. It holds nothing of a
planner turn — a turn's subagent runs are the turn's own
(*PlannerConversation*) — and never persists; where an event owes a save, the
Session saves before handing the event on. A task's status is saved as it
changes; usage owes no save of its own and waits for a timer, so a crash loses
seconds of usage and no decision. Built by `createSession`, tested directly
against a fake broadcast.
*Avoid:* "the broadcaster" — `SessionBroadcaster` is the transport callback the
relay sends through, not the relay.

**PlannerConversation** — the deep module owning the planner conversation
(ADR-0002) end to end: the persisted dialogue record (`conversationHistory` and
the planner's `researchLog`), the live model context behind it, and every turn
from the user's message to a settled outcome. Planner turns settle through one
path: the first turn and every later turn get the same read draining (the
task-query channel), task-ops validation and bounded corrective retries, and
commit through the host's `mutatePlan` ritual, in one landing mutation. A turn
writes nothing while it runs: its inputs (the opening's goal, the user's
message and wake-up digests, with the skills they load), the skills the planner
loads and the research subagents it starts are held on the turn, each entry
with the point in the transcript it belongs at, and that mutation writes them
there, ahead of whatever was saved meanwhile (a call at the seam, a settings
note). A turn that never lands — failed, stopped before settling, abandoned —
takes them with it, whatever saves were made while it ran, so there is nothing
to take back. It is the only writer of the transcript; every write is made in
the host's mutation ritual. It builds the per-turn prompt
blocks (the catalog block and the current-plan block, whose edit
protocol prose lives beside the applier as `taskOpsProtocol` in `TaskOps.ts`),
and the **Planner briefing** after them. A block the live context already
holds is not sent again: the plan block goes whole once per live context, with
its read and edit protocol, and every later turn carries a `<plan_changes>`
block of the tasks added or changed, the tasks removed and what runs now. It
goes whole again when the list's order changed (a reorder, or a task put between
others) or a task's reference did, and after anything that drops the live context or
leaves the last whole block uncertain: a reset, a compaction, a turn that
failed, was stopped or was abandoned (ADR-0012 T10). The catalog block follows
the same rule. A plan past 60 tasks lists the unfinished ones, the failed and waiting first
where not all fit, then the running, and the 12 that ended last (`planWindow`);
a line says how many are not listed, by status, names any failed or waiting
among them, and once per context says that `task_query` reads any of them by
reference. A task that leaves the list but stays in the plan is named in
`<plan_changes>` by its status, never as removed, but a finished one that only
made room is not named. A whole block of such a plan names the same way what changed
outside its list since the context was last shown the plan.
The live model context — a vendor service's message list, a harness planner's
process and native session id — is disposable: dropping it makes the next turn
replay from the transcript (it is dropped before every replay, so a harness
planner never resumes its own memory on top of the replayed one), and
`reset()` drops it with the briefing when the plan scope ends. What is replayed
is the transcript's **Model context**, never the whole of it. A compaction
appends a **Context checkpoint** and drops the live context; forking and
rewinding copy the transcript instead (`clone`, `cloneBefore`) and leave it as
it was. It owns the **Planner turn**
too, so no surface keeps its own abort controller or busy flag, and a turn that
settles after its plan was swapped out never writes into the new one.
*Avoid:* "chat" or "thread" for the module — the conversation is the thing; the
AI service only holds a disposable copy of it.

**Planner turn** (`PlannerTurn`; `Session.isPlannerBusy`,
`Session.abortPlannerTurn()`) — the one piece of planner work holding a
session's conversation at a time: a reply, a compaction, the conversation's
opening, or one-shot plan generation.
Starting one creates its abort signal, and a caller's own signal is relayed
into it. A turn that continues the dialogue is refused while another is live
(`ConversationBusyError`, 409 from the daemon) — except a reply sent during a
reply, which **PlanTurns** takes in the next turn instead; one that starts a
fresh plan supersedes it. `abortPlannerTurn` *stops* the turn: it still settles, with
whatever the backend had, as `stopped`. A **Force send** stops it the same way,
marked as stopped by one, and the forced message's turn follows. A turn whose plan is dropped under it —
a new plan, another session adopted, the session closed — is *abandoned*:
stopped, the conversation freed at once, and whatever it settles is discarded
(`PlannerTurnDiscardedError`) instead of committed. So is a hung wake-up whose
conversation the supervisor takes back (ADR-0029), but its plan stays. An
abandoned turn's end is announced as it is abandoned, and nothing of it reaches
a surface after — no streamed text, no second end — since its
call settles whenever it settles, while the next turn runs. Nothing resets the
planner's backend under a turn: a planner switch, or a settings change its
client was built from, waits for the turn in flight to end (`PlannerBackend`,
`Session.plannerSettingsChanged`), and a model or effort change replays the
next turn instead. A call that comes back cut off by something other than its
turn's own stop is a failure, and keeps the turn's inputs as one does.
A turn that throws while stopped or abandoned surfaces as a typed error whatever
the backend named its own — `PlannerTurnStoppedError` or
`PlannerTurnDiscardedError`, the original kept as `cause` — one-shot generation
included, so a surface checks the type, never an SDK's abort error. The daemon
answers both as 409 (`planner_turn_stopped`, `planner_turn_discarded`) without
logging a fault.
A **lost reply** is a turn's call that died on the wire after the request went
out (a timeout, a reset, a hang-up) rather than being answered. It is neither a
failed turn nor an ended one: the daemon runs a turn to its end whether or not
anyone waits, so the client keeps its session, sends nothing again, holds its
queued prompts and reads the session back (`deliveryOf`: `answered`, `refused`
or `unknown`). The planner-turn calls carry no idle timeout for that reason; the
user's Stop is their bound. A reply that arrived but cannot be used or shown (a
200 with no plan, a plan the surface cannot fold) is not a lost reply: it is
`answered`, keeps the session, and surfaces as its own error.
A message *refused before any turn started* (409 `planner_not_ready`: the
planner cannot plan) was never sent: a refused first message leaves no
session, and every surface takes the message off the chat and gives its text
back to the composer, ahead of anything typed since (the TUI's
`giveBackUnsent`, ui's `ConversationViewHost.unsent`). A later message refused
so keeps its session. A turn admitted and then failed was sent, and keeps its
place.
*Avoid:* "planning abort" or "generating" for it — both named a surface's copy
of this state, and the copies drifted; *Avoid:* confusing it with **Turn**, the
streamed span a surface draws under one `turnId`: every user turn is a planner
turn, but a compaction or a one-shot generation streams no Turn.

**Turn effects** (`TurnEffects`) — what one planner turn leaves for its end:
whether the planner committed a whole plan in it, which autorun starts once the
turn lands (ADR-0030). Made fresh for each reply and for the conversation's
opening, so nothing of one turn carries into the next. No start waits on a
turn's edit: a tool's edit is in the plan as its call answers (*Tool commit*).

**Tool commit** (`PlannerConversation.commitFromTool`) — how a planner tool's
plan change lands (ADR-0022, P2): a successful `submit_plan` or `edit_plan` is
held to the *Plan change check* and adopted, saved and broadcast in one step,
before the call answers and while the turn is still open, so `task_query`, the
next call, every surface and the saved session read the changed plan. Its
answer names a plan's tasks by id and reference, and each task an edit added
once, by its reference and its handle, or its title without one. Each `edit_plan` call is a batch of its own, whole or not at
all, against the plan as it stands; a later call, `run_task` or `retry_task`
of the same turn names a task an earlier call added by its handle
(`PlannerConversation.turnHandle`). The first commit lands the turn's inputs
with it and takes them from the pending turns, so a turn that later stops,
fails or hits a usage limit keeps the change and the message that asked for
it, and nothing is sent again to make it twice. A call whose turn was stopped,
superseded or abandoned, or whose plan was replaced, while it waited on its
check is refused and changes nothing. The reply that ends the turn lands
beside what committed, never over it: an envelope in it is not read, and an
empty one adds no line. It approves nothing and lifts no start hold.
*Avoid:* "held edit", "pending edit" or "proposed tasks" for a tool's change —
nothing is held between the call and the plan.

**Planner briefing** (`PlannerBriefing`) — what the planner is told once per
change rather than in every turn: that autorun was switched (ADR-0030), that
the user changed the runners or allowlist it may assign, the run updates no
turn has carried yet (ADR-0029), what became of landed work (merged, discarded
or reverted, as one line of counts; ADR-0013), a **Level brief**, and the **SURFACE AND
SETTINGS** block: the user's surface, automatic merging, autorun, the supervisor
level, the Parallel limit and the **Surface controls**, sent on the first turn
of each live context and again when one of them changes (ADR-0030). The next turn carries
it, whoever opens it, and it counts as told only when that turn lands an answer
the planner gave: one that fails, is stopped, hits the usage limit or is
abandoned may not have read it, so the turn after says it again. An opening —
the first turn or a replay from the transcript — states autorun and the runners
in its own prompt, so the briefing is built after the turn opens and says
neither again. It belongs to the **Plan scope**. Unlike **Turn effects**, it is what a turn
says, not what it leaves.

**SessionMessage** — the single union every delivery surface consumes: the
plan-lifecycle events (`plan_generated`, `planner_message`, `status_update`, …)
plus the planner streaming variants (`planner_text_delta`,
`planner_thinking_delta`, `plan_token`, `research_step`, `research_step_done`,
…). Each meaning has one message: all planner thinking, whatever the backend,
is `planner_thinking_delta`, and `plan_token` is only the "building plan"
display of a streaming JSON envelope, never reply prose. Produced only behind the Session's
`broadcast` seam; the core-internal `ResearchProgress` union never crosses
into a surface. Surfaces adapt it to their own presentation protocol (VS Code:
`ConversationViewHost` folds it into core's conversation view and sends the
webview block patches; web: raw JSON over WS) but never
re-map `ResearchProgress` themselves.
Isolated execution (ADR-0013) travels on it too: each `status_update` task
carries `isolation` (`state: none | active | integrated | conflict | kept`, plus
its branch and worktree) — absent altogether while the plan has no isolation
run, so a shared-root plan's updates are exactly what they were;
`isolation_blocked` says a run did not start on a dirty tree; and
`isolation_handoff` (integration branch, base ref, landed tasks) is sent when an
isolated run settles, *before* `execution_complete`.
Under ADR-0014 a task's `isolation` also names the `repos` it changed and, while
it is conflicted or failed to land, the `conflictRepo` that stopped it;
`isolation_blocked` names the dirty `repos` of a group; and `isolation_merge`
carries what *Merge all* did, blocked repos and all, to every surface;
`run_closed` follows it when the Session cleared the run up.
*Avoid:* "event", "progress callback" for this concept — and do not add a
per-call progress override; the broadcast seam is the only channel.

**Research task** (`Task.research`, `ResearchTasks`; ADR-0037) — a top-level
read-only AI task whose `task_complete` handoff is addressed to the planner.
It cannot be a loop body task. The planner approves it as it lands, and its
end (passed, failed or blocked) joins the shared report wake-up path at Off,
Watch and Act, with the authority of the turn that started it. Nothing lands
(ADR-0046). How many a message starts is the planner's judgement, and the run's
Parallel limit bounds what runs at once: research tasks and every other task
share the same slots. Removing research or lifting read-only withdraws the
approval granted as research landed; changing the task to a manual or script
task clears research by itself. Surfaces mark its row as research and draw
its report in the run update that delivered it, folded when long.
The planner starts one for evidence it must decide something on. Evidence is
a finding a later task acts on, which would otherwise be re-typed into its
brief, or one whose finding out needs a worktree (a failing test, a build, a
reproduction), another runner or model to judge it, or the user to see it and
be able to stop it. Evidence only a later task acts on is a plain read-only
task that task depends on, reading the findings in its handoff. A first plan
may be research tasks alone when it cannot be outlined without them: their
reports keep the authority of the user's turn that added them, so the planner
plans the rest on them at any supervisor level.
Orientation, a conclusion the planner needs this turn that no task acts on,
stays in the turn, in its own reads or its own agents; a search, rounds of
research each deciding the next, is the `explore` skill (ADR-0037 R5).
*Avoid:* "background agent" — a harness's subagents are awaited inside their
turn; work across turns is a task in the plan. *Avoid:* choosing between a
research task and the planner's own agents by how long a lookup will take —
the planner cannot know that before it starts; choose by what the result is.

**Research subagent** (`spawn_research_agent`, `runResearchAgent`; ADR-0005,
ADR-0066) — one stateless read-only agent Ordewell runs for a planner's
orientation, confined to the workspace read tools, which returns only its
digest within the planner's turn. An API planner starts one on its provider's
chat wherever its service can run subagents. An OpenCode planner, whose own
agents are denied, is served it over Ordewell's MCP server: by default on
OpenCode 2.x as the **login research agent**, a session in a locked-down
`opencode serve` of Ordewell's on the user's own login and the planner's
model, checked before use and unavailable for the rest of the planner session
once that check or its first call fails; or, where the workspace sets
`ORDEWELL_RESEARCH_AGENT_MODEL=<provider>:<model>`, on that API provider
instead. Claude Code and Codex use their own subagents, and an ACP planner has
none.
*Avoid:* "research task" — that is a task in the plan, whose handoff a later
turn reads; "scout" — the OpenCode agent this replaced.

**ResearchStep outcome** — how one research tool call ended, as data:
`success | failure | refused | denied | not_executed`, derived once by
`classifyOutcome` and carried on every `research_step_done` alongside the
model's `toolCallId`. A surface renders the outcome and matches a result to its
pending call **by id** — never by tool name, which crosses results in a parallel
tool round, and never by re-parsing refusal text. See ADR-0008.
*Avoid:* treating `success: false` as one undifferentiated failure — a refused
`rm`, a denied path, and a broken command are three different things to a user.

**Planner** — the cheap, read-only model that researches the repo and emits *the
plan*. Never writes code. See `docs/why-a-separate-planner.md`. Interactive
surfaces talk to it through the **conversation loop** (ADR-0002): one persisted
dialogue where the model thinks, executes read-only commands, or sends
messages, until its final message IS the plan JSON. There are no question
tags, phase sentinels, or question quotas — the model decides transitions,
like a normal chat session.
*Avoid:* "the AI", "the agent" (ambiguous with executors).

**PlanRepair** — the one owner of "the model emitted something unusable —
correct it and retry". `repairLoop` is the bounded driver (first reply →
interpret → corrective re-send) behind plan generation
(`generatePlanWithRepair`), a **Chain review** cut off at the output limit,
and the Session's task-ops settlement;
`classifyPlannerReply` decides what a planner
reply *is* (plan, task ops, a botched attempt at either, or prose) and owns
the envelope keys (`PLAN_ENVELOPE_KEY`/`TASK_OPS_ENVELOPE_KEY`, defined in
JsonExtractor) plus every corrective prompt text. A conversation turn's
reply settles through `settleReply`, built on `repairLoop` beside it, on
both planner families (see **Corrective retry**). Policies (PRD nudge, ops
validation, abort guards) stay at the call sites — inputs to the loop, not
part of it.
*Avoid:* hand-rolling a retry loop or a corrective prompt at a call site —
adapt `repairLoop` instead.

**Corrective retry** — a re-send a planner reply is owed when it cannot
settle as it stands, made by `settleReply` in the same way for an API planner
and a harness planner (ADR-0009): one nudge per turn for an empty reply
(naming the call that was denied, if one was), and up to `MAX_JSON_REPAIRS`
(2) re-emits for a botched envelope — for a plan cut off by the output limit,
the terser re-emit, after freeing context where Ordewell holds it. What the
discarded attempt streamed is retracted before the retry answers, the plan
display included. The families differ in one explicit option: only an API
planner can compact its context (`compactHistory`). How one call runs — tool
rounds, or an agent's turn — is the caller's `send`.
*Avoid:* counting a harness planner's wait for its backgrounded subagents as
one — that turn is continued on the user's behalf, and its text stays in the
reply; *Avoid:* counting a task-ops validation retry (the conversation's own
`repairLoop`) against this budget — it is a separate, later loop.

**Chain review** (`PlanChainReview.ts`, ADR-0072) — the planner asked once to
review a plan whose longest dependency chain is long, edge by edge: does the
dependent need something that does not exist until the other task writes it?
A one-shot plan gets it as one more call before the plan is returned, whose
reply is only the changed dependency lists, kept when valid and shorter; a
plan through `submit_plan` gets it as the answer's `review`, and only the
planner's own next `submit_plan` changes the plan. Never a refusal.
*Avoid:* "plan review" (a review task in a plan is something else), "auto-fix".

**Fan-out shape** (`PlanFanOut.ts`, ADR-0072 R5) — a one-shot plan's slices
that run at once, four or more at one level, read from its dependencies alone,
with the roles around them. The tasks **before the slices** are the change
tasks every slice waits for, and those every slice of the fan-out's level waits
for though tasks beside them do not. The **opening task** is the first of them
when every other waits for it: the one that makes the project import and
collect its tests, and may edit any file for that alone. A later one that waits
for it alone is a **shared module**, not a second opening task. Each is done
only when the project still imports and its tests collect. The **slices** are
the other change tasks not ordered against every other one, each done when the
code in its own scope is in place. The **closing
check** waits for every slice, runs the whole suite and can fix what fails, and
no other such task waits for it: a loop's check counts when its body edits, an
ops task, a push or a read-only check alone does not, and a change task the
closing check waits for after every slice is a slice of the last level.
Opening tasks in series, no opening task and no closing check are its faults,
recorded in the research log and never asked about. A wide plan with a closing
check gets a fixed `Plan shape:` note on each role's brief. A wide plan's slices
of one level start largest first, sized by the lines of the files their briefs
name (ADR-0072 R6), and none is merged with another, however many queue past
the Parallel limit (ADR-0072 R7). A **merged task**, which a plan saved by a
build that merged small slices may hold, keeps one of their ids, lists the
others in `mergedSlices` and gives each slice's brief whole under its own title.
*Avoid:* "gate" for the opening task (the merge gate is something else),
"barrier".

**Context compaction** (`contextCompaction.ts`, `budgetedChat.ts`,
`contextSummary.ts`) — what an API planner does on its own to keep each call
inside its model's window, as against the user-triggered **Compaction** below,
which it shares a summary and a checkpoint with. Before every call of the
planner's conversation, between the rounds of a turn and once the tools a call
asked for have returned, the chat budgets the call on the model configured at
that moment (`plannerContextBudget.ts`): the prompt may fill 90% of the model's
known window, less, for an OpenAI-compatible window that holds prompt and reply
together, the reply the call asks for (the smallest of 32,000 tokens, the
provider's cap and a quarter of the window); Gemini's `inputTokenLimit` is the
prompt's alone, its reply the smaller of 16,384 and `outputTokenLimit`. The
cost of a call is an estimate from what the provider measured of the same
model's last call, with a margin (a wider one for another model's), never a
count. Over the ceiling, it first prunes older output of the workspace reads to
stubs, oldest first, down to a low-water mark, sparing the two newest complete
rounds and never touching a command's, web read's, task read's, execution
tool's or subagent's output. Still over, the planner conversation's own chat
condenses: the live context that landed before the open turn becomes a
**Context checkpoint**, committed mid-turn in its own save with its cut before
the turn's held inputs, keeping verbatim the newest exchanges whose replay fits;
then, if the turn fills the window by itself, its older complete rounds are
condensed in the live context alone into a note after the user's message, with
the list of the calls they made that changed something or reached out
(`effectLedger`, read off the messages). One the model asks for again with the
same tool and arguments is not run: the chat answers it with what it returned,
shown as not executed (`ResearchChat.answered`). Each summary is
one tool-less call, or a bounded fold of several, on the planner's own
provider, model and credentials; its spend counts in the *Usage totals* and
moves no *Context fill* meter, which the condensed context clears. A summary
cut off, untagged, trivially short, not much shorter than what it condensed,
past its room or declining is refused, as is one that comes back after a stop, a model
switch or a change of the live context, and nothing it would have replaced
changes. A provider's refusal of a prompt too long, known by its own signal
and nothing broader, is answered once per call: the window it states and the
size it refused bound the chat's later calls on the model, one more
compaction is made against them, and the same input is sent once more only if
it got smaller. A call that still cannot fit is not made: its input is held, so
no completed tool runs again for it and no result is sent twice, and the planner pauses (see
**Planner context pause**). Each compaction is a **Compaction event** of the
turn: a pruning reports only its end. A model whose window the catalogs Ordewell holds do not state, or the
settings file's `plannerAutoCompaction: false` (on when absent; no settings
panel shows it), turns all of it off; the input is then sent whole, a refusal
pauses the planner at once, and `/compact` still works. A harness planner's agent and every task runner compact
their own contexts and are never touched. The same pruning also frees context
before a plan emission the output limit cut off (`ResearchChat.compactHistory()`,
then `truncatedPlanReEmitPrompt`), and the one-shot fallback prompt is bounded
by `compactResearchResults`. The one-shot research chat prunes but never
condenses, and a research subagent's chat is not budgeted.
*Avoid:* a truncation retry that re-sends the same context — it will be cut
at the same point again; and "the summary's list" for the effect ledger, which
no summary writes.

**Planner context pause** (the plan's `plannerContextPause`; ADR-0002) — what
follows an API planner's call that no compaction could fit, a resend refused
again, or a summary that could not be had. The turn lands nothing and shows as a
failure; its inputs stay in `pendingTurns`, and the pause saves the model, the
reason, those inputs and at most 40 lines of the calls the turn made that
changed something, read off the messages (`effectLedger`). Only the planner
waits: tasks run on, and the supervisor's wake-ups and the user's messages sent
meanwhile wait behind it. **Retry compaction** (`Session.retryPlannerCompaction()`;
TUI `/compact retry`, CLI `ordewell compact retry`, VS Code's bar above the
composer) opens the paused turn again on those inputs alone. On the live context
it condenses with the user's consent and sends the held input once. Without it
(a reload, a switch of provider, a model whose window no one states) only a turn
whose calls changed nothing starts again from the **Model context**; one that
listed any is refused before a call is made, the pause kept, with what already
ran and the way on: Stop, or a model whose window is known while the live
context remains. A retry that fits nothing pauses again. **Stop** ends the
pause and drops its user inputs.
*Avoid:* "error" for it: nothing is lost and the user chooses what follows;
"resend", which is the usage limit's (**Planner resend**).

**Compaction** (`Session.compactConversation()`) — the user-triggered kind: the
user decides a planner conversation has grown unwieldy and asks for it to be
condensed, on a live turn rather than after a cut-off. A summary of the goal,
decisions, constraints, open questions, key file and code findings and where the
plan stands is asked for: an API planner writes it in tool-less calls on its own
model (`IAiService.condenseContext`), as **Context compaction** does, and a
harness planner in one hidden turn of its agent. The live context is condensed,
or the **Model context** replayed when no live context matches, so a second
compaction condenses the first summary and what followed it, never the messages
that summary already stands for. The summary is then appended to the
transcript as a **Context checkpoint** that keeps the last two user messages and
their replies verbatim. Nothing is removed: every message and the whole
`researchLog` stay on disk and on screen, and rewind positions do not move. The
live context is reset so the next message replays the shorter model context on
every backend alike — unless the compaction was abandoned with its plan,
whose drop already reset it, and a second reset would cut off the turn that
has the backend since. The summary must arrive inside `<conversation_summary>`
tags: a harness planner reports a failure as an ordinary reply, and the tags are
how a dead agent is told apart from a summary; an API planner's is also held to
the checks **Context compaction** holds its own summaries to. Anything else the
turn emits — task ops included — is discarded, so the task list is untouched, and nothing is
written until the summary is in hand, so a failed or stopped turn leaves the
conversation as it was. Only its spend is kept: the planner's *Usage totals*
count it, condensed or not, but its calls move no *Context fill* meter, which a
condensed conversation clears. Refused while a planner turn is in flight and when the
model context holds two user messages or fewer past its last checkpoint, so an
immediate second `/compact` saves nothing and is refused. A message sent while
it runs is refused in turn (`ConversationBusyError`, 409 from the daemon), since
the reply would share the live context the compaction resets. **Rewind** reaches
past a checkpoint, and **Fork** copies the transcript with its checkpoints.
Only the planner conversation compacts, never a runner. TUI and
VS Code `/compact` (VS Code also "Ordewell: Compact Conversation"; its
composer's Stop stops it, and a message typed meanwhile waits for it); CLI
`ordewell compact`; the daemon route is
`POST /api/plans/:id/conversation/compact`. Surfaces learn of it through its
**Compaction event**s, and read its summary in the checkpoint it appends.
*Avoid:* "summarize" for the operation, since the summary is only the means; and
"clear", which loses what was decided.

**Context checkpoint** (`ConversationMessage.checkpoint`: `{ id, keptFrom,
trigger, record? }`) — a `compaction` entry in `conversationHistory` that a summary
became. Where the plan holds a **Decision record**, the entry restates it whole,
then `Where we are:` and the summary, and `record` counts the entries restated,
so the context it starts is told only those added later (ADR-0067). `keptFrom` is the transcript index where verbatim replay resumes, at or
before the entry itself. The summary stands for everything before that index.
The `id` stays the same across saves, forks and the wire. A checkpoint is only
appended, and its cut never passes an input a planner turn still holds, so
later inserts land at or after it. A checkpoint committed in its own save stays
valid whatever happens to the turn it was made during. A saved checkpoint is
checked as it is read: an id, a known trigger, and an integer cut no later than
the entry and no earlier than the previous checkpoint's. One that fails is
passed over, so more is replayed and nothing is hidden. A `compaction` entry
without a checkpoint is a marker: drawn but never replayed. The one exception
is a legacy summary standing first in the transcript, written by builds whose
compaction replaced what it condensed. It is read as a checkpoint cutting at
index 1, and reloads drawn first without the research older than its first kept
message, since those turns are gone.
*Avoid:* "snapshot": a checkpoint copies no transcript.

**Decision record** (`decisionRecord` on the plan state; `decisionRecord.ts`;
ADR-0067) — what the planner has settled, written by its `record` tool as each
thing is said: decisions with their why (D1, …), the user's constraints in their
own words (C1, …), rejected options with their why (R1, …) and open questions
(Q1, …). Entries are only added; one that no longer stands is superseded by a
later entry, which may merge several, or retired with a reason, and stays on the
plan as closed. A batch lands whole or not at all. A constraint must quote whole sentences or
lines of one user message, and
keeps a mark of that message (`source`), which never closes it, sent again or not, and
every text is redacted as a summary is. The planner is told the standing
entries whole once per live context, like the plan block, then only those it
did not record itself; a **Context checkpoint** opens with a cleanup turn that
only retires and merges, then restates the record before its summary, so a
restart keeps it word for word. Surfaces read it on the serialized
plan.
*Avoid:* "notes" or "memory", which say nothing of what it holds or that a
checkpoint carries it; "summary", which is the paraphrase it exists to avoid.

**Task compaction start** (`taskCompactAt`, ADR-0018 C4) — where a task runner
starts compacting its own context, one setting for every harness: `auto` (the
default: the harness's own start near the model's true window, and for Haiku on
Claude Code just under its 100,000-token price step), a number of tokens, or
`off`. Saved in `settings.json`; `ORDEWELL_TASK_COMPACT_AT` wins when set. Each
runner maps a number onto what it offers and says so in its log when it must
move it; a planner never reads it, and the built-in runner does not honour `off`.
A runner reports the start it works to (`compactStartTokens`) and the window in
force (`compactWindowTokens`: the start plus Claude Code's 32,000-token buffer
there, the start itself elsewhere); the context meter's "compacts at" reads the
start. Compaction is a capacity guard, not a quality tool: a task grown large is
flagged by *Running long*, not compacted early.
*Avoid:* "compaction window" for the start (the window is the model's), "auto
compact" for the setting.

**Compaction event** (`planner_compaction`, carrying a `PlannerCompaction`) —
one phase of a planner compaction as surfaces are told it (ADR-0017 C1):
`started`, then `ended` with an outcome (condensed, pruned, unchanged, stopped,
failed, paused), both under one `id` that a checkpoint the compaction writes
carries too. `origin` is `ordewell` for Ordewell's own, or `native` for a
harness planner compacting its own context, which reports only its end, and
sizes only as it stated them. An API planner's automatic one is announced in
the turn it happens in, under the turn's id, and a pruning reports only its
end. A surface folds the phases into one compaction
block by id. Never a subagent's, and never a task runner's: a runner's
compaction is a `compaction` event of its task log. `Session.plannerCompaction()`
holds the start of the one running, for a surface that joins meanwhile: the
daemon hands it on in its read and adoption answers (`plannerCompaction`) and
as a frame when a socket joins.
*Avoid:* "compaction notice" for it: it is the planner's lifecycle, not a note.

**Model context** (`modelContext()` in `conversationSummary.ts`) — the
projection of `conversationHistory` the planner model is given: the newest
**Context checkpoint**'s summary, then every entry from its `keptFrom` on,
without any other `compaction` entry (summaries it superseded, markers). With
no checkpoint it is the whole transcript. A pure function of the transcript it
is given, so every replay reads it: a reload, a planner model or provider
switch, a fork's or rewind's first message, and a summary turn with no live
context. A rewind's prefix carries only the checkpoints made before its cut, so
it never replays a later summary.
*Avoid:* "the transcript" for what is replayed: surfaces draw the transcript,
and the model is given its projection.

**conversationHistory** — the planner dialogue persisted on the plan state:
`{ role: 'user' | 'assistant', content, timestamp, kind?, runs? }[]`. The single source of
truth for UI redisplay. A planner reply's entry keeps its **Reply runs** beside
`content`, so a reload draws each where it streamed among the research steps;
`content` stays the reply as the planner is told it, and is what replay,
compaction, a fork, a rewind and PRD capture read. An entry saved without runs
reloads as one message. Tool-call results are NOT stored here — they live in
the AI service's in-memory tool-use history; `researchLog` remains the
persisted tool trace. A reloaded session resumes by replaying this transcript's
**Model context** into a fresh model context; the tool history is gone. Written
only by **PlannerConversation**, and only appended to, or inserted into at a
held turn's position: conversation turns, mid-run ones included, and a
**Compaction**, which appends a **Context checkpoint** and removes nothing. A
**Rewind** never writes it: the shortened copy goes to a new session. Every
write is persisted and broadcast through Session's `mutatePlan` ritual.

**Rewind** (`Session.rewindConversation(index)`) — fork the conversation from
just before one of the user's messages: a new persisted session holds the
transcript up to that message (`conversationHistory.slice(0, index)`), the
planner's `researchLog` up to the same point, and the current task list, taken
through the same `forkPlanState` as a **Fork**. The original session, its
file, its transcript and its live planner context are untouched, so nothing
said is lost and the user can go back. `index` is the message's position in
`conversationHistory`, and `rewindTargets()` lists the candidates with a
one-line preview — every user message except the opening goal, since a
conversation without its goal is a new session. A **Compaction** moves no
position and is no floor: a rewind before a checkpoint leaves it behind with
everything after the cut. Only a legacy summary standing first plays the goal's
part, since what it replaced is gone. The task list rides along as it is
now, including tasks created after that message: a rewind moves where the
conversation resumes, not what the plan is (ADR-0002).
The rewound message's full text comes back with the fork (`rewoundMessage`) so
a surface can offer it for resending or editing. The fork has no native
planner session, so its first message replays the **Model context** of the
shortened transcript on every backend alike. The daemon adopts it at once (see **Adopt**) and answers
`{ sessionId, goal, plan, rewoundMessage }`. Refused while a planner turn is in
flight (`ConversationBusyError`, 409), because the copy would hold a message
without its reply; allowed while the original executes, since the fork carries
no run. TUI and VS Code `/rewind` (picker) or `/rewind <n>` (VS Code also
"Ordewell: Rewind Conversation") switch to the fork; CLI `ordewell rewind [n]`
makes it the current session and prints the rewound message.
*Avoid:* "undo" — nothing about the plan is undone, and the original is kept.

**Fork** (`Session.forkConversation()`) — copy the conversation and its task
list into a new persisted session and continue there; the original, its file
and its live planner context are untouched, so either side can be forked
again. The fork carries no run: tasks caught in progress or at a checkpoint
become pending, finished ones keep their status, and planner turn inputs still
waiting (`pendingTurns`) and any other per-run record stay behind. What travels is decided in one place,
`forkPlanState`, which lists fields rather than spreading the plan, so a field
added to the plan later stays behind until someone decides it should travel.
The daemon adopts the fork immediately (see **Adopt**); its first message
replays the copied transcript's **Model context**. A **Rewind** is a fork made from an earlier
point in the conversation. Refused mid-turn like a rewind; allowed while the
original executes. TUI `/fork` switches to the fork; `ordewell fork` makes
it the current session; VS Code `/fork` ("Ordewell: Fork Conversation") loads
it like a saved session, which replaces the extension's one in-process
`Session` — so it asks first when a run is executing, since loading stops it.
*Avoid:* "branch" — that word belongs to git and to worktree isolation.

**PRD (prdMarkdown)** — a planner reply that wraps the full markdown in an
`ORDEWELL_PRD_START/END` block (with a slug). Core saves it to
`.scratch/<slug>/PRD.md` (the Matt Pocock to-prd convention) and keeps
`prdMarkdown` on the plan. No built-in skill or prompt asks for the block; the
`to-spec` skill writes its spec straight to `.ordewell/spec.md` instead.
*Avoid:* "PrdArtifact", "PRD status machine" — deleted; the PRD is a message
plus a saved file, not a typed state.

**Skill** — a folder with a `SKILL.md` (the Agent Skills format) read by one
loader (`SkillsService`), and the only thing Ordewell calls a skill (ADR-0024).
The folder name is the skill's identity (`/name`, the names in a plan,
`ordewell skills`); frontmatter carries `name` (which should match the folder),
`description`, `applies-to: planner | task` (default `planner`) and Claude
Code's `disable-model-invocation` and `user-invocable` (unmarked = both). It lives in one of two scopes: **global**
`~/.ordewell/skills/` (built-in seeds plus the user's own; tasks never write
it) or **workspace** `.ordewell/skills/` (committed, so it reaches worktrees
through git). On a name clash global wins and the workspace copy is reported
as shadowed. The built-in `grilling`, `to-spec` and `improve-codebase-architecture` are user-only; the built-in `diagnose` and `explore` planner skills and the `tdd` task skill are model-invocable (ADR-0024). Ordewell never ships, reads, or
references runner-native skill mechanisms (`.claude/skills`, OpenCode plugins,
etc.) to deliver a skill. Research subagents (`spawn_research_agent`, ADR-0005)
are a planner's tool, not a skill.
*Avoid:* "mode toggle", "skill toggle" — a skill is chosen per message or per
task, never switched on in settings; "skill file", "slash command" for these —
those are runner-side concepts.

**Planner skill** — a skill with `applies-to: planner`: instructions for the
planning conversation. The user loads it with `/name`; the message text stays
as typed and the planner is sent the body beside it. A model-invocable one can
also be loaded by the planner through the `load_skill` MCP tool, which is
tool-only: the catalog appears in the prompt only when tools are attached.
The same tool answers `delegation-rules`, a part of the planner's own
instructions, which is no skill: no folder holds it and no user edits it.
*Avoid:* "mode", "persona".

**Task skill** — a skill with `applies-to: task`: instructions for a runner
working one task. It reaches a runner only by being named in the task's
`skills` in the plan; Ordewell injects its body into the task prompt at spawn,
for any runner, and snapshots it on the attempt. Unresolved names are a warning
at submit and a failed start before the runner is spawned. A task's skills are
listed in the planner's `<current_plan>` block and returned by `task_query`.
`/name` on a task skill is a directive to the planner to attach it, not a
load. The built-in `tdd` is one; TDD applies to a task only when the skill is
attached.
*Avoid:* "task toggle", "augmentation" for the skill itself.

**Skill-load entry** (`SkillLoad`) — the transcript entry recording that a skill
was loaded into the planner conversation: invoker (`user` or `planner`), name,
scope, path, and a snapshot of the body as loaded, so a resume, fork or rewind
replays what the live conversation was given. Surfaces show it as a one-line
notice with the path. For a task skill named by `/name` it carries no body, only
the directive to attach.
*Avoid:* "skill message", "skill event".

**Executor / Runner** — a coding agent that runs *one task* in its own session
through a structured connector: either an external CLI (Claude Code, Codex,
OpenCode, Pi, and GitHub Copilot CLI, Qwen Code, Cline, Gemini CLI, Cursor,
goose, Antigravity CLI, DeepSeek Harness, Grok Build and Kimi Code over ACP) or
the **Built-in runner**, which runs inside Ordewell and has no command.
`RunnerRegistry` holds their built-in manifests: identity, command (none for the
built-in runner), model discovery and mode settings. External plugin manifests
are ignored with one notice at host startup.
*Avoid:* "backend", "provider" (provider means the LLM vendor, below).

**Runner account** (`RunnerAccounts.ts`, `runnerAccountIds.ts`, ADR-0082) — one
more sign-in for a coding agent, kept by the user in `~/.ordewell/accounts.json`:
a name and a folder, run as a runner of its own, `<agent>:<account>`
(`claude-code:work`, "Claude Code · Work"), and offered as a planner where its
agent plans. Every spawn and probe of it sets the variable its agent's manifest
declares (`accounts.homeVariable`: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
`PI_CODING_AGENT_DIR`, `QWEN_HOME`, `KIMI_CODE_HOME`) to the
folder, over the workspace's. The plain agent id is the **default sign-in**.
Only agents proven to keep one sign-in per folder take accounts.
*Avoid:* "profile" (a plan's or a runner's settings), "login" for the account
itself (the login is the agent's command that signs it in).

**Built-in runner** (`OrdewellAdapter`, `OrdewellLoop`, `providerRunners.ts`,
ADR-0070) — the runner that ships with Ordewell: a coding-agent loop in the
Ordewell process (the daemon or the extension host) that calls a provider's API
through the **ModelClient** with the key Ordewell holds for it. It is one runner
per **Provider** with a built-in runner (every one but Perplexity, whose key
only plans, whether or not its API lists models), each under that provider's id and name (`openrouter`,
"OpenRouter"), so the same name in the runner and planner selectors means
Ordewell's own loop on that provider; none is called "Ordewell". Each is a
task-mode adapter behind a `CONNECTORS` entry, driven by `StructuredSession`
like any other runner, and completes a task only by the token-bound
`task_complete`. Its manifest's `runner` is `{ inProcess: true, provider }`: no
command to probe, so it is installed, and signed in, exactly while its provider
is configured (a key, or for a custom endpoint its URL); a provider with no key
has no runner to list or sign in. The key is the host's environment's, or one
the host holds outside it and lends the runner alone (`hostCredentials.ts`): VS
Code's SecretStorage, which never enters the extension host's environment. With
no saved runner choice it is enabled beside the installed coding agents when that
key is the host's own; a key only in a workspace's environment (`.ordewell/env`,
`.envrc`) lists it, and the user enables it. Its models are its provider's catalog, as
`<provider>:<model>`, split at the first colon; a model of another provider is
refused. It has three modes: Full runs every tool unasked; Guarded asks before
each `shell` call; read-only has no edit or shell tool and reads natively and
runs sealed (ADR-0046). It never plans: the API planner plans on the same key.
*Avoid:* "native runner", "native harness", "Ordewell agent", "Ordewell runner",
"default runner" (`DEFAULT_RUNNERS` is a different product choice), "API runner".

**ModelClient** (`services/model/`) — the one provider-neutral interface the
built-in runner and the API planner call models through:
`stream(request, signal)` yields neutral events (text and thinking deltas, tool
calls, usage, provider state, a final finish) and raises a typed `ModelError`
(`kind`, status, `retryAfterMs`, `resetsAt`). It sits on each vendor's official
SDK, with the SDKs' own retries off, so `withRetry` is the one retry policy and a
usage limit is one `ModelError` kind the planner and the runner both read.
Requests carry cache hints (breakpoints after the tools, on marked system parts
and at the last message) that an adapter with implicit caching ignores.
*Avoid:* "provider client", "LLM wrapper", "SDK" (the SDK is what an adapter wraps).

**Dialect** — the wire protocol an adapter of the ModelClient speaks, chosen by
provider (`dialects.ts`): `anthropic-messages` for Anthropic, `responses` for
OpenAI, `gemini` for Google, and `chat-completions` for every other provider.
Each has its own adapter for effort, thinking, caching and errors. A
`providerState` an adapter returns (signed thinking, encrypted reasoning, thought
signatures) belongs to its dialect and is carried back unchanged on the next
request; another dialect's is dropped.
*Avoid:* "API type", "serviceType" (removed), "protocol" alone (see **Transport**).

**Runner transcript** (`transcript.ts`) — the built-in runner's one record of
what the model has seen: JSON lines (`session`, `message`, `usage` and
`compaction` entries) in `<data dir>/runners/ordewell/sessions/<id>/transcript.jsonl`,
outside every workspace (ADR-0032), keyed by the session id the adapter reports
as its native session id. Each request is rebuilt from it, a resume reads it
back, and a compaction rewrites what it folds rather than deleting lines. A
missing transcript, or one with no session start, makes a resume fail as not
resumable.
*Avoid:* "session log" and "history" (the **task log** is what surfaces draw), and
the planner's transcript, which is a different record.

**Step limit** — the model calls one attempt of the built-in runner may make
(`ordewellStepLimit` in the global settings file, an integer of at least 1,
default 200; `OrdewellAdapterOptions.stepLimit` overrides it). The last call is
told it is the last and forced to `task_complete`, so an attempt that reaches the
limit ends on a report, not silently.
*Avoid:* "max turns", "iteration cap".

**Stream timeouts** (`StreamTimeouts`) — how long a model request's stream may
send no event before `createModelClient` abandons it as a transient failure:
one allowance before the first event, a shorter one between events
(`ordewellStreamTimeouts` in the global settings file, in seconds; 180 and 60 by
default). A cut step is retried; one that had started a tool call keeps it
rather than run it again.
*Avoid:* "request timeout" (the SDK's, over the whole request).

**Repeat guard** (`RepeatGuard`) — the built-in runner's check on a stuck model:
the same tool call with the same arguments three times in a row has its result
nudged to try another approach, and a fourth is not run and ends the attempt as
failed, naming the call.
*Avoid:* "loop detector", "retry limit" (a retry is the **ModelClient**'s).

**Prefix grant** — what *Allow for this task* gives in Guarded mode: the
proposed command prefix of the `shell` call asked about, valid for the rest of
that attempt. It covers a line only if the whole line is the prefix, or the prefix
plus plain arguments; never a line holding `;`, `&`, `|`, a backtick, `$(`, `>`,
`<` or a newline, and never the first word alone.
*Avoid:* "allowlist" (that is the model allowlist), "always allow".

**Model catalog** (`ModelDetails.ts`, `models.ts`) — what the built-in runner
knows of each model: its context window, reply cap, prices, tool and reasoning
support and effort levels. A provider's own `/models` listing decides which
models exist and wins for anything it states; models.dev fills the rest (a daily
background fetch cached in the data directory, a bundled snapshot as the offline
fallback), and what neither states takes a conservative default, marked in
`known`. A model known to take no tools is not offered.
The planner pickers show the same details through `ModelCatalog`.
*Avoid:* "model registry", "model list" (a provider's listing is only one input).

**Runner connector** (`RunnerConnector`, in the `CONNECTORS` registry) — what
Ordewell holds for a runner it drives, over the runner's own protocol or, for the
built-in runner, in process: the
adapter that serves it as a harness planner (ADR-0009) and as a structured
task's runner (ADR-0018), its *Ordewell tool binding*, and the answer to every
other question core asks about a runner: the agents its planner explores with
(`plannerAgents`), whether it may be offered its own shell (`nativeShell`), how
its account's limits are read (`accountLimits`), what a container needs to run
it (`container`), and optionally how it words a usage-limit reset. A renderer,
which cannot load it, reads the runner catalog (`runnerCatalog.ts`), checked
against it by a test. Its `plans` says whether the runner can also be the
planner: a runner may be task-only, as an ACP agent whose profile claims no
planner role is. The registry is
keyed by runner id; a runner without a connector cannot run. A runner id shares
the planner setting's namespace with the API vendors' ids, so a runner that plans
never equals one; the **Built-in runner**'s connectors, one per provider, take
their vendor's id by design and never plan, so a planner under that id is the
vendor's API planner (ADR-0009). Adding a runner to it is the one place a
runner's planner, task connector and Ordewell tools are declared, so none of the
three can drift apart.
*Avoid:* conflating it with `RunnerRegistry`, which holds *manifests* (identity
and mode/discovery settings for the built-in runners); "adapter table".

**Child environment** (`childEnv(purpose, { host, workspace, launch })`,
`harness/childEnv.ts`) — the environment every process Ordewell starts is
spawned under, built in one place by what the process is for: a task runner, a
planner, a discovery probe, a sign-out check, a research shell, a login
terminal or the daemon. The host layer is always named and always filtered:
host-only variables (a parent agent session's, a debugged host's Node flags), an
MCP token, a parent run's marker, the web-search key and URL, and a provider key
Ordewell set itself never pass, the daemon keeping its own search key and flags.
Whether a provider key is Ordewell's is decided by where its value came from,
never by the value (`setOrdewellEnv`, ADR-0087): loaded from
`~/.ordewell/.env` or written by a key save, it is Ordewell's, and the child
gets the value Ordewell was launched with in its place, or none. The workspace
layer may set a host-only variable or a key on purpose; only the launch layer
hands an MCP token; only a task runner or planner gets the marker.
*Avoid:* building a spawn's environment from `process.env` at the call site;
"saved key" for a value that merely equals the saved one.

**Runner process** (`RunnerProcess`, `harness/runnerProcess.ts`) — the one OS
process a connector's adapter drives, whatever its protocol (the built-in runner
has none: it runs in the host's process and its adapter spawns nothing): launched under its
**Child environment** in its own process group, its output decoded as
UTF-8, its stderr tail kept for the failure message, its end observable, and
its whole tree killed on dispose (**Kill tree**). Its end is the process's
`close`, after stdout has drained — acting on `exit` reported a runner's last
line as never having arrived — and a last line left unterminated when the pipe
closed is flushed rather than dropped. Its `start` runs the adapter's handshake
and takes the process down if that throws. Every adapter holds one through
`ProcessLifecycle` (`harness/ProcessLifecycle.ts`), which also owns what the
process owns — its MCP config file, its sealed native-shell launcher and that
launcher's sandbox — in a registry freed when the process ends or the adapter
is disposed, whichever is first. Stdio line framing sits on that base for Claude
Code and Codex; OpenCode's server uses it without any, so a lifecycle fix lands
once and the protocol stays in the adapter.
*Avoid:* spawning or killing a runner in an adapter directly; a resource an
adapter frees by hand in its own `dispose`.

**Ordewell tool binding** (`OrdewellToolBinding`) — how one connector hands its
runner the Ordewell MCP server (ADR-0022). The built-in runner has none: it calls
the attempt's task tools in process, the same handlers behind the same token. It covers the runner's names for the
server's tools (`toolName`/`toolNames`), which of the runner's permission
requests are for them and so are never refused or left waiting
(`isOrdewellAsk`, by the tool's exact name or the server's, never a prefix
another server's name could extend), what the runner's own status word for the server means
(`attachState`), and the runner-specific injection that writes the server into
its launch or configuration. Every supported connector has one. Task runners
and coding-agent planners must connect their tools before any result of theirs
is accepted: before receiving a prompt, or, for an ACP runner that connects
only on its first turn (a task's prompt, a planner's goal or message), before
that turn ends, which is otherwise discarded unheard (ADR-0060 R5). A failed attach is respawned once, then fails (ADR-0025).
*Avoid:* "MCP adapter", "tool prefix" (a prefix is how two of the runners happen
to name a tool, not the concept).

**Attach state** (`AttachState`: `connected | pending | failed`) — a runner's
report on the Ordewell server's connection, in one vocabulary for every runner.
`pending` is the only state worth waiting through; `awaitAttach` polls until the
runner says `connected` or `failed` or the deadline passes, and a runner that
never attaches is respawned once before the task or planner turn fails. That
rule is `spawnAttached`, the one spawn step task runners and harness planners
share: it issues the token, starts the adapter, kills a spawn that did not
attach along with its token, and throws `McpAttachError` after the respawn.
*Avoid:* "healthy", "ready" (this is a report by the runner, not a probe of ours).

**OpenCode server API** (`openCodeTransport`) — the HTTP protocol work OpenCode's
two server APIs share: 1.x (`/event`, `OpenCodeAdapter`) and 2.x (`/api/event`,
`OpenCodeV2`). The event names and shapes differ, so each version reads its own
frames; how a turn is streamed, how a permission request is answered, how a
child session is tied to the call that spawned it (held until named, then
replayed tagged with that subagent) and how a turn is settled are one
implementation, so a behaviour fixed for one version is fixed for both.
*Avoid:* "transport" alone for this — **Transport** is the runner session
contract, and OpenCode's HTTP protocol is one implementation of it.

**ACP runner** — a runner Ordewell drives over the Agent Client Protocol: JSON-RPC
on the agent's stdio, with Ordewell as the client (ADR-0060). One `AcpAdapter`
serves every such runner, and only an agent whose own maintainers ship its ACP
server qualifies. Ordewell offers it no file system or terminal, so it works in
the worktree with its own tools and reaches Ordewell only through the Ordewell
MCP server, given over HTTP in `session/new` or in a settings file of the
agent's own (ADR-0060 R4). It has no mid-turn steer: a
message waits for the turn's end. Ten are admitted so far. GitHub Copilot CLI
(`copilot-cli`), Qwen Code (`qwen-code`), Cline (`cline`), Gemini CLI
(`gemini-cli`) and Cursor (`cursor-agent`) run tasks, read-only ones included,
and plan, and on a planner or read-only start each begins in a private
directory, never the worktree, so the repository's hooks and config do not run
(ADR-0060 R3). A restricted Gemini
CLI runs under a policy file Ordewell hands it, which refuses its own write,
shell and web tools and every MCP server but Ordewell's (ADR-0060, Gemini CLI).
Cline takes Ordewell's server from a settings file and attaches on its first
turn, a planner's goal turn being that check (ADR-0060 R4, R5). With no list to
take its own tools away, a planner or read-only Cline is started asking about
each, so its edits and commands are refused, each of its file reads is judged
by the one path its arguments name, and it searches through Ordewell's
`run_command` (ADR-0060 R3). A planner or read-only Cursor is also given a
home of configuration of that start's own, whose settings deny its own reads,
writes and shell, so it reads through `run_command` (ADR-0060, Cursor). Qwen
Code and Cline are handed the provider key configured in Ordewell at spawn,
Cline its own stored key where Ordewell holds none it can use (ADR-0060 R9).
Gemini CLI is started trusting the task's worktree, since it connects no MCP
server in a folder it does not trust (ADR-0060, Gemini CLI). A writable Cursor writes a file edit without
asking in its default mode, and keeps a model the plan sets as the user's own
default (ADR-0060, Cursor). A planner goose (`goose`) starts from a home of
that start's own, with every extension goose bundles turned off and its
session held in `approve`, so it reads through `run_command`; goose has no
read-only mode, so it runs no read-only task (ADR-0060, goose). A planner
Antigravity CLI (`antigravity-cli`) starts in a private directory whose agy
hooks deny its own writes, shell, subagents, browser and web and make every
other call ask, with agy's own home and sign-in left alone; agy has no
read-only mode, so it runs no read-only task (ADR-0060, Antigravity CLI).
DeepSeek Harness (`deepseek-harness`) starts only on a DeepSeek or OpenRouter
key saved in Ordewell, with a patch pinning its route and turning its telemetry
and session log upload off; a planner DeepSeek Harness has every tool row of
its own off, so it reads through `run_command`, and it runs no read-only task
(ADR-0060, DeepSeek Harness). Grok Build (`grok-build`) plans only on
Ordewell's OpenRouter key, from a Grok home of that start's own whose agent
profile gives it four tools and whose settings ask before each read and deny
edits and commands; it runs no read-only task (ADR-0060, Grok Build). A
planner Kimi Code (`kimi-code`) starts from a home of that start's own whose
config registers Ordewell's tools alone, and only on a key Ordewell holds,
since its `kimi login` sign-in stays in the user's home; it runs no read-only
task (ADR-0060, Kimi Code).
*Avoid:* "ACP shim" or "ACP bridge" for it (a third-party adapter in front of an
agent does not qualify); "ACP backend", "ACP provider".

**ACP profile** (`AcpProfile`, `harness/acpProfiles.ts`) — everything one ACP
agent needs beyond the protocol, as data: its manifest, ACP arguments, minimum
version, how it names Ordewell's tools, how it is given a model, the route its
instructions take outside the worktree, the route its mode takes, the settings
file that hands it Ordewell's MCP server when it takes none over HTTP in
`session/new` (`mcpConfig`, ADR-0060 R4), when it first uses its token
(`attach`: by the time its session opens, or only on its first turn, a task's
prompt or a planner's goal, which is then the attach check, ADR-0060 R5), what it loads
from a repository, the roles it claims, the controls that restrict it, how
Ordewell's provider key reaches it (its *key route*, if any), and the
answers it gives to the agent's own client-bound requests (any other, and any
in ACP's `session/`, `fs/` or `terminal/` namespaces, is "method not found").
`acpConnector(profile)` turns it into the runner's connector, so admitting an
agent means writing a profile and a manifest, not an adapter. A role, planner or
read-only, is claimed only on evidence; with none claimed the runner gets
writable tasks only.
*Avoid:* "ACP config", "agent settings" (a profile is checked-in code reviewed
against recordings, not a user setting); branching on a runner id inside
`AcpAdapter` instead of adding a profile field.

**Key grant** (`KeyGrant`, `harness/connectors.ts`) — what every connector
declares of a key saved in Ordewell: `never` (the agent signs in on its own:
Claude Code, Codex, OpenCode, Pi and every ACP agent without a route),
`in-process` (the built-in runner, the key's own), or `route`, its *key route*
and nothing else. A saved key never replaces an agent's own login or bills an
account the person did not choose for it (ADR-0060 R9).
*Avoid:* "key sharing", "credential passthrough" (nothing passes through by
default: a child inherits no key Ordewell set itself, #511).

**Key route** (`AcpKeyRoute`, `harness/acpKeyRoute.ts`) — an ACP profile's
data for handing the provider key configured in Ordewell to one spawn: the
vendors the agent really speaks, the variables, files and config homes that
carry the key, always with the endpoint the key is for pinned and the agent's
own telemetry and trace upload turned off, or nothing at all; nothing either
where the agent's own variables or settings already choose its provider or
sign-in, and, where it reads the agent's own store (Cline's), that store's
login ahead of the key (ADR-0060 R9).
*Avoid:* "credentials hook" for it (there is none: a route is data the adapter
checks), "API key config".

**Transport** — how Ordewell drives a task's runner: its programmatic
protocol, with structured events in and messages out. Every `IRunnerSession`
has this contract; runners without a task connector cannot run tasks. There
is no transport setting, discriminator or terminal fallback. Every coding-agent
session requires Ordewell MCP attachment, checked after spawn with one respawn
before failure (ADR-0025).
*Avoid:* "mode" (that is permission mode, ADR-0001), "backend", "provider".

**Waiting for input** — a structured task whose turn ended without a `task_complete`
call: `awaiting_user` with a saved reason, `input | checkpoint | conflict |
files-changed` (a checkpoint wins over input; `files-changed` is an *ops task*
that changed tracked files, ADR-0020), or `usage-limit` when what ended it was
the runner's usage limit (see *Usage-limit resume*). No verdict is guessed. The
first clean turn end of an attempt gets the *completion reminder* instead; after
that the user answers or marks the task complete. A pending runner approval is *not* waiting
for input — it arrives mid-turn, leaves the status alone, and "waiting for
approval" is derived from the task's pending approvals.
*Avoid:* "idle" (a silence guess, and its timer still runs during a turn),
"paused", "blocked" (a dependency term).

**Running long** (ADR-0018, W1) — the advisory flag on an AI task's attempt
whose running time passed max(30 min, 3× the longest running time of an AI
task that passed in its plan, or, after a failed or stopped attempt of the
same task, that attempt's running time), or, on a first attempt once five AI
tasks have passed, max(19 min, 3× their median running time) where that comes
first, then at twice each flag's running time, whose own runner session
compacted its context by itself, or whose context first reached 40% of its effective
window (the smaller of the model's and a compaction window in force; see *Task
compaction start*), never below 150k tokens, and again at each doubling of that
below the window; an attempt that continues a saved session counts only the
doublings above the context it started with; or one of whose tool calls has
been open for an hour, which its line names. Time waiting on a
person is left out of the running time, and so is a tool call past its first
three minutes, for at most an hour in all between two flags (ADR-0057, R4). It
carries the running time, the threshold and the task, attempt, median or earlier flag it came from,
the live and peak context, the model's window and the compactions so far, and
its wake line names the tasks it blocks. The
supervisor weighs it as it weighs a quiet task (`task_idle`); it never stops or
fails anything. A quiet task is silent, and a task running long may be busy.
A task is quiet after ten minutes with no output and no tool call open; a
script with a `timeoutMs` over ten minutes after two hours or half of that
limit, whichever is longer, and one outside the
checkout never, since it waits by design and its own limit ends it. Only an
alert that points to trouble wakes the supervisor at once; a *calm alert* waits
for another update, two hours at most. Silence with nothing at work is held for
twenty minutes at most, and any silence is dropped once it is over (ADR-0057, R4).
*Avoid:* "stuck", "slow", "timeout" (a script task's limit, which does end it).

**Completion reminder** (ADR-0018, W1) — the one message Ordewell sends a
runner whose turn ended cleanly without a `task_complete` call, telling it to
call the tool with `done` and its handoff, or `blocked` and the reason, or
to say what it needs from the user. Once per attempt, for every task kind; not
after a failed or interrupted turn, a usage limit, or while a user message is
queued or owed. It goes through the task message seam marked `from: 'ordewell'`,
the task stays `in_progress`, and the task log draws it as Ordewell's line, not
the user's. The report before it remains the fallback summary. It is not
completion evidence: if the next turn also ends without the call, the task
waits for input.
*Avoid:* "nudge" (the planner's corrective prompts), "auto-complete".

**Continue** — a retry of a completed, failed, stopped or skipped structured
task, or of one paused on a usage limit (see *Usage-limit resume*), that resumes its
saved runner session (Claude's `--resume`, Codex's `thread/resume`) with
the user's message as the next turn. A **Delegated task**'s reopens its **Child
plan** instead, stopped or failed but not landed: that plan acts as Execute, its
own delegated tasks reopen the same way, and its **Subplanner** takes the message
in its native session where its harness kept one, replaying its Model context
where not (ADR-0055 D17).
It is verified and landed like any attempt, is not offered on conflicts, and
leaves dependents alone, as retry does. It starts once the runner of the
attempt it continues has wound down (ADR-0018, L1), so a session never runs in
two processes and its count starts from what that runner last reported. A runner
that cannot take the session up (it no longer has it, or ties it to another
folder) has the task started afresh in the same attempt, on the files it had
written, with what the continue asked, and the user is told in one line. It never crosses runners: a saved
session records the runner that owns it (`Task.runnerSessionOwner`, else the
runner of the last attempt, via `sessionOwner`; a session saved with neither is
given the task's runner as the plan loads, before a move can lose it), and
Continue is offered only
while the task is assigned to that runner; after a move, Retry carries the work
over (see *Carry-over*). `continuability` is the one rule, and
a status carries only whether it holds (`continuable`), never the session id.
The first turn is the message plus a short reminder of the checkpoint
protocol (`composeContinuationPrompt`), not the original prompt; how the task
ends is the runner's instructions, applied again on the resumed session.
In an isolated run its task workspace starts at the integration tips and
restores the previous attempt's unlanded work, including uncommitted edits
saved on `ordewell-preserved/` branches before the kept worktrees go; each of
those is deleted once the task has landed all that is on it. A conflict
in any repo restores none of it: the agent gets the integration tips and the
exact preserved branches and inspection commands. A shared run's edits remain
in its checkout. The continuation message states which happened, so the
saved session does not assume missing edits still exist.
A session the runner
cannot find fails the attempt with a message that suggests Retry; a fresh
session is never started in its place.
*Avoid:* "resume" for the user action (that is the protocol flag), and "retry"
for it — a retry starts a fresh attempt with no message; "continue" across
runners.

**Resume run** (`resume_run`, `plans.resumeRun`, `resumePlan`; ADR-0081) — the
user's one act for a session a host that came back restored: each owed
landing lands with no model turn, each task the restart cut with a saved
session, or a child plan, is a *Continue* in it, told Ordewell restarted, and
the rest starts after those as Execute starts it. A cut task past the limit of
tasks at once goes on by itself as the next place frees. A script or ops task the restart cut
is never run again here: it is listed, with its reason, for the user to retry or
mark complete. So is a task that waited on the user, and one they had stopped.
A quit is a restart like a crash: the host leaves each session as it stands
(`Session.leaveAsItStands`) before it stops what runs.
Its answer (`ResumeRunResult`) names what was landed, continued, queued for a
place, started and left. Loading the session does none of it, and a run under way starts nothing
more, so asking twice does nothing twice. The terminal's words for it are
`/resume-run` and `ordewell resume-run [session]`; `/resume` stays the alias of
`/sessions`.
*Avoid:* "recover", "re-attach" (a runner dies with its host, ADR-0049 L3),
"restart" for the act.

**Limit messages** (`LimitMessages`, `withDeclaredLimit`; ADR-0018, U1) — what one
runner is known to say when a limit stops it, each with its source and what it
means: `usage-limit` pauses the task, `throttle` is retried, `funds` and
`plan` are no wait's to fix. Every connector declares them or writes down why it
has none, which a test holds. A runner that sends the message as the last line
of a reply and ends the turn as completed (Antigravity CLI, Cursor) says so with
`inReply`, and that turn fails.
*Avoid:* "rate limit" for a *usage limit*: the first passes in seconds.

**Usage-limit resume** (`readUsageLimitReset`, `LimitPauses`,
`cancelScheduledResume`; ADR-0018, U1) — a task whose runner stopped on its
account's usage limit is `awaiting_user` with reason `usage-limit`, however the
limit arrived: its runner exited mid-turn on it, a turn failed with it, or it
refused the start. That pause is no verdict and nothing of it is archived; a pause with
a reset to wait for holds the run, and one without a time keeps only that
runner's tasks from starting. The limit counts only under the *in-flight rule*. What each runner says at a limit is declared by its connector or ACP profile (`limits`, *Limit messages*). When the runner's message names the reset
(read by its connector's `usageLimitReset`), the task carries a `resumeAt` saved with the plan, and at
that time it is retried as a *Continue* of its saved session. Tasks paused on
one runner share one wait — the latest of their resets — and resume together;
the hold on the run is released once nothing waits on a reset, whether or not
a task failed meanwhile (ADR-0034) — at the reset, or when the last waiting
task is marked complete, has its resume cancelled or leaves the plan. A held run stays open: with nothing at work
it is neither handed over nor merged at its end, and sends no
`execution_complete`. Loading a session cancels its saved resume times and
leaves its tasks paused for the user; loading never starts work. Without a time,
after a cancel or a stop, or when the resumed attempt hits the limit again at once, the
task waits for a manual retry; at Act, instead of waiting for a person, one with
no time or hit again is retried on the growing delay, as is a turn that failed on
its provider, funds or login (`turn-failed`, `TurnRetries`). *Resume now* (`resumeNow`) resumes it early, in
its saved session, once the user says the limit has reset — from the task row,
a message sent to it (after the reset notice), or `retry_task` from `session` —
with every task waiting on that runner's reset. One the asked task cannot take
(no free slot, no approval) is refused before anything changes, and a task it
sweeps along that cannot start keeps waiting for its reset. Surfaces show "Resumes at
8:10pm" with *Resume now* and *Don't resume*. A run in which nothing can go on before
such a reset says so (`RunView.limited`, `RunLimit`), which `ordewell run
--stop-on-limit` stops it on.
A runner change, whether a direct edit or a planner edit, cancels that task's
resume and makes it ready for the next scheduler slot on its new runner, as a
*Carry-over*, and a run the pause held goes on.
Other tasks on the old runner keep their shared wait; changing only the model
keeps the resume because the limit belongs to the runner's account.
*Avoid:* "rate limit" for it — a provider's per-minute throttle is retried
inside the runner and is not this; "paused" for any other wait.

**Carry-over** (`carryOver` attempt kind, `Task.carriedFrom`; ADR-0018, U1) —
the next attempt of a change task that was moved to another runner after an
attempt of the earlier one left work: a task paused on a usage limit, which
the scheduler starts, or any other task with a saved session, which the user's
Retry starts. A session cannot cross runners, so it is a fresh session given
the task's prompt, but its worktree restores the paused attempt's work as a
*Continue*'s does, and its prompt says the files come from a previous attempt
on the old runner and may be unfinished. If that work conflicts with what
landed meanwhile, it starts fresh from the integration tips, and its prompt and
the task log name the preserved branches. `carriedFrom` is saved with the plan
until the attempt runs; a Retry after a move sets it from the session's owner,
and any other retry clears it. An ops task carries nothing over.
*Avoid:* "continue" or "resume" for it — no session is resumed.

**Parked task** (`wait_for`, `Task.parked`, `services/Parking.ts`; ADR-0074) —
a change task whose `wait_for` call was granted: it needs work a sibling has
not landed, so its attempt ended with no verdict, the tasks it named became its
dependencies, an edit of Ordewell's that moves no task, and its slot went to
whatever was ready.
It is not started and on no hold, so it blocks nothing, and the start rule
holds it until that work has landed. Its next start, whoever makes it,
continues the saved session with a first message naming what landed, or,
where its runner saved no session it can resume, is a *Carry-over* of the
parked attempt's files. Work it waits for that fails, is blocked, skipped or
removed is taken out of its dependencies, and it goes on without it, told so.
A Stop holds it; a Retry starts afresh, the park let go and the edges kept. It
parks at most twice between fresh attempts.
*Avoid:* "blocked", "paused" or "waiting for input" for it — no failure, limit
or person is waited on; "sleeping" — it holds no slot.

**In-flight rule** (`saidInFlight`, `classifyRunnerStop`; ADR-0018, U1;
ADR-0044) — a usage limit is acted on only when it ended a turn Ordewell
started, or refused one it was starting. Limit words left by a turn that had
already ended did not stop the runner and pause nothing. Where a runner's
protocol names the cause in a field, the field decides over the words: Codex's
`codexErrorInfo` `usageLimitExceeded` is the limit (its reset read from
`account/rateLimits`), and any other named cause (`rateLimitExceeded`, a
provider's throttle) is not, however its words read. The same reading serves
tasks, the planner and the supervisor's wake-ups.
*Avoid:* "rate limit" for the account limit.

**Planner resend** (`PlannerResend`, the plan's `plannerResend`; ADR-0044) —
what follows a planner turn that ended on the planner's own usage limit. The
turn shows as a failure; the inputs it took (the user's message, a wake-up)
stay pending on the plan, and a wait is saved with it. Loading a session holds
these inputs for a new message instead of rearming its saved timer. During a
live session, at the reset plus a minute they go again as one turn, with whatever
arrived meanwhile; a user's message sent meanwhile is answered at once as saved, not
held for hours. With no reset known, a relapse within five minutes of a
resend, a cancel (`/resend cancel`, `ordewell resend cancel`, VS Code's *Don't
resend*) or a planner that moved to another runner, nothing is sent on its own:
what waits is *held* and goes with the next input. The supervisor keeps no
wait of its own.
*Avoid:* "retry" for it — the user did not ask again; "usage-limit resume",
which is a task's.

**Task log** (`TaskLogEvent`, `reduceTaskLog`, `TaskLogRecorder`) — what a
structured task did, at full fidelity (ADR-0018, O1b/P1): normalized events —
text by **text run** and thinking, tool calls with their results (long ones
trimmed to head and tail), subagents, usage, turns, the message queue, runner approvals
(requested, decided, withdrawn), the **runner commands** a user ran and what
they printed, the runner's own compactions, and what it loaded as it
started — streamed live as
`task_log` and appended to `.ordewell/sessions/<session>/tasks/<task>/<attempt>.jsonl`,
one file per attempt, numbered from what is on disk. `reduceTaskLog` folds the
same events into display blocks live and on reload, so the two draw alike: each
text run streams into a block of its own, which its complete copy settles
wherever it now sits; a log saved before runs carried an id has one stream for
every run, into the latest block only. An attempt's first `turn_start` carries
`parts`, where each piece Ordewell composed the message from sits in it
(`PromptPartSpan`); its block shows the brief, after the attempt's retry note,
and folds the rest into `sections`, the handoffs from earlier tasks and
Ordewell's instructions to the runner. A log saved without parts shows the
message whole. Every runner exit records
`runner_ended`, which closes the view's turn and
streaming blocks even when no tool call remains open. `followTaskLog` joins a
saved attempt with live batches by the read's stream position: both surfaces
buffer during a read, follow newer attempts unless the reader picked an earlier
one, and ignore late batches from older attempts. VS Code's tab and the desktop
app's Details draw it through one host side, ui's `TaskLogViewHost`, whose port
is all that differs: where the file and task are read, the command seam, and
opening a file. The file goes with its session.
Every task attempt uses this log. Its `verdict` entry is the verdict Ordewell
reached for the attempt, with what still followed it (`owes`), written with its
handoff before anything acts on it: a load settles a task the host died running
by it (`settleReachedVerdicts`, ADR-0081). Its `reported` entry is a
`task_complete` report written as the call is accepted, before its turn closes:
a load settles by it when no verdict follows and no later turn or message
voided it. The planner reads
a saved attempt with `task_output` (optional `attempt` and event-type `kinds`),
through bounded text pages and its shared task read budget.
*Avoid:* "transcript" (the planner conversation's saved record), "output"
(the lossy plain-text channel `VerdictEngine` reads — nothing that needs
fidelity reads it), and reading a verdict from the log.

**Runner approval** (`runner_tool`, `RunnerApprovals`) — a structured task's
runner asking to use a tool its mode does not cover (ADR-0018, A1). It rides
the planner's approval seam (`PendingApprovals`, `resolveApproval`) carrying
the task id, and shows as a card in the task log — never in
the planner conversation. Below a supervisor at Act it has no timeout. At Act
the supervisor may allow it only where the *request classifier*
(`classifyRunnerRequest`) allows its shape: removing literal paths, writing a
file from a quoted here-document or staging, inside the task's own worktree;
one nobody answers is denied after ten minutes. The answers are *Allow*, *Allow for this task* (the
runner's own session-scoped grant, offered only when it proposed one) and
*Deny* with an optional note the agent reads; `resolveApproval` takes the
whole decision from any answerer, a person or later the supervisor (#28). The
task stays `in_progress`: "waiting for approval" is derived from its pending
requests. Cancel, stop and retry deny them before the runner goes; one the
runner cancels itself, one still open when its turn ends, or one whose process
ends, is *withdrawn*. OpenCode's `build` mode (`--auto` on 2.x)
answers its own requests: they are logged as requested and decided, never
carded.
*Avoid:* "permission prompt" for Ordewell's side (that is Claude's protocol),
and "awaiting approval" as a task status.

**Permission ledger** (`PermissionLedger`) — the one table every runner
adapter's permission requests go through (ADR-0026): an Ordewell tool, named
exactly, is allowed at once; a task's request under an auto-approving mode is
answered at once; both are logged as decided. Anything else is held open — a
task's with the runner's own grants, a planner's with what it is for — until
it is answered, withdrawn by the runner, or cancelled because its turn ended; a
harness planner's card is removed at once when the runner cancels it or the turn
ends (the approval seam's `request` takes an abort signal). A web fetch or search
ask is not withdrawn that way and waits for the turn's clear.
An HTTP answer settles only when its reply succeeds; a failed reply is logged
and leaves the request open for another answer, including an automatic one.
An adapter supplies only how to read its runner's request and how to reply,
so the same request logs the same events on every runner.
*Avoid:* "permission queue" (requests are answered in any order).

**Task message** (`sendMessage`, `QueuedTaskMessage`) — a message sent to a
structured task while its attempt lives (ADR-0018 M1, ADR-0023). Ordewell owns
the queue, and a message is in exactly one state: *queued* — waiting in
Ordewell's queue for the running turn to end, removable; *handed over* — the
runner accepted it into the running turn and owes a delivery, no longer
removable, since no runner can recall one; *delivered* — the runner reported
that the model has it, mid-turn (`message_delivered`) or as the message that
opened a turn (`turn_start`); or *undelivered*. Sent with no turn running, it
opens a turn at once. The queue lists queued and handed-over messages until
delivery; a message handed over and then let go of by the runner is queued
again. The person's queued messages travel together: when a turn ends, those
waiting in a row open the next turn as one message, glued in the order sent, a
line each, under the oldest one's id; the others leave the queue
(`message_removed`). A runner command and a message Ordewell sent (the
supervisor's, a completion reminder) are never glued and go as a turn of their
own. The runner session glues, atomically; no surface does. Completion
evidence that arrives while one is undelivered is held, and a message the
runner reads voids it.
*Avoid:* "queued prompt" (the planner conversation's hold); "sent" or
"delivered" for a handed-over
message — the write or POST succeeding is not delivery.

**Runner command** (`RunnerCommand`, `commands()`, `invokeCommand`) — a slash
command a task's runner offers that task, as the runner reported it (#66): one
of its built-ins (`/compact`, `/model`), a skill, or another command — the
user's or the project's own. With a task's chat open, its composer's slash
namespace is that runner's alone: `/` completes the runner's list and
`/name args` runs it as a turn of its own, queued behind a running turn and
never handed into it. Ordewell carries it and logs it (`command`,
`command_output`, `compaction`, `runner_loaded` in the **Task log**); what it
does is the runner's business (#24). A runner that reports none has none, and
a `/name` typed to it goes as text.
*Avoid:* "slash command" alone (Ordewell's own TUI commands are slash
commands too, and never run from a task's chat), and calling a runner's
`/compact` a **Compaction** (that is the planner conversation's).

**Runner-reported model switch** (`model_switched`, `model_drifted`,
`Session.followRunnerModel`, `PlanEditor.followRunnerModel`; ADR-0041) — a
task's runner moved to another model. When a model command sent through the
task's chat preceded it, however the message was routed, it is the user's own
choice (`model_switched`): the plan follows it as a visible direct edit, saved
and announced as `task_updated` — the alias resolved to the id the runner lists,
written even off the allowlist, effort only when the runner reports one. When no
command preceded it (`model_drifted`) it is stated in the *Task log* and never
written. The log's `model_switched` line is written from the write-back's
outcome, so it never claims an edit that did not land, and once the switch's
attempt has ended it says nothing of the plan, which may be another one by then.
Only the Claude Code
connector reports a switch; Codex and OpenCode get no synthesized `/model`,
since runner commands are never interpreted. While a task's *live runner*
holds it, its model and effort are locked for every writer but the runner
itself (`liveModelRefusal`, in the *Assignment resolver*), a cleared model
included, and so is its runner (`liveRunnerRefusal`): stop, edit, continue is
the way from outside. A planner edit leaves alone a model it did not change, so
the allowlist never undoes the user's switch; it still clamps that task's
effort to the model's variants unless its runner is live.
*Avoid:* "model override" and "fallback" for it; *Avoid:* writing the plan from
a drift.

**Mid-turn delivery** — a task message reaching the model at the runner's next
step boundary, after the tool call in flight and inside the same turn
(ADR-0023): Claude Code by a `user` line on stdin, read when echoed; Codex by
`turn/steer`; OpenCode 1.x by `prompt_async` while busy. It is a per-adapter
optional adapter capability (`steer`); without it — OpenCode 2.x — messages
wait for the turn to end, the *turn-end queue*. Offered
one message at a time, in the order sent; a refusal leaves the rest for the
turn's end. A message is handed over only once the runner would read it no
later than if held, and stays queued and removable until then: at once on
most runners, but Claude Code reads one only with a main-thread tool call's
results, so its adapter's *steer window* (`onSteerWindow`) opens at the main
thread's next tool call, never a subagent's, and the person's run of held
messages goes glued into one then; a turn that ends first sends them as the next turn.
*Avoid:* "interrupt" (nothing in flight is stopped — that is *force send*),
"injection" (the rejected hook route), and "steer" outside the adapter seam
and Codex's protocol (it names the call, not the delivery).

**Force send** (`forceSend`, `forceSendQueued`; "Send now" on the surfaces) — interrupt
the running turn, stopping the tool call in flight, and deliver a message as
the turn that replaces it, ahead of everything still queued (ADR-0023,
F1–F4). Everything the person queued that the runner does not have yet — on
Claude Code, what they sent while its model generated — goes
with it: glued, in the order sent, ahead of the composer's text into one forced
message, each glued one leaving the queue — never a handed-over or forced
message, a **Runner command** or one Ordewell sent. The task stays
`in_progress` through the switch. With no turn running it is a plain send. A
queued or handed-over message can be force sent by id: a queued one of the
person's takes the rest they queued with it, under its id (a surface with an
empty composer force sends the oldest); a handed-over one is not sent twice —
the interrupt makes it go first, and the rest stay queued, so nothing overtakes
what the runner holds. On Codex the interrupt stops the agent waiting,
not the command, which runs to its end. TUI `ctrl-s`, VS Code *Send now* /
`Ctrl+Enter`.
In the planner chat (`Session.forceSendPrompt`, F5) it is turn-scoped: it
stops the **Planner turn** in flight the way a stop does — the turn's
**Turn effects** settle as for any stop — and **PlanTurns** answers the forced
message alone in the turn that replaces it, ahead of every input waiting;
nothing can start in between. That message is every held prompt, glued in the
order typed ahead of the composer's text, as a turn's end sends everything held
as one message. It never stops, halts or edits the run's tasks.
The stopped turn ends with `forceSent` on its `planner_turn_ended`: the held
prompts have already gone in the forced message, so a surface hands nothing
back as it does after a stop; the forced message carries `forced` on its
`planner_turn_started`, its transcript entry and its pending input, so a
reload still marks it. Daemon `POST /api/plans/:id/converse/message/now`.
*Avoid:* "force-start" (starting a task past its dependencies), "priority" or
"urgent" message, and "interrupt" for the whole action — a plain interrupt
ends in waiting for input, a force send does not.

**Undelivered message** (`message_undelivered`) — a task message that can no
longer reach the runner: its process exited, its turn failed, or it was sent
to a session already ended. Every surface reports it with its text; a message
is never removed from the queue without being delivered, taken back, or
reported undelivered.
*Avoid:* "dropped" — that is an adapter reporting that a handed-over message
went unread at the turn's end (`message_dropped`), which puts it back in the
queue, not out of it; and "lost".

**Checkpoint** (task) — a task asking a person to approve its work before it
goes on: the `checkpoint` tool call. The task is `awaiting_user` with reason
`checkpoint`, and its status carries the whole question (`checkpoint`). A
**Delegated task** parked at its subplanner's question comes back from a restart with
reason `question-lost`: nothing is left to hear an answer, its row and the inbox say so,
and Continue picks up its **Child plan**.
Answered with approve, which on a delegated task can carry the
answer to its subplanner's question and a raise, and at the *token limit* is one of two
bare answers, the user's alone; with reject and a reason; or by a person with a *reply*,
their own words, neither a yes nor a no (ADR-0053): the
TUI task view's *checkpoint card* (`enter` replies with the composer text
and the task goes on in the same session following it; `ctrl-y`
approves; `ctrl-g` rejects, with nothing typed a plain no), `/checkpoint <id> approve|reject [reason]`, `ordewell checkpoint`,
the card, *Needs you* or the task's own box on Desktop, VS Code and the phone; the supervisor at Act answers with `answer_checkpoint`
(one nobody answers there in ten minutes is rejected),
and a planner turn in the user's own turn does not, since they answer. A runner
approval waiting in the same task is answered first. The turn that asked it
ending — an interrupt, a force send — withdraws it, and the task goes back to
in progress.
*Avoid:* "runner approval" (a tool request mid-turn, not a question about the
work), "pause", and "merge gate" (a scheduling wait).

**Ordewell MCP server** — the one MCP server Ordewell runs (ADR-0022):
Streamable HTTP on `127.0.0.1` at a random port, started on first
use by the process that owns the session (the daemon or the VS Code extension
host) and shared by every session in it. Its configuration is injected into a
runner when Ordewell spawns it — structured task runners and the three harness
planners only — with its tools pre-authorized so no call ever prompts. Who sees
which tools is decided by the caller's *task token* or *planner token*, never
by running separate servers. Attachment is checked after spawn, with one
respawn before failure. API planners use JSON envelopes instead of this server.
*Avoid:* "the task server" / "the planner server" (there is one server; the
token decides the role), "MCP bridge", "plugin".

**MCP surface** (`ordewell mcp`, ADR-0083; decided, not yet built) — the
stdio MCP server an outside MCP client (Cursor, VS Code Copilot, Cline, Zed,
Claude Desktop) starts under the key `ordewell-plans`. It is a **Surface**, a
client of the local daemon like `ordewell plan`, not the *Ordewell MCP server*:
it carries no task or planner token and is never handed to a runner. Its tools
start planning and read sessions, plans, runs and handoffs; none runs or
approves a plan, answers a checkpoint, merges or changes a run setting.
Running stays the person's step at a host, which `how_to_run` names.
*Avoid:* "the Ordewell MCP server" for it (that is ADR-0022's token server),
"`ordewell` server" (the injected server's name).

**Task token** — the credential that binds one structured task attempt to the
*Ordewell MCP server*: one session, one task, one attempt generation (the
generations `VerdictEngine` tracks). It lists `task_complete`, `checkpoint`
and `read`, and `apply_patch` for a change task; a read-only task gets
`run_command`, its only shell, and `save_patch` instead of `apply_patch`,
and `fetch` and `web_search`, its only web reads.
It is revoked when the attempt ends, and a call carrying it after
that is refused. It reaches the runner only in the injected MCP configuration,
as an HTTP header — never in a prompt and never on a command line.
*Avoid:* "session token" (*Session* is the plan's lifecycle module, and the
token is narrower than a session), "attempt id", "API key".

**Planner token** — the credential that binds one session's harness planner
conversation to the *Ordewell MCP server*. It lists only the planner tools:
`list_runners`, `list_models`, `task_query`, `task_output` and `load_skill`,
which read Ordewell state and the planner skill catalog; `run_command`, the
planner's research shell, inside the planner's envelope (ADR-0026); `fetch`
and `web_search`, behind the *web-read policy* (ADR-0027); and
`submit_plan` and `edit_plan`, the only writes, which
go through the same validation and commit path as the plan and `taskOps`
envelopes and commit as they answer (*Tool commit*). A token can hide planner tools a runner already has natively:
Claude Code's hides `fetch` and `web_search`, Codex's hides `web_search`
while its own search is on. Revoked when the planner process is disposed.
*Avoid:* "session token", "admin token", and describing the planner as
write-capable — it writes nothing but the plan, and only through validation.

**Planner allowlist** — the planner's standing approvals (ADR-0026): command
rules (`gh issue list`, `gcloud * * list`), MCP tool rules (`mcp:find-*`) and
scope patterns (`https://docs.example.com/*`, `web_search:<provider>`,
`mcp-server:<name>@<hash>`), with
`!` exclusions that always win. What it covers runs
without asking anyone, in every *approval mode*; file writes are refused
whatever it says. `curl` and `wget` command rules cover origins, and never
permit those programs in Full or allowlist mode. Data, credentials and redirects
require fresh approval on every invocation. The built-in list holds read-only
families only.
*Avoid:* "whitelist", "pre-approved scopes" for the rules (a rule names an
operation by its words, a scope is what one approval remembers).

**Effect allowlist** (`effectAllowlist.ts`; ADR-0035) — the user's standing
approval for named effects, beside the *Planner allowlist*, which names reads.
VS Code `ordewell.effectAllowlist`, elsewhere `ORDEWELL_EFFECT_ALLOW`; user
settings only, refused from a workspace's environment files, read on every
request, with no built-in entries. A rule is matched against a whole command,
every word in order and flags included, and spells out its operation before any
`*`. A `*` never stands for a flag, a refspec's `+` or `:`, or a word across a
`:` outside a URL. It covers a script task's `commands` body only, and only when
every command is covered; a `script` body, and a program named by its path,
never are. The planner allowlist's `!` exclusions hold, and win. A covered
script task runs without asking, recorded by its rule.
*Avoid:* "whitelist"; "approved commands" — it approves a script task, and a
covered one is still a task in the plan with a log and a verdict; confusing it
with the *Planner allowlist*, which never covers an effect.

**Approval mode** — what happens to a planner request the *planner allowlist*
does not cover: `ask` the user, refuse it (`allowlist`), or run it (`allow`).
The default, `auto`, follows the autonomy level: Guarded asks, Full refuses
and the planner carries the change as a *script task* when it can state the
exact commands, or the plan as an *ops task*. Web reads are the one
exception: `auto` allows them at both levels (ADR-0027).
*Avoid:* conflating it with a task's mode or the autonomy level itself.

**Web-read policy** — the one decision every planner fetch and search goes
through, on every runner, whichever path carries the bytes (ADR-0027,
`webReadPolicy.ts`). A fetch is scoped by origin, a search by the provider
that receives the query (`web_search:anthropic`, `openai`, `opencode`, or
Ordewell's *search backend*: `duckduckgo`, `openrouter`, `google`, `brave`,
`searxng`). It runs the secret check, the *planner allowlist*'s
exclusions, the *web-read budget* and the *approval mode*, and resolves a
fetch's host only after all of them. Besides the planner's reads, it decides
a *read-only task*'s `fetch` and `web_search`, which never ask anyone; change
and ops tasks never pass through it.
*Avoid:* "SSRF check" for the whole decision (the guard is its last step).

**Search backend** — where Ordewell's own `web_search` sends a query, chosen
by the user alone (`ORDEWELL_WEB_SEARCH`, ADR-0027): DuckDuckGo by default,
`native` for the API planner's provider's own search (OpenAI, OpenRouter,
Gemini) on its key, or a keyed backend (`brave`, `searxng`) set with
`/key-set`. A workspace cannot set it, no runner inherits its key, and every
query to it passes the *web-read policy* first.
*Avoid:* "search provider" for a harness planner's own search (that is the
runner's, not a backend Ordewell chose), "search engine" (a backend may be an
LLM call).

**Repository runner configuration** — the files in a repository that its
runner loads at launch and that can run code or redirect its traffic: Claude
Code's `.mcp.json`, `.claude/settings.json`, `.claude/settings.local.json`,
`.claude/hooks/`, `.claude/plugins/`, `.claude-plugin/`, and the `plugin.json`
and `marketplace.json` manifests under `.claude/`; OpenCode's `opencode.json`
and its plugin and tool directories; Codex's `.codex/`; Pi's
`.pi/settings.json`, `.pi/mcp.json` and `.pi/extensions/`
(`repositoryRunnerConfigPaths`). A *planner* loads none of it (ADR-0028); a
change or ops task loads it as its runner does, so a start whose runner
directory differs from where the run started in one of these paths is held
for the user's consent: in Guarded, and in Full for a task outside its
runner's Full mode. In Full a start in that mode goes ahead and the user is
told, once per path in the run. With the supervisor at Act nothing is held at
the root: a change a task brief of the run names joins the run's baseline, and
any other is put back where a task is shown to have written it and the start
fails. A landing that changes such a path says so
at either level. A read-only task withholds it and is never held.
*Avoid:* "project settings" (it names one file, not hooks, plugins and servers
together), "trusted config" (no runner's trust dialog decides it).

**Project MCP server** — an MCP server the repository declares for its
runner (`.mcp.json`, the project's `opencode.json`, `.codex/config.toml`).
A planner's runner never reads these itself (ADR-0028); Ordewell does, and
starts one for a planner only once approved, by a person or a
`mcp-server:<name>@<hash>` allowlist entry naming its exact definition. A
person's approval is remembered per repository and definition, outside the
repository. Tasks load them as their runner does.
*Avoid:* "user MCP server" (the user's own servers load for every planner
unasked), "trusted server" (no runner's trust setting decides it).

**Web-read budget** — how many web reads one planner turn may make in a
session, the planner's and its research subagents' together
(`plannerWebReadBudget`, `ORDEWELL_WEB_READ_BUDGET`); 0 turns web reads off.
Each *read-only task* attempt has the same number on a count of its own,
which no planner turn resets and no other attempt shares; a retry or a
continue starts a fresh one.
*Avoid:* "per-planner budget" (it is per session and turn, shared with
subagents), "query budget" (that is the *Task query* read budget).

**Planner read limit** — how much the planner may read itself in one turn:
read-class calls (workspace reads, `run_command`, a harness's own reads and
shell) and the bytes their results held, 10 calls or 60 KB unless set
(`plannerReadLimit`, `ORDEWELL_PLANNER_READ_LIMIT`); on unless turned off.
Past it, the planner's next read is refused with a pointer to a research
agent or a research task. What research agents and tasks read is never
charged to it (ADR-0068).
*Avoid:* "read budget" (that is the *Task query* read budget), "context
limit" (it counts calls and bytes, not tokens).

**Completion call** — a `task_complete` call carrying `status`, `summary`
and optional `findings`, `artifacts`, `report` and `reason`, made with a task's
*task token*: the only runner completion evidence. It is handed
to `VerdictEngine`, which alone produces the verdict after checking the current
generation. Evidence held behind an undelivered message of the person's is
superseded when that message is read; one of Ordewell's own holds none. Only `done` passes; `blocked` and `failed` carry their
reason, and the verdict keeps which (`Verdict.reported`): only `failed` starts
a *Loop*'s round. The `summary` is the short opening of the task's *Handoff*.
*Avoid:* "self-report" or "the model says it's done" (it is the runner's
explicit signal bound to the attempt, not a judgement anyone weighs), and
"tool verdict" (the tool produces no verdict).

**Report** — the optional long form of a task's *Handoff*, at most 20,000
characters, stored in its attempt's *Task log*. It is pulled with `read`
(`include_report: true`) or the planner's `task_output`, never pushed into a
dependent's prompt or a wake-up. A completion call superseded by a later turn
or a message read mid-turn leaves no report. Older saved tasks keep their
freeform completion summary in `outputSummary.report`; readers use it only
when no handoff exists. The **output summary** (`outputSummary`) keeps the
verdict reason and the last turn's `logTail`, or a legacy report. A read-only
task's handoff is its result; it must be authored in the completion call, never written to a file instead.
*Avoid:* "log tail" for the report (the tail is a cut of the screen),
"task output" (that is the live `output` read), "summary" (the handoff's
short opening).

**Handoff** (ADR-0047) — what a task tells its readers
when an attempt ends: a `summary` of at most 1,500 characters (a call is
refused only past a tenth more, as for a finding's title and detail), optional
*Findings* and *Artifacts*, and an optional long `report` of at most 20,000.
An AI task authors it in its *Completion call*; Ordewell derives one for a
script task (the exit status and the end of its output) and a user task (that
the user marked it complete, and their note). The full handoff is one `handoff`
event at the end of the attempt's *Task log*; the plan keeps a bounded digest
(the summary, the first 25 findings, the artifacts, `findingCount`). A
dependent's *Prior task outputs* carry at most 4,000 characters of it per
direct dependency: the summary, then findings whole in the producer's order,
stopping before one that would not fit, then `+N more findings; read task #x`.
A task reads the rest with `read` — what its first message did not carry of it,
or the full handoff, and the report when asked, of itself, its transitive dependencies, and its loop's check or body —
never a transcript. A handoff is not a *Report* (the report is its long form,
stored and never pushed), and not a *Verdict*: the verdict is what
`VerdictEngine` derives from the completion call's status, and a finding's
severity is advice to a reader that reaches it nowhere. A task saved without
one is rendered from `outputSummary.report`. A landed task's handoff also
carries its `change`: the files and the lines added and removed its landing
brought, which Ordewell counts from git and the author never states, shown as
`1 file, +1 -1` wherever the task shows as done. It also names the merge commits
that landed the task, where its diff is read once its run has closed.
*Avoid:* a bare "handoff" where the *Isolation handoff* (the end of an isolated
run, for the user to merge) could be meant; "result" or "output" for it;
"summary" for the whole (the summary is its first field).

**Finding** (ADR-0047) — one atomic item of a *Handoff*: a `severity`
(`blocker`, `major`, `minor` or `info`), a one-line title, a `detail` of at most
2,000 characters and optional *Evidence reference*s. Ordewell assigns its id
`F1` … `Fn` in the order the author gave, so it is cited as `#12/F3`, and a
*Pinned reference* says which attempt's; it is never cut when rendered, only left out and counted. Severity is advice, not
evidence.
*Avoid:* "issue" (that is a GitHub issue), "check" (a verdict's *Check* or a
*Loop check*), "error".

**Landed blocker** (ADR-0073) — a `blocker` *Finding* that cites a task whose
work had landed: by a task reference with no finding id, landed when it was
reported, or by the first file it names that a landing changed, the last
landing of that file before the reporting attempt started, and none once
another task's landing after that start changed it. A finding that also cites,
by task reference, a task yet to land, neither skipped nor failed nor waiting
for the reporter, is a *wait notice*, never a landed blocker.
Counted per cited task across the plan's handoffs, never stored, and raised to
the supervisor as `landed_blocker` when that count reaches 1, 2, 4, 8…; the
supervisor writes the one fix. *Avoid:* "regression" (nothing says it worked
before), "bug report", "blocker" for a wait on work still to come.

**Artifact** (ADR-0047) — a typed reference in a *Handoff* to something the
task produced, of the same four kinds as an *Evidence reference*, or a `patch`
that only Ordewell adds, for a *Patch handoff* (ADR-0050). It is in the
digest and on the surfaces, not in the budgeted text a dependent is given.
*Avoid:* "output", and "artifact" for a file the task wrote that the handoff
does not name.

**Patch handoff** (`save_patch`, `PatchCapture`; ADR-0050) — a *Read-only
task*'s prototype, kept past its worktree. On the task's `save_patch` call
Ordewell captures every change in the worktree as a git patch, inside the
task's own seal, and keeps it only if it replays to the same tree at its base
commit. It is kept as `<attempt>.patch` beside the attempt's *Task log* and
named in the attempt's *Handoff* as a `patch` *Artifact*: the base, files,
lines added and removed, size, a SHA-256 that `apply_patch` and `task_diff`
check the file against, and flags (`excluded` links and submodules,
files `dropped` over the size cap, files git `normalized`). What Ordewell
linked into the worktree never goes in; a case-only rename or an unreadable
file refuses the save. A later save replaces it. It lands nothing and is no
*Verdict*; the planner's `task_diff` reads it, since the worktree is gone. A
change task brings it into its own worktree with `apply_patch`, a three-way
merge of a patch from a task it may read: it answers that the patch applied
cleanly and staged, or names each conflicted path (a binary one as binary) and
leaves the markers for the task to resolve, or that git applied none of it,
or that git stopped part way, naming the files it had changed and staging none.
*Avoid:* "candidate" (a change task held unlanded until one is chosen, which
was deferred), "diff" for the kept file (`task_diff` reads a diff, live or
saved), "export".

**Evidence reference** (ADR-0047) — how a *Finding* points at what supports it:
a `file` (a repository path, optional line), a `commit` (a sha, the repo
optional), a `task` (a task reference, optional finding id) or a `url` (`http`
or `https` only). A `task` reference may name any task of the plan, and a
finding id only one of a task the producer may read; either is refused at the
call otherwise, and so is any other URL scheme; a
`file` or `commit` is a claim about a tree, resolved lazily when read and shown
unresolved, not refused, when it cannot be.
*Avoid:* "proof" or "citation" — a reader weighs a reference, and it settles
nothing about a verdict.

**Pinned reference** (ADR-0057 R1) — a `task` *Evidence reference* as Ordewell
stores it: `{ node, task, attempt, finding }`, immutable ids, with the attempt
the finding belongs to, because F numbers restart per attempt. An author writes
`#4/F3`, or the task and finding apart, and `#4@1/F3` for an older attempt;
`checkHandoff` pins it as the call is accepted, and it renders as `#4@2/F3`,
which `read` and `task_output` take back. `node` is the plan's path in the tree,
`root` for a flat plan's; across plans it renders with that path, `3/2:#4@2/F3`,
and keeps `label`, the name its own plan gave the task, for a reader with no such
plan. One saved before pinning, or a task nothing says the attempt of, reads the
latest.
*Avoid:* "F3 of task 12" for one that must still mean it after a retry.

**Subtree report** (`SubtreeReport`, ADR-0057 R2) — what a *Delegated task*'s
*Handoff* carries past any task's, all from Ordewell: counts of its subtree, its
findings by severity, what is `open` for the parent to decide and what its
subplanner `promote`d, each by its *Pinned reference* and in its author's words,
the blockers and majors below that are `stillOpen`, by title, and the paths its
branch changed outside its scope. Every other finding is counted and read by its
reference. It is pushed within the same
ceiling at every level, so a parent's context depends on its fan-out and not on
its subtree. *Avoid:* "summary of the subtree": no model writes it.

**Scope** (`TaskScope`, `scope` on a *Delegated task*; ADR-0057 R6) — what a
delegated task declares it works on: `paths`, and the interfaces it `provides`
and `consumes`, by names its planner chooses. The planner writes it on the plan
above, so a child cannot change its own. It is advisory: an overlap is named in
the answer to the plan, a landing outside it is reported, and it gates nothing.
It grants nothing either: it is no part of a *Mandate*, and a protected path it
covers stays protected. Only a delegated task has one. *Avoid:* "permissions" or
"allowed paths": those are a mandate's; "lock" or "claim on a path".

**Addressed line** (`ScopeLines`; ADR-0057 R6) — the one line, `from: 'ordewell'`,
a running task gets when a landing touches its *Scope*: at most one per task per
ten minutes, what follows coalesced into the next. It reaches a subplanner with
its next turn and opens none, since a landing does not wake a planner. It is
Ordewell's own text, with each path and name a quoted value. *Avoid:* "message"
(nobody sent it, and siblings have no messages), "notification".

**Overlap line** (`SessionOverlap`; ADR-0057 R7) — the one line a root planner's
next turn carries where the run of another session, open in a live host now, landed
changes to files its own run landed changes to: that session's title, at most three
files and how many more. It is information: it opens no turn, holds nothing back and
reaches no other planner. Told once per overlap, again only for files that join, and
at most three times in a run, all counted for the context the planner has: one that
lost it to a restart or a compaction is told again. No surface draws it, and no
transcript keeps it.
*Avoid:* "conflict" for the overlap (git may merge both), "warning", "message".

**Board** (`NodeBoard`, `models/Board.ts`; ADR-0057 R8) — what a *Delegated task*'s
plan keeps for its tasks and the plans below it to pull: typed entries in through
`post`, read through `read` with `board`. A node reads its own board and its
ancestors', never a sibling's or a child's; an entry wakes nobody and tells nobody,
but for a subplanner's own `contract` or `scope_change`, which the plan above hears of
in one line on its next turn.
It is a fold of the tree's log. A root gains one with its first delegated task, and
a flat plan has none. Everything on it is an author's words, data and never
instructions. *Avoid:* "chat", "shared memory", "blackboard"; "message" for an entry.

**Board map** (`boardMapLines`; ADR-0057 R8) — one line per entry, made by code from
the entry's typed fields. No model writes or summarises it. It carries two flags,
worked out as it is read: `stale`, a file the entry rests on has moved past both
what its author had and what the branch held then; `contested`, one `key` with
different values among the boards the reader reads. *Avoid:* "summary"; a flag is
never an author's word, and never a judgement of what an entry means.

**Contract** (a `contract` entry on a *Board*; ADR-0057 R6, R8) — an interface a
task states, under a `key`. One keyed by a name its delegated task `provides`
rises to the parent's board as that task lands, keeping its author, which is how a
sibling reads it. *Avoid:* "API" for the entry; "broadcast": only what the plan
above declared rises.

**Pin** (a `pin` entry; ADR-0057 R10) — a planner's decision every descendant must
hold to, and the one thing pushed down a tree: each new descendant is told it whole
as it starts, nearest ancestor first, and a running planner with its next turn, once
to a context, waking none (R12). A board's standing pins hold 2,000 characters; one
past that is refused, as is one without its reason (`why`), and one may replace another
(`replaces`) or be ended by a `lift`. Those below hold to it until then, and may
question it at a *Checkpoint*. Only a planner posts
one, and it never holds a check. Ordewell keeps the user's own constraints of the
*Decision record* as pins too, marked `said`, which no planner can write or replace.
It is told as data, with whose decision it is. *Avoid:* "instruction", "rule": a pin says what was decided; "pinned reference"
is another thing, a *Handoff*'s citation.

**Commit message** (`commit` on the *Completion call*; ADR-0047, ADR-0013) — the
optional `{subject, body?}` a change task states for the commit that lands its
work: a one-line subject of 1 to 100 characters and a body of at most 500, for a
human reviewer reading git history. It counts only with `done`. Ordewell writes
the commits that land the task from it (the sweep-up commit, the merge, a
conflict repair's merge, a rescue commit as `WIP: <subject>`), and a task that
states none falls back to its title's first line. It is not the *Handoff*
summary, which is for the next task and says what to know, not what changed; a
`Planned-with` line in the body is removed, since Ordewell writes the trailers.
*Avoid:* "commit summary" or "commit description" (the *Handoff* `summary` is a
different field), "PR title".

**Planned-with trailer** (`plannedWithTrailer`; ADR-0030, ADR-0013) — the git
trailer `Planned-with: Ordewell` that ends each commit message Ordewell itself
writes, on by default and off by the user's setting, which is saved in
`settings.json` and set with the headless `ordewell trailer on|off` or by editing
the file; it is in no settings panel. It is read as each message
is written, so a change reaches the next landing in any session. A commit a
*Runner* made itself is never given one.
*Avoid:* "signature", "watermark", "Co-authored-by" (that is a different
trailer and names a person or model).

**Install ID** (`installId`; ADR-0048) — the random UUID that stands for one
machine's Ordewell installs, kept in `version-check.json` in `globalDataDir()`
and shared by the CLI, the VS Code extension and the desktop app. It is created only after the
*Version check* notice has been shown, is sent with the running version and
nothing else, is replaced every 30 days (`installIdAt` dates it), and does not
exist when an off switch is set.
*Avoid:* "user ID", "machine ID", "telemetry ID" (it derives from nothing on
the machine and identifies no person).

**Version check** (`startVersionCheck`; ADR-0048) — the one request Ordewell
makes on its own: once a day, `GET https://ordewell.ai/api/v1/ping` with the
version and the *Install ID*, answered by the latest version. The file keeps
it for every copy on the machine, until an answer names a newer one, and each
copy, re-reading it every hour, shows it when it is newer than itself: a line
with how to update, and in the TUI, VS Code and the desktop app also an
indicator that stays while that version is known. The
first start on a machine shows a notice, naming the version and install ID it
sends and the IP address the request reveals, and sends nothing.
`ORDEWELL_NO_VERSION_CHECK`, `DO_NOT_TRACK`, VS Code's telemetry setting or
the desktop's "Check for new versions" turn it off entirely; otherwise it is
on. Only installs send it: a copy run from a source checkout, a development
run of the desktop app or the extension, and CI send nothing and show no
notice. It runs in the process the user started (the CLI, the extension host,
the desktop's main process), never in the daemon, and never holds up a start.
*Avoid:* "telemetry" or "analytics" (nothing about use is sent), "auto-update"
(it only tells; it installs nothing), "phone home".

**First-run feedback notice** (`claimFirstRunFeedback`, `FIRST_RUN_FEEDBACK`;
ADR-0075) — the one notice that asks how Ordewell went, shown once per machine
when the first run has ended with nothing waiting for the person and either
changes of it were merged into their branch or every task passed
(`feedbackDue`, which the Session says on `run_concluded` and on an
`isolation_merge` after the end), on the surface the person is at: a line in the
TUI's conversation with `/feedback` and `/star`, a banner in the desktop app, an
information message in VS Code. `first-run-feedback.json` in `globalDataDir()`
is its record, created before it shows, so no surface on the machine shows it
again. It sends nothing, never shows during a run, in a headless command, without
a TTY or under `CI`, and `ORDEWELL_NO_FEEDBACK_NOTICE` turns it off.
*Avoid:* "survey", "rating prompt", "nag" (it asks once and records no answer).

**Spawn toolkit** — the shared process policy behind the runner adapters:
`planDirectLaunch` (`utils/launch.ts`), runner environment cleanup
(`services/harness/runnerEnv.ts`), and process-group launch and disposal
(`utils/processTree.ts`). `StructuredRunner` drives the connectors through
these seams; `PoolAwareRunner` (web) wraps it behind the full `IRunner`
interface, including per-session `stop`. `utils/shell.ts` retains the shared
ANSI stripping helper (`stripAnsi`). Tests hit the pure functions and injected
process seams.
*Avoid:* re-declaring launch, environment or process helpers inside an adapter.

**Runner interface** (`IRunner`, `interfaces/IRunner.ts`) — spawns one
`IRunnerSession` per task attempt and owns stopping sessions and counting
active ones. Every session supplies its turn state, structured events, message
queue, interrupt, approvals, native session id and task tools alongside plain
output and exit notifications. `AbstractRunner` and `AbstractRunnerSession`
share lifecycle plumbing; `FakeRunnerSession` is the test seam. Structured
methods are mandatory, with no optional capability or transport discriminator.
*Avoid:* "terminal runner", "terminal session" for these interfaces.

**Task runner config** (`taskRunnerConfig`, `TaskRunnerConfig`) — what a task
runner loads of the user's own setup: `user`, the default, is everything the
runner would load for them but the claude.ai connectors (below), and below the root `minimal` is unless the settings
file names one, for a **Subplanner**'s own process too, which then holds Ordewell's
server and the native tools a planner reads with; `minimal` is what a task needs, Ordewell's server
and what the repository ships or keeps for itself (its instructions, settings,
MCP servers, skills and commands, and the user's local scope for it), and leaves
out the user's own connectors, servers, skills, commands, settings and
instructions. A read-only task loads nothing of the repository's whatever this
says, so there `minimal` leaves Ordewell's server alone. Saved in
`settings.json` and read as each attempt spawns, so a change reaches the next
one in any session; it is in no settings panel. The claude.ai connectors of the
user's account are a setting of their own, `tasksUseClaudeAiConnectors` (*Let
tasks use my claude.ai connectors*), off by default and in the panels: off, no
Claude Code task or subplanner loads them whatever `taskRunnerConfig` says; on,
a `user` one does. The user's own planner always does (ADR-0028). Only Claude
Code's task runner
narrows its setup (`--setting-sources`, `ENABLE_CLAUDEAI_MCP_SERVERS`, and for a
read-only task `--strict-mcp-config` and `--disable-slash-commands`); the others
ignore it. A
task runner's compaction start is the *Task compaction start*, which a planner's
never is.
*Avoid:* "lean mode", "safe mode" (that is a Claude Code flag of another kind).

**Task attempt** (`TaskAttempt`, inside `Attempts`) — one run of one
task, from the moment the scheduler claims it to the moment it ends. It holds
everything that has to die with the run: the attempt number, the phase
(`starting` while the async spawn is in flight, `running` once the runner is
up, `integrating` while *Landing* settles its verdict), the live
`IRunnerSession`, and the runner, working directory and start
time — plus its *attempt kind* and,
in an isolated run, whether that directory is its worktree and the landing in
flight. `Attempts` owns every live one — the one `Map<taskId, TaskAttempt>`,
the runner sessions, the `VerdictEngine` wiring and the attempt's output — and
the scheduler (`TaskOrchestrator`) owns which task starts and what follows.
Every way a run ends goes through the one `Attempts.end`, named by its
*Attempt ending*, which also clears the verifier state an interrupted run
leaves behind; what the attempt then leaves is the `AttemptEnder`'s. An attempt that ends on
its own is reported to the scheduler as one `AttemptEnded`: passed, files
changed, failed, repaired, usage-limited, spawn failed or unsettled. The
scheduler applies each in its one `settle`, as it applies a *Landing* outcome,
so `Attempts` never marks a task done, failed or held. A spawn that throws,
whatever threw, is one `SpawnFailure`: the task is left failed, held with a
reason, or — a repair — waiting on its conflict. Ending an attempt is also
what invalidates a spawn still in flight: the
late session is compared by identity against the task's *current* attempt, so
it is killed rather than resurrecting a stopped task or displacing a newer run,
and it takes back only its own claim — a task marked complete meanwhile stays
complete. A verdict obeys the same identity rule: the attempt stays live while
its summary is read, and the verdict lands only if that attempt is still the
task's current one, so a cancel, retry, mark complete, stop or plan load in that
window is never overwritten by a stale verdict. A verdict whose settling throws
fails its attempt and says why; nothing it raises goes unhandled. Every start —
the scheduler's, a run or force start, a retry's, a continue, a resume, a
repair — takes its claim at one point (`TaskOrchestrator.claim`), by task id
and the *Start admission* it was asked under. It reads the task there, so a
start that awaited first runs the task as the plan holds it then, and checks
in the same synchronous step that the task is in the user's approval record,
that no Stop came since the start was admitted, that Mark complete is not
landing it and that its *Execution lease* can be reserved, a slot being free;
`Attempts.start` then marks the attempt claimed before anything is awaited. The attempt keeps that admission, and the
repair its conflict is owed claims under it. The scheduler also judges each
task by the *Start rule* again right before claiming it, because a start it
awaited, a user control or a concurrent tick may have changed it, so it never
starts held, finished or newly blocked work, nor more than
`maxParallelSessions` at once, a script that works outside the checkout not
counted.
The working directory is decided in one place (`attemptKind.attemptWorkspace`): the
workspace root for an attempt that acts from the checkout, else what the
`IsolationRunController` gives it — the workspace root when the run does not
isolate, or in an isolated run the worktree `WorktreeIsolation.prepare` made for
the attempt. A passed verdict keeps the attempt live through its merge,
so the task completes — and frees its dependents — only once its work is on the
integration branch. Holds, retry counts and spawn counts are
deliberately *not* on the record — they describe the task across attempts and
must survive one ending; the spawn counts, which number the next attempt, are
kept by `Attempts`, the rest by the scheduler. What a live attempt says of
itself is one value, `Attempts.liveAttempt`, which the rest of the session reads
through `TaskOrchestrator.attemptReads`: its `facts` go into the task's status as
they are, so a new live flag is set there and relayed nowhere. Runner session ids
are unique per spawn for the same reason: a retry reuses its task id, and a
registry keyed by task let the old attempt's exit unregister the new one.
*Avoid:* "session" for this concept — the session is the runner's process, one
field of the attempt. Do not add another per-task map to the orchestrator or
`Attempts` for state that ends with the run; put it on the attempt. `Attempts`
marks only what a live attempt is doing (in progress, at a checkpoint, waiting
for input); how one ended goes to `settle`, never applied where it ended.

**Blocked task** (`blockingFailures`, `TaskOrchestrator.getBlockedBy`,
`TaskRowView.blockedBy`) — a task not started yet whose dependency failed or is
itself blocked (ADR-0034). The scheduler never starts it, its own dependents are
blocked with it, and every surface shows it "blocked by #N", naming the failed
tasks it waits on. A subtask is part of its parent's work, so it is held to
the dependencies of every ancestor as well as its own (`heldDependencies`), and
is blocked when its parent is; the plan does not copy those edges onto it, and
a *Skip* of the parent passes over the parent alone, releasing none of its
subtasks. Independent work keeps starting: a failure stops only what
depends on it. Nothing is stored — there is no `blocked` task status; the rule reads statuses and
dependencies, and a plan file saved with one loads it as pending — so a retry of the failed task that passes, a *Skip* of it or a Mark complete unblocks its
dependents, its dependents' subtasks among them, which then start. A run with nothing running and only failed and blocked tasks left ends,
counting completed, failed and blocked; a retry of a task in it continues that
run (`TaskOrchestrator.awaitsResume`), and a planner edit made meanwhile is
reconciled into it rather than reloaded over it, leaving the failed task failed:
an edit is not a retry. A load or an edit outside a run leaves a failure and its
block too; a task saved in progress loads failed, as interrupted, since nothing
is running it (`failInterruptedTasks`, ADR-0053), unless its attempt's log holds
the verdict it reached, which settles it (ADR-0081). A task at work — force-started, or waiting on the user —
is never blocked. A usage-limit pause with a reset holds the whole run until it;
one without a time keeps only its own runner's tasks from starting, and a
merge gate keeps the run waiting; neither is a block. A *Loop*'s check
*between rounds* is stored failed but blocks nothing while its loop goes on.
*Avoid:* "halted run" — a failure no longer halts the run; "waiting" for it — a
task waiting on its dependencies starts on its own once they complete, a blocked
one only after a retry or a skip.

**Start rule** (`startWaits`, `StartWait`, `services/readiness.ts`) — whether a
task can start now and, if not, every reason it waits, in a fixed order whose
first is *the* reason (ADR-0034): it has started; Mark complete is landing it;
a task added to resolve its conflict has that conflict (`resolver`, ADR-0015);
it has no prompt; it is outside the user's approval record; it is on hold, with
that reason shown on every surface; it is blocked; it is in a *Loop*'s body
whose check has not failed this round
(`loop-check`, "runs if #X fails"); its dependencies, or an ancestor's, are not met, or, queued
by a force start, are still under way; a Merge all is under way and it is an ops task; its runner
waits on a usage limit's reset; a planner turn holds new starts; it is at its
*Merge gate*; it is a user task. One pure function over the plan, the holds
and the open isolated run, which the scheduler, the explicit starts, the
automatic merge at a gate, the command seam's refusals, the task row's merge
gate and the planner's view of the plan (`waits:` on each task's line) read. A
force start reads it as forced: past a hold, a failure, a usage limit and the
gate the user confirmed. The claim is separate: it checks only what can change
at the last moment. A loop's check *between rounds* waits `repeating` in place
of "it has started": its loop starts it again, or, with nothing left to run it,
a start of it does. A subtask waits for every ancestor's dependencies as for
its own, so an ops subtask waits at the merge gate its ops parent waits at; an
ancestor's dependency that itself waits on that ancestor's subtree is not
inherited, since the subtask would wait on itself.
*Avoid:* "readiness gate" for one of its reasons, and "gate" for any reason but
the *Merge gate*.

**Escalation** (`escalations`, `Escalation`, `Session.answerEscalation`,
`services/escalations.ts`; ADR-0053) — one thing that will not move without a
person, derived and never stored: a *Runner approval*, a *Checkpoint*, a task
*waiting for input*, a landing conflict, an ops task that changed tracked
files, a usage-limit pause or a failed turn with no retry scheduled, a failed task, a *Loop*
out of rounds, or, in an open run, a task that nothing but a person holds back
(its *Merge gate*, a hold, its approval, nothing to run, a user task), or a
reverted task in any run; and of the run itself, landed work with nothing left
to move it, a *Blocked run*, and, below Act, a planner reply to a *Wake-up turn*
that nothing will follow, which the user answers by writing to the planner or
by acting on the run (a merge, run, retry or skip). The reply to the end-of-run
wake-up alone is the wrap-up and asks nothing, so it is none; nor is any reply
once the run ended with every task completed or skipped, no blocker or open item
handed over, and no research as the last work done.
A question in a child plan is one, on the root's list, only once its subplanner
read it and left it, or half its ten minutes at Act are over; it then names the plan it is in (`Escalation.plan`).
It carries an id that names the wait and not just its attempt, which can wait
many times, so a later wait is another escalation; the task it belongs to, which
links to the
evidence; a reason in plain words; for a script the user has not approved, what it runs (`script`); and the options that wait's own card or
command offers, each with the question its card asks first where it has one.
It has no deadline and no default answer; at Act a runner approval and a
checkpoint have a ten-minute deadline of their own, which only refuses, and which a
checkpoint is not on while the planner that must answer it has asked the plan above
(ADR-0056 M8). What resolves itself is left out, and
a task whose cause is listed: a blocked task's failure is listed once, not its
dependents, and a task held behind a *Mode refusal* is listed in the refused
task's entry, not its own. Answered only by the user, through `answerEscalation` on the
*Command seam*, which derives the list afresh, refuses a stale id, and
dispatches to the existing command for that wait, so it adds no authority. Every
status update carries the list whole, and it is in the *Run view*. A surface's
list of them is the *inbox*. A reload keeps what is saved: a failed task, an
interrupted one, a checkpoint with no runner left, but no hold, runner approval
or parked start, which stay in memory.
*Avoid:* "notification" (how one might reach a person, not what it is);
"alert", "ticket"; "pending decision" (a decision the maintainers have not
made); "blocked" for one — that is a dependency term, and a blocked task is not
listed; a stored or raised escalation — nothing raises one, it holds or it does
not.

**Mode refusal** (`modeRefused` on a turn's error, `Verdict.modeRefusal`,
`services/modeRefusal.ts`; ADR-0018 B2) — a runner that started in another mode
than the task's, as Claude Code does in `default` when `auto` is not offered to
the model or account. The task fails with nothing run, in the user's words. Its
verdict names the runner, the mode asked for and, when the runner started in
another mode its manifest lists, that mode as the *offer*. The offer is the
escalation option `switch-mode`: the user's own edit of the task's mode, then a
retry. Every task not started on the same runner, mode and model is held before
it starts and switched along with it, and the run is told once.
*Avoid:* "fallback" — nothing falls back by itself; "downgrade".

**Notify command** (`IConfig.notifyCommand`, `ORDEWELL_NOTIFY_COMMAND`,
`ordewell.notifyCommand`, `EscalationNotifier`, `services/escalationNotifier.ts`;
ADR-0053) — the user's optional command, an argument vector, run once for each
new *Escalation* id, and once for a paused supervisor and for a task's first
retry of a failed turn, which no escalation lists. It runs in core, with no surface attached and no shell, and
the escalation reaches it only in sanitized `ORDEWELL_ESCALATION_*` environment
variables. Nothing Ordewell reads for a workspace sets it: its environment files
and settings cannot. The environment Ordewell started in is read as the user's,
as for the *Effect allowlist*, so an `.envrc` direnv exported into that shell can
set it; that adds no authority, since `direnv allow` already runs that file's
code as the user. What already waits when a plan is adopted counts as told. It never
affects a run: a failure is logged once and ignored.
*Avoid:* "hook", which names a runner's own hooks; "webhook", a thing the command
may do, not what it is.

**Skipped task** (`status: 'skipped'`, `TaskOrchestrator.skipTask`, the
`skip_task` command) — a task ended by *Skip*: a terminal state with no
Verdict, in which nothing the task produced lands. Its worktree and branch are
kept, as a failed task's are, so it can still be looked at, retried or marked
complete. Its dependents are released — a skipped dependency is met for the
blocked rule and the scheduler — and each is told in its prompt that the
dependency was skipped, with the reason (`skipReason`), and that its work is
not in their tree. Every surface shows it apart from done and failed (the task
row view's `skipped` status kind), and run summaries count it on its own. A
new run leaves it skipped, as it leaves a completed task done; a retry or Mark
complete takes it out of the state. The user may skip any task that is not
running or completed, a reason optional; the surfaces offer it on a task that
failed, is blocked or is waiting for input, and on a top-level task that has
not started, unless it is in a loop, an ops or script task at its merge gate,
or a parent with subtasks left to run, and ask once first when tasks wait on
it (`skipQuestion`). The supervisor skips only at Act, with a
reason, and only a task that failed, is blocked or is waiting for input — and
it never runs a skipped task again (ADR-0029).
Who skipped it is stored as `skipOrigin` (`user`, `supervisor`, `loop` or
`resolver`), set where the skip is made and never read off the reason's words;
only a loop's own skips, which a new set of rounds undoes, carry `loop`. A plan
saved before the field gets `loop` on load for a skip whose `skipReason` is one
of the loop's four texts (ADR-0045 L7).
*Avoid:* "completed" or "done" for it — nothing of it landed; "cancelled" —
a cancel returns a task to pending.

**Loop** (`Task.loop`, `models/Loop.ts`, its rounds run by `LoopRounds`;
ADR-0045) — a *Loop check* that
repeats with its fix until it passes, declared on it as `loop: { body, maxRounds }`.
Ordewell runs it with no planner turn: the check runs; while it fails with
rounds left, its *body* runs with its report and then the check runs again.
It ends when the check passes (the body that did not run is skipped as not
needed), when it runs out of rounds (the check fails, its dependents are
blocked, the supervisor hears once), or when a body task fails or is skipped,
which stops it until that task is retried and passes. Its rounds run however
the check was started: a check started by hand is carried on by its run, the
loop's tasks alone, until the loop ends or a Stop. After a Stop, or a reload
with no run, nothing of it starts by itself. The plan does not grow: each round
is a new attempt of the same tasks.
*Avoid:* "cycle" or "back-edge" — the graph stays acyclic, and the loop is a
declaration on one task; "retry" for a round — a retry of the check starts its
rounds over, and the guards count no round; "iteration".

**Loop check** — the task that declares the *Loop*, "the check" within it: an
AI task reporting through `task_complete`, or a script task, whose verdict
decides whether the loop goes on. A round starts only on `failed` evidence
(`Verdict.reported`): a `blocked` report, an exit without one or a script that
could not start starts none, and the check fails as any task does. An AI
check is told so by Ordewell on every round: `failed` when it confirms a
problem, `done` only when it confirms none.
*Avoid:* a bare "check" where a verdict's *Check* could be meant — this one is
a task; "test" or "review" for the role — those are what a loop check may do;
"declared check" or "acceptance check" — a check is a task in the plan, not a
field on the task it checks.

**Body** (of a loop) — the top-level tasks `loop.body` names, which fix what the
check found. A body task depends on its check, and otherwise only on what the
check depends on or on other body tasks; nothing outside the loop depends on
it. It runs only for its check: before the check fails it waits `loop-check`,
and once the loop is over, a body task that has not run ends skipped. Removing
one takes it out of its loop; a check with a loop cannot be removed.
*Avoid:* "fix task" as a kind of task — any AI or script task can be in a body.

**Round** (`Task.loopRound`) — one run of a loop's check, and the body's run
before it: round 1 is the check's first run, and `maxRounds` (3 unless set, at
most 10) is the most it runs in one set of rounds. The round is saved on the
check, so a reload resumes mid-round. A check that failed with rounds left is
**between rounds** (`betweenRounds`): stored failed, but no failure for the
blocked rule, the run's end, wake-ups or the loop guards while its loop goes
on; it runs again once its body has passed and landed. With nothing left to run
it, after a Stop or a reload, it is the failure it is stored as, listed and drawn
so, and a start of it is that next round, with the count kept.
*Avoid:* "attempt" for a round — a round is the loop's count, and the check's
attempts are counted apart; "repeating" as a status — it is derived, never
stored.

**Attempt usage** (`AttemptUsage`, `Task.attemptUsage`) — the persisted ledger
of one task attempt: its number, runner, the runner session it ran in
(`sessionId`, as its runner reported it — what a later *Continue* of that
session resumes), its start and end timestamps, wall time, and reported usage
totals. Reports are grouped by source and the model that
actually ran; an unreported model stays unknown. Subagent shares are included
in totals once. The attempt number continues across reloads. A new attempt
starts a fresh ledger without dropping earlier attempts. Context fill follows
the latest main-runner model, clears on a switch until the new model reports,
and resets on a compaction or a cleared conversation (see *Context fill*). `planUsage` sums all task attempts,
including subtasks, separately from the planner's own ledger. Status updates
carry both the task ledgers and the plan roll-up; surfaces draw the texts core words
(`usageText`, `tasksTotalText`). Surfaces show the sum of a task's attempts (*Task usage*), not one ledger. The
plan-level *Tasks total* stays at the top; on the phone it is with the chat's usage. Absent measures mean unknown, never zero.
`sessionBilling` keeps the runner-reported subscription or API-key login and its
plan when named, even when the runner reports no cost.
An attempt that ends stops its runner, which winds its turn down (ADR-0018,
L1): what the runner reports meanwhile, Claude Code's cost and window among it,
still goes into that attempt's ledger, and its wall time stays at its end.
A plan loaded under that wind-down is a new scope: what the old runner still
reports is dropped, never written to a task of the new plan that reuses an id.
A runner that reports its session's running cost has that count saved with the
attempt (`runnerSessionCost`) as its session ended, so a *Continue* of the
session, which waits for that wind-down, counts its first turn from there;
with no count kept, that turn only sets the baseline. A result reporting less
than was counted — zeroed by a crash, or a resumed session that lost turns its
process never saved — never lowers the count, and a `/clear` in the task's chat
restarts it from zero.
*Avoid:* attributing a session cost to its last model without a reported
breakdown; *Avoid:* mixing planner usage into task totals; *Avoid:* "the task's
usage" for one attempt's ledger — see *Task usage*.

**Task usage** (`TaskUsageSummary`, `taskUsageSummary`, `TaskRowView.usage`) —
what a task spent in all: the sum of every *attempt usage* across every attempt
and every model, so a stop, a model change, a move or a continue never makes
earlier spend vanish. Its context meter is the exception, read from the latest
attempt, because only the current model's window says how full the next prompt
is. It is the line the TUI task view's footer, `ordewell status` and VS Code's
task-log panel show for one task — the latest attempt's meter, then the cost over
every attempt (`ctx 61k (6%) · $1.75`) — and it carries no token count and no
wall time. A part nobody knows is left out, the cost included. The plan's
*Tasks total* is the cost over every attempt, subtasks included, each payer's
part on its own (*Usage totals*), then one note where some of it is unknown,
then that the planner's own use is not in it
(`Tasks total: $3.12 charged · ≈$7.89 covered by subscription · some costs
unknown · without planner`; `cost unknown` where none is known). A cost is
called unknown only once its attempt has ended, or another has followed it,
having used tokens. It has no meter. A TUI plan row
and a VS Code task card draw none. A task view or task-log panel with no attempt
ledger — a log saved before ledgers existed — draws the loaded log's own last
report in its place.
*Avoid:* "attempt usage" for it; *Avoid:* a note per attempt or runner that its
cost is unknown, where the total says it once; *Avoid:* drawing a token count.

**Attempt kind** (`AttemptKind`, `attemptKind.ts`) — what one attempt of a task
is: `change`, `ops`, `repair` (a *conflict repair*, ADR-0015), `continuation`
(a *Continue*, ADR-0018, which carries whether its task is ops) or `carryOver`
(a *Carry-over*, which carries the runner it left). Everything that
differs between attempts is read from it, never from loose flags: where the
attempt runs (`attemptWorkspace`), the prompt (`attemptPrompt`), whether the run
decides to isolate when it starts (`decidesIsolation` — not for work in the checkout),
whether the workspace's tracked files are compared across it (`checksTree` —
ops work in the checkout, which can be caught writing but not stopped), and
whether it keeps *Merge all* out (`mergeExcludes`, the one rule both the
attempt's start and the merge's start read). A repair outranks the ops mark, as
its work already sits in a kept worktree. A task's own `ops` mark has one
reading, `opsFlag` (only a literal `true`, only on an AI task), and a merge or
split derives its result's mark with `inheritedOps`.
*Avoid:* "mode" (permission mode, ADR-0001), "type" (`ai | user` on a task),
"phase" (an attempt's `starting | running | integrating` progress).

**Attempt ending** (`AttemptEnding`, `AttemptEnder`, `attemptEnd.ts`) — how one
*Task attempt* ended, in one vocabulary for every ender: `passed`, `failed`,
`unsettled`, `usage-limit`, `turn-failed`, `parked` and `spawn-failed` when the
attempt ended itself; `cancelled` (the task's Stop), `released` (it left the
plan), `skipped`, `retried`, `carried-over` (a Retry or Continue whose work the
next attempt restores), `completed` (Mark complete), `stopped` (the run's
Stop), `loaded` (a plan load) and `abandoned` (a spawn its ender left) when
something else ended it. `attemptLeaves` maps an ending and the *Attempt kind*
to the end state: the task's status, its start hold, whether a retry's note
goes (ADR-0029), whether the runner stops now, whether the attempt's usage
keeps it `stopped` (ADR-0018 W1), and what becomes of its *worktree*
(ADR-0013, ADR-0015). `AttemptEnder.end` is the one operation every caller
uses: it ends the live attempt's run, or takes one that ended its own, and
applies that state, the status at once and the worktree's let-go after.
*Avoid:* "end reason" for the vocabulary (there is one, not a reason and an
ending); "abort" (that is a spawn's signal).

**Isolated execution** — running each *change task* in its own *worktree*
instead of the shared workspace root, then integrating the results
deterministically (ADR-0013, ADR-0014 and ADR-0020). Available when the workspace forms a *repo
group* — a git repository, or a folder of them — with a clean tracked tree in
each repository and `worktreeIsolation` on; otherwise every task runs in the
workspace root exactly as before, and `WorktreeIsolation.isActive` says which of
`disabled`, `git-missing`, `not-git`, `no-commits` or `dirty`
applied (the last two may name the repositories behind them). `not-git` is
left for a folder with no repository in it. A group's task integrates by an
atomic *landing*. An *ops task* runs at the workspace root instead, and a run
decides whether it isolates when its first change task starts, so a run of only
ops tasks never asks. The
Runner is only ever handed a `cwd` (ADR-0025) — git never enters
`IRunner`, `RunnerRegistry` or a runner adapter.
*Avoid:* "sandbox" (an OS-level sandbox is a separate concern, ADR-0011),
"clone" (a worktree shares the repository's object store).

**WorktreeIsolation** — the deep module owning every git and filesystem
operation isolated execution needs: worktree creation, the artifact bootstrap,
committing a task's work, the serialized integration merge, conflict detection,
release, orphan pruning, and the end-of-run handoff (diff, merge, discard).
`GitWorktreeIsolation` is the implementation; the orchestrator's tests use
`FakeWorktreeIsolation` from `@ordewell/core/testing`, and git behavior is
tested only against real temporary repositories. Under ADR-0014 it owns them for
every repository of the repo group.

**Worktree** — a linked git checkout on its own branch, created for one task at
`.ordewell/worktrees/<run-id>/<order>-<slug>` on branch
`ordewell/<run-id>/<order>-<slug>`. It is where that task's Runner executes.
Created when the task starts, removed when it integrates cleanly. A failed or
conflicted task's worktree is kept so its work can be inspected; a retry
discards it and starts a fresh one from the current integration tip. A
continue or a *Carry-over* restores its previous work on top of that tip, with
the preserved branches named to the agent if a conflict prevents restoration. Ignored
artifacts (`node_modules`, `.env*`, `.claude`, …) are linked in from the main
worktree so it is runnable at once — never `.ordewell/`, which stays at the main
root. `node_modules` (the root's and each workspace package's) is a real
directory whose entries are linked one by one, and whose own links are
recreated, so a workspace package resolves to the worktree's code rather than
the main checkout's; tools' caches there are left out, so a worktree keeps its
own (ADR-0013). Under ADR-0014 a task has one worktree per repo of the group, gathered in
its *task workspace*; each is bootstrapped from its own repo, with the
`worktreeLinks` matches linked beside the defaults, and `worktreeSetupCommand`
runs once per repo with `ORDEWELL_REPO` and `ORDEWELL_MAIN_REPO` set; a repo
where it fails gets the default links instead, with a warning.
*Avoid:* "workspace" for a worktree — the workspace is the user's checkout.

**Workspace** — the folder the user opened, or the TUI started in, which a
session plans in and its tasks run in. Any folder that exists is one, git or not,
with no manifest or `.ordewell/` needed (ADR-0071); its repo group decides only
how tasks are isolated, and with none every task runs in the workspace itself
(ADR-0013).
*Avoid:* "project" or "project directory" for it — no project marker is asked of
a workspace.

**Repo group** — the git repositories isolated together for one workspace
(ADR-0014). A folder that is not itself a repository forms one from the
repositories directly inside it, or, when `workspaceRepos` is set, from exactly
the repositories it lists, at any depth; a workspace
that is one repository is a group of one, with the repo at path `.`, so there is
one code path. A repository that contains repositories nested inside it that
are not submodules is still a group of one: the nested repositories cannot be
isolated with it, so they are shared live and named, never silently dropped
(ADR-0019). Repo names and roles are arbitrary and nothing may depend on them;
a group is a set of paths.
*Avoid:* "monorepo" (one repository holding many projects — a group is many
repositories), "multi-root workspace" (a VS Code notion, a later slice), "project"
or "package" for a repo.

**Isolation preview** (`IIsolationPreview.preview`, `createIsolationPreview`) — a
read-only, current look at a workspace's repo group for a surface that shows it
before any run: each repo's path, branch (or detached short commit, or no
commits yet) and whether its tracked files are dirty, with a status — `ready`,
`dirty`, `disabled`, `git-missing`, `no-commits`, `no-repo` or `failed` — that
agrees with `isActive` for the same workspace, and whether the folder is empty or
holds code, which picks the example goals. A first screen says it only while it
is `dirty`, in one line (`uncommittedNotice`); a plan's own card shows it always; `failed` means git could not be
read and says nothing about whether a repository exists. It uses the same
discovery as `startRun`, starts no run and writes nothing; `describeIsolationPreview`
holds the words every surface's plan shares. Only `isActive` at run start is
authoritative: the base branch a run forks from is read again then.
*Avoid:* "scan" for it — that is the discovery it shares with execution.

**Shared path** — a loose file or folder in the workspace root that is in no repo
of the group, or a repo that cannot be isolated (no commits, or git refuses a
worktree), linked live into every task workspace (ADR-0014). For a repository
that is the workspace, the repositories nested inside it that are not submodules
are shared paths too, linked live at their real relative paths (ADR-0019); one
that the workspace's own repository ignores is shared like any other, so a nested
repository never vanishes from a task without a word. Edits to a shared path are
live and not reviewable, so the planner prompt lists them and does not run
parallel tasks that edit one. `.ordewell/` is never one. Symlinks on POSIX;
junctions for directories and hard links for files on Windows, with a copy and a
notice where a hard link is impossible. A directory that holds a deeper repo of
the group is recreated in the task workspace rather than linked, and its other
entries are shared one by one. A link that leads nowhere (an editor's lock file)
is not shared: there is nothing to share, and linking it would fail every task.
Every link points at the same path in the real workspace, never where a user's
own link leads, so a task workspace reaches nothing the workspace does not and
the planner's envelope (ADR-0008) is unchanged. Recorded in the run as `shared`,
with the repos among them in `sharedRepos`.
*Avoid:* "ignored file" — a shared path need not be ignored; "linked artifact"
for the per-repo bootstrap links (`node_modules`, `.env*`), which are recorded
and kept out of the task's commit.

**Task workspace** — `.ordewell/worktrees/<run-id>/<order>-<slug>/`, the
directory a task's Runner starts in under ADR-0014: one worktree per isolated
repo at the same relative path as in the real workspace, plus the shared paths
linked in, so the agent sees the real layout. Every worktree in it is on the same
branch name, `ordewell/<run-id>/<order>-<slug>`. For a group of one it is the
worktree.
*Avoid:* "workspace" bare — that is the user's real folder; "sandbox".

**Code root** — where a Session's planner, runners and git work: `Session.workspace`
and an isolation run's `workspaceRoot`. A root session's is the user's workspace; a
child session's is its delegated task's worktree, which goes with that task
(ADR-0055 D11).

**State root** — where a Session's own files live: `.ordewell/` under the root
Session's workspace, at every depth. On a flat run it is the code root. A child's
session file, task logs and patches are at
`.ordewell/sessions/<root>/children/<child>/`, and its worktrees at
`.ordewell/worktrees/<child-run>/`, so nothing of it sits in a worktree (ADR-0055
D11).

**Integration branch** — `ordewell/<run-id>/integration`, the one branch a run's
work lands on (in each repo of the group, under ADR-0014, where landing a task is
atomic across the repos it changed). Each task that passes its Verdict is merged into it with
`git merge --no-ff`, one at a time, the first in the plan's list first among the tasks
waiting, so the history is reproducible and each task is attributable to a merge
commit. A merge conflict is aborted and reported; before it reaches the user it
gets a bounded, evidenced *conflict repair* (ADR-0015), and only an unrepaired
or exhausted conflict is left for a person to resolve by hand, or as
`resolveConflictAsTask`. In a group, a conflict undoes the task's whole
*landing*. It is never merged into the checked-out branch until the
user asks. It outlives its run's worktrees (clean-up keeps it) and is deleted
only when given up (discard), or once it is merged into the checked-out branch:
right after a *Merge all* that merged everything, or at a later run's start,
which sweeps each repo for other runs' `ordewell/<run-id>/…` branches that HEAD
contains (`git merge-base --is-ancestor`). That sweep takes a run as one unit
across the group: it deletes no branch of a run alive in any repo, by a
worktree of it in any repo, its folder under `.ordewell/worktrees/` holding
more than snapshots, an integration branch of it some repo's HEAD lacks, or a
session that is open and has not let it go, which the branch's own reflog names
and that session's lease answers for (ADR-0049),
and a repo git cannot list stops it deleting anything (ADR-0013, ADR-0014).
A run's own discard decides per repo: in a group, one repo's may go while
another's stays. One that holds work the user has not merged is never deleted
unasked. One gone anyway is made again at the run's start where the run
landed nothing in that repo, or at its newest landing there that HEAD holds;
where it held work HEAD lacks, Merge all and a task's start refuse, naming it.
*Avoid:* "result branch", "staging branch".

**Take-in** — a running change task's merge of its run's integration branch into its
own branch, to use work a sibling landed after its worktree was cut (ADR-0013). The
runner makes it, told when and with the message Ordewell writes,
`Merge: <subject> (take in landed work)`; Ordewell never merges into a running
worktree. It lands with the task, and the task's own work is read from its
*fork point*, the newest integration commit its branch holds of those the run
recorded, so what it took in is never its diff. What it took in counts as
what it depends on when a revert asks. *Avoid:* "sync", "rebase onto main": it is a merge, and never a rebase.

**Landing** — integrating one task under ADR-0014: its branch merged into the
integration branch of every repo it changed, or of none. Only repos where the
task branch has commits ahead of the integration tip are merged; a task that
changed nothing merges nothing and lands. Before the first merge each changed
repo's tip is recorded on the run as `landing` and the run is saved, so a
conflict or failure in any repo — or a crash, finished by `pruneOrphans` —
resets the merges already made back to those tips. The reset only ever touches
an Ordewell-owned integration branch, and only where what sits on the tip is
that one merge; a tip that has moved otherwise is left alone and the landing
stays recorded, which blocks further landings and *Merge all* (`partial-landing`)
rather than building on part of a task. `merged` always means the whole task
landed, and a dependent starts only then. `conflictRepo` names the repo that
stopped it. A landing that does not go through never fails the task, so it
blocks nothing: a conflict gets a *conflict repair* or waits on the user, and
one git refuses (`failed`), a *landing failure*, leaves the task `awaiting_user`
(`landing-failed`) with its verdict, worktree and branch kept (ADR-0013). A
landing failure is told as what git said and its fix, never as a conflict: a
commit git cannot author for want of `user.name`/`user.email` is the common
one, and an isolated run checks for it (`git var GIT_AUTHOR_IDENT`) before it
claims its first task, refusing the start rather than inventing an identity.
Once the cause is fixed, landing the kept work (`retry_task` from `session`)
lands it without running the task again. Git is one of four causes a landing
waits for: `landingStop` (`models/LandingStop.ts`) alone reads which from the
verdict, and each reader gives it its own words.
The `Landing` module (`services/Landing.ts`) owns it, and conflict repair,
between the scheduler and the *isolation run controller*: given a passed
attempt it lands through the controller and answers `landed`,
`nothing-to-land`, `repair-needed` or `awaiting_user` (`conflict`,
`landing-failed`, `repair-failed`) with the words the user is told. It never
marks a task, starts an attempt or emits — TaskOrchestrator applies the answer.
It also builds the task `resolveConflictAsTask` adds (`conflictResolverTask`).
*Avoid:* "merge" for the whole of it — a landing is one merge per changed repo;
"rollback" for anything done to a user's branch — Ordewell never resets one;
"revert" for what a landing that stopped does to its own merges: that is a
rollback, and it leaves no trace, where a *revert* adds to the branch.

**Landing ledger** (`LandingLedger`, ADR-0054) — what an isolated run keeps of
who landed what across every attempt, once a retry has dropped a record or a
task has left the plan: each task's merges by repo (`landings`), the tips of
work another task's merge carried (`carried`), what each landed task was called
(`landedTasks`) and stood on (`landedOn`), and whether the run kept every
landing from its start (`keepsEveryLanding`) or has had a revert (`reverted`).
One pure module reads and writes it: git hands it what a merge made, and it
answers what a revert takes and whether one may go ahead. A run with no
`carried` record started on an older build, and every revert of it is refused.
*Avoid:* "landing" for the ledger — a *Landing* is one task's merges as they
happen; "history" — the ledger is not git's log, and a revert takes entries
out of it.

**Conflict repair** — a bounded, automatic response to a conflicted landing
(ADR-0015): a new attempt of the same task, in its kept worktree, on its own
runner, model and mode (ADR-0001 — a repair is not a new task, so nothing
about it is rewritten). Its prompt is to `git merge` the current integration
tip into the task's branch, resolve the named files so both sides' intent
survives, build, test, commit, and report the task done (the `task_complete`
tool bound to the attempt's token). It counts as having
repaired the conflict only once all of: the done signal arrives;
the task branch now contains the tip the repair started from
(`git merge-base --is-ancestor`); `git diff --check` finds no leftover
conflict markers; and the landing that follows goes through clean — a repair
that fails that last check is a fresh conflict, not a claim taken at its word.
Capped per task by `conflictRepairAttempts` (default 2, persisted on the run
so a restart cannot re-spend it; 0 turns repair off). While one runs the task
is `in_progress` and its record `repairing`; each repair is counted when it
starts, and the files every repair was started for gather in `repairedFiles`. A repair that fails
evidence or exhausts its cap goes back to an unrepaired conflict — `awaiting_user`,
worktree and refs kept, every existing way out still open — and never fails
the task on its own. Every repair is logged as a notice, and a landed one is
named, with its files, in the *Isolation handoff*. A repair that will start by
itself waits for a slot, a planner's turn or a usage limit, and says so on the
task row and the task log (`TaskIsolation.repairWaits`, derived and never saved);
it is not a conflict to act on, and the *Escalation* list leaves it out. A Stop
or a load withdraws it, and its conflict waits on the user, with no repair spent.
A conflict has one worker: a repair or a resolver, never both and never two
resolvers (`Landing.liveResolvers`; see *Isolation handoff*).
A conflict between the run and the user's branch has a repair of its own kind of
task: see *Branch repair*.
*Avoid:* "auto-merge" (there is still a real merge conflict to resolve, not a
fast-forward); "resolver" (that names `resolveConflictAsTask`, the explicit
`x` action a person asks for — a repair runs before anyone is asked); "auto-resolve" (implies the model's word stands in for the Verdict, which it never does).

**Branch repair** (`BranchRepairs`, `IsolationRun.branchRepairs`; ADR-0015) — the
*conflict repair* of a conflict *Merge all* met between the run and what is new on the
user's branch. The user's tip is held as the branch of a task added to the plan,
"Resolve conflicts with main", whose landing conflicted, so everything above
applies to it. It runs on the run's side, never in the user's checkout or on
their branch, with the runner, model and mode of the task that last landed a
change to the files in conflict. Its landing is a *base take-in*: the
integration branch then contains the user's branch, Merge all is clean, and the
user makes it. One at a time in a run; one that failed is not repeated until
one of the two sides has moved; `conflictRepairAttempts` counts them until a Merge
all goes through, and after that the user resolves it with git. It cannot be
reverted. `ORDEWELL_NO_TAKE_IN=1` stops it. *Avoid:* "resolver", which a person
asks for; "auto-merge": nothing reaches the user's branch by it.

**Merge all** — the handoff's one merge, `merge_all` at the command seam
(`TaskOrchestrator.mergeRun`). It merges each repo's integration branch
into the user's checkout. If the run recorded a *base branch* for a repo
with work to merge, that repo must still be on it. A different branch
blocks the group (`wrong-branch`), and a repo mid-rebase is named as such.
Every repo with work is first checked for a merge in progress and for
anything of the user's the merge would write over: edits, deletions, and
untracked or ignored files at a path it adds. A multi-repo run on git 2.38
or newer is checked for conflicts against HEAD too. If any repo fails,
nothing merges.
A merge that found nothing the branch lacked is `merged` with `nothing`, and is
told as "Nothing was merged", never as a merge.
Merge all proceeds one repo at a time and stops at the first refusal or
failure. A merge that Ordewell started and that failed is aborted, and that
repository is left as it was. Even a single repo can be `blocked` if git
refuses to overwrite a local edit. Any repos already merged stay merged. The
result names them in `landed`, even when the outcome is `blocked` (ADR-0014).
Sessions merging into the same checkout take turns, across processes
(`takeCheckouts`): one that waited ten seconds answers `merge-in-progress`. A
merge the user or another session began is never aborted (ADR-0013).
`merged` on a settled run clears it up like a discard, except
that each integration branch goes only where HEAD contains it, and the plan
forgets it; any other answer deletes nothing. During a run, Merge all is available
whenever landed work is not in the user's branch yet, including to open a
*merge gate*: it merges what has landed so far and the run goes on, its
branches kept for the tasks still to land (ADR-0020). It holds while an *ops
task* runs (`mergeExcludes`, read by both sides): only the user's own Merge all
goes beside one, after a confirmation naming it (`merge_beside_ops`,
`besideOps`), and it takes turns with landings.
`RunMergeView` carries those unmerged landings to surfaces, which show their task
count. Its `waitingAtGate` says whether a task waits on that work; `paused`
means the running plan waits at a gate with no attempts active. The view is
absent once everything landed is merged. VS Code offers the action quietly
without a gate and keeps its mid-run card for a gate wait.
*Avoid:* per-repo merge — there is none, by design (ADR-0014).

**Next goal** (`nextGoal`; `RunView.nextGoal`) — the one *finding* a merged run
left open, offered in the empty planner composer in the tip's place and put
there on a click (→ in the TUI) for the person to edit and send; nothing starts
by itself. It is the worst `blocker`, `major` or `minor` finding that no agent's
work began after, so nothing can have taken it up, and there is none otherwise;
one whose title says it was fixed is not open.
The Session derives it from the plan and its transcript, with no model call and
nothing saved: it is there only while the run is over and merged, no task or
planner turn is under way and nothing waits on the person, and it is gone for
good once they send another message. A session opened after its merge was taken
back out of the branch offers none.
Beside it, and alone after a merge that left nothing open, `whatNext` says the
merge is the last thing that happened: the empty composer then reads "What next?".
*Avoid:* "suggestion", "recommendation" (nobody judged it), "tip" (#137, which
names a command, and only after a run was merged in the folder).

**Change task** — a task whose result is a change to repository files: it runs
in a worktree and lands on the integration branch. Every AI task is one unless
it is marked `ops` (ADR-0020) or is a *read-only task* (ADR-0046).
*Avoid:* "code task" — docs and config edits are changes too.

**Ops task** — an AI task marked `ops: true` (ADR-0020): it changes no repository files, acting instead on systems outside the repo (a
cloud CLI, a deployment, a pipeline) or on the git refs and history of the
user's branch (push, tag, reword). It runs at the workspace root, never in a
worktree, in the session's mode, and in parallel as its dependencies allow;
never while a Merge all runs (the flag is read through `opsFlag`). If it leaves a new tracked change in any repo of
the group, it waits on the user (`awaitingReason: 'files-changed'`) rather than
completing. At Act the changes are first sorted: what is not shown to be the
task's is left, what its brief names is kept, and its other changes are reverted
after a patch is saved under `.ordewell/reverted/`; only a revert leaves it
waiting, for a change task (git only). A retry is told what the attempt before it did, since its effects
are never rolled back. The planner sets the mark and splits a mixed request into
a change task and an ops task; the user can flip it until the task starts. A
subtask runs with its top-level task. A *Script task* is an ops task too, by
its type, with no `ops` mark.
*Avoid:* "operation" as the term (used loosely everywhere), "external effects
task", "checkout task" — it runs at the workspace root, which in a group is not
one checkout.

**Read-only script** (`readOnly` on a **Script task**, ADR-0055 D8) — a script task
that runs sealed in a throwaway worktree cut from the integration tip, past no merge
gate, and lands nothing: no ops task. A **Delegated task**'s check, and what a
**Child plan**'s script task is unless it holds `effect`, or the root is Full with
autorun (ADR-0056 M9).

**Script task** (`type: 'script'`, `models/ScriptTask.ts`; ADR-0035) — an ops
task whose body is a literal script that Ordewell runs itself, with no runner,
model or mode. The body is `commands`, argument vectors run in order with no
shell and stopping at the first that fails, or `script`, one script for the
research shell's interpreter, or for the shell its first `#!` line names, outside the planner's sandbox; a time limit
(ten minutes unless the task sets one) ends it as failed. It is top-level only,
runs at the workspace root with the workspace's environment, and is an ops task
in everything else: the merge gate, the Merge-all exclusion and the tracked-file
check. One marked `outsideCheckout` (a script that only sleeps, waits or polls
something elsewhere; ADR-0020) runs from a scratch folder instead, with none of
those three, and holds no slot of the Parallel limit. Its verdict is its exit status, handed to `VerdictEngine` as the
attempt's evidence in place of a `task_complete` call: every step exiting 0
passes. The planner adds one with `edit_plan` or `submit_plan`, or adds it and
starts it at once with `run_script`; the user consents to the body as written,
on the approval card or through the *Effect allowlist*, or by having *Autorun*
on in Full, which asks nobody, and a changed body needs consent again. Surfaces draw it as an ops task with its body in place of a
prompt, read-only. The planner writes one for an effect it can state as exact
commands (a push, one setting on a cloud resource); an effect that needs
judgment is an ops task.
*Avoid:* "command", "action", "effect" or "operation" as the term (ADR-0035
rejected them for ops tasks too); "ops task" for it where the difference
matters — an ops task has a runner and a model, a script task has neither;
"shell task" — `commands` run with no shell.

**Revert** (ADR-0054) — the user taking one task's landed work back off the
run's integration branches before *Merge all*: `revert_task` at the command
seam, and only the user's, after `Session.revertPreview` (`GET
…/revert-preview`) has said what it would take. It adds one revert commit per
landing (each merge in `IsolationRun.landings` undone as `git revert -m 1` would,
by plumbing and off any worktree, since a continue or a retry lands a task again)
and rewrites nothing, in every repo the task changed or none. Landed dependents, direct or
not, go with it, newest landing first, once the user confirms the list, whatever
a later attempt left of their records. It takes
its turn on the landing queue, and no new start is claimed meanwhile. It is
refused for a task that landed nothing, while a dependent is live, for a task
in a loop that has not ended, while the integration branch is checked out
outside Ordewell's own worktree or that worktree stands on anything else, and
wherever it cannot be sure what it covers: work a conflict's resolver carried
(`IsolationRun.carried`), whichever of the two tasks is asked, merges no
record can name, or any task of a run that started on a version that kept no
`carried` record. Work anything of the user's holds is refused with
the exact `git revert` to run, which Ordewell never runs: any local branch that
is not Ordewell's stops it, a branch cut only to review included, which the
refusal says to delete first, and a detached HEAD that does not stand on a tip of
Ordewell's. A conflict or a failure
puts every recorded tip back and names the task, repo and files. Each reverted
task is `pending`, on a chosen hold, with `reverted` saved on it; its run record
goes, so it stops counting as landed and no longer holds a *merge gate*, unless a
later attempt that never landed holds a worktree, whose record stays `kept`; its
attempts' logs stay, and a retry starts from the current integration tip. Merge
all then brings both the landing and its revert to the user's branch. The terminal
offers it as `/revert <id>`, and VS Code as a button on the task's card where its
isolation mark says `revertible`; each lists the preview and asks before it sends.
*Avoid:* "undo" or "unmerge", which do not say the history stays; "rollback",
which is a *landing*'s taking its own merges off again; "reset", which is what a
revert never does; "discard" for one task, which is the whole run's.

**Merge gate** — where an ops task or a user task that depends on change tasks
waits until their work is merged into the user's branch (ADR-0020): until that
branch contains the integration tip each of them landed at, or that repo's
integration branch is gone so no merge could bring it in. A review checkout of
the integration branch, detached or a branch cut from it, is no merge, nor is a
merge into any branch but the one the run started on (ADR-0054).
The user's Merge all opens it, as does a merge made by hand into that branch, and a merge taken back
out closes it; Force start passes it
after a confirmation naming what is not merged, and the task keeps that choice
(`forcedPastGate`). A force start queued behind its dependencies passes only
the gate the user confirmed when forcing it; work that lands after stops it at
the gate until Merge all or another force start. A run with nothing else to do
is *paused* at its gates.
There is no gate without isolation.
*Avoid:* "checkpoint" — that is a task asking the user to approve its work.

**Auto-merge at gates** — the **Run setting** *Merge automatically* (key `mergeAtGatesAutomatically`),
off by default, set in `/settings` (or `ordewell automerge` headless) and independent of the Supervisor level
(ADR-0029, ADR-0030). When a task waits on nothing but its merge gate — the
*Start rule* gives no other reason — Ordewell runs Merge all
itself through the same queue and preflight. A conflict or a dirty overlap
stops it with the user's tree untouched, said once. At every Supervisor level a
merge only the checkout stopped (wrong branch, merge in progress, uncommitted
or untracked overlap) is looked at again until it can go ahead, and one that
stopped for the user (a conflict, a partial landing, a git error) is tried
again once their checked-out HEAD moves where it stopped; none runs while
landed runner configuration no brief names is held outside Full. The orchestrator's `onAutoMerge` observer event carries the gated task
and merge result for a supervisor's wake-up. A gate's merge also waits while an
ops task runs: Ordewell says which task, wakes the supervisor and lists the gate
as an **Escalation** until it ends (ADR-0020). A stopped automatic merge holds
gate and end-of-run merges only until what stopped it clears, or the user's
Merge all; it never turns automatic merging off for the run. The run's copy
is in `runSettings`, which the scheduler reads as it decides each merge (it
holds no copy of its own); a change applies to it at once in the session it is
made in. The timeline records "auto-merged for task N", attributed to "Ordewell setting". It also merges at the end of a run (ADR-0029): the
end-of-run handoff is sent only if that merge stops. With it and an Act
supervisor's `merge_all` both off, Ordewell never merges for the user
(ADR-0013).
*Avoid:* "auto-land" — landing is a task's work onto the integration branch,
not the user's; *Avoid:* "auto-resolve" — a conflict is never resolved by it.

**Base ref** — the commit the user's checked-out branch pointed at when a run
minted its record, resolved once at that moment. The integration branch forks from it, and
it never moves. What the user commits to that branch later comes in by a *base
take-in*, and the review diff is then taken against the base ref with all of
that on it, so it shows the run's own work alone. Switching to another branch, or
a rename, a reset or a rebase of this one, does not retarget the run.

**Base take-in** (`IsolationRun.baseTakeIns`; ADR-0013) — Ordewell's merge of the
new commits on the user's branch into a running run's integration branch, so its
next tasks build on them. Made only before a fresh worktree is cut and before
*Merge all*, only in a repo where it merges cleanly and brings no runner
configuration (ADR-0028), and saved on the run before the branch moves. Where it
does not merge cleanly the run goes on without it, and a Merge all that meets
the conflict has it repaired (*branch repair*), whose landing counts as one. It is
never the run's work: a session's diff, a task's, protected paths, a revert and
"has work" all leave it out. One the user took off their branch since stops
Merge all where merging would bring it back (`dropped-commits`). A child plan's run makes none. People see one line,
"Took in 3 new commits from main"; the planner is told as much with its next
turn. `ORDEWELL_NO_TAKE_IN=1` stops it. *Avoid:* "sync", "rebase", "pull": it
is a merge, and nothing is fetched; *Avoid:* a bare "take-in", which is a running
task's own merge of the integration branch.

**Base branch** (`IsolationRepo.baseBranch`, `startedDetached`; ADR-0042) — the
branch a repo had checked out when the run minted its record, as opposed to the
*base ref*, the commit it pointed at. The base ref anchors the fork and the
review diff; the base branch is where *Merge all* lands, and the surfaces name
it ("`main` @ `a1b2c3d`"). A run that started on a detached HEAD has none and is
recorded as `startedDetached`; a record saved before the branch was noted has
neither, and is not checked.
*Avoid:* "target branch" — the merge target is the base branch by definition.

**Isolation run** — one Execute-Plan click or one manual task run's worth of
isolation: the `IsolationRun` record holding the run id, the repo group (`repos`:
each repo's path, root, base ref and integration branch; a single repository is
one repo at `.`), the shared paths, each task's branch, task workspace,
per-repo worktree and status, and the *landing* in flight, if any. Each new
task record keeps the integration tip it started from per repo and the task
branch tip before landing removes it. `task_diff` compares against that task
start, so predecessor changes are excluded even after the worktree is gone. Once
the run closes and the record goes, a completed task's diff is read from the
merge commits that landed it, which its *Handoff* keeps. A person's host is also
given the whole file on each side from the commits a patch is between, since
landing removes the branch it would read them from. It is plain JSON so it
can persist with the plan state, and a new run mints a new record. Task ids are
only unique within one plan, so every operation that acts on a task takes the run
it belongs to.
It persists as `LegacyPlanState.isolation` (`{ run, resolvers }`), written from
the orchestrator at persist time and saved whenever it changes; adopting a saved
plan prunes the run's orphans. A plan's record is *continued* rather than
replaced while anything has landed on it, by its records or its ledger once a
held start has replaced the landed task's record — a resumed plan's dependents
need their predecessors' work, which a fresh branch from the checked-out commit
does not have — unless git finds all of it, its reverts included, in the user's
branch, nothing else is left in the run (no task live, no worktree holding work
that never landed, the held task's own included, none kept and none seating a
child), and the start that decides the next run is a person's own of a task in
a worktree: that run then mints its own from HEAD, as a Stop leaves no close to
clear the old one up, and its base holds the configuration the old run landed.
The planner's, the supervisor's and autorun's starts, a queued dependent's, and
a person's of an ops, read-only or script task continue the old run, so a start
held for configuration its base lacks is held again there. A hold for
configuration in the checkout, or linked from it, is the run's first look at
it, which the next run anyone opens after a Stop takes again (ADR-0028). A
record with nothing landed
is discarded whole when the next run mints its own. One with landed work that
cannot be continued (it ran from another workspace path) loses its worktrees, and its integration branch in each repo
whose HEAD already contains it; it keeps the others. A run closes
when its last attempt ends, however it ends — verdict, cancel, Mark complete or a
failed spawn — so the next one decides its own mode. The field belongs to one
plan: a fork must not copy it. The record names the session that minted it
(`session`), and a session that loads a copy of another's plan under its own id
adopts none of it: it prunes nothing, keeps no record and starts clean. A record
saved before runs named theirs is named after the session whose file holds it as
that file is read; one that reaches a session still naming none is adopted by
none.
A record saved in the ADR-0013 shape (the refs on the run itself, one `worktree`
per task) is converted to a group of one when plan state is loaded, so a session
saved by 0.4.23 resumes and hands off as it would have.
The record and the open run's lifecycle are owned by the *isolation run
controller*.

**Isolation run controller** (`IsolationRunController`) — the module between
TaskOrchestrator and `WorktreeIsolation` that owns an *isolation run*'s
lifecycle: deciding at a run's start whether it isolates, shares the workspace
root or is a *blocked run* (the answer is an *isolation decision*, a parked
dirty-tree start, or an interrupted activation); continuing a plan's run or minting a new one; the
working directory of each attempt that is not already in the checkout (the
*attempt kind* decides which); a task's integration and a repair's evidence
check, with the record reported changed before the first merge; releasing a
worktree once any landing in flight settles; closing the run with its
*isolation handoff*; and Merge all, clean-up and discard afterwards. It holds the run record, the open run's mode, the
parked start of a blocked run and the resolver links, and reports through a
listener (changed, blocked, handoff, notice, worktrees about to go) — it never
emits orchestrator events or schedules work itself. A blocked start is handed
back to the caller to replay. An activation a Stop interrupts opens nothing: one
interrupted while git mints its run never installs that run over a newer
activation's, and discards it. The rest of the plan reads isolation state only
through its named queries (`taskState`, `openTaskState`, `conflictOf`,
`taskRepos`, `isolating` and the like), never the run record's shape, which
stays the controller's, `isolationRecord`'s and `LandingLedger`'s; the record
itself leaves only as `planIsolation`, the state a plan saves. Session and the event relay reach its
Merge all, review, clean-up and discard directly — there is no pass-through on
the orchestrator — and its `requireRun` is the one guard for "no isolated run
to act on", throwing `PlanEditError`. Git stays in `WorktreeIsolation`.
*Avoid:* "isolation run" for the controller — that is the record it holds;
"WorktreeIsolation" for it — that is the git layer beneath it.

**Isolation decision** (`IsolationDecision`) — the open run's epoch and its
isolated-or-shared choice, which an attempt's claim retains and its execution
lease carries into the workspace spec. A decision that has gone stale or whose
run closed is refused before a workspace can open, so a planner edit between the
claim and the open cannot make an admitted start fall back to the checkout.
Checkout-only attempts carry none.

**Isolation handoff** — the end of an isolated run: for each repo, its integration
branch and base ref, and the tasks that landed, broadcast as `isolation_handoff`. What
follows is the user's: `reviewRunDiff`, Merge all (`merge_all`; a normal `git merge` into the
checked-out branch, only ever on that explicit call; once everything merged, the
run is cleared up and forgotten, so no surface offers its handoff again), `cleanupRun` (worktrees and
task branches go, the integration branch stays) and `discardRun` (everything
goes, and the plan forgets the run; task statuses are left as they are). A
conflicted task's first way out is automatic: a *conflict repair* (ADR-0015)
runs on the task's own attempt before anyone is asked, up to
`conflictRepairAttempts`. Only a conflict that repair does not clear leaves by
a hand resolution plus Mark complete, a retry, or `resolveConflictAsTask` — an
added task, the conflict's *resolver*, that merges the branch by hand and through
whose landing the conflicted task lands. It is refused beside a repair or
another resolver, and starts under the start rule where no scheduler would. While
it is live the conflicted task does not start. A conflict that ends some other
way, a retry, a skip, a landing, the task leaving the plan or the run's clean-up,
leaves a resolver not started skipped, with why, so no merge runs that is no
longer needed.
*Avoid:* "result", "output branch" for the handoff — it is a branch to review,
not an outcome; and a bare "handoff" for a task's end, which is a task's
*Handoff* (ADR-0047).
Under ADR-0014 the handoff covers every repo of the group: one *Merge all*, and a
review diff with one section per repo that has changes, each headed by the repo's
path and with its paths rooted at the workspace (a repo that is the workspace
reads as before). A resolver task merges the conflicted branch in every repo
the task changed, since the conflict in one rolled back all of them.
In the terminal the same four steps are the handoff overlay (`/merge`, which
opens it on Merge, and which `isolation_handoff` opens on a screen with nothing
else open) and
`ordewell merge [review|discard|cleanup]` (`ordewell handoff` is its deprecated name). Merge and discard are asked
about first, in both — the CLI takes `--yes` as having asked. A surface that was
not listening — a reloaded session, a reconnected webview or socket — is re-told
the handoff and the per-task marks by `Session.runSnapshot()`, not rebuilt from
the saved run record: the daemon's socket greeting and session reads carry it to
the terminal, and VS Code adopts it whenever its webview reconnects or a session
is loaded (the handoff card waits while a run executes). The one exception is a
CLI command reading a saved plan — `ordewell status` and `ordewell merge` — where
the run record is the only thing it has: `isolationViewOfPlan` reads that record —
migrating the ADR-0013 shape — into the same view, and the branch, base, block and
repair lines have one wording in core, so the CLI, the TUI and VS Code cannot draw
the handoff differently. The run is closed only on the Session's `run_closed`. A conflicted task carries a **conflict mark** in the plan pane;
every other isolation state stays out of the row and appears, with the task's
branch, only in the expanded detail.

**Blocked run** — a run `isolation_blocked` turned away, below a supervisor at
Act, because tracked files are
modified (in any repo of the group, under ADR-0014, which the notice names). The daemon parks the start until it hears `continueFromLastCommit` or
`continueWithoutIsolation`, so the run's execution stream stays open through the block, showing the ops
tasks still running, and the choice's own stream replaces it. Cancelling is `stopExecution`, not a dismissal: a
parked start swallows a re-run. The TUI asks with a picker (Start from my last
commit / Run without isolation / Cancel); `ordewell run` takes
`--from-last-commit` and `--without-isolation`, and without any releases the run and says so.
*Start from my last commit* isolates the run from committed HEAD and leaves the
edits where they are, unseen by the agents; it is offered only where every
repository of the group has a commit and none nested in a lone one has edits,
since tasks work in those directly. The block
is broadcast from inside the call that starts the run, so every surface opens its
execution stream before making that call — one opened after it never hears the
block. At Act there is none: the run isolates from committed HEAD with a notice
naming the dirty repos.

**User's checkout** — a repository of the workspace in its own working tree,
on whatever branch the user has checked out: the one place a person edits files
and runs git through a host (ADR-0062 G1, G10). Task worktrees and integration
branches are a run's, read-only to a person. A run's tasks never work here
unless the run runs without isolation.
*Avoid:* "workspace" for one repository of it, "main checkout", "local branch".

**Landing branch** (ADR-0062 G7) — in one repository, the *base branch* of an
open isolation run: the branch Merge all will land on. A run that started
detached has none. A *live run* holds its landing branch: a host refuses to
switch that repository away from it, detach it or delete it
(`landing_branch_held`), and allows everything else.
*Avoid:* "target branch", "protected branch" (nothing else about it is
protected), "base ref" (that is a commit, ADR-0014).

**Live run** (ADR-0062 G7) — an isolation run with an attempt in progress, a
start pending, or a landing or Merge all under way. A run that has settled with
work not yet merged is open but not live: switching away from its landing
branch is allowed with a warning that Merge all will refuse until the branch is
back.
*Avoid:* "active run" for this (the desktop app's tray and quit confirm say
*in progress* for any run its daemon would stop, which is wider), "running
plan".

**Merge all preflight** (`GET /api/plans/:sessionId/isolation/merge-preflight`;
ADR-0062 G8) — what a surface asks before Merge all: per repository, the branch
it lands on, the user's uncommitted files that overlap the incoming work, and
whether other uncommitted files exist. With an overlap the surface offers Commit,
Stash (only the overlapping paths, named `ordewell: before Merge all of <run>`,
offered back after the merge and on each opening of the project until restored, dropped or dismissed)
or Cancel, and no Stash while an *ops task* runs in the checkout (ADR-0020). Merge all's own preflight, which aborts on a dirty overlap, stays the
backstop.
*Avoid:* "Merge all's preflight" for this (that one is inside `mergeRun` and
changes nothing), "dry run".

**User git action** (ADR-0062) — a git action or file save a host performs on the
*user's checkout* at a person's request: save, stage, unstage, commit, amend
while unpushed, discard, branch create, switch and delete, stash, pop and drop,
fetch, pull and push to the tracking remote. It runs the user's own git with
their hooks and credentials. A destructive or remote one carries a `confirm`
echoing what the person saw, refused as `confirm_stale` when the state has
moved. One that touches a live run's landing branch is a line in that session's
timeline. No plan, planner, supervisor or script reaches one.
*Avoid:* "effect" (an *Effect* is the plan's, ADR-0035), "git command" (an
execution command is the plan's seam), "Ordewell commits".

**The plan** — the typed, editable, diffable artifact the planner emits: an ordered
list of tasks with per-task model, thinking effort, runner, and mode. It is data,
not a running agent's internal state.

**Task reference (`TaskRefs`)** — how anyone names a task in *the plan*: its id,
its **label** with or without `#` (`#2`, `2`, or `#2.1` for the first subtask of
task 2), or its exact title. A label is the task's *number* under its parent,
written as the full path from the top level at any depth (`#3.2.1`): subtask
numbers start at 1 under each parent, so `#N` always means top-level task N and
a subtask is reachable only by its dotted label. Every planner read tool
(`task_query`, `task_output`, `task_diff`) names a task by that label, never by
a bare order. One module
both renders labels (`taskOrderLabel`, `taskRef`, `titledTaskRef`) and resolves
references against the plan tree (`resolveTaskRef`) — every planner op and read
tool, the per-turn plan block (which lists subtasks under their dotted labels),
execution commands, the CLI and TUI commands read the same grammar. A reference
the user types may also be a unique prefix of a task's id
(`resolveUserTaskRef`): the CLI, the TUI and the command seam's user controls
read it, never a model's reference. A batch handle is the one
reference `applyTaskOps` adds on top; it is never a number.
*Avoid:* "#N" for a subtask, resolving an order against a flattened task list;
`TaskRef` (the structural dependency-edit type) for a written reference.

**Task number (`order`, `TaskNumbers`)** — the `#3` a task is named by: given once
within its parent and never to another task, for the life of the session,
restarts and forks included (ADR-0012 T11). It says nothing of the task's
*place*, which is where it stands in the plan's list and what decides which
waiting task starts first; the planner's `reorder` changes places only. So a list
may have gaps and stand out of sequence. The plan saves in `taskNumbers` the
highest number given and what became of each number no task has now, and
`goneTaskText` says so to whoever names one.
*Avoid:* "renumber", reading `order` as a position, sorting a list by it.

**Runner set** — the ordered `runners: RunnerId[]` a plan may execute across,
carried on *the plan* and the session. Every task carries an `assignedRunner`
drawn from the set (always present, even for single-runner plans), but only an
AI task has a runner: a script or a manual task keeps a stored default that
nothing runs on, and every surface reads the runner through `assignedRunnerOf`,
which is nothing for them. That default need not be in the set, so a manual
task made an AI task admits its runner (`admitRunner`) as a retarget does. Size is the
semantics, not a sentinel: size 1 means a single-runner plan, size >1 means a
multi-runner plan. Empty is invalid and rejected before planning.

**Assignment scope** (`AssignmentScope`, `assignmentIssue`; ADR-0043) — what the
user allows a plan to be built from right now: the *enabled runners* and each
runner's model allowlist. A task whose runner is switched off, or whose model is
off its runner's allowlist, carries an **assignment flag** (`assignmentFlag`:
"codex is switched off", "Opus 4 is not in the allowlist") on every surface; it
still runs as assigned, since the scope shapes what is planned, not what is
started. Completed and skipped tasks are never flagged. When the scope differs
from what the planner was last told (`scopeChange`), its next turn carries a
`<runners_changed>` block naming the change and the tasks it flagged (not one
already flagged for the same reason, such as the user's own pick off the
allowlist); a turn that
failed or was stopped keeps the note owed. The **enabled runners** are each
session's own *session runner list*; the list in the settings file
(`enabledRunners`), shared by the terminal UI, the daemon and VS Code, is the
default a new session starts with. VS Code's retired `ordewell.enabledRunners`
is copied once into that default and cleared.
*Avoid:* "disabled task" for a flagged one — nothing about it is disabled.

**Session runner list** (`Session.enabledRunnerList`, `Session.chooseRunners`,
`sessionRunnerListOf`; ADR-0086) — the runners one session offers its planner
and holds its plan to, saved with its plan as `enabledRunners` (not
`plan.runners`, the first turn's set) and never sent to a surface, which reads
it from `runners.list` with the session's id. It stands over the default at the
*SessionCatalog*'s settings, and a child plan reads its root session's. The
daemon seeds a new session with the **default runner list** (the settings
file's `enabledRunners`), restores a saved session's own, carries it into a
fork or a rewind, and changes it only through a toggle naming that session
(`runners.setEnabled` with `sessionId`) or the list the creating request
carries (`GoalRequest.enabledRunners`). The default follows a toggle in a
session and a message the user sends in one whose list differs, never a turn
the user did not send; a toggle naming no session, or a new session's id,
changes the default alone, and one naming a saved session the daemon does not
hold is refused (`session_not_found`). With nothing saved, a session holds no
list and follows the default computed from what is installed, until the first
write of the default, by any surface, pins it to what it showed; a VS Code
window's bare welcome has started no session and follows the default. A Desktop window holds a new
session's switches over the default until its first message starts it. The model allowlist, Parallel tasks, Full/Guarded and accounts stay
machine-wide. *Avoid:* "global runners", "the runner setting" for what a
session offers.

**PlanEditor** — the module behind Session's direct plan edits: `updateTask`,
`setTaskDependencies`, `setTaskRunner`, `addTask`, `removeTask` and the
conflict-resolver task. `Session`'s methods of those names are one-line delegations; the rules (the fields a direct edit may set, the runner retarget,
the resolved assignment of an edited or hand-added task, the ops mark) live here, reaching
the plan only through the session's `mutate` ritual, so every edit saves and
announces once. A refused edit throws `PlanEditError`, which a surface reads as
"you asked for something invalid" rather than "something broke"; the same error
type is what `IsolationRunController.requireRun` throws for an isolation action
on a plan with no run.
*Avoid:* "plan manager", "task editor" (the *TaskEditValidator* below only
checks); "Session" for the owner of these rules — Session hosts them.

**Assignment resolver** (`resolveAssignment`, `resolveAssignments`,
`services/TaskAssignment.ts`) — the one rule for what a task runs on: its
runner, model, thinking effort and mode. Every writer calls it — `submit_plan`
and a text plan (`plannedTask`), `edit_plan` and `taskOps` (`applyTaskOps`), the
planner's tasks as they land (`resolveAssignments`, also what `submit_plan` and
`edit_plan` report as `coerced`), a user's direct edit and added task
(*PlanEditor*), and the runner's own `/model` (`followRunnerModel`) — and it
returns the task with each change it made to what was written, named
(`AssignmentAdjustment`), or a refusal. The planner is told the adjustments in
its tool answer; the user in a notice, for whatever of theirs was replaced.
What differs is decided by the writer (`AssignmentWriter`). The allowlist binds
only what the planner lists and writes, never the user's own pick: a model a
planner names that the allowlist excludes is refused for a planner edit and
replaced for a submitted plan; a model its runner does not offer is refused for
a planner edit; the runner's own `/model` is written as it is. A user's direct
edit is never refused for its model, one its runner does not list or typed by
hand too: the runner validates last (ADR-0043). A model the user names that its
runner lists is kept as chosen, off the allowlist too, for a user's added task. A model the
writer left alone stays, off the allowlist too (ADR-0043), and a task moved to
another runner keeps its model where its new runner lists it (for the planner's
move, also where nothing is known against it), without the allowlist moving it. A model only another runner
lists provably cannot run here, so it is treated as unassigned and refilled from
the task's runner — the allowlist's first model the runner lists, else the
allowlist's first, else the runner's first — which is also what a task moved to
another runner gets unless its new runner lists the model it had; a planner
edit naming one for the wrong runner is refused. The effort
follows the model by one rule (`clampThinkingEffort`): kept where the model
offers it, else its nearest level, else none; the TUI's and VS Code's model
pickers call the same rule. The mode is the user's pick where they made one, and
otherwise is derived, as for the planner (ADR-0001), when a task is new, moves
runner, turns from a manual task into an AI one, or the planner says read-only
or not. Which runners a writer may use is `assignableRunners`: the ones enabled
now for the planner, a submitted plan and an edit alike, any for the user. The
runners the plan once used (`plan.runners`) say where work ran, not where new
work may go: a task an edit leaves on a runner switched off since stands, but
one it adds, moves there, or makes by splitting or merging is new and is
refused there, and one it adds naming no runner lands on the first enabled one.
*Live runner* — an attempt of the task is claimed, running, quiet or waiting on
someone (`liveRunner`). It is the one test for the hold above, and for leaving
an untouched task's effort as it is.
*Avoid:* deciding any of this at a call site; "coercion" for what the planner's
edit is refused; a task's status as the test for a live runner.

**Runner retarget** (`Session.setTaskRunner`) — a task's runner is the one
assignment that cannot be edited as a single field: its model, effort and mode
are scoped to the runner, so `claude-sonnet-4-5` on Codex or `acceptEdits` on
OpenCode are not degraded choices but unspawnable ones. A runner change is part
of a direct edit (`PlanEditor.updateTask`; `setTaskRunner` is that edit with
the runner alone): the new runner's catalog is discovered first — refused before
that, since listing models spawns the runner's own CLI, if the task's runner is
live — then the whole patch is checked and resolved (*Assignment resolver*) and
lands as one save, after which the runner is admitted into `plan.runners`. A
read-only task lands on the new runner's read-only mode, found by tag, and a
move to a runner with none is refused. A model or mode named beside the runner
wins over the one the move derives. `PUT /api/plans/:s/tasks/:t` hands the whole
body over as one edit, so no surface splits it.

**Plan tree (`PlanTree`)** — the shared placement and dependency rules over a
plan's task tree, including a surface's structural projection. `walkPlan` and
`taskPlacement` return the task's siblings, ancestors, parent and dotted path;
`subtreeIds` includes the task and all its descendants. Removing a task detaches
dependencies on every id in its subtree and releases every descendant runner.
`dependentsOf` names the surviving tasks whose edges that removal detaches.
`TaskRefs` renders and resolves references using the same traversal.

**Plan graph (`PlanGraph`)** — the one module that rewrites a plan's dependency
edges and lists a first plan, where `PlanTree` says which edges may exist.
`remove`
(which `removeTaskFromPlan` and so `PlanEditor.removeTask` call) detaches every
edge into a removed subtree and prunes loop bodies; `replace(ids, newTasks,
tailId)` swaps tasks for others, which take the first one's slot, and points
every dependent at the tail, at any depth, each id once;
`listDependenciesFirst` is the listing of a plan whose tasks have no number
yet. A merge or split therefore rewires a subtask that
depended on the task as it does a top-level one, and a task that depended on
both of two merged tasks depends on the merged one once. An edge into a subtask
that a merge or split drops is not rewired: it dangles and the plan invariants
refuse the batch.

**Dependency edit (`dependencyCandidates` + `canSetDependencies` +
`Session.setTaskDependencies`)** — dependencies may name any task in the plan
except the task itself, its ancestors and its descendants, provided no cycle
forms. The planner and user follow this same rule, across branches and at every
depth. `PlanTree` owns the target restrictions and cycle check; direct edits,
planner batches and whole-plan intake all read them. A planner batch is checked
on its final graph, so a later op may finish an earlier rewire. Adding a
dependency moves no task, the planner's edit, the user's or a park's (ADR-0074
P3) alike: a task may be listed ahead of what it waits for (ADR-0012 T11). A `merged` or `parts[i]`
spec's own `dependencies` are read like any task's and joined to what the merged
tasks or the split task had, each id once; a part that names the task being split
is refused, since the part before it already stands for what it did.

`dependencyCandidates` takes the whole tree and offers earlier siblings of the
target, and a later sibling it already depends on, so that edge can be taken off
(all top-level tasks when the id is omitted for a new task). Pickers may
offer this narrower list, but keep every existing dependency when a user changes
it, including those outside the offered list. `canSetDependencies` checks the
whole tree, so an edit the planner could write is not refused because a picker
cannot offer it. Both helpers are structural so the TUI's `TaskView` follows the
same rules. `Session.setTaskDependencies` throws rather than returning null so a
surface can say why (`PUT` maps it to 400, VS Code to a warning, and both re-show
the accepted list after a refusal).

**After all (`"*"`, `AfterAll`)** — the dependency entry `"*"` on a top-level
task: it runs after every other top-level task that does not itself come after
it, directly or through others, leaving out research tasks, loop bodies (waited
for through their check), and every other `"*"` task with whatever comes after
one (ADR-0077). It is read from the plan as it stands by every walk of what a
task waits on, never written out into the stored list, so a closing check
covers a task added later. A subtask or a loop's body task may not hold it.
Surfaces name it "after all other tasks".
*Avoid:* "wildcard" or "pattern" — it matches no ids by their spelling, and
stands for nothing but this one set.

**Hand-added task (`Session.addTask`, done by *PlanEditor*)** — async, and for the same reason
`setTaskRunner` is: a task with no model or mode is not a lighter task but an
unspawnable one, so its assignment is resolved from the runner's catalog as the
user's added task (*Assignment resolver*): a model they named is kept as chosen,
off the allowlist too; only one that provably cannot run on that runner (listed
only by another) is replaced, and they are told. It takes only the fields a direct edit
may set, so a draft cannot arrive completed or with a subtree. The runner defaults
to `plan.runners[0]` and is admitted into the plan (`admitRunner`, shared with
`setTaskRunner`) — `createTask`'s own `'claude-code'` fallback would otherwise
fail `validateAssignedRunners` on the next load of a plan that disabled it.
Dependencies naming tasks that no longer exist are dropped, not rejected: the
caller is a picker over the current plan, so a stale id means the plan moved on.
Because the derive lives here, both surfaces' add flows can send only what the
user actually typed — the TUI sends just a title.

**Direct edit vs planner edit** — the same task change is governed differently
depending on who asks. The planner path (`applyTaskOps`) refuses to modify or
remove a task that is `in_progress` or `completed`: the model does not get to
reach into work that is running or already finished. The direct path — the TUI's
`a`/`d` keys, the webview's task card, `PUT`/`DELETE /tasks/:taskId` — is the
user editing their own plan, so it allows both, and pays what that costs:
removing a running task cancels its runner first (`releaseTask` → `cancelTask`,
which bumps the verifier generation before the process dies), because a plan
that simply dropped the task could never reach the runner session again and the
orchestrator went on counting it as active — one of the ways "Execution is
running" became permanent. Removing a `completed` task drops it from the
completed set, which is safe because `removeTaskFromPlan` detaches the
dependents in the same op. A direct edit sets only the fields the planner may
change (`UPDATABLE_FIELDS`): a task's status, verdict and subtasks are
execution's and the plan tree's, never a patch's.
A task card's field edit (`CardEdit`) reaches the plan through one
`Session.cardEdit`, which derives the card's not-started precondition itself
from the run's facts (`runHoldsEditors`, `cardEditNeedsUnstarted`): a surface
sends the edit, never decides the precondition, and the daemon's `card-edit`
route is what the desktop app calls where `PUT /tasks/:taskId` is the wider
direct edit.
Both routes prepare an edit through one `prepareTaskEdit`, whose only differing
input is the actor. The planner's vocabulary (no `taskMode`, `readOnly`,
`thinkingEffort`, delegated fields), the lock (lifted by a rearm), the
enabled-runner limit and dependency refs checked on the batch's final graph are
the planner's; skills, discovery and the card's not-started precondition are the
direct route's. Both refuse only a plan-rule breach the edit itself introduces.
A rearm is refused for a task whose runner is running or waits at a checkpoint or
for input, as a merge, split or removal is refused for a subtree holding live or
completed work.
The asymmetry itself is expressed as one `actor` parameter (`'planner' |
'direct'`) on **TaskEditValidator**'s single `validateTaskEdit`, not as two
separate rule implementations — see below.
*Avoid:* adding a second copy of a rule to one side. A hand-set dependency list
and a type flip are checked by `validateTaskEdit`, what the task runs on by the
*Assignment resolver*, and the rules the plan's tasks keep together by
`checkPlanInvariants` — each the one guard the pickers, the API and the planner
all read.

**Planner rewrite** (`keepExecutionState(current, rewrite)`) — a planner
answering an edit with a whole task list instead of task ops: a `plan` turn on
a plan that already exists. While a task runs it is refused instead, and the
planner is asked for task edits (see **Live planner turn**). The rewrite is laid over the plan's execution
state, never swapped in for it — the same rule `applyTaskOps` enforces, for
the path that has no ops to check. A *settled* task (`completed`,
`in_progress`, `awaiting_user`) is kept exactly as it stands where the rewrite
names it and put back beside its old neighbour where the rewrite leaves it out;
every other task keeps its status and skip reason, and one the rewrite adds
starts `pending`. A planner restates tasks, it never witnessed one run, so no
status is ever read
from a rewrite. Without this, a planner that answered "add a task" with the
full plan echoed finished tasks as `pending` and they ran again. The overlay is
the first step of the **Plan change check** as the rewrite commits, so its rules
judge what will land, not what the planner wrote: the dependency graph with
each settled task's own dependencies (a cycle they close is refused). The order
is the one the planner wrote (ADR-0012 T11). A rule a settled task already broke is
not held against the rewrite, since nothing the planner writes changes that task.
*Avoid:* "regenerating" the plan for an edit — only `generatePlan` and the
first plan commit start from zero, and only `rearm` or Mark not done re-runs a
finished task.

**TaskEditValidator** (`validateTaskEdit(actor, tasks, taskId, changes)`) —
the checker of who may make an edit and whether the task stays well-formed,
behind both edit paths described above: `applyTaskOps` calls it with `actor:
'planner'`, `PlanEditor.updateTask` (behind `Session.updateTask`) with `actor:
'direct'`. Only the lock rule (no touching `in_progress` or `completed`) reads
the actor; the rest — a hand-set dependency list (`canSetDependencies`),
coherence on an AI↔MAN `type` flip, and where an ops task may be — describes
the *task*, not who is editing it. A flip that is well-formed returns which
fields the new type stripped of meaning (`TaskEditCheck.clear`) —
`assignedModel` (and with it the effort)/`taskMode`/`autonomy` going to `user`,
`userSteps` going to `ai` — named so the caller can force-clear them and say
what was lost, rather than leaving stale values that describe a type the task
no longer has. What the task runs on is the *Assignment resolver*'s, which
reads the same discovered models and manifest modes the planner was shown, in
the per-turn catalog block and in a Task query catalog answer (below) — a
refusal there can never name something invalid that the planner was never told
about, or the reverse.
*Avoid:* checking a model, effort or mode here.

**Planned task** (`plannedTask` + `checkPlanInvariants`, `services/PlannedTask.ts`)
— the one intake for a task the planner writes, whichever route it took: a
submitted plan (`submit_plan`, the plan envelope) or an edit that adds, merges
or splits (`edit_plan`, `taskOps`). `plannedTask` builds the task and its
subtasks from the planner's JSON — every fallback its omissions meet (the
runner, the prompt, the slice inherited from a parent) is written there once,
and its assignment (the mode from read-only or not, and for an edit the model)
is the *Assignment resolver*'s, reading a merge's or split part's model as
carried from the task it is made of — and reports what the planner may not set
(a mode, read-only on a manual task) for the route to warn about or refuse.
`checkPlanInvariants` holds the resulting tasks to the rules a plan keeps at
every depth: unique ids, dependencies that exist and name neither the task itself
nor its ancestors or descendants, no cycle, a runner the plan may
use, an AFK task with no user steps, a manual task HITL, ops only on a
top-level AI task and never on its runner's read-only mode. The user's direct
edits are held to the same rules (any runner allowed), refused only for one the
edit breaks. `validatePlanTasks` calls both on a whole plan; `applyTaskOps`
calls `plannedTask` for each task an op makes and `checkPlanInvariants` on the
batch's final state, so a later op may complete an earlier one; a broken rule is
named against the op that first broke it, and a rule the plan already broke
before the batch (matched by task and rule, not by wording) never blocks an
unrelated edit. A dependency cycle is a rule a task breaks, and names the tasks
on it. Flipping a task to a manual one makes it HITL, as every manual task is. An unknown
runner is an error on every route, never swapped for another. A thinking effort
lives only on the task's model (`assignedModel.thinkingEffort`); `edit_plan`'s
`thinkingEffort` change is a name for it.
*Avoid:* building a task from planner JSON anywhere else, and "fixing" a task
the planner wrote by substitution — what it may not have is refused.

**Task spec** (`services/TaskSpec.ts`) — the one table of the fields a planner
writes on a task, and each one's shape: what `submit_plan` lists, what judges
an `edit_plan` op or a `taskOps` reply's op (its `changes`, `task`, `merged` and
`parts`), and `readSpec`, which the *Planned task* intake and a planner's edit
read first. A field in a shape the table refuses is refused, naming the field,
the value and what it must be, never read as something else: a string of
`dependencies` is not a list of none. On the text route a malformed op is a
parse error the planner is asked to fix, as `edit_plan`'s schema refuses it. In
an edit, `null` passes the table, for the edit's own rules to read. The table
judges shape only: a field whose shape another rule owns (a script's body, a
loop, a delegated task's fields) or whose reader takes any value by design
(`ops`, `skills`) is left to it, and what a field means, and which writer may
set it, stays with the *Plan change check* and *Direct edit vs planner edit*.
*Avoid:* a schema of task fields anywhere else, and coercing a wrong-typed field.

**Plan change check** (`PlanChangeCheck`, `services/PlanChangeCheck.ts`) — the
one check a planner's change to the plan meets: a whole plan or a batch of task
ops, on either route (`submit_plan` and the plan envelope, `edit_plan` and
`taskOps`), as it commits — *land*: a tool call as it answers, an envelope as
its reply settles — and a whole plan's JSON as it is submitted too, *submit*.
Every rule reads one scope, the session's live catalog and plan (or a
one-shot planner's request): the runners `assignableRunners` allows, their modes,
the *Assignment resolver*, `applyTaskOps`, the attached skills, the handles the
turn's committed edits gave, and an Act supervisor's oscillation guard. So a
plan accepted at submit is refused as it commits only for something that moved
in between, a runner switched off say. The skill
lookup is its one wait and comes first; what passed is handed on in the tick its
rules read the plan, so nothing moves the plan between the check and what
lands. Refusals are structured (`PlanChangeError`: the task and field, or the
op as an `OpRef`) and rendered by whoever shows them; an envelope plan is
parsed against the check's `intake()`.
*Avoid:* checking a planner's change at a call site, or reading an op number
back out of a refusal's wording.

**Task query** (`{"taskQuery":{"tasks":[...],"fields"?:[...],"catalog"?:true}}`)
— the planner's read channel, alongside the plan and `taskOps` envelopes
`classifyPlannerReply` already recognizes (see ADR-0012). An MCP-capable
planner reaches the same reads as the `task_query` and `task_output` tools
(*Planner token*, ADR-0022), which answer the same fields from the same live
state and spend the same per-turn budget; this envelope is the fallback for an
API planner. A harness planner must attach its Ordewell tools — respawned once,
then failed before any prompt is sent (ADR-0025) — so it has no envelope path. The per-turn
plan block is short-fields-only by design (title, status, runner, model, mode,
deps — never a task's `prompt`, `userSteps`, `verdict`, `outputSummary`, or
`userStoriesCovered`), so a query is how the planner reads what the block
leaves out before rewriting it, instead of fabricating content it never saw.
`PlannerConversation.drainTaskQueries` answers it — from live state, never
persisted to `conversationHistory` — in its own loop *before* `repairLoop`, so
a read never spends the corrective-retry budget a fumbled edit is owed. A
read lands mid-run like any other turn's (it mutates nothing). One field reads execution state: `output` (with top-level
`outputLines`, default 80 capped at 400, and `outputSince`, a previous
answer's next offset) returns the clean-rendered tail of a task that is
running right now, from `Attempts.liveTail` through the
conversation host — the planner's way to diagnose a stuck task mid-execution.
An ended task is pointed at its `handoff`/`verdict` instead, with
`outputSummary` as the legacy fallback. The answer
is kept within a character budget, trimming the tail's oldest lines and saying
so. Budgeted per user turn: three reads before every answer also nudges the
model to land the turn, six before the loop stops answering and returns a
message turn instead; a repeated identical query (`taskQuerySignature`) is
treated as already at the soft cap. `catalog: true` needs no plan yet, so it is
legal on the very first planning turn.
*Avoid:* inlining full task bodies into the per-turn plan block to sidestep
this — that is the token cost the channel exists to avoid paying on every
turn regardless of whether the turn needs it. *Avoid:* disclosing task log
file paths to the planner as a second read mechanism — it would carve `.ordewell/`
out of ADR-0008's path confinement and put the read outside the query budget;
the envelope read is bounded by construction.

**Webview modals are host modals** — `window.confirm`/`alert`/`prompt` are inert
in a VS Code webview: it is sandboxed without `allow-modals`, so Chromium ignores
the call and `confirm()` returns `false`. A `confirm()` guarding the Remove Task
button therefore swallowed every click silently. Destructive confirmation belongs
to the host (`vscode.window.showWarningMessage({ modal: true })`), which is also
the side that can name what the removal will change — `removalPrompt` lists the
dependents that `removeTaskFromPlan` is about to detach, because counting them
tells a user nothing about which edges they are losing.

**Provider** (`VENDORS`, `PROVIDER_PRIORITY`) — an LLM vendor's API: one of
the 26 Ordewell reaches through the **ModelClient**, OpenRouter, Google Gemini,
OpenAI, Anthropic and a custom OpenAI-compatible endpoint among them. One is
*configured* by its key, or the custom endpoint by its URL alone; a configured
provider is a planner (the API planner) and, under the same id and name, a
runner (the **Built-in runner**), unless it is Perplexity, a planner only. A key
is set with `/key-set` (`/key` still opens it), or `ordewell key set <provider>`
headless (`ordewell key set openai_compatible <base-url> [-]` for a custom
endpoint), which asks for it at a hidden prompt or reads it from stdin. Distinct
from *runner*, the coding agent.
*Avoid:* "provider" for a coding agent; "backend".

**Provider listing** (`ProviderListing`, a registration's `listing` and
`modelsDev`; `providerListing.ts`, `ModelCatalog.list`) — the one record of how
a **Provider** lists its models: the list URL from its base URL, the headers a
key goes in, the page parser (a body to models and the next page's cursor), and
the models.dev entry its models are described by, the China entry for an
endpoint in China where its default is abroad (Kimi, MiniMax). Its picker
catalog, its key check (the listing's first request) and its **Built-in
runner** all read it through one fetch, which pages, gives each request a
timeout and the whole listing a deadline, asks again with backoff on a
transient failure (no route, a timeout, 408, 429 honouring `Retry-After`,
5xx; never 401/403), fails with a typed `ListingError` whose message names
the cause in plain words (the host and undici's code, a timeout, a refused key,
a rate limit, the provider's own error; "Check the API key / base URL" only
for 401/403/404 or a malformed URL), and caches per vendor, endpoint and a
hash of the key, owner-only (0600). A provider whose API has no list endpoint (Zhipu, Qwen, Hunyuan,
Doubao, Baichuan, Yi, Perplexity) has none, and is never asked for one
(`hasModelList`): its picker shows **Model suggestions** where models.dev
describes it, else says it has no model list.
*Avoid:* "model fetcher", "discovery" (discovery asks a runner).

**Stale listing** (`ModelCatalog.listing`'s `stale`, `ModelResolver.getStaleListings`,
`providerStale` on `/api/models`; ADR-0040) — the last list a **Provider**
served this key at this endpoint, however old, offered from its cache while
the provider cannot be had (a network that is down, a timeout, 429, 5xx), with
the failure beside it. Never offered for a refused key or a wrong endpoint,
nor kept in memory from an earlier failure once one is. A full refresh asks
the provider again but keeps the file, so it is still offered while offline.
Surfaces say it is stale and since when, with a Retry. The provider stays
owed: the next read asks it again once 10 s have passed, the user's Retry at
once, and a timer on its own (30 s doubling to 5 min), and a success replaces
the warning.
*Avoid:* "cached list" (a fresh list is cached too), "offline mode".

**Model suggestion** (`ModelDetailsStore.suggestions`, `suggested` on a catalog
model and a picker option; ADR-0070) — a model offered for a keyed **Provider**
whose API has no list (Zhipu, Qwen, Doubao), read from models.dev's cache or the
bundled snapshot rather than asked of the provider: one per canonical id, only
tool-capable text models. Labelled as a suggestion wherever it is shown, and
never a stand-in for a listing that failed. Hunyuan, Baichuan, Yi and
Perplexity have none.
*Avoid:* "default models", "curated list" (nothing is kept by hand).

---

## Models & routing

**ModelResolver** — the single deep module owning everything the surfaces need to
know about models. Three responsibilities behind one interface: (a) per-runner
executor model discovery for the planner (`modelsForRunners`), (b) the
planner/review **picker catalog** (`pickerOptions` — fetched provider
catalogs only; shortcuts are a curated label/ordering overlay on fetched ids,
never injected as standalone entries), and (c) building the **provider model lists** that drive
routing (`refresh`). It also answers which of those catalogs a planner pick
for a provider is judged against (`plannerCatalog`, and `cachedPlannerCatalog`
from what is held). Constructed with `(registry, config)`. A workspace whose
runners launch with another environment gets a view of it (`withRunnerEnv`,
one per key) with runner catalogs of its own and the vendor catalogs shared;
one `invalidate()`, made on any view, owns every one of those caches, and an
answer begun before it fills none of them. Discovery (formerly the `ModelDiscovery` class), the
OpenRouter catalog fetch, and Gemini discovery are its *implementation*, not its
interface. `fetch` and `exec` are injectable so the subsystem is testable without
network or child processes.
*Avoid:* "model service", "model manager" — and do not let callers re-assemble
`modelsByRunner` or the routing lists themselves; that leverage belongs to the
resolver.

**Harness planner** — a *runner* serving as the *planner* (ADR-0009). Selecting
`claude-code`, `codex`, or `opencode` in the provider dropdown runs the planner
conversation through that coding agent's own programmatic transport, so no API
key is requested and the user's existing subscription pays for planning. This
deliberately puts runners into the planner setting beside the vendors, against
the Provider/Runner split the rest of this glossary keeps: "what plans for me?"
is one user question and belongs in one setting. The setting is a
`PlannerBackendId` — an `AiProvider` (vendors only, a closed union) or a runner
id — and every built-in runner with a connector is a harness planner, derived
from its manifest and connector rather than listed anywhere else. `isCliProvider()` is the single
predicate that tells the two kinds apart, and it guards exactly three things —
API-key resolution (skipped), provider routing (skipped), and the planner-model
picker (fed by per-runner discovery instead of the vendor catalog). The
transport lives behind the existing `IAiService` seam (`CliAgentAiService` plus
one adapter per agent); everything above it — reply classification, the repair
loop, `ResearchProgress`, the three surfaces — is untouched. Read-only is
enforced at spawn *and* at the request surface: whatever an agent can ask a
human for is either withheld (OpenCode's `question` tool) or answered with a
refusal (its `permission.asked` events; every Codex server→client request,
including the ones whose result schema cannot express "no" and so get a
JSON-RPC error). Unanswered is not a denial to these agents — it is a hang. The
planner prompt is always *appended* to the agent's own instructions, never
substituted for them, or the agent forgets what its tools are. A planner must
also be *able* to read: Codex's sandbox is probed before its handshake
(`codexSandbox.ts`), because a bubblewrap that cannot create user namespaces
leaves its own shell running nothing. Where no backend starts, a planner's
Codex shell is switched off and it reads through `run_command` alone
(ADR-0033); a task that needs the sandbox is refused. A harness
planner also gets the *Planner token* and its tools (ADR-0022): `list_runners`
and `list_models` read the live catalog, `task_query` and `task_output` read
tasks, and `submit_plan`/`edit_plan` are the only writes, all pre-authorized.
A harness planner that cannot attach its tools is respawned once and, if that
also fails, the planner turn fails before any prompt is sent (ADR-0025); it
never falls back to a prompt-and-JSON-envelope path. API planners use the
validated plan, `taskOps` and `taskQuery` envelopes instead of this server.
*Avoid:* "CLI provider" — the thing on the other end is not a vendor. Do not
call the coding agent a "provider" in prose; it is a runner being used as the
planner.

**Planner session** (`PlannerSession`, in `CliAgentAiService`) — one harness
planner conversation or one-shot generation: its process, the *Planner token*
that process was spawned with, its native session id (a resume hint that never
outlives the session), its search decision and the subagents it reported. A
session boundary discards the session object; a spawn still in flight for a
discarded session kills its own process and revokes its token when it lands,
and a one-shot never touches the conversation's session.
*Avoid:* using it for the plan-level **Session**, which outlives many planner
sessions.

**Saved output** — a tool result too long for the context that a runner saved
to a file outside the workspace, telling the model to read it back: Claude
Code's session `tool-results/` folder, the file OpenCode 2.x names in
`outputPath`. Codex saves none. A harness planner reads its own session's
saved output as it reads the workspace, never asked and in any mode; the
adapter's `savedOutput` says what counts, after the path is resolved on disk
(ADR-0032). Not a runner's *memory*, which is off in every Ordewell run,
planner and task alike. *Avoid:* "spill file".

**agent_tool** — the `ResearchToolType` member for a harness planner's own tools
that Ordewell has no equivalent for (`Edit`, `TodoWrite`, `Task`, whatever ships
next). The agent's real name travels in `ResearchStep.toolLabel`, so a timeline
never claims a web fetch was a shell command. Well-known agent tools (`Read`,
`Grep`, `Glob`, `Bash`, `shell`) map onto the existing members instead and
render through the code path that is already there.
*Avoid:* widening `ResearchToolType` to arbitrary strings — the closed union is
what gives the surfaces' icon/label switches their exhaustiveness checking.

**runnerProvider** — the runner-internal backend a discovered model belongs to, exactly as that runner's own catalog prints it. It was `"opencode"`/`"opencode-go"` when OpenCode namespaced by backend; today most of its 414 models come back as `"openrouter"`, because the prefix names the *serving* provider. Carried on `DiscoveredModel`. Distinct from the Ordewell concept of *Provider* (LLM vendor).
*Avoid:* "provider" for this concept — use `runnerProvider`. And do not use it alone as a group header: it cannot say which agent Ordewell would spawn.

**runnerId / runnerLabel** — the runner whose catalog listed a model, stamped once at `ModelDiscovery.discover` (the only place that knows both the output and the agent that produced it). Model pickers group on the pair — `OpenCode · openrouter`, `Claude Code · anthropic` — so the header names the agent that runs the model and the backend that serves it. `runnerProvider` alone answered neither question in a flat cross-runner list.

**Planner model & effort**: the harness planner's own model and thinking effort (ADR-0009, stories 7–9), distinct from the per-task assignments the plan carries. Stored as `orchestratorModel` + `plannerThinkingEffort`; the candidates are the *runner's* `DiscoveredModel[]` and the selected model's own `variants`, never a fixed low/medium/high the agent may not declare. One stepped control per surface: `/planner` in the TUI and in VS Code walks Harness › Model › Effort (effort is skipped when the model declares no variants). The TUI saves each step on enter, with the later steps at their pre-selection, so the planner never holds one backend with another's model; VS Code saves once, at the last step, and cancelling there applies nothing. `/planner <provider>` remains a shortcut, and VS Code's planner bar keeps its backend pills and model/effort selector; the headless CLI keeps `ordewell model` and `ordewell planner-effort`, but the TUI and VS Code have no separate model or effort command. Each backend's last pick is remembered per planner backend id under the settings file's `plannerModels` key, the same file as `modelAllowlist`, so the TUI, CLI and VS Code extension share one memory. Switching back to a backend restores the model (and effort, when that model still declares the variant) it remembers; with nothing remembered it falls back to the first model in that backend's catalog, and only a catalog that discovers no models leaves the planner model unset. Clearing a model always clears its effort: an effort is a variant of a specific model, and one that outlives its model reaches the agent as a level it never offered. `BaseConfig.resolvePlanner` resolves provider, model and effort together and says where they came from. A model picked in this session for the planner in effect (a `/planner` model pick, held by the session in the daemon as its *session planner choice*, or by the extension host) and a vendor's configured model plan with the configured model and effort; a model picked for another planner is not this one's, which plans with its remembered model and effort, otherwise its own default. A coding agent the user named (AI_PROVIDER, VS Code's `aiProvider`, a `/planner` switch) keeps the configured model unless it is plainly a vendor's (the shape test below, or for OpenCode, whose own ids are `provider/model`, a slug its discovered catalog does not list), and is then treated the same way. A request's own model (`modelOverride`) wins for that request and is never saved. An agent that plans only because detection found it never chose the *inherited* model (`ORCHESTRATOR_MODEL` from the environment or `.env`, or VS Code's `orchestratorModel`), so it keeps that model, with the effort beside it, only when the model is one of its stable aliases (`canonicalAliases`); otherwise it plans with its remembered model and effort, otherwise its own default. A remembered model that is plainly a vendor's (`openai:…`, or an OpenRouter `org/model` slug for an agent whose ids are not `provider/model`) is read past, never deleted. Nothing derived this way is written to `plannerModels` or the configured settings. `ordewell plan` forwards the model and effort it inherited as `inherited`, which the daemon applies without judging a pick.
*Avoid:* "orchestrator model" in user-facing text — it collides with the `TaskOrchestrator`; say *planner model*. The `orchestratorModel` setting key and the `ORCHESTRATOR_MODEL` env var keep their names.

**Planner selection** (`selectPlanner`, core) — the one rule for any change of who plans, with which model and effort. It takes the current provider/model/effort, the change (any of the three), the memory and the catalog of the provider in effect afterwards, and returns the next state, the pick to remember, and — for a switch that filled in its own model — the recall the surface words its notice from. It stores nothing. Reselecting the backend already in use changes nothing. A switch with no model of its own (or the blank one legacy clients send) recalls; a switch with a model is a pick, and never inherits the old backend's effort. A new model within the same backend keeps the current effort unless the catalog lists that model with variants that lack the level, and an explicit effort is held to the same test; a cold catalog, a hand-typed id or a vendor model (which declares no variants) leaves the user's word standing. An effort on its own is remembered only with a model that is the user's own — configured, or the backend's remembered pick — never with a detected agent's inherited model or with none, and it never rewrites the configured model. It is applied by `PlannerChangeApplier` (core), the one way a host changes who plans: it lands changes one after another, waits for a catalog only where that catalog decides the answer (ADR-0040), refuses a switch to a blocked coding agent (ADR-0052), saves nothing for a provider Ordewell does not know, and writes the answer through the host's *planner choice store*. The daemon (`OrchestratorPool.writeSettings`) and VS Code (`PlannerSelection`) call it; the daemon applies a change named with a session it holds to that session's *session planner choice* and then the default, and one named with no session to the default alone (ADR-0085). The CLI and TUI send the change to the daemon and persist to `.env` what it answers.
*Avoid:* deciding a recall, or whether an effort survives a model, in a surface; writing a planner change in a host without the applier.

**Planner candidates** (`plannerCandidates`, `plannerCatalogOf`, `plan-utils`) — the models one planner may be offered (ADR-0009): an agent planner's own runner models, less those its planner cannot start (`plannerModels`), or a vendor's own options, never another configured vendor's, whose ids that vendor would be sent and could not serve. `listed` keeps a refused model so a saved pick of it shows as refused; `offered` is what a picker lists; `plannerCatalogOf` is the catalog `selectPlanner` judges a pick against. `ModelResolver.plannerCatalog`, the chat's and the TUI's planner pickers, the desktop Settings tab's, `ordewell model` and VS Code's `/planner` all read it, and a model picked under a vendor's pill is sent with that vendor. *Avoid:* filtering a planner's models by vendor or runner in a surface; offering a vendor planner the whole vendor catalog.

**Planner choice store** (`PlannerChoiceStore`, core) — the port a host keeps its planner choice behind: who plans now as that host resolves it, the provider the user saved, a save of provider, model and effort, the note of a pick made in this session, and each backend's remembered pick (`PlannerModelMemory`, the shared settings file). The daemon keeps two: a session's own (`sessionPlannerChoice`, the *session planner choice* the session saves with its plan) and the default a new session starts from, its environment (`daemonPlannerChoice`); VS Code's is its configuration (`vsCodePlannerChoice`); tests of the rule use `InMemoryPlannerChoiceStore` from `@ordewell/core/testing` and never touch `process.env`.

**Session planner choice** (`SessionPlannerChoice`, `Session.plannerChoice`) — the planner one session plans with (ADR-0085): its agent or vendor, model and effort, whole, saved with its plan as `planner` and never sent to a surface, which reads it from `settings.get` with the session's id. The daemon seeds a new session with the *default planner choice*, restores a saved session's own, carries it into a fork or a rewind of that session, and changes it only through a pick made in that session; a choice that can no longer plan (its key gone, its agent not found, its model no longer listed) plans with the default as it stood when the choice stopped planning, pinned so another session's pick does not move it, until it can again, and the session is told both times. Every process the session spawns, its tasks' and its planner's, starts with its planner as `AI_PROVIDER`, `ORCHESTRATOR_MODEL` and `ORDEWELL_PLANNER_EFFORT` (`SessionDeps.spawnEnv`), so a coding agent's key route hands the key of the session's vendor, not the default's. The **default planner choice** is the daemon's one value (`daemonPlannerChoice`, `pickedModel`): only what a new session starts from, set by every pick and by a message the user sends in a session planning with another choice, never by a turn the user did not start, nor by a session started with the planner its client's environment names, the model and effort beside it (`inheritedPlanner`: `AI_PROVIDER=codex ordewell plan …`), until a pick is made in it. Full/Guarded, the parallel limit and the model allowlist stay machine-wide. *Avoid:* "the daemon's planner" for what a session plans with; "global planner".
*Avoid:* "planner settings" for it: the run settings and the allowlist are settings too, and are not behind this port.

**Stepped picker** — the TUI overlay that walks several dependent choices in one panel (`/planner`, `/settings`): the steps are listed at the top, enter saves the step at once (`/planner` then advances; `/settings` stays on the step), ←/→ jump between steps (tab/shift-tab still work) without saving the highlighted row, and esc closes from any step, keeping what was saved. A later step's options are rebuilt when an earlier choice changes. Short lists number their rows (digit keys select), labels and details are aligned in columns, and the current value carries a `(current)` marker. Numeric settings are typed (↑/↓ move by one), not picked from a list. VS Code's `/planner` is a multi-step quick pick with a Back button; VS Code's `/settings` is the Run block of the webview Settings panel, where each setting is saved as it is set.
*Avoid:* "wizard" for the TUI overlay.

**ModelAllowlistResolver** — the deep module owning how the allowlist is read and shown: narrowing what `modelsByRunner` the planner sees in its prompt (`filterModelsForPrompt`, the nudge), the three-way reading of which allowlisted ids a runner may run (`effectiveAllowlist`), and the effort ladder (`clampThinkingEffort`): an effort kept where the model offers it, else snapped to the nearest rung, else undefined — the runner default — when no mapping exists or the model offers no levels. What a stray model meets is the *Assignment resolver*'s, by writer: the allowlist replaces it by the allowlist's model for a submitted plan, with its effort carried by the same ladder and the change named, and refuses it for a planner edit; a user's direct edit and added task keep the model they chose, off the allowlist too (only a model listed only by another runner is replaced for an added task, and named); the runner's own `/model` is written as it is. A task's runner is never moved (an unknown runner is refused, see *Planned task*). Symmetric to `ModeResolver`. Reads its state from `SettingsService` (`UserSettings.modelAllowlist`, keyed by `RunnerId`, id-level not variant-level). The pickers list every discovered model, `loadPlan` is untouched, and the orchestrator never consults it. A set allowlist is a hard bound on what the planner sees: allowlisted ids not covered by discovery are synthesized into the prompt list rather than falling back to the full discovered list (which would leak non-allowlisted models to the planner).
*Avoid:* "model filter", "model restriction service" — and do not collapse into `ModelResolver`; the discovery/routing module stays unaware of the policy, the same way `ModeResolver` stays separate from `ModelResolver`.

**Provider model lists** — the canonical `{ openrouter[], google[] }` id lists
`resolveProvider` matches a chosen model id against to pick its serving API. The
ModelResolver is the **sole producer**: native Gemini ids are always minted with
the `gemini:` qualifier (`prefixModelId`, from the provider's `modelPrefix`), so
a stored `gemini:<id>` routes to the Gemini API, never to OpenRouter's
`google/<id>` namespace. Built in one place to keep the two surfaces from
diverging. The lists only route when nobody named a
planner: an explicit `AI_PROVIDER` or VS Code `aiProvider` always wins over them.
The daemon drops a vendor's list when its credential is removed, and every config
it builds reads the current lists, so a session never routes to a vendor the
settings response no longer names.

---

## Modes

**ModeResolver** — the deep module owning mode resolution (ADR-0001,
ADR-0031): the policy that gives each AI task the planner writes its runner
mode (`build`/`acceptEdits`/`plan`/…), decided when the task is planned, from
manifest `autonomous`/`safe`/`readOnly` tags, the task's *read-only* answer and
the global autonomy toggle — two named levels, **Full** (the
`autonomous`-tagged mode) and **Guarded** (the `safe`-tagged mode), saved
machine-wide in `settings.json` (ADR-0030), carried as
the boolean `autonomousMode` (`autonomousDefault`, TUI `autonomous`) and named for
users by `autonomyLevelLabel`; `/settings` selects one in the TUI and VS Code, and the
headless `ordewell auto full|guarded` sets it from a shell, with `on`/`off` and `auto`
as aliases (`parseAutonomyLevel`). Its operations: `resolveDefaultMode` (the
level's mode for a runner), `readOnlyMode` (the runner's `readOnly`-tagged
mode, if any) and `plannedMode` (the mode a planned task lands on — the plan
parser and the planner's edits both call it). The planner never names a mode;
the user's per-task choice is never checked against the level, and nothing is
rewritten silently: what the plan says is what runs. A mode the level chose
(`taskModeSource: 'default'`) is read again at launch (`launchMode`), written to
the plan and said; one set on purpose (`explicit`) stays.
*Avoid:* "mode service", "mode manager", "auto mode" for either level, and "Full auto" /
"Auto" (the levels' old names) — Claude Code has a real `auto` permission mode
(its classifier), which is Ordewell's *Guarded* level on that runner, not a
synonym for Full — and do not confuse with
**ModelResolver** (model discovery/routing). The names differ by one letter on
purpose: ModeResolver resolves *runner modes*; ModelResolver resolves *models*.
*Avoid:* "the parser" for this policy — it lives in `ModeResolver.ts`, not the
plan parser, even though the parser calls `plannedMode`.

**Read-only task** — an AI task that lands nothing (ADR-0046): a review, an
audit, an analysis whose result is its `task_complete` handoff. The planner
marks it `readOnly: true` (ADR-0031), and the task stores that as its runner's
`readOnly`-tagged mode (`plan` on every built-in runner), at either level. It
works in a worktree of its own where the run isolates, which is thrown away
whatever it changed when the attempt ends (`AttemptKind` `readOnly`,
`IsolationTaskRecord.readOnly`): what it changed survives only as a *Patch
handoff* it saves. It keeps its runner's own read tools. Its
shell is Ordewell's `run_command`, on its token alone (`BaseFileSystem.taskShell`):
the planner's command rules from the task's working directory, asking
nobody, where what would ask or be refused is a *sealed run* with the
worktree writable, so it can try a fix or add a failing test and run the
suite; git there reads and records nothing. From the attempt's first sealed
run on, every command of its shell runs sealed, what the allowlist covers
included, since a sealed run may have rewritten what a later command runs.
Its only web reads are Ordewell's `fetch` and `web_search`, also on its token
alone, which the host carries apart from the shell under the *web-read
policy*, asking nobody, within a *web-read budget* of its own per attempt;
its runner's own web tools are refused. It stays read-only through a
planner's move or split unless the planner lifts it with `readOnly: false`.
Its AI subtasks are read-only too unless one says otherwise; a manual task
and an ops task cannot be one. The planner's only say over a task's mode; a
runner without a read-only mode cannot take one. It is a request, not a task
field: the task stores the mode.
*Avoid:* "plan mode task" (`plan` is one runner's mode id, not the concept),
"analysis task", "read-only mode" for the task (the mode is the runner's; what
makes the task read-only is that nothing lands).

**Unavailable mode** (`RunnerModeInfo.unavailable`,
`RunnerRegistry.setUnavailableModes`, `unavailableModeReason`) — a mode a
runner's manifest declares but this host cannot run, carrying the reason. It
is listed, with the reason, but never assigned: the planner is not offered it,
a plan or an edit that puts a task in it is refused, and a task already in one
fails at start saying why. Nothing swaps it for another mode (ADR-0001). Today
only Codex's sandboxed modes become unavailable, on a failed *Sandbox probe*.
*Avoid:* "disabled mode" — the user did not turn it off; "hidden" — it is
shown.

**Sandbox probe** (`probeCodexSandbox`, `CodexSandboxAvailability`) — the
once-per-daemon `codex sandbox` check that decides whether Codex's sandbox can
start on this host. Only its `unavailable` decision makes Codex's read-only and
Guarded modes *Unavailable modes*, and a Codex planner plan with its own shell
off (ADR-0033); `docs/troubleshooting.md` says how to fix the host.
*Avoid:* "capability check".

---

## Verification

**Verdict** — the single structured outcome of verifying a finished task:
`{ outcome: 'pass' | 'fail', reason, checks[] }`. Produced by the
**VerdictEngine** (the deep verification module), applied by the orchestrator.
The verdict is owned *entirely* behind the VerdictEngine's interface; the
orchestrator schedules on the outcome, it does not re-derive it.
*Avoid:* "review result", "verification result" as separate concepts — they were
two redundant shapes for the same fact and collapse into the Verdict.

**Mark complete** — the user action of force-completing a task by hand.
Promotes the task to `status: 'completed'`, records a synthetic
`pass` Verdict with a `manual` verification check, archives the task to the
execution log, and unblocks dependents so the scheduler can advance. Distinct
from `cancelTask` (which returns a task to `pending` and places it on hold) and
from automatic completion (which is produced by the VerdictEngine when the
runner makes a **Completion call**).
A clean runner exit without a completion call is a failed verdict, never implicit
completion. It is the user's vouch for the work, and the only way to land work
no passing verdict landed: the supervisor cannot Mark complete. Works on a
*Skipped task* too, landing its kept work.
For an AI or script task it is a recovery action taken with the run stopped
(ADR-0029): refused while the plan is starting or running, an attempt is
starting, running or integrating, or scheduled or resumed work could still
advance the task, whatever its status, a completed task included; the refusal
says to Stop the run first. Once stopped it needs the user's explicit yes
(`confirmed` on the command, with the status they were asked about), which
says it vouches for the work although no passing verdict said it was done, may
land its kept changes and releases its dependents on a future run; a call
without it, or about a task that moved on since, is refused. A manual task's
sign-off is the user's own work and is never held up by a run.
*Avoid:* "skip" for this concept — Skip lands nothing (see *Skipped task*).

**Mark not done** — the inverse user action, and the only way back out of a
completion: `markTaskIncomplete` returns a `completed` task to `pending`, drops
its Verdict and output summary, and *removes its execution-log snapshot* —
dependents are prompted from that log, so a left-behind snapshot would keep
feeding them a result that no longer exists. The task is placed on hold like a
cancel, so a running plan does not immediately re-spawn the work just un-marked
(Retry / Force Start / Run release the hold), and a plan whose status had
reached `completed` returns to `approved`. It is a no-op on any task that is not
completed. It clears only the completion: the work the task did stays, and
tasks that already ran on its result are not undone. It is held to Mark
complete's rules for an AI or script task: refused while a run could advance
the task, and confirmed by the user once stopped. Both directions are one
affordance per surface, never two, and never a status symbol: the VS Code
task-check ring only shows status, and Mark complete / Mark not done are one
button at the bottom of a task's or subtask's expanded details; the TUI's `m`
picks its direction from the selected task's status (footer hint follows:
`m done` / `m undone`) and asks before it sends; `ordewell complete` and
`uncomplete` ask too, or take `--yes`.
*Avoid:* "un-skip" — a skipped task is not completed, so this does not apply to
it; "reopen" — and do not model it as `retryTask`, which counts a retry attempt
and releases the hold.

**VerdictEngine** — the deep module owning the verification state machine:
**Completion calls** from token-bound handlers, `checkpoint` tool calls and
answers, idle tracking, exit-code normalization, verdict production and the
manual "Mark complete" override. The orchestrator hands each spawned session
to `watch(task, session)` and receives verdicts through `onVerdict`; it never
re-derives them. `markComplete`, `clear` and `reset` route through the same
owner. Each callback carries its attempt's generation, from a counter that
`reset` never rewinds, so a stale callback cannot settle a later attempt. A
completion call held behind an undelivered message is invalidated when the
runner reads that message. Output only refreshes advisory idle tracking; it
is never scanned for completion or checkpoint markers. A fake `IRunnerSession`
is the test seam.
*Avoid:* "the verifier", "TaskVerifier" — use VerdictEngine.

**TaskOutputSource** (`interfaces/TaskOutputSource.ts`, default
`BufferedTaskOutputSource`) — the one owner of a task attempt's output,
injected into TaskOrchestrator through `SessionDeps.taskOutput`. It keeps a
bounded buffer fed by the session and answers `finalText` (the completion
call's summary, falling back to clean plain output for the current turn) and
`liveTail` (a bounded diagnostic window with an absolute `nextOffset`). A new
turn or a message read mid-turn clears the earlier summary and advances the
output boundary. Once an attempt ends it keeps the attempt's completion and the
end of its output. It does not discover transcripts or render a runner's PTY.
*Avoid:* "the output buffer", "transcript capture" as the owner — a transcript
is a separate artifact, not completion evidence.

**Held secrets** (`services/HeldSecrets.ts`) — the secrets Ordewell itself
handed one runner session: the attempt's MCP token, the credentials in its
spawn env and the headers its process withholds. The session owns one record
for its whole life (`IRunnerSession.secrets`). It hides what the record holds,
exactly and in every part of eight characters or more, in everything the
runner writes before any sink sees it. Every reader of the session's output
redacts with the same record. A secret Ordewell never held is left to the
name and shape rules of agent-text redaction, which are defence in depth.
A planner summary is redacted against what the session holds as its
checkpoint is committed, a held vendor key named by its variable in its place
([ADR-0061](docs/adr/platform/0061-held-secrets-are-hidden-exactly-and-agent-text-by-name-in-depth.md)).
*Avoid:* "known secrets", "the secret list": the record is per session, and
"held" says that Ordewell handed the value over.

**Check** — one deterministic signal inside a verdict. `task_complete` is the
required completion check, with `exit_code` as supporting diagnostic evidence.
A manual completion has a `manual` check. `model_review`, `workspace_changes`
and `verify_command` were removed because they conflated evidence with opinion.
Verification never asks a model to break a tie. A runner exit without a
completion call fails, even with exit code zero. A *Script task* has no runner
to make the call: its `script_exit` check, the exit status of the literal script
the plan holds, is its evidence.
*Avoid:* using it for a *Loop check*, which is a task, not a signal.

**Testing strategy** — *removed.* Verification is completion-evidence based;
the planner no longer assigns a testing strategy per task. The `user_verify`
strategy is gone — a human who must confirm is modeled directly as a
`type: 'user'` task, not as an AI task awaiting verdict promotion.

---

## Planner conversation display

**Turn** — one exchange with the planner, from the user's prompt (or an
internal trigger) to a settled outcome, streamed between `planner_turn_started`
and `planner_turn_ended` under one `turnId`. Every turn-scoped message carries
that id; a message without a `turnId` does not belong to a streamed turn.
Turns settle through one classification (`PlannerTurnOutcome`: `message`,
`plan`, `task_ops`, `stopped`, `error`) and the settled message is
authoritative over anything streamed inside the turn.
*Avoid:* "the reply" for the whole turn — the turn includes tool calls,
thinking and possibly subagents; *Avoid:* overloading with the model's own
providers' "turns" — a harness planner may open turns of its own, and only ones
Ordewell opened are one of these.

**Text run** (`runId` on `assistant_text` / `assistant_text_delta`, and on a
task log's `text` / `text_delta`) — one stretch of a coding agent's reply text
under the runner's own id for it: a Claude Code text block, a Codex
`agentMessage`, an OpenCode text part. Its deltas and its complete copy share
the id, the copy replacing the deltas where the run began; a read-back of what
the stream missed reuses the id of the run it recovers. Runs carry no paragraph
break between them — whoever joins them puts one in — and a harness planner
streams each run as a segment of its own (`TurnReply`).
*Avoid:* "run" alone, which is a plan's; "message" or "block" for it — a
message holds several runs, and a block is what a surface draws.

**Segment** — a stream of reply text inside one turn a surface can show as one
growing message, keyed by `segmentId` on `planner_text_delta`. A backend that
streams prose, then an envelope, then more prose, hands over several segments.
A settled `planner_message` settles each segment its reply ran through in
place, by the **Reply run** it carries for it, and drops one the reply no longer
contains; a message without runs replaces the turn's final segment.
*Avoid:* calling the segment "the reply" — only a settled `planner_message` is
that; *Avoid:* numbering segments by arrival — ids are given by the session,
not derived.

**Retraction** — `planner_text_retracted` saying streamed text was thrown away
for good: the reply it belonged to was discarded by a corrective retry, or a
failed turn took back what it said after its last call. A retry takes back only
what it answers in place of — the discarded reply and the plan display it
streamed — never the narration before the discarded attempt's tool calls, and
settling a reply never retracts (ADR-0017 A1). Everything a segment had streamed is dropped unless a later
`planner_message` or a later segment of the same turn replaces it; the block
the text was accumulating in ends and never returns from reload, because
retracted text is saved nowhere. A segment that streamed to the plan display
takes the turn's building plan with it, so a re-emitted plan never builds on
the botched one.
*Avoid:* "edit" — the text is not corrected, it is withdrawn whole;
*Avoid:* treating it as an error — a retracted segment is what a bounded
repair loop looks like to a viewer.

**Reply run** (`ReplyRun`: `runs` on `planner_message` and on a reply's
**conversationHistory** entry) — one run of a planner reply as it settles: the
segment it streamed under, its settled text, and when it began. A reply's runs
are every run of reply text its turn's surviving calls streamed, in order — an
API planner's text before its tool calls and its final segment, every **Text
run** of a harness planner's turn — and, last, a note the conversation wrote in
the planner's place, under a segment no stream used. A backend marks a run that
began before its call's last tool call as *narration* (`TurnRun.narration`):
what a corrective retry keeps.
*Avoid:* "segment" for it — the segment is the stream, the run what settles in
it; "message" — one reply holds several runs.

**Display block** (`core/src/conversation/blocks.ts`) — one thing a surface
draws for the planner conversation or a structured task's log: a `message`
(user, planner, agent, system or error), `thinking`, `tool`, `subagent`,
`approval`, `plan` or the `usage` line. Built once in core by
`reduceConversation` from the `SessionMessage` stream plus the surface's own
`LocalEntry` lines, or by `reduceTaskLog` from a task's log; a block's `id` is stable for
as long as the block exists, so a surface can key its UI state on it.
*Avoid:* deriving a per-surface block shape from raw `SessionMessage`s again —
the block list is the contract (ADR-0017); *Avoid:* storing per-block UI state
(expanded/collapsed) in the block — it is the surface's.

**Conversation view** (`reduceConversation`, `EMPTY_CONVERSATION`) — the
stateful accumulator behind the blocks: every `SessionMessage` in and the view
out. Pure and reusable per surface, including `fromTranscript`, which rebuilds
the saved subset and pending turn inputs for a reloaded session. Pending inputs
follow the landed records with their skill loads and wake-up roles, and are
adopted when the live turn or landed transcript accounts for them. The newest transcript entry the view
accounts for (`transcriptAt`) is what tells a reconnecting surface what is new.
*Avoid:* calling it a chat log or a message list — it is a reducer over
messages to a drawing, and streamed semi-states live in it;
*Avoid:* a surface holding its own parallel mirror of the view.

**Chat router** (`ChatRouter`, `ChatHostPort`, ui's `host/ChatRouter.ts`) — where
every message the planner chat sends goes, for VS Code and the desktop app
alike (ADR-0017 Q2). Prompts, holds, Send now and system commands go through
`ChatSessionHost`; a built-in slash command (`isBuiltinSlashCommand`) is the
host's to run, never held or drawn as the user's; any other `/word`, typed or
a button's, is a skill the planner resolves. What only a host can do (open a
file or a log, detect agents, sign one in, start a blank session) is its
`ChatHostPort`'s. A message that acts on the session goes to the
**Webview handler** (`WebviewHandler`, `WebviewSession`, ui's
`host/WebviewHandler.ts`), which decides once what is sent, what is refused and
what the webview is told (ADR-0063 H7). `WebviewSession` is the Session as it
needs it, with two adapters: `inProcessWebviewSession` over VS Code's own
Session and `daemonWebviewSession` over the daemon's routes. Each speaks for
one session, so an act goes to the session it was asked of though the window
has moved on. What a host keeps itself (the pickers' held choices, the Run
block's store, its child plans) is the handler's `WebviewHandlerPort`.
*Avoid:* a refusal's words or a reply's payload built in a host's adapter;
*Avoid:* a host with its own switch over the chat's messages; that is how
the desktop came to refuse a button's slash command VS Code sent on.

**Run view** (`RunView`, `reduceRun`, `EMPTY_RUN`, `Session.runSnapshot()`) —
the conversation view's counterpart for a run: each task's plan fields and its
status-only fields, plus the run's merge view, usage, run settings, handoff,
last Merge all result and *Escalation*s. `reduceRun` folds `SessionMessage`s and plan snapshots
(`plan_snapshot`: a plan a surface read whole) into it, and is the one place
that decides what a plan refresh keeps: plan fields (title, dependencies,
`addedBy`, skills, …) come from the plan, absent meaning none; status-only
fields (verdict, `idleSince`, isolation, checkpoint, queued messages,
`continuable`, `awaitingApproval`, merge gate, `forcedPastGate`) stay as the
last status update said, the checkpoint question only while the task still
waits at it. A status update replaces every status field of each task it
carries, and carries only the tasks that moved, with every task again every
half minute so that a surface a change missed comes right (a settled task only
for a minute after it last moved, since nothing moves it after); what it says of the
run is whole each time. The daemon sends `Session.runSnapshot()`, always whole,
as a `run_snapshot` frame right after `connected`, so a client that joins
mid-run has the run before the next update; the session routes' load and read
answers carry it too. Whether the run is
closed is the Session's word, `run_closed` (a Merge all that left nothing to
hand over, or a discard), which `reduceRun` folds into dropping the marks,
the handoff and the merge view; a merge that leaves the run going keeps them.
*Avoid:* a surface deciding for itself which task fields survive a plan
refresh — the surfaces disagreed, and one dropped checkpoints and `addedBy`;
*Avoid:* a surface guessing from a merge result, or from the saved run record,
whether the run is closed;
*Avoid:* "task state" for the whole of it — a task's status is one field.

**Turn gate** (`TurnGate`, `followTurn`, `stopTurn`) — the stop rule, beside
the conversation view: which planner turn a surface has open and which one
its user stopped. A stop ends the turn on screen at once, and whatever the
stopped turn still streams until the backend notices the abort is dropped;
usage, approvals and transcript markers are facts and still land. Both
surfaces fold session messages through `followTurn`, so a stopped reply looks
the same in the TUI and VS Code.
*Avoid:* keeping a stopped turn's late deltas "until the daemon answers" —
that was one surface's rule and the two drifted. *Avoid:* confusing it with
*Turn admission* (`services/TurnGate.ts`), which is the core's side.

**Turn admission** (`TurnGate` in `services/TurnGate.ts`) — a planner turn's
admission, from its gate to its lease's end. A turn waits on the installed-planner
probe; a planner recorded signed out is then asked again (its status command, or a
status-less ACP agent's handshake) before it is judged, so a login done in another
terminal is seen on every host. A turn the queue opens is asked about once per
request the user made; a wake-up alone is judged on the record. A subplanner's turn
then also waits for a slot of the tree. It holds one
turn lease from admission to the turn's end, however many times it takes the
conversation. Every turn admitted beside it passes on that lease and meets the
conversation's own refusal, so no waiter is stranded when a slot frees. A Stop, a
newer goal, the plan scope ending or the caller's abort ends a wait at once. The
queue's turns (`PlanTurns`) are admitted without waiting: the queue is pumped
again when the probe answers or a slot frees, and a Retry compaction at a full
tree is refused, not queued.
*Avoid:* "slot waiter", "room waiter"; "turn gate" for it — that is the
surfaces' stop rule above.

**Detail view (detail-all)** — the TUI's single expand-all toggle: ctrl+o
flips one `detailAll` flag that decides whether tool blocks show their
arguments and full output, subagent blocks show their children and digest, and
so on. Collapsed is the default: a row per call (`Name(keyArg)`) and one
preview line. The TUI deliberately has no per-block expanded states (see
ADR-0017's rejected options). The TUI's ctrl+L clears the conversation but
keeps the usage line.
*Avoid:* using it for VS Code, which has no expand-all and folds activity
instead (**Activity group**).

**Activity group** — VS Code's fold of one run of activity between two
messages (thinking, calls, subagents, setup and compaction notices, answered
approvals): one line that says what the run did, counted from the blocks' own
facts (`Ran 4 commands, fetched 2 pages (2 failed)`), collapsed by default.
While the run works, the line leads with the first sentence of its newest
thought (`One test still fails. · Ran 11 commands (1 more running)`). A
call that was refused, denied or not executed is never counted as run
(`1 command denied`), and a denial beside the call it stopped is told once,
on the call. Opened, it draws its rows as their collapsed previews,
and each row opens on its own (ADR-0017, X1). A waiting approval, an error,
other notices and every message stay outside any group, and a script task's
log has none: its rows are drawn whole. What is open is the webview's state,
keyed on block ids.
*Avoid:* "turn" for it — the prose between a turn's calls splits its activity
into several groups; *Avoid:* counting what a call ran (a script's commands)
rather than the call.

**Usage record** (`UsageRecord`) — what one model call consumed, as its
provider or runner *reported* it: token counts, cached input share, the
context window when the reporter states one, and `reportedCost` only when the
source itself states one. Its `kind` distinguishes a billed amount (OpenRouter)
from the source's own estimate (Claude Code and OpenCode); Claude Code's
`basis` keeps `list` or `managed`, and a model marked `unknown` has no reported
cost. Where the source states none, `listCosts` holds what the call comes to at
its model's *List price*. A record can also carry the runner's `sessionBilling` fact: a subscription
or API-key login, with the plan when stated. A main-thread record carries
`contextTokens`, the context its call left as that runner counts it (*Context
fill*), which no total adds. A `compacted` record is no call: it says the runner
reset the context — a compaction, or a `/clear` — with the size it left when the
runner reported one.
Every measure is optional because backends report different subsets; absent
means "not reported", never zero. A turn's `result` states its own token sum:
a call whose usage did not stream is taken from it once, as a turn total
(`aggregate`) that adds to no meter — only a call says what the context was
left at. Every runner adapter builds its records through one
`UsageRecordBuilder`, mapping only its own protocol's fields into it: the
builder counts a call with an id once, records no call that reported only
zeros (one that failed before its provider answered), and gives only the main
thread's calls a context or a window.
*Avoid:* a list price in `reportedCost`, which is the source's own figure alone;
*Avoid:* treating a record as a statement about *who* called — it says nothing.

**List price** (`listPriceOf`, `ListCosts`) — what a call's tokens come to at the
price models.dev states for its model (`ModelDetails`, which also describes the
models in the pickers): cached tokens, cache writes, prompts past a length and
fast mode each at their own. An estimate for a call whose reporter states no
cost, made as the call is reported, so an attempt that is stopped or dies keeps
it; a cost its reporter states later takes it back in the same record, except
for a call that cost does not hold: a model marked unknown (`costLeavesOut`), or
a turn of a session resumed with no count kept (`neverStated`). Unknown,
never guessed and never zero, for a model or a kind of token models.dev has no
price for, a price that depends on more than tokens, or an endpoint of the
user's own (ADR-0017, U1).
*Avoid:* a table of prices kept by hand; *Avoid:* pricing the tokens Ordewell
estimates for an agent that reports none (`UsageRecord.estimate`), whose cost is
unknown unless the agent's own stated cost holds them (`costed`, goose).

**Usage totals** (`UsageTotals`, `PlannerUsage`) — the running sum of usage
records for the session. Token counts stay absent until some record reports
them; cost is kept per currency because two runners may bill in different ones
and no honest exchange rate folds them together. `costProvenance` keeps each
currency's cost kind, session billing and price basis. `costShares` reads a sum
by **payer** (`CostPayer`), and no surface adds two of them up: `charged`, on a
provider's bill or an API key (`$7.89`, `≈$7.89` for an estimate, and
`$7.89 charged` beside another); `subscription`, value at list price that one
covers (`≈$7.89 covered by subscription`); `list`, where nothing says how the
agent is signed in (`≈$7.89 at list price`); `stated`, a cost saved before that
was kept. `costs` is saved only where the reported cost and its provenance do
not say it already; an older mixed sum is read by its models' rows. The planner ledger and each attempt
keep `sessionBilling` as a runner-session fact, saved and broadcast even when
no cost is reported, for later budget and quota decisions. The fact belongs to
the source that stated it, so a planner switched to another backend before its
first cost is not shown as the old one's subscription. `bySubagent` holds each
research subagent's own share, which is already counted in `totals` — never
added twice. Surfaced as the one `usage` block, always last, which every
surface draws as the *Context fill* meter and the reported cost (`usageText`,
worded once in core) and never as a token count: the counts stay in the ledger,
the saved session and the broadcast.
The planner's ledger is saved with the plan and restored on load, but not its
runner's session count: a reloaded planner starts a fresh session seeded from
the transcript, so its first turn is counted from zero on top of the restored
ledger. Only the planner's in-process resume, after its process died between
turns, carries a count (`PlannerSession.sessionCost`).
*Avoid:* merging currencies; *Avoid:* a "grand total" that mixes the planner's
own calls in with per-subagent sums shown alongside.

**Context fill** (`plannerContextFill`, `ContextFill`) — how full the main
model's context is, drawn as what its last call left in it with its share of
the window when that is known: `ctx 61k (6%)`, `ctx 61k` while the window is
unknown (`<1%` under one percent), and nothing before any call was measured.
"Used" is the record's `contextTokens`, counted the way that runner's own UI
counts it so the meter reads what the user would see there: Claude Code's whole
prompt (uncached, cache reads, cache writes) plus the call's output; Codex's
"tokens in context window" (`totalTokens`, input plus output, reasoning
included as Codex's own UI counts it); OpenCode's
sum of input, output, reasoning and both cache counts; an API planner's prompt
plus completion. A record that states none is read by its prompt. A compaction,
or a cleared conversation (`compacted` record), resets it: the meter shows the
size the runner reported it left (Claude Code does) or nothing until the next
call (Codex, OpenCode), never the size before; it adds nothing to any total. One
that names the model the new context belongs to is measured against that
model's window; one that names none is about whichever runs now.
Derived only from the main model's own calls: a subagent runs its own model,
whose window says nothing about it, a session breakdown or a turn total
(`aggregate`) measures no prompt, and a model switch clears the meter until the
new model reports. A
reported window of 0 means "not known": the share is left out — never shown
against a guessed zero, and never kept. The window is the reporter's own; a
window any runner or provider reports is kept for the whole Ordewell session by
reporter and exact model id (`SessionWindows`), saved with the plan
(`contextWindows`), and known to every later stream of it — planner, task
attempts and continues — so a Claude Code task, whose runner states a window
only on a turn's last line, has one from its first call when anything in the
session reported its model's. A variant suffix is part of that id: a `[1m]`
model's window is never used for its base model, or the base's for it. A record
that states none is filled (`ContextWindowFill`), per record so a model change
mid-stream reads its own window: first a window known for its model, then the
runner's own model listing or the provider's own models endpoint. A task's
Continue starts from the window its session was last measured against. Never
from a table kept in Ordewell: neither known leaves the fill unknown.
*Avoid:* calling it a percentage when either half is unknown; *Avoid:* a window
table in Ordewell; *Avoid:* "the last prompt" for what it counts.

**Account limits** (`AccountLimitSnapshot`, `AccountLimitMonitor`,
`AccountLimitCollector`) — what a runner's own account has used of its plan's
windows (Codex's five-hour and weekly, say), read from the runner's account
protocol, never from usage records: Codex's over a short-lived `app-server`
(`account/read` with `refreshToken: false`, then `account/rateLimits/read`),
which opens no thread and no turn; Claude Code's over the `initialize` and
`get_usage` control requests, on a short-lived process of its own that keeps
the CLI's login but loads no settings, hooks, plugins, tools or MCP servers
and is never sent a message; OpenCode Go's with no process at all, from the
one login OpenCode would pay for a Go model with, read in place from
OpenCode's own store and sent only to OpenCode's fixed quota addresses
(ADR-0051). All run with the workspace's environment, as the planner and its
tasks do, so the account a workspace chooses (its own `CODEX_HOME`,
`CLAUDE_CONFIG_DIR` or OpenCode data directory) is the one read. One monitor per host owns every installed
runner's — enabled for tasks or not — and decides when each collector reads:
before the planner's first call, on a surface connecting when its last read
is over a minute old, on focus and on a configuration change, about once a
minute while the window has focus, and again when a reported window resets;
never two reads of one account at once. Model calls and task turns are folded
into the next poll, so without focus they read nothing.
A full read replaces what was known, every bucket and window; a sparse update
only asks for another read. A failure keeps the last read, marked `stale`,
only when the same account was seen signed in; an account or auth-scope change
drops it, and an answer that arrives after one is ignored. `signed_out`,
`unsupported`, `not_installed` and `unknown` carry no limits and draw nothing;
a window's share is drawn only as reported, so 0% is a reported 0, and a
service's throttle on the read is a failed read, never an exhausted window.
Each window keeps its own length (`5h`, `Weekly`, `90m`; `Monthly` for a plan
month, which has no one length; `Primary`/`Secondary` when none is reported)
and each per-model bucket stays apart. An account that meters one provider
only (OpenCode Go meters `opencode-go/…`) names it. The VS Code planner footer
draws only the confirmed planner runner's limits inline beside *Context fill*
(`Planner ctx 61k (6%)`) and its reported cost; an API or unknown planner draws
none. A provider-restricted account appears only for that provider's effective
planner model. A task log draws only its assigned runner's, live whichever
attempt is on screen, and of an account that meters one provider only while
that provider serves the task. Limits can stand alone before a context or
cost is reported. The footer stays on one line, clipping narrow labels; full
reset, plan and read-time details remain in hover and keyboard descriptions,
without expanding the footer or announcing passive reads. Never
saved, never restored as current, and never a reason to pause or resume work —
that stays with the *In-flight rule*.
*Avoid:* "usage" or "rate limit" for it; *Avoid:* summing buckets, or reading a
limit from token or cost totals.

**Subagent lifecycle** — a research subagent as a first-class block: announced
by `subagent_started` (brief and model), running its calls tagged with its
`subagentId`, ended by `subagent_finished` with an outcome
(`done | failed | stopped`) and the digest it handed back. The planner's
`spawn` tool call becomes the subagent's own block — the two never show as
separate rows. Usage is folded through the same events, tagged
`subagentId`. Persisted in the research log; a reload regroups child steps
under the subagent's block rather than duplicating them.
*Avoid:* "child session" for the concept (that is OpenCode's mechanism, not the
contract); *Avoid:* a finished subagent without an outcome claiming success —
omit or failed, never guessed.

**Queued prompt** — a message the user sent while a planner turn was in
flight, held and sent as the next turn's input rather than bounced (the
`ConversationBusyError` path stays for operations that would share the live
context, such as a Compaction). One module owns it:
`core/src/conversation/promptHold.ts`, a pure hold every surface keeps — the
TUI in its reducer state, the chat views on their host
(`ConversationViewHost`). What is held goes out **as one message**, the
prompts glued in the order typed: when the turn settles, or on a **send now**
(Ctrl+Enter, Cmd+Enter on macOS), which stops the turn in flight and puts the
input's text, if any, last. **Unsend takes the newest** back, and the planner
keeps running: into the input when it is empty, otherwise the prompt is
discarded. A stopped turn gives every held prompt back to the input, in the
order typed; a new or reloaded session drops them. Drawn after the
conversation, never in it: a prompt joins the conversation only once it is
sent. The rule is the same on every surface: the TUI's ctrl-s is the send now,
with or without a draft, and its Esc the unsend; a subplanner's chat holds and
sends the same way. Where the session is the daemon's, a prompt typed behind a
planner turn goes on to the **Planner queue**, which every client sees.
*Avoid:* "pending message" (that names the whole queue's existence, not one
entry); *Avoid:* treating unsend as cancel — nothing in flight is stopped; the
prompt simply never goes; *Avoid:* "queued prompt" for an input a **Live
planner turn** is still to take — core holds those, and no surface lists them.

**Supervisor** — the planner conversation that wrote the plan, taking turns
during the run it planned (ADR-0029, #27). Not a second model or process: its
notes are in the same `conversationHistory`, marked with their own message
`kind` (`supervisor`, and `wake_up` for the **Run update** it was given) so
surfaces style them apart from replies to the user. One module owns when it
wakes and how it fails: `Supervisor` (`services/Supervisor.ts`), fed run
events by **Run supervision** and batching them through `WakePolicy`. What it
may do is set by the run's **Supervisor level** and checked at the **Command
seam**.
It decides what to do next, never whether a task passed — verdicts come from
evidence. The run never depends on it: below Act a wake-up turn that still fails
after one restart, each attempt having waited out a network or provider failure
on the backoff (at the root's Act it is retried for as long as it takes),
leaves the run *unsupervised* (carrying on as Off, with a notice and a
note in the transcript; `runSettings.unsupervised` says why). What happens then
is kept on the plan, and the user's level set again lifts the stop and catches
the supervisor up on what it was never told. The user's Stop
stands it down until they start work again: it acts at Off, and what it held
waits on the plan for their next message or the first turn after their start. A
stop of one task holds back only what is about that task.
*Avoid:* "agent", "orchestrator" (the scheduler is `TaskOrchestrator`),
"autopilot".

**Supervisor level** — the **Run setting** **Off** / **Watch** / **Act**,
Watch by default, set in `/settings` (or `ordewell supervisor` headless;
ADR-0029, ADR-0030). Off: the planner speaks when the user writes or a task
reports a result the planner asked for (ADR-0037 R2). Watch: wake-up turns read
and suggest;
execution tools and plan edits are refused, with a note telling it to suggest
the action to the user. Act: wake-up turns may also run, stop, retry and skip
tasks (`skip_task`, with a reason; never Mark complete), message runners, deny
approvals or allow one the request classifier allows, answer checkpoints (never
approving an irreversible or outward effect), edit the plan task by task (a whole new plan is refused) and merge
(`merge_all`), without asking, inside the **Loop
guards**; a task it adds is approved to run, ops tasks included
(`addedBy: 'supervisor'`, with its origin recorded in the planner
conversation). A run holds its own copy,
`runSettings.supervisorLevel`, which the Command seam reads at each call. A
Act is the one setting that delegates (`actsForUser`, ADR-0078): autonomy picks
runner modes and **Autorun** whether a plan starts unreviewed. At Act no wait
is left for an absent person: it is settled in code, retried on a delay of a
minute doubling to half an hour, or refused. A tripped wake-up-rate guard pauses
the supervisor and it comes back at the same level; a failed supervisor below Act
lowers the level for the rest of the run. The user's `/settings` sets it, up or down, at once in the session it is
changed in, lifting such a lowering with the guards' memory kept. A run the
supervisor restarts itself, or a usage-limit reset resumes, keeps the level the
run had; a start of the user's copies the session's value afresh (see **Run
origin**). The root's **Mandate** reads it: Watch is `observe`, and Act adds
`steer`, `control`, `replan` and `merge`.
*Avoid:* "autonomous", "autonomy" or "auto" for it — those name the runner
permission modes and the Full/Guarded autonomy level (ADR-0001), a separate
setting; a Guarded session can have an Act supervisor.

**Mandate** — what a node may do without a person, and within what limits
(`Mandate`, ADR-0056): its **Grants**, what of them it may hand a child
(`grantable`), `autonomy`, limits, exclusions and effect rules. The root's is
derived on each read from today's settings (`rootMandate`) and never saved; a
child's is `narrow` of its parent's and its request, which can only narrow. A
turn the user opened has none: a person needs no mandate. What holds at a node
is read at each check through its `NodeAuthority`.
*Avoid:* "permissions" — those are a runner's modes (ADR-0001); a mandate gives
no capability, only authority.

**Grant** — one thing a node may do unasked, named in a **Mandate**: `observe`,
`steer`, `control`, `replan`, `approve`, `delegate`, `effect`, `research` or
`merge`. A command needs the one `COMMAND_GRANTS` names; the user's own controls
need one no grant gives. A subplanner, the actor a child plan's turns act as, has
its grants alone at the **Command seam**: allow or refuse, never ask.

**Main subplanner**: the **Child plan** of a **Delegated task** in the session's own plan:
depth 1. The user's *token limit* is each one's, for it and everything below it
(ADR-0056 M5); a finished one counts for nothing.
*Avoid:* "tree" for what the limit covers: a session has one tree and many of these.

**Budget ledger** (`services/TreeLedger.ts`, ADR-0056 M5): what each node of a tree has
spent, in tokens, cache reads included (`spentTokens`), and the *caps* over it: the user's
limit on its main subplanner (`personLimit`, null for no limit) and a budget a planner
wrote for it or for a node above it. A cap holds nothing back from the plans beside it. A
*raise* lifts a planner's budget, is a grant to its task, and never lifts the user's limit.
A live session holds an allowance under every cap over it, twice the largest call its node has
seen and a turn's twice the largest its subplanner has made, each within a floor of
200,000 and a cap of 1,000,000, and each cap keeps its subplanner a share for its
report. A planner's budget reached ends in that report; the user's limit reached
(`Task.atLimit`) saves the work and asks the user, Continue or Stop here. Only a child is
charged: the root's tasks and planner are not, and a flat run has no ledger. Rebuilt from
the **Event log** by the same fold that keeps it live, never from a save of its own.
*Avoid:* "quota", "credits", "cost": it counts tokens, and no money; "budget" for the
user's limit.

**Event log** (`EventStore`, `utils/treeEventLog.ts`, ADR-0058 S3) — one append-only
log per root, `tree-events.jsonl` in the root's session directory, behind a port. It
holds what crosses a level, each `TreeEvent` saying what was decided so a replay
decides nothing; deltas stay in the task logs. One line is one batch, so a batch lands
whole and a torn last line loses that batch alone. A tree's first carve opens it: a
flat run writes none.
*Avoid:* "task log" (one attempt's, ADR-0018), "execution log" (the plan's record of
commands at the seam).

**Node path** (`NodePath`, ADR-0058 S3) — `root/3/2`, a node's place in its tree, from
ids that are each a child's number under its parent and never change. So a move in a
plan rewrites no history.

**Delegation** — the **Run setting** that lets a plan hand a separable part of
its goal to a child plan (ADR-0055 D21): `delegationTokens`, the token limit of each **Main
subplanner**, 0 being off. `delegationUnlimited` says there is no limit, with a number above
0 left beside it that only says delegation is on; `subplannerLimit` reads the two. On by
default at 200 million, and read from the session's copy at each check, so a run keeps no copy of it. Surfaces call the control **Subplanners**: an on/off
switch with the limit as a row only while it is on. `delegationBudget` is the limit
the user last entered, kept while off and across restarts; it turns nothing on, and
the mandate reads `delegationTokens` only. Turning on takes the user's last choice, no limit
included, or else 200 million tokens (`turnSubplannersOn`), so nobody types a
number for it. Turning it on again asks for a confirmation that names that limit and says a subplanner
plans in Act with autorun and no person reads its plan; cancelling saves nothing. Every
surface shows the limit as one row, "Limit for each subplanner", with Change and No limit
and one line under it, in the words of `runSettingsText.ts`. It takes and shows millions of
tokens, refuses a chosen limit under 3,000,000, and warns under 30,000,000. A tree's depth is one more run setting beside it (ADR-0055 D19):
`delegationDepth`, the levels below the root, 1 to 4, and kept, like the
limit, while delegation is off. Nothing limits how many tasks a plan holds over its life, only what runs at once. The desktop's Settings puts **Subplanners** in
Advanced, with the limit and the depth beside it while it is
on, and says that a change applies to that session with the user's next message, which opens
its planner's conversation again (`Session.delegationPending` while it waits), and to no
other open session. The
TUI's `/settings` and `ordewell delegation` (`depth`) set the
same fields, the chat's Run block in the desktop and in VS Code too. Every build offers
it (`delegationOffered`, which a daemon's settings carry for its clients, and which each
surface reads instead of a constant of its own) unless the kill switch
`ORDEWELL_DELEGATION=0` is set: the limit is the user's switch. Only a
saved 0 is off, and only the user's own off writes it; a file without the field is on.
`delegationConfirmed` is still written beside a number for older builds, and nothing here
reads a number without it as off.

**Subplanner note** (`subplannerNoteAbout`, `claimSubplannerNote`, ADR-0055 D22) — the one
note that subplanners are on, to who may be billed per token (`mayBillPerToken`). It
shows beside the switch that turns such an agent on, or in the planner chat as a session
opens, once on each computer for each agent, and nothing waits for it.
*Avoid:* "warning", "confirmation" (it asks nothing).

**Delegated task** (`type: 'delegated'`, `models/Delegation.ts`, ADR-0055) — a
top-level task that holds a `goal`, not a prompt: its attempt is a **Child plan**. It
may carry a `budget`, a token cap below what it would share or a time limit, and, unless it is
`readOnly`, carries `protectedPaths`, the paths
its child may not change, relative to the repository and in any case (D7), and it needs a check: a task that depends on it directly and
is a read-only AI task or a read-only **Script task**, which a new attempt takes back
and which starts by itself once the task passes and it is ready, with no scheduler too.
An AI task whose runner this host cannot read counts as one, so the merge hold fails closed.
Neither a loop's check nor its body. It holds no slot (`child-plan`), and it passes only
on evidence: its child has settled and done work, that work is merged into its branch,
no protected path changed, and its subplanner called `task_complete` on the attempt's
token (D6). Its conflict is repaired by a plain runner in the mode its node's autonomy
gives, held to its protected paths (D14).
Its row (`delegation`, a `DelegatedRow`) is derived when a status goes out and kept
nowhere: where its child's tasks stand, what is left of the least that caps it across every child it
has had, and *stopping* while a Stop still winds its subtree down, though the task
already reads as not started (D16, D20).
*Avoid:* "subtask" (`subtasks` share their parent's plan, planner and branch).

**Child plan** — what a **Delegated task** runs: a Session of its own in that task's
worktree, its state under the root's (`ChildPlanSession` behind `ChildPlanRunner`, the
runner seam, ADR-0055 D3). Its plan is approved as it lands, and it merges into the
delegated task's branch by itself at its run's end, so only the root touches the
user's branch. A surface reaches it only through its root: `ChildDirectory` answers
for every plan below one, by the stable session id the tree's ledger names, and an id
it does not name is refused before anything is read (D20). A surface may read and
stream any of them. A person may message a live subplanner, and may message a task's
runner or answer a checkpoint the plan holds, by the task's exact id, as that plan's
subplanner's own command: it can do nothing the subplanner could not, and nothing falls
through to the root. One that has ended is view-only until its task is continued or
retried. The TUI opens one with `enter` on its delegated task and `esc` goes back up a
level; `/plans` narrows its plan pane to the subplanners. A Stop reaches all of it,
tombstone first, and resolves when it has gone (D16). A Continue reopens it and any
fresh attempt discards its run, its state staying under the root (D15, D17).

**Subplanner** — a **Child plan**'s planner: a harness planner on the runner its
delegated task names, in that task's worktree, Act with autorun inside its
**Mandate**. It writes no repository file. It has a planner's tools, `task_complete`
and `checkpoint`, on a token bound to the attempt, and it is parked between turns. Its
harness's own subagents are withheld unless its delegated task named `research`. Its
`checkpoint` answers at once and goes up one level as its delegated task's checkpoint,
which the root's inbox lists at depth one and a person may answer on the plan that holds
it, and the answer opens its next turn (ADR-0056 M8). A person's message wakes it or queues behind its turn, under the shared slot
limit, and carries nothing with it: it holds the actor and grants it had, and raises
no budget and approves no effect. The message stays with it unless it passes what is
relevant up itself (D20). A turn that ends with nothing running and no call gets one
reminder, and a second fails the attempt with a derived report. *Avoid:* "worker", "child agent" (a task's
runner is neither planner nor node); a subplanner never implements.

**Protected paths** — what a **Delegated task** names its child may not change,
accumulating down the tree: a change to one fails the verdict, and nothing lands. A
list the planner wrote, so a pass rests on it being whole (ADR-0055 D7).

**Merge hold** (`checksHoldingMerge`, ADR-0055 D9) — landed work of a **Delegated task**
whose check has neither passed nor been skipped keeps every merge but the user's from
running: at gates, at the run's end, a supervisor's `merge_all` and a child's own. Work
that has not landed holds nothing. It is no merge that stopped: the next tick after the
pass or Skip merges. The user's own Merge all is not held but asked: the seam answers it
with the checks it would go past, and merges only when the command carries `pastChecks`,
which every surface sends after a second question naming them. *Avoid:* "merge gate",
which holds a task until a merge has run.

**Run settings** — the user settings that say how a run is
started, watched and merged: **Supervisor level**, **Auto-merge at gates**,
**Autorun**, **Delegation**, the supervisor's retry limit (ADR-0030), the
wake-up read budget (`wakeUpReadBudget`), unused-session log cleanup
(`logCleanupDays`) and unused-session deletion (`sessionDeletionDays`; both in
desktop Settings > Advanced and `settings.json` only). The
budget has no row in the UI: it is set only by `ordewell supervisor reads <n>`
or in `settings.json`, never by `/settings`. Log cleanup is 60 days by default,
7 to 3650 whole days, or 0 to turn it off; it is one global value read by each
sweep. Session deletion is too, but off (0) by default, 30 to 3650 whole days:
it takes the whole session, so the desktop asks first, and the days count from
when the number was chosen (`sessionDeletionSince`) at the earliest. All of them
are saved in `settings.json` beside the Planned-with trailer, which is not a
panel value; the rows `/settings` shows are changed only by the
user there, a headless command, or `PATCH /api/settings`, never by the planner.
Every open session holds its own copy of the per-session values, seeded from
the file when it opens (`Session.runSettings()`); a change applies at once to
the session it is made in, and every other open session keeps the values it
opened with, its next run included. The file is the default a new session (or
one reopened after closing) starts from, so the last change made anywhere is
what the next session opens with. The Planned-with line, the log cleanup days
and the session deletion days are read from the file on each write or sweep, not
copied onto sessions or runs.
A run's own copy is `runSettings` on the plan, which only **Run supervision**
writes; the plan stores no other copy.
*Avoid:* "autonomy" or "autonomy settings" for them — *autonomy* is the
Full/Guarded level only; *Avoid:* "plan settings"
(they stopped being per plan).

**Run supervision** (`RunSupervision`, `services/RunSupervision.ts`) — the deep
module owning one plan's run supervision (ADR-0029, ADR-0030): the run's own
**Run settings** (`runSettings`), whether a run starts afresh or continues the
last (by its **Run origin**), the user's change applied to the run at once
(`apply`), the pause of a tripped wake-up-rate guard, the lowering of a failed
supervisor to unsupervised, the **Loop guards**' memory, the end-of-run
handoff an Act supervisor has first, and when that end stands for a follower
that cannot answer it (`run_concluded`, derived in `settle()` from state and
judged again on every change to it: below Act at once, at Act once the run has
ended, no wake-up turn is in flight or waiting and no retry is owed). It owns the `Supervisor`, which decides
when the planner wakes. The Session forwards run events to it and reads back
only the level; the scheduler reads the run's settings through one
`runSettings()` callback as it decides, and nothing is pushed to it.
*Avoid:* "supervisor" for the module — the Supervisor is the planner
conversation taking turns; Run supervision holds the run to its settings.

**Run state** (`RunState`, `packages/core/src/services/runState.ts`, held by
`TaskOrchestrator`; ADR-0034, ADR-0018 U1) —
where the full-plan run stands, as one value: *idle* (no full-plan run since
the plan loaded or the user stopped one; a task started on its own may still be
at work), *scheduling* (ready tasks start as slots free; a run waiting on the
user, a hold or a merge gate stays here), *held* (a usage-limit pause with a
reset to wait for holds it: it stays open and starts nothing new until the
reset, a *Resume now*, a retry, a skip or a move to another runner continues
it; it carries what it goes back to once released — *idle* for a task started
alone, *scheduling*, or *ended on a failure*), *ended on a failure* (every task
left is failed or blocked; a retry or a skip continues it) and *finished*
(every task completed or was skipped). It changes only by an event — schedule,
stop, load, continue, join, hold, release, end, reopen — through one pure reducer
(`nextRunState`). The Session changes the run through three verbs on the
orchestrator: `beginRun` (Execute with no open run: the run afresh),
`joinRun` (Execute during a run, a scheduled one waiting with nothing at work or
one a usage limit holds: the plan joins it, and a hold starts nothing until its
reset gives back the plan's run) and `adoptEdit` (a
planner's edit, reconciled into a run at work or awaiting a resume, else loaded
for the next run). `isScheduling`, `awaitsResume` and the plan status
(`running`, `completed`, else `approved`) derive from it. One
settle step (`settleRun`) decides, once nothing is at work and nothing can
start, whether the run goes on, is held, waits on the user or is over; only an
end closes the run and sends `execution_complete`. The review approval
(`isReviewApproved`) is kept apart: it says the user signed the plan off, not
where its run stands.
*Avoid:* "paused" for *held* (a task is paused on a usage limit; the run is
held), "stopped" for *ended* (Stop is the user's, and leaves the run idle).

**Run origin** (`RunOrigin`: `user` / `supervisor` / `limit-reset`) — who opened
a run, passed with the call that opens it, from the Command seam's actor down
to the scheduler's `onRunStarted`: a call of the user's or one made for them (a
planner turn they started, autorun), the supervisor's own, or a usage-limit
reset resuming what it paused. Only `user` starts a run's supervision afresh,
copying the user's settings and clearing the guards' memory; the others
continue the run before. Never inferred from what else is in flight: the user's
Execute while a supervisor's `merge_all` still merges is the user's.

**Autorun** — the **Run setting** that starts a plan when the reply that
submits it ends, approved as if the user had pressed Execute; off by default, set in
`/settings` (or `ordewell autorun` headless; ADR-0030). Either way the planner submits the plan with its
outline in one reply and still asks clarifying questions; with autorun off the plan stays a draft until the
user runs it, which is their one gate. It fires on a submission only — never on a session's load
or on the switch being turned on while a plan waits — and starts ops tasks too.
Work already live, a task the planner started with `run_task` in that reply,
joins it as one scheduled run in Full; in Guarded it does not, and a notice says why, as it
does whenever autorun cannot start a plan. It skips only a scheduled run already
going. A user's Stop after the submission withdraws its start, even one that
found nothing else to stop.
Independent of the Supervisor level and of Full/Guarded. Recorded as `run_plan`
with autorun as who asked. With autorun on and Full nobody is asked: a planner
turn, or a supervisor at Act, may start anything, a script task or `run_script`
included, on a first plan as on an approved one, and such a start makes the plan
approved; both settings are read at each start. An edit starts nothing by
itself. A task the planner adds in the user's turn is approved as its edit
commits when autorun is on, in Full and in Guarded alike, read as it commits; a
script task only where `run_script` would run it unasked, which holds of
autorun's own start too.
*Avoid:* "auto-execute", "auto-approve" (approval is a consequence, not the
setting), "autopilot".

**Wake-up turn** — a planner turn opened by a `WakePolicy` batch rather than by
the user: a task failed, waiting for input or approval, idle, a landing
conflict, an automatic Merge all that stopped or waits for an ops task, a usage-limit pause (one entry
per runner, however many tasks it paused), or the run finished, with passes
since the last wake-up as context. Events within `WAKE_DEBOUNCE_MS` of the first
one due at once join it; the run's end flushes at once; a **Held event** waits.
It has a timeout
(`WAKE_UP_TURN_TIMEOUT_MS`), a per-turn read budget from the **Run settings**
(`wakeUpReadBudget`, default 12, in place of a user turn's per-message read
cap), and the consent of the Supervisor level rather than the user's. A
crashed or hung one is retried once with the planner restarted from its saved
session id, and at the root's Act again after that on a growing delay; a planner
usage limit is waited out. Undelivered batches are
pending turns (`source: 'supervisor'`): a failed turn leaves them, a reload
replays them, and while the supervisor may not wake — unsupervised, stopped by
the user, or waiting on a limit — they ride with the user's next message instead.
*Avoid:* "notification" or "event" for the turn — the event is what woke it;
*Avoid:* "supervisor turn" for a user-started turn during a run, which follows
the user's consent, not the level's — even one that delivers a run update.

**Held event** (`wakeDue`; ADR-0057 R4) — a run event no one is waiting on: a
task failed, or went idle. It wakes nothing by itself, and goes with the next
wake-up, or once the plan says it is time: nothing can start without a decision,
its **Cohort** is done, a failure holds back work that would otherwise be ready,
or it reaches its maximum age, 80% of the planner's prompt cache TTL (read as
five minutes where the connector states none). A silence alone goes by the life
the account was seen to get, twenty minutes at most, and is dropped once it is
over. A pass is not held: it starts no
clock, and rides along.
*Avoid:* "debounced": that is the merge window, which only says what "at once" means.

**Cohort** (ADR-0057 R4) — the tasks with the same dependencies: what became ready
together. Tasks run one after another are each a cohort of their own.

**Run update** — what a wake-up gives the supervisor (`wakeUpDigest`): one
line per event that woke it, naming the task and a short detail (the verdict's
reason, the question, the request, the resume time), then a line each for what
rode along, within `WAKE_MAX_CHARS`; what does not fit is counted, with a pointer
to `task_query`. Never a log: the supervisor reads more with `task_output` and
`task_diff`. What it quotes of a task is labelled as that task's words: data,
not instructions (ADR-0057 R3). Kept in the transcript as a `wake_up` entry and
drawn as its own block; the **Level brief** is told after it and never saved.
*Avoid:* "digest" in user-facing text, and "summary" — a summary is what a
Compaction leaves.

**Level brief** (ADR-0057 R5) — what a wake-up turn is told of who it acts as and
what it may do: one per level, and one for a report owed to the user's turn. It
goes whole the first time a live context needs it, again whole once a compaction
or a replay may have taken it, and otherwise as one line on a change. It is
advice: the level is enforced at the **Command seam**.

**Live planner turn** — a planner turn taken at once, during a run too, while
running tasks carry on (ADR-0029). One module owns it: **PlanTurns**
(`services/PlanTurns.ts`), whose single entry `enqueue({ source, text, skills })`
takes every input after the opening — a user's message (`source: 'user'`), and
the supervisor's wake-up batches when they come (`'supervisor'`). Turns run
one at a time; inputs that arrive during one are taken together by the next,
in order. While a turn runs the scheduler starts nothing new
(`TaskOrchestrator.holdStarts`), nor does a force start queued behind its
dependencies; the hold goes when the turn ends however it
ends — landed, stopped, failed, abandoned with its plan — or when it has held
for `START_HOLD_TIMEOUT_MS`, after which the turn goes on without holding the
run. Its task edits apply as it settles, to tasks not yet started; an edit
aimed at a running or completed task is refused with what would be accepted
(`lockedTaskRefusal`: stop it first, or change it after it finishes; rearm a
completed one). A batch applies whole or not at all, as `applyTaskOps` always
has, so one refused op refuses its batch. A whole plan is refused while a task
runs, and the planner is asked for task edits. Inputs wait on the plan
(`pendingTurns`), saved as they arrive and dropped in the save that lands their
turn's outcome, so a reload keeps exactly what no turn answered for the next
input without opening a turn; a turn that fails drops the user's inputs but leaves a wake-up batch for the next turn.
The conversation's opening goal waits there too from the moment the planner
gate admits it (`PlanTurns.opened`), the opening's own to land and never the
queue's, so a session is saved, and listed, while its first turn runs; an
opening that fails or is stopped keeps the goal in the transcript, with the
failure after it, for the next message to answer. A
load also carries over the mid-run edits older builds queued
(`queuedMessages`).
*Avoid:* "pending plan edit" or "queued edit" for it — nothing waits for a
batch boundary; *Avoid:* "pause" for the start hold — running tasks are not
paused.

**Command seam** (`ExecutionCommands`, `Session.execute`) — the one core entry
point every execution action reaches the scheduler through: `run_plan`,
`run_task`, `stop_task`, `stop_run`, `retry_task`, `message_task`,
`answer_approval`, `merge_all`, `skip_task` (ADR-0029, #91), `run_script`
(ADR-0035: it adds a *Script task* and starts it in one step; only a planner
turn or the supervisor calls it), and the user's own controls, refused to anyone else: `force_start`, `mark_complete`,
`mark_not_done`, `interrupt_task`, a force send (`message_task` with `force`),
`force_send_queued`, `remove_queued`, `cancel_resume` and `approve_review`.
Resume now is `retry_task` from `session` on a paused task. An *Escalation*'s
answer reaches it through `answerEscalation`, the user's alone, as the existing
command for that wait.
It checks who asked (user, planner turn, supervisor), the Supervisor level,
plan approval and the loop guards, refuses with an actionable note worded for
who asked (a model's tools, or the user's controls), and records each action
in the timeline with who asked. A `CommandOutcome` carries a typed payload
where a surface needs more than its line: a queued message's id, a force
start's queued line, and the user's Merge all result with whether it closed
the run. The user's Stop with nothing to stop is an ok no-op, recorded nowhere.
VS Code's task cards, plan bar, command palette and task-log panel send every
control through it as the user and show a refusal's line as the seam worded it;
the chat adds no note of its own beside the timeline's line for the control.
The daemon takes the user's controls on one route, `POST /api/plans/:id/execute-command`
(`ApiClient.execute`), whose body is the `ExecutionCommand`: it runs the command
as the user and answers in its words, a refusal being the 400 carrying the
seam's line, and a task named in the command is resolved by the seam (an id,
`#order` or title). Core's `taskActionCommand` is the one table from a task
action to its command, for the TUI, the CLI and VS Code. Execute, Stop, review
approval, checkpoint answers, Merge all and a runner request's answers keep
routes of their own, as they answer more than the seam's line. The CLI sends the task as typed and prints the daemon's
line; the TUI adds no notice of its own beside the timeline's line, and shows a
refusal as the daemon worded it. No planner tool reaches into
`TaskOrchestrator` directly, and the **Mandate** is read here. Plan approval
is the user's: executing the plan approves every task in it, and a task the
user starts, retries or adds by hand is approved too (`approvedTasks` on the
plan, kept by `ApprovalRecord` and read through `Session.isApproved`); a start from anyone else is refused
for a task outside that set, and the scheduler starts nothing outside it
either (ADR-0035), so a task the planner added since *waits for approval to
start*. A start the seam lets through is approved before it acts.
Under *Autorun* in Full a planner turn or an Act supervisor needs none of this,
and its start makes the plan approved.
A task an Act supervisor adds is approved as its edit commits. A start a
planner turn asks for after editing that task in the same reply goes through
the seam at once, against the plan as edited (*Tool commit*); what it hands
the run waits for the turn's start hold. `merge_all` is refused in a
user-started turn — the user presses Merge all — and allowed to the supervisor
only at Act; so are `skip_task`, which needs a reason from anyone but the
user, and `answer_checkpoint`, which needs one to reject; a checkpoint that asks
for the user's judgement on an irreversible or outward effect is never approved
by the supervisor, which rejects it and tells them. The user's Skip, Merge all and checkpoint answers reach the
seam as the user.
`answer_approval` denies or escalates for anyone but the user, except that the
supervisor at Act may allow what the request classifier allows (its escalate
denies):
allowing would widen the mode the plan gave the task. The user's may allow,
allow for the task, or deny with a note.
*Avoid:* "command surface" — that is the set of user commands by name (slash
commands and `ordewell` subcommands); *Avoid:* "action API".

**Start admission** (`StartAdmission`, `TaskOrchestrator.admitStart`) — a start
asked for and not yet claimed: one waiting on its approval card, or one still
opening its run. Stop counts it as
live work, so `stop_run` is never refused, or answered "stopped", while one
could still start. The user's Stop bumps the *Stop generation*, and a start
admitted under an older one never takes its claim: it is kept as refused and
said as "Not done: stopped before it could start", and a card still asking is
cleared. A restart of an idle scheduler by Execute does not bump it. A claim
is taken under the admission its start was asked under, and its attempt keeps
it: a conflict repair follows on from that attempt under the same one, so a
Stop since withdraws it too.
*Avoid:* "pending start" for a task — a task waiting on its dependencies is
not admitted until someone or the scheduler asks to start it.

**Waiting for approval to start** (`waitsForApproval`) — an AI task not started
yet, in a plan the user approved, outside their approval record: the planner
added it since (ADR-0035). The scheduler leaves it, and every surface says it
"waits for your approval" — VS Code's card, with an **Approve all** button, the
TUI row (`f` approves it, `/run` approves all), `ordewell status` and `ordewell
run` (`force-start <id>` approves one, `run` approves all). The user approves it
by force-starting it, by running the plan while a run is under way (which
approves every waiting task and starts each as its dependencies finish,
without restarting the run), or by executing the plan. A force start approves
and never skips an unfinished dependency: the task is queued (`queuedStarts`),
and the answer names what it waits for; it does go past a failed dependency, one
blocked behind that failure, or the merge gate the user confirmed, but still
waits for what such a blocked one waits on, and for a planner turn's start
hold. A Stop withdraws a queued start, with or without a run. With *Autorun* on, a task the planner adds in the user's turn is
approved as its edit commits and never waits. Derived from the plan and its
record, never stored as a status.
*Avoid:* "awaiting approval" — that is a *Runner approval* a running task
waits on.

**Loop guard** — a check that stops an Act supervisor, or a subplanner, spinning, made where the
action executes (`services/LoopGuards.ts`): a retry limit per task
(`supervisorRetryLimit`, default 2) and no retry with the failed attempt's
prompt and model unchanged, at the Command seam — a start of a failed task is a
retry however it is asked for, a re-arming edit included, as is one of a task whose last attempt neither passed nor failed, while resuming a usage limit's pause is none, and a skip of a task
it retried counts against the same limit, which a pass of the task clears; no skip of a task its own edit adds in the same reply; no run,
retry or re-arming edit of a skipped task; no re-adding a task it removed or
reverting its own edit, on the edit path; and a wake-up-rate limit (`WAKE_UP_RATE`) in the
`Supervisor`, which pauses an Act supervisor whose wake-up turns are idle
(opened by nothing new, answering nobody) for 30 minutes, doubling to four
hours while no task passes, and resumes it at its level, with a far higher
ceiling on all its turns (`TURN_RATE`). A new question still opens a turn in
the pause, and below the root the plan above is told of it. What they remember
(`SupervisionMemory`, kept by **Run supervision**) lasts from the user's start
of a run to their next, and is saved on the plan (`supervision`, beside the
wake policy's undelivered events) so a daemon restart picks it up where it
was. Each refusal is a note to the model naming the guard and what would be
accepted; each tripped guard posts a supervisor message to the user, once. A subplanner is
held by the two retry guards and the wake-up rate, and asks the plan above, never a person.
*Avoid:* "rate limit" for the set — only one guard is about rate.

---

## Surfaces

**Surface** — a client that drives Ordewell: the **VS Code extension**
(webview), the per-command **CLI**, the **TUI**, and the **desktop app**. All of them consume the same
`SessionMessage` union and none holds orchestration logic, but they reach a
`Session` two ways. The CLI and the TUI talk to the **local daemon**
(`packages/web`, HTTP + WebSocket on `127.0.0.1`, with no frontend of its own);
the VS Code extension runs core's `Session` in-process and never connects to the
daemon. The desktop app drives the same shared daemon as the CLI
(ADR-0063). A session planned on one surface opens unchanged on another through the
saved-session store in `.ordewell/sessions/`, not through a shared transport
(ADR-0006).
*Avoid:* "web UI" — there is none; the web package is the daemon.

**TUI** — `ordewell tui`, the full-screen terminal surface (ADR-0006). Its core
is pure: `reduce(state, action)` returns `{ state, effects }` and `render(state)`
returns exactly one string per terminal row, so commands and layout are asserted
without a daemon or a tty. Only `terminal.ts` touches the real terminal.

**Task row view** (`taskRowView`, `core/src/taskRow/`) — what a row shows about
one task, decided once in core and drawn by both the TUI and VS Code: its
*status kind* (`TaskStatusKind`, including `quiet` — `in_progress` with a silent
runner, which VS Code words "Stalled" and the TUI marks "~"), the *row actions*
it offers (`taskRowActions`, differing by *placement*: a task or a subtask), its
ops and isolation state, and its merge gate. Task references are shared too
(`#2.1`, `#2 Deploy`). A **mark request** (`markRequestFor`) is the one reading
of Mark complete and Mark not done. Skip is not a mark: it goes to the
`skip_task` command, which ends the task as a *Skipped task* without vouching
for its work. A surface chooses words, glyphs and casing and nothing else; a row
state a surface needs and the view lacks is added to the view, not branched on
in the surface.
*Avoid:* "idle" (a silence guess, and the name of a state that is not this
one — see *Waiting for input*), "task card" (VS Code's component) and "task
line" (the TUI's) for the view itself — they are drawings of it.

**Task log header view** (`taskLogHeaderView`, `core/src/taskRow/logHeader.ts`)
— what an opened task's log says above its blocks, decided once and drawn by
the TUI and VS Code's task-log tab (ADR-0018, V1): the state word and its kind
(a settled task first, then a runner request waiting for an answer, a live turn
as `Working`, what an `awaiting_user` task waits on — its *AWAITING_LABELS*
reason, with a *Checkpoint* kind — then the store's own status, with a failed or
stopped turn named first), `Resumes at 8:10pm` while a usage-limit pause resumes
on its own, whether the composer continues or resumes the task in its saved
session (ADR-0018, K1), the usage rows for the attempt on screen (that
attempt's own numbers with the task total under a past one), and the runner
commands that attempt loaded. A surface paints and cases these and derives none
of them; an earlier attempt shows the commands it loaded, not the latest log's.
*Avoid:* "log status" for the view — the store's status is one input to its
state, not the state — and deriving a header word from `planStatus` in a
surface.

**Command surface** — the set of things a user can ask for by name. It is one set
with two spellings: a TUI slash command (`SLASH_COMMANDS` in `tui/slash.ts`) and
an `ordewell` subcommand (`COMMANDS` in `commands/registry.ts`), and
`commands/__tests__/parity.test.ts` fails if a name exists in one and not the
other without a stated reason. What differs is only how a target is named — the
TUI opens a picker, the CLI takes an argument, and a CLI command given no
argument prints the options the picker would have shown. There is deliberately no
`/plan` slash command: typing the goal *is* how planning starts there, and an
alias for it only shadowed `/planner` on tab-completion. `ordewell plan --goal`
remains, because it is the only non-interactive way in.

**Surface controls** (`SURFACE_CONTROLS`, `services/surfaceControls.ts`;
ADR-0030) — how each surface takes each action only the user takes (merge,
answer a checkpoint, run the plan, skip, force start, mark, revert,
interrupt, the queued-message controls, cancel a resume, compact): one row each for the TUI, VS Code, the desktop app and an unknown
surface, which names every surface's. The TUI's are slash commands and keys
(`/merge`). The surface is read from the live **Session lease**'s host
(`surfaceOf`). The planner hears its row in the **SURFACE AND SETTINGS** block of
its **Planner briefing**, and a refusal that tells it what the user does names
the action and that row's control. Starting a drafted plan is run on every
surface, since running it is what approves it: no row, help, menu or palette
names a plan-level approve, and `/approve` and `ordewell approve` are unlisted
aliases of run.
*Avoid:* "buttons" for the actions — the TUI has none; name the action, and the
control only as the surface's row words it.

**Catalog** (`catalog.ts`) — the one owner of the `/api/models` body's shape, for
every client of it. `normalizeCatalog` is what tags each model with the runners
that offered it, and that tagging is a rule rather than a formatting step: model
ids are scoped to the agent that listed them, so `runners` is what every
downstream scoping check reads (`runnerServes`, the allowlist guard, the
per-task model check). A second copy of the loop would be a second answer to
"can this runner spawn this id".
*Avoid:* reading `modelsByRunner` at a call site.

**Pane geometry** (`tui/geometry.ts`) — the one owner of how wide the panes are
and how the body is divided: `bodyMode` (`chat`, `side` or `stacked`),
`planPaneWidth`, `chatPaneWidth`, `stackRows`, `paneTextRoom`, `taskEditorRoom`,
`chatEditorRoom`. The plan sits beside the chat from 100 columns and under it,
at the full width, below that; with no plan the chat has the body to itself.
Both the reducer and the renderer ask it. They used to each
carry a copy and the copies drifted — the reducer wrapped an expanded task's
prompt at the terminal width while the renderer wrapped it inside the plan pane,
so `up` moved the caret to a position computed for a line twice as wide as the
one on screen.
*Avoid:* recomputing `cols - 4` at a call site.

**Pane layout** (`tui/layout.ts`) — the same idea one level up: the one owner of
what each pane's content *is*, and therefore how far it scrolls. `bodyRows`,
`bodyPanes` (each pane's measured rectangle on screen — what the renderer
paints into and the pointer, the page keys and the selection are clipped to),
`chatLayout`/`chatScrollMax`, `planLayout`/`planScrollExtent`, `helpLayout`.
`render.ts` paints, fits and joins what comes back; the reducer imports only the
bounds, and clamps every offset where it is written. The bug that produced this
seam was a dead zone, not a lost keystroke: the offsets grew unbounded (chat) or
against a deliberate over-estimate (plan) while the renderer clamped to the real
content, so every notch back the other way was swallowed until the counter fell
under the bound. `planScroll` is an **absolute** offset that persists across
arrow presses — the cursor walks inside the viewport and it scrolls only when
the selected task's lines would leave it (`revealOffset`); `null` just means it
has not been positioned yet. A page key or wheel notch scrolls first and drags
the selection along only as far as keeping it on screen needs.
*Avoid:* estimating rows-per-task, or clamping a scroll offset only at paint time.

**Effect** (TUI) — a description of work the TUI wants done (`setModel`,
`taskAction`, `loadSessions`), returned by the reducer and executed by
`effects.ts` against `ApiClient`. Results come back as **actions**. *Avoid:*
calling these "commands" — a **slash command** is what the user types; the
effects it produces are a separate layer.

**Daemon contract** (`packages/core/src/daemonContract.ts`) — every HTTP body the
local daemon sends, as types in core: one response type per shape, plus
`ErrorBody` and its `DaemonErrorCode`. The routes build their bodies against it
(`satisfies`), `ApiClient` reads them back, and the TUI's `OrdewellApi` and the
catalog's `RawCatalog` derive from it, so a field changed on one side fails to
compile on the other. It lives in core because both packages already depend on
it; the CLI must never import the daemon's runtime. A refusal travels as a stable
`code`, mapped from core's typed errors (`SessionNotFoundError`, `NoPlanError`,
`AlreadyExecutingError`, `ConversationBusyError`, `PlannerTurnStoppedError`, …) in one table
(`routes/errors.ts`) and surfaced to callers as `DaemonRefusal.code`. The REST plan
is the session's own plan state, not the `SerializedPlan` a socket carries.
`PATCH /api/settings` also answers `switchRecall` — which model a planner switch
landed on and why — only when the write changed the planner.
`daemonContract.test.ts` drives `ApiClient` against the real `createApp` and
`OrchestratorPool`.
One row per route lives beside it in `DAEMON_ROUTES` (`daemonRoutes.ts`): method,
path, query keys, whether it is a planner turn, and the request and response
types. `ApiClient` builds every HTTP call from a row, encoding each path
parameter once, so an id holding `#`, `/` or `?` reads its own session; the
desktop's `callDaemon` is typed by the same row, and its allowlist
(`RENDERER_ROUTES`) picks rows from the table rather than widening with it. A web
test holds the daemon to the table. A session id names a session only within the
workspace that holds it: a route, a socket and a load from another workspace is
refused or closed, and a socket hears only the workspace it named.
*Avoid:* branching on a daemon error's message text — the message is for display,
the `code` is the contract. *Avoid:* a hand-written response type in a client or
route; add it to the contract.

**Daemon revive** (`EffectDeps.reviveDaemon`) — the TUI's answer to a server
that went away mid-session. `ensureDaemonOwned` runs once, at launch, but the
TUI outlives its daemon in every direction: the daemon crashes, another client
runs `ordewell stop --server`, a rebuild is followed by a manual restart.
Before this, the first refused connection ended the session — every later
action reported `connect ECONNREFUSED 127.0.0.1:3742` and nothing brought it
back. `runEffect` restarts the daemon and replays the effect exactly once.
*Avoid:* widening the retry past `isConnectionRefused`. Refused at the
handshake is the one errno that proves the request was never delivered, so
replay cannot be a second execution; `ECONNRESET` and `EPIPE` can arrive after
the server read the request, and retrying those starts a second run.
*Avoid:* a revive that prints. It runs with the full-screen frame on the
terminal, so `startDaemon` takes `quiet` — which also makes it throw where it
would otherwise `process.exit`, since exiting drops the user out of a
full-screen app with a half-restored terminal.

**Settings write order** — the daemon accepts a settings change *before*
`.env` records it (`persistAfterDaemon`). The reverse looks harmless and is
not: `.env` is the disk, and a failed call left it holding a choice neither the
daemon nor the screen ever saw. A planner switch writes `AI_PROVIDER` with
`ORCHESTRATOR_MODEL` and `ORDEWELL_PLANNER_EFFORT` set to whatever the daemon
resolved — the backend's remembered model, its catalog default, or nothing — so
one refused connection would have persisted a provider paired with the model of
the backend it just left, and the next daemon started from that file, silently,
with the TUI still showing the old planner. What `.env` holds is the *default
planner choice* a new session starts from; a session's own choice is saved with
its plan (ADR-0085).
*Avoid:* `setEnvVar` before an `await api.*` in an effect.

**Adopt** (a session) — register a session persisted in `.ordewell/sessions/`
with the running server's `OrchestratorPool`, via `POST /api/sessions/:id/load`.
Reading a session (`GET /api/sessions/:id`) yields its plan but no orchestrator;
only an *adopted* session can be executed or edited. Re-adopting a session that
is already live is a no-op — the in-memory session wins over the file, because
`Session.loadPlan` would otherwise clear its execution log (ADR-0006).
*Avoid:* "load" alone for this — the TUI's `/sessions` and `ordewell sessions
load` both *read* and *adopt*, and the distinction is what the bug was.

**Desktop app** (`packages/desktop`; ADR-0063) — the Electron surface: a client
of the shared local daemon on port 3742, which it attaches to or starts and
owns. It is not a host and holds no session lease. One window shows one
workspace on one machine (see **Remote window**), and its UI is the one in `packages/ui` that the VS Code webview also
draws. Its design is `docs/desktop/design.md`.
*Avoid:* "Electron host" (the daemon is the host), "GUI", "web UI".

**Daemon bridge** (`window.ordewell`, the preload; ADR-0063 H4) — the desktop
app's one channel from its renderer to anything outside it: a fixed set of named
calls that its main process checks and turns into daemon requests carrying the
bearer token, plus frame subscriptions, the terminal, dialogs and the folder
picker. The renderer never holds the token and never names a URL.
*Avoid:* "IPC" alone (it is one fixed bridge, not a general channel), "API
client".

**Version handshake** (`GET /api/server`'s `version` and `contract`; ADR-0063
H3) — the check a desktop app makes before driving a daemon: the same `contract`
number attaches whatever the patch version, and a different one, or none, is
not driven and offers a restart with the app's own daemon.
*Avoid:* "version check" (that is the daily check for a newer release,
ADR-0048).

**Needs you** — the label the shared UI gives the *inbox* of escalations: the
title-bar badge and its popover, and the head of the Plan sidebar. Each entry is
one *Escalation*, answered through `answerEscalation` like everywhere else.
*Avoid:* "notifications", "alerts", "inbox" in the UI's own text (it is the
word for the list, not the label).

**Plan list** (`planList`, core's `taskRow`): how every surface shows a plan
under way: four groups, *Needs you*, *Running*, *Next*, *Done*, each task in
exactly one, a **Subplanner**'s row among them. *Needs you* is read off the
run's *escalations*; *Running* counts every task and subtask that runs, also
under a row that needs the person. Before anything has started a plan keeps its own order.
*Avoid:* a surface's own ranking, "attention list".

**Plan graph tab** (`layoutGraph`, the desktop's `views/graph`) — the desktop
app's picture of a plan, in the tab *Graph*, pinned beside *Planner* from the
session's first plan on. A row is a *chain*: tasks not over that wait for each
other, rows in the **Plan list**'s order. What is over, and what is far off, is
a *count* that opens as a list. *Now* starts at the present work; *Whole plan*
gives each *stage* a column, a task's stage being one past the latest of its
dependencies. Cards stand by the *arrangement*: how the plan stood when the
graph last put itself in order, which it does only at a *calm moment* (the
window hidden, or untouched for a minute, two more at most while tasks keep
changing), so nothing moves while somebody looks.
*Avoid:* "Plan graph" alone in core (that is the module `PlanGraph`); "lane",
"swimlane" for a row; "collapsed" for what is counted.

**View scope** (ADR-0064 R2) — which tree a host's file and git reads look at,
per repository: `checkout` (the *user's checkout* on disk), `integration` (a
run's integration branch, read from git objects) or `task` (a task's worktree
while it exists, otherwise its branch). Only the checkout is editable. A scope
that no longer exists answers `gone`. The desktop app's *scope switcher* in the
title bar picks it.
*Avoid:* "scope" alone (a *Scope* is a delegated task's declared paths,
ADR-0057), "context", "view mode".

**User principal** (ADR-0064 R1) — the person at a surface, holding the
daemon's bearer token, for whom the daemon reads files and git (ADR-0064) and
performs *user git actions* (ADR-0062). Their reads are bounded by confinement
to the workspace, not by the planner envelope, which bounds a model.
*Avoid:* "the user's planner", "unsandboxed".

## Remote control

**Remote control** (ADR-0084; `docs/remote.md`): another machine driving a
session over the system's `ssh`, as one more client of the daemon on the machine
whose folder the session works in. That machine keeps the session lease and the
run; the other one disconnecting ends only its connection.
*Avoid:* "remote execution" (nothing runs on the connecting machine), "sync",
"sharing" (nothing is switched on or copied).

**Machine doing the work** and **connecting machine**: the two ends. The first
holds the folder, the daemon and the runners; the second shows them.
*Avoid:* "server" and "client" for the computers (a **Surface** is the client),
"host" for the first one where it could mean a session's **live host**.

**Forward** (`forwardToDaemon`, `core/src/remote/connect.ts`): the `ssh -L` from
a loopback port on the connecting machine to a daemon's loopback port on the
other. The daemon's routes and admission are unchanged; the client names the
daemon's own port in `Host` and presents the token it read over `ssh`.
*Avoid:* "tunnel server", "relay" (a relay is a later, separate thing).

**Remote shell** (`RemoteShell`, `core/src/remote/`): every command Ordewell
runs on the other machine, as `sh` (`POSIX_SHELL`) or PowerShell
(`WINDOWS_SHELL`). A new remote command is written in both.
*Avoid:* building a remote command anywhere else.

**Remote window**: a desktop window on a folder of another machine, marked
*On \<host>*. Every daemon call goes to that machine, and no action in it runs or
opens anything on this one, apart from a clicked web link, the clipboard and
notifications. A Windows machine reads *(preview)*.
*Avoid:* mixing machines in one session list.

**Remote join** (`readRemoteHolder`, `core/src/remote/holder.ts`; ADR-0063 H8):
the desktop app's join of a session that a live host on the other machine holds,
a TUI's daemon included. The lease and the holder's token are read over `ssh`,
and the holder is reached by its own **forward**. The holder keeps the lease.
*Avoid:* "take over" (that moves the lease).

**Kept daemon**: a TUI's private daemon that outlives its TUI, on macOS and
Linux, because the person chose to keep a live run or the terminal went away. It
exits once idle, and a later `ordewell tui` in the folder *rejoins* it.
*Avoid:* "shared daemon" (that is the one on port 3742).

**Planner queue** (`planner_queue` frame; ADR-0084 M8): the messages waiting
behind a planner turn that the daemon holds and every client of the session
shows. Any client may remove one; a Stop takes back only the stopping client's.
*Avoid:* "queued prompt" for it (that is one surface's own hold).

**Plan revision** (`planRevision`, `services/planRevision.ts`): a fingerprint of
what an edit may change in a plan. An edit that names an older one is refused
(`plan_outdated`) and the newer plan shown; nothing is merged.
*Avoid:* "version", a counter, treating a task's status change as a new
revision.

**Presence**: which other machines are connected to a session, told only to
clients on the **machine doing the work** as *Controlled from \<machine> · N
connected*. **Disconnect** closes that machine's connection; it does not lock it
out, which removing its SSH key does.
*Avoid:* "users online", counting windows (it counts machines), "block" or
"revoke" for Disconnect.

**Machine label** (`MachineLabel`, `core/src/models/Machine.ts`): the name of the
machine a planner message, approval or plan edit came from, kept in the session
and shown in the chat for a machine that is not doing the work. The client says
its own name, so it is a label, not an identity check.
*Avoid:* "user", "author" (it names a computer).

**Phone channel** (`PhoneChannel`, `core/src/remote/channel/`; ADR-0090): what a
paired phone and its computer say inside their Noise session: the daemon's own
routes and session sockets, several at once. Each call or stream on it is an
**exchange**, numbered by the phone. A stream that breaks starts again from the
daemon's snapshot.
*Avoid:* "tunnel" (no HTTP or socket bytes pass), "resume" for a stream opened
again, "phone API" (there is no second one).

**Typed code** (`makeTypedCode`, `sealUnderCode`; ADR-0088): twelve characters that
stand for an open pairing invite, shown under its QR code for a phone with no camera
at hand. The computer leaves the invite at the relay's **code desk** (`CodeDesk`),
sealed under a key only the code gives; the phone takes it from there and pairs as if
it had scanned.
*Avoid:* "PIN", "confirmation code" (nothing is compared), "pairing code" for the
typed one alone (the QR code is one too).

**Relay link** (`RelayLink`, `web/server/phone/`; ADR-0088): the computer's one
connection to the relay, held by whichever of its daemons holds the **link
lease** (`link.json`), and what each paired phone reaches that daemon through.
None while **Remote access** is off.
*Avoid:* "tunnel", "phone server" (the daemon dials out and listens on nothing
new), "session lease" for the link's.

**Remote access** (`RemoteAccess`, `web/server/phone/`; ADR-0088): the switch for
whether this computer connects to Ordewell's relay, off until a person at it turns it
on, and one for all its daemons (`remote-access.json`). `ORDEWELL_RELAY_URL`, where it is
set, decides instead.
*Avoid:* "relay setting"; for SSH, which is *remote control*.

**Push desk** (`PushDesk`, `relay/src/pushDesk.ts`; ADR-0088): the relay's record of
which computer may notify which phone, a row for each **push credential**. It holds the
credential's hash and never a notice.
*Avoid:* "notification server"; "push" alone, which in this file is git's.

**Setup helper** (*Set up a new machine…*; `core/src/remote/setup.ts`): the
connecting machine's side of SSH setup: a key, its copy at `ssh`'s own prompt, a
`~/.ssh/config` alias and a test. For the other machine it shows steps only.
*Avoid:* "pairing".

## Platform

**Launch plan** (`utils/launch.ts`) — the answer to "how do I start this agent
CLI on this OS", shared by structured runners, harness planners and model
discovery. `planDirectLaunch` serves every `spawn` caller and is identity on
POSIX: execvp already searches PATH. Windows resolves PATH × PATHEXT in order:
a native executable, a batch shim through `cmd.exe /d /s /c` with verbatim
arguments, then a PowerShell shim through `powershell.exe -File` (ADR-0010). A
batch shim npm wrote is no route of its own: the Node script or program it names
is started directly, as a native executable is.
*Avoid:* calling `spawn('claude', …)` directly on Windows; CreateProcess does
not perform PATHEXT lookup. A batch command line needs the outer quote pair
that `cmd /s /c` strips. Capacity does not reorder the routes: an overflowing
batch shim still raises, whereas a line break may fall through to PowerShell.
PowerShell shims are considered even when PATHEXT omits `.ps1`.

**Runner install probe** (`RunnerInstallation`, `isInstalled`) — how a host
decides which runners are on this machine before any surface offers one: the
runner's `<command> --version` over the augmented PATH, a clean exit meaning
installed and a throw meaning not. A runner with no command (`inProcess`, the
**Built-in runner** on one provider) is installed without a probe, exactly while
its provider is configured, read afresh on every look and never cached, so a key
set mid-session lists it at once. The verdict is shallow on purpose — it says
the binary answers, never that its login works; that is the **Runner auth**
verdict beside it. An *installed* verdict is trusted between refreshes; a
*missing* one also expires on its own, and `refresh()` forgets every verdict, so
a CLI installed, upgraded or removed while the daemon or the extension host runs
is offered, or refused, without a restart (ADR-0038). A runner the probe finds
installed but Ordewell cannot start — a CLI with no directly spawnable file, or
an ACP agent below its profile's `minVersion` — is unavailable, not missing: it
stays in the runner list with its reason ("found X, needs Y or later"), and the
surface shows it disabled (ADR-0009, ADR-0060).
*Avoid:* "health check" — that is the **Attach state** a runner reports about
itself, not this probe of ours.

**Runner auth** (`runnerAuth.ts`, `RunnerAuth`) — what a runner's own status
command says about the user's login: `signed-in`, `signed-out` or `unknown`. The
manifest declares how to ask and how to log in (`RunnerAuthSpec`: `statusArgs`,
`loginArgs`, an optional `signedOut` line and an optional `read`), so a surface
runs the command the agent's own CLI would; `claude auth status` and `codex login
status` are the built-ins, and OpenCode declares neither and is therefore always
`unknown`. The probe runs with the same augmented PATH and per-workspace
environment as the planner spawn (ADR-0016), never reads a credential, and
answers `unknown` — not signed out — for a timeout, a failed spawn, an
unparseable answer or a reader that cannot judge one: only the runner can say its
user is logged out. `unknown` never blocks and is never flagged, because an
older or offline CLI, a custom provider with its own key and a changed output
shape must not cost work that will succeed. `signed-out` rides beside *usable*,
never inside it: the agent stays listed, enabled and choosable, is flagged, is
not offered to a planner as a runner (left out of `list_runners`, `list_models`
and what a plan may assign, with the reason `Codex: signed out, not offered
until signed in`) until its check reads signed in, and a planner
turn is refused before it is sent with the *login command* the manifest declares;
the TUI's `/login` (or `/login <runner>`) and VS Code's Log in run that command
in a real terminal and then ask again, and naming another agent signs it in
without moving the planner (ADR-0052). The verdict is recorded per runner and
workspace for the synchronous planner gate and cached 30 seconds; a runner-list
refresh asks again (ADR-0038). A failed turn's own words are read through the
same spec, so a stale signed-in verdict is corrected rather than repeated. A
**Built-in runner** has no status command and no login: listed only while its
provider is configured, it is always `signed-in`, so it is never flagged and
never offers a Log in (ADR-0070).

**Sign-in wait** (`waitForSignIn` in `services/signInWait.ts`) — how every
host waits for one agent's login it started: the TUI's `/login`, VS Code's Log
in and the desktop's chat and launcher login terminals. Its port is the login's
end (an exit code, a signal or a closed terminal), the agent's status command,
the recheck and a clock. A status command is asked every two seconds while the
login runs, except where the login holds the host's own terminal (the TUI), and
a failed ask is no answer; the wait ends signed in, at the login's end, at five
minutes (none in the TUI), or cancelled. An exit 0 is rechecked
(`recheckRunnerSignIn`), and only that answer signs it in; any other end keeps
the blocker unless one last look at the status command says signed in.
`describeSignInOutcome` is the one set of words for its outcomes; each host
only renders them (ADR-0052).
*Avoid:* a host's own poll loop or its own words for how a login ended: that is
how VS Code came to give up at the first failed check while desktop retried.

**Well-known bin dirs** (`utils/shellPath.ts`, `wellKnownBinDirs`) — where a
runner might be, when PATH does not say. On Windows there is no login shell to
query, so this list is the entire safety net, and a directory missing from it is
a runner the picker greys out while the user looks at the install that just
succeeded. It covers the PowerShell one-liner installers (`~\.local\bin`,
`~\.opencode\bin`), the Node package managers (npm, pnpm, Yarn, bun — no shared
prefix), the Windows package managers (Scoop, Chocolatey, WinGet `Links`), and
Volta's Windows home. Pure in `(platform, env, home)` so a Linux box can pin it.
*Avoid:* assuming a POSIX location transfers. Volta is `~/.volta` there and
`%LOCALAPPDATA%\Volta` here; `WindowsApps` holds MSIX aliases only and is not a
substitute for WinGet's `Links`.

**Research shell** (`services/researchShell.ts`) — the interpreter the planner's
`bash` tool runs in, and the **dialect** it will be read as. POSIX resolves to
`{ file: null }`, meaning "use `shell: true`", unchanged. Windows looks for the
POSIX shell Git for Windows ships — so `AUTO_COMMANDS` (`ls`, `cat`, `wc`,
`grep`, `find`) works as written instead of needing a second Windows vocabulary —
and falls back to cmd.exe *while saying so*. `C:\Windows\System32\bash.exe` is
excluded deliberately: that is the WSL launcher, whose `/mnt/c/...` view would
make every workspace path name a different file than the one confinement checks.
Git Bash also reads a path its own way, by its mount table (`/c` is `C:\`, `/tmp`
the temp folder), and the shell's `hostPath` is what path confinement reads a
command's paths through.
*Avoid:* treating the shell choice as an adapter detail. `BaseFileSystem` owns it
because `classifyCommand` has to be told the same answer.

**Dialect** (`shellLexer.Dialect`) — what the interpreter that will run a
command treats as syntax: escape character, whether that escape survives inside
quotes, quote characters, expansion syntax, stripped executable extensions.
`escapeInQuotes` is load-bearing — cmd.exe reads `^` inside a quoted run as an
ordinary character, and honouring it as an escape let `echo "a^"b^" & del x"`
classify `auto` and run. Keyed to the **interpreter, not the OS**, so a
Windows host with Git Bash classifies as POSIX. Lexing cmd.exe input with POSIX
rules inverted specific answers rather than merely blurring them — `\` is an
escape in `sh` and a separator in cmd, so `rg pattern C:\repo\src` tokenized to
`C:reposrc` and failed containment against the workspace it named.
*Avoid:* a `platform` parameter here. The question is which language, and a
Windows box can answer POSIX.

**Planner sandbox** (`services/sandbox/`, ADR-0011) — the OS sandbox every
command of the planner's shell runs in, beneath the classifier: Seatbelt on
macOS, bubblewrap on Linux, none on Windows. One profile for every command the
classifier allowed: the host readable, the planner's *scratch directory*
writable, and the network only for a command that was approved; an `auto` one
has none, nor the local services that would act for it (on macOS but
launchd). A *sealed run* has a stricter profile of its own. A `SandboxBackend` (`probe`, `wrap`) turns the *research
shell* and a `SandboxProfile` into the launcher to spawn, with the command
appended last, so the string classified is the string that runs; a backend
refuses a profile it cannot enforce. Probed once per process; where it cannot
start, commands run on the classifier alone and the session says so once.
Separate from Codex's *Sandbox probe*, which asks whether Codex's own sandbox
starts. *Avoid:* "container" — sandboxes share nothing and need no daemon.

**Scratch directory** — the directory a profile's commands may write, set as
their `TMPDIR` (and the `HOME` of a *sealed run* and a *native shell*): made
under the OS temporary directory on that profile's first command, private to
the user, and removed when the session ends or resets (or by the next process,
when the one that made it was killed). A session has one per profile, with the
caches read commands write as a side effect (npm's, Go's, the XDG cache root)
inside it, so nothing a sealed run writes takes effect under a wider profile
(ADR-0036 S8). A sealed run keeps intermediate files in its own for the
session's later sealed runs. *Avoid:* "workspace" — the workspace is read-only
to the planner.

**Sealed run** (`PlannerShellSandbox.launchSealed`, ADR-0036) — a planner
command run where it can compute anything and change nothing, so that no
classifier has to vouch for it: the workspace read-only (a throwaway overlay on
a bubblewrap that has one), its own *scratch directory* writable and its `HOME`,
nothing else readable but the system's executables, libraries and minimal
configuration (and for a child plan, whose workspace is a task's worktree, the
git directories and installed packages of the checkout it was cut from), no network, none of the host's environment beyond `PATH` and
the locale, a `/tmp` of its own, limits on processes, memory and wall time, and
dying with its parent. That holds as written on Linux. On macOS three things
no Seatbelt rule closes stay open to it: what the user's other processes hold
in their command lines and environments, their launchd jobs, and the shell's
here-document files (ADR-0036). A command runs sealed when the planner passes
`sealed: true` to `bash` or `run_command`, or when the envelope would refuse it
without asking anyone: the classifier's `refuse`, or the `allowlist` approval
mode's. A research subagent runs sealed what would have asked, and so does a
*read-only task*'s `run_command`, with the task's worktree writable and a
scratch directory of its own (ADR-0046). A `!` allowlist
exclusion and a denial given on the card still refuse; where no sandbox can
hold one, a refusal stays a refusal. Its result starts with `[Ran sealed`,
which the research timeline turns into a mark on the row. *Avoid:* "safe mode",
"dry run" — the command really runs, against the real workspace, and only its
reach is cut.

**Native shell** (`services/sandbox/nativeShellLauncher.ts`, ADR-0036 N1–N6) —
a harness planner's own shell, let through only by the user's opt-in
(`ordewell.plannerNativeShell` / `ORDEWELL_PLANNER_NATIVE_SHELL`): Claude
Code's `Bash` and `Monitor`, or OpenCode 2.x's `bash` and `shell`. Ordewell
names its launcher in the harness's own spelling — `CLAUDE_CODE_SHELL_PREFIX`,
or `SHELL` plus the config layer's `shell` — and every command runs through it
in the *sealed run* profile with the network (N3) and a *scratch directory* of
its own, so the workspace stays read-only and the keychain and the user's credential files stay out of reach;
that network stops at the machine itself, with loopback and local Unix sockets
refused, since the harness's own server and Ordewell's daemon listen there;
the planner's process starts without the user's credential variables (N2.2)
and keeps the harness's own login (N3). Each command is a `bash` step, and an
OpenCode `shell.created` that names another shell fails its call. Off by
default and never a repository setting; offered only on versions checked live
(Claude Code 2.1.304–2.1.x and OpenCode 2.0.32–2.0.x, on macOS), so OpenCode
1.x and Linux keep `run_command` alone, and Codex already has its own shell.
*Avoid:* "sandboxed shell" for the harness's own shell tool — the shell is the
harness's, and Ordewell only puts its launcher and profile around it.

**Kill tree** (`utils/processTree.ts`) — the one way an agent process is stopped.
On POSIX a runner is spawned as the leader of its own process group
(`spawnInOwnGroup`), and SIGTERM → SIGKILL goes to the whole group: signalling
only the direct child left the shells, MCP servers, test runs and dev servers it
started running after Stop. Having left the terminal's foreground group, a
runner no longer hears Ctrl-C, so the host passes SIGINT/SIGTERM/SIGHUP and its
own exit on to the groups it leads. Windows has no signals and the direct child
may be a cmd.exe shim rather than the agent, so `taskkill /T` walks the tree;
without it "stop" terminated the shim and left the agent running, still holding
the workspace and the subscription. One limit follows from how a runner is
started. A detached runner is a session leader (`setsid`) with no controlling
tty, so anything it does that opens `/dev/tty` — a password or confirmation
prompt — fails rather than prompting. A leader's exit does not end its group: a
crashed runner leaves shells and dev servers behind, so the group is kept until
it is empty and Stop and host teardown still reach them. After the leader exits,
the SIGKILL follow-up is sent only while the group still has members, since an
empty group's id may have been recycled.
*Avoid:* `proc.kill('SIGTERM')` at a dispose site — or a bare `proc.kill()`,
which was the last one left, in `ModelDiscovery`'s Codex app-server probe.

**Probe supervisor** (`posixProbeSupervisor.ts`, `windowsProbeSupervisor.ts`) —
what a discovery probe (`discoveryExec`) runs under, so that ending the probe
ends what it started, the command's exit included. On POSIX it is a shell that
leads the probe's process group and outlives the command, so its unreaped PID
proves the group is the probe's, with a watcher in the group that ends it when
the host's pipe closes, the host's death included (ADR-0080). A descendant that
leaves the group is out of its reach. On Windows it is one long-lived
PowerShell per host that holds a kill-on-close job for each probe (ADR-0078).
*Avoid:* "supervisor" alone, which is the planner's role over a running plan
(ADR-0029).

**Platform support** — the VS Code extension, the TUI and the local daemon run
on Linux, macOS, and native Windows. Runner execution needs no tmux or per-task terminal windows
(ADR-0025). Until the user sets up Codex's own Windows sandbox, a Codex change
task runs read-only by Codex's account and its approved writes run unconfined,
which the task says. A Codex planner on Windows plans with its own shell off,
since Codex's sandbox there cannot keep a command off the network. Three things
about Windows are explicitly unverified rather than claimed — what Codex's
Administrator sandbox enforces for a change task, and, for a shim npm did not
write, `%VAR%` expansion on the cmd.exe route and a `"` on the PowerShell one.
Argument fidelity through an npm shim and on the PowerShell shim route was
measured on a Windows host. On Windows the TUI's mouse and paste need Node
22.17 or newer, and it says so on an older one. See ADR-0010.
