---
status: accepted
amends: ["0063", "0076", "0084"]
---

# 0085 — Each session plans with its own planner choice, and a new one starts from the session used last

## Problem

One daemon serves every session and window of a machine ([ADR-0063](../surfaces/0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md)), and it
held a single planner choice: the planner agent or vendor, its model and its
thinking effort, kept in the daemon's environment (`AI_PROVIDER`,
`ORCHESTRATOR_MODEL`, `ORDEWELL_PLANNER_EFFORT`) behind `daemonPlannerChoice`.
Every session's config read it live. A pick made in session B changed what
session A showed and what A planned with on its next turn, and a reopened
session planned with whatever the daemon held at the time, not with what it
was planned with before. Nothing saved with a session recorded its root
planner (`plan.plannerSession` is a subplanner's native session, [ADR-0055](../supervision/0055-a-delegated-task-is-a-child-plan-behind-the-runner-seam.md)).

The maintainer decided (ordewell/ordewell#462): the planner choice belongs to
the session; a new session starts with the choice of the session used last; a
reopened session comes back with its own, after a daemon restart too; the
parallel limit, Full/Guarded and the per-runner model allowlist stay
machine-wide. The enabled-runner list became per session separately (#463,
[ADR-0086](../routing/0086-each-session-holds-its-own-enabled-runner-list.md)), on the same pattern.

## Decision

**Each session holds its own planner choice, saved with its plan, and the
daemon's one planner choice is only the default a new session starts from,
which follows the session the user last acted in.** The pattern is [ADR-0030](../supervision/0030-global-run-settings.md)'s
run settings: one saved value seeds a session, and the session then keeps its
own copy.

### What a session holds

A session's choice is a `SessionPlannerChoice`, `{ provider, model?, effort? }`:
the planner agent or vendor and the model and effort it is spawned with, whole,
as the planner rule resolved them (`BaseConfig.resolvePlanner`, [ADR-0076](0076-an-installed-coding-agent-outranks-a-found-api-key.md)). A
blank or absent model is the planner's own default.

- **Saved with the plan.** `Session` holds it (`plannerChoice()`) and writes it
  to the plan state saved to `plan.json`, as `planner`, at every save. It never
  leaves the session: `SurfacePlan` and `surfacePlan` drop it, and a client
  reads the session's planner from `settings.get`.
- **Changed only through the session.** `Session.choosePlanner` sets it and
  saves the plan when there is one; a session with no plan yet writes it at its
  first save. A turn in flight keeps its planner: `PlannerBackend` lets a
  backend go only between turns, and a model or effort change replays the
  transcript on the next turn ([ADR-0009](0009-coding-agents-as-planners.md)), as for any planner change.
- **Restored when a saved session is loaded.** Adopting a saved plan takes its
  `planner`, read through `sessionPlannerChoiceOf`, which reads past one that
  names no planner Ordewell knows. A plan saved without one, which is every
  session saved before this decision, keeps what its host seeded it with, the
  default. A plan of another session loaded into a long-lived `Session` (VS
  Code's) never takes the choice of the one it replaces.
- **Carried into a fork or a rewind.** The copy goes on with the conversation's
  planner: `forkPlanState` saves the session's own choice with the fork, so it
  is restored as the fork is adopted, never seeded from the default another
  session's pick may have moved.
- **Seeded by its host as it is created.** The daemon seeds a new session with
  the default as it resolves then (`OrchestratorPool.seedPlanner`). While the
  installed-planner probe is still out, the default can be the openrouter
  fallback its answer replaces, so the seed waits for that answer, and until it
  lands the session follows the default as it is. The default does not move
  meanwhile: a move (*The default*, below) made while the probe is out waits
  for its answer behind the seeds of the sessions already open, so a pick or a
  message in another session never becomes an unseeded session's seed. A seed
  never replaces a choice the session already holds: a restored one or a pick.

### Who plans for a session

The session's config (`WebConfig`, built with a `plannerChoice` reader) names
the session's provider as a setting is named, so nothing in the daemon's
environment routes it elsewhere, and keeps its model and effort as picked
(`pickedFor` is that provider). `settings.get`, `models.list` and the session's
next turn all read that one config, so what a surface shows is what the next
turn plans with.

**A choice that can no longer plan does not strand the session.** While it
cannot plan, the session plans with the default as it stood when the choice
stopped planning, pinned for that session (`PlannerFallback`), and
`settings.get` answers with it. Before the default moves, every open session
whose choice cannot plan pins it as it stands, so a pick in another session
never reaches the session through its stand-in. The session is told, as a
notice, when it starts planning with the stand-in and when its own choice
plans again. It cannot plan when (`BaseConfig.plannerChoiceUsable`):

- it names no planner Ordewell knows;
- it is a vendor whose key or endpoint is not set (`configuredProviders`);
- it is a coding agent the latest installed-planner probe answered without
  finding (`installedAgentMissing`); before any probe has answered, no agent is
  missing;
- it is a coding agent on a model its catalog does not list, while the catalog
  is held and the model is not one of the agent's stable aliases.

The rule is read on every resolution, not once at open: the saved choice stays
in the plan and is what the session plans with again once it can (a key set
again, an agent reinstalled), and the stand-in is let go. A vendor's model is never judged against a
catalog: as for a pick ([ADR-0040](../routing/0040-a-slow-model-discovery-never-gates-the-planner-pick.md)), an explicit model is the user's word. A
signed-out agent is still the choice: the planner gate asks for its sign-in
([ADR-0052](../routing/0052-a-signed-out-coding-agent-is-flagged-and-signs-in-from-the-chat.md)).

### The default

The daemon's planner choice (`daemonPlannerChoice`, its environment, and the
model a write picked, `pickedModel`, per workspace) keeps its shape and its
place, with one meaning: what a new session starts from. It moves when:

- a planner change is made in a session this daemon holds: the session's choice
  is set, then the default is set to it (`OrchestratorPool.followSession`);
- a planner change is made in no session (no `sessionId`, or one this daemon
  does not hold): only the default is set, and no open session changes;
- the user sends a message in a session whose planner differs from the default
  (`OrchestratorPool.userSpokeIn`, on the message, Send now and queue routes):
  the default is set to that session's.

A wake-up turn, a report turn or any other turn the user did not start runs
inside the session and never reaches those routes, so it never moves the
default. Each move of the default is saved to `~/.ordewell/.env` by the daemon
that made it (`saveChoices`, which writes only the keys the file holds another
value for, an empty line and no line being the same value), and a daemon loads
it at start (`loadSavedPlannerChoice`), so a new session after a restart or an
update starts from the last default. A variable the daemon was launched with
wins over the file; a write sent with `persist: false` (the shell's one-off
`AI_PROVIDER` from `ordewell plan`) moves the default for this daemon's life
only. A save that fails, whatever moved the default (a pick, a message, a new
session naming its planner, a move that waited for the installed-planner
probe), leaves its keys held in the pool, returned in `unsavedEnvKeys` on the
next settings read or settings answer, and cleared once a later save of those
keys succeeds; the desktop app says so once in the chat. A session's own
choice stays in its plan, and the saved
default never replaces it. Parallel tasks (`ORDEWELL_MAX_PARALLEL`) is saved
and loaded the same way, and stays machine-wide.

### The contract (daemon contract 8)

1. **Saved with the session.** An optional `planner: { provider, model?, effort? }`
   in the plan state, never in `SurfacePlan`. A session file without it opens
   with the default.
2. **The session owns its choice:** seeded when created, restored when a saved
   session is loaded or adopted, changed only through the session, applied from
   its next turn. A turn in flight keeps its planner.
3. **The default** is the daemon's one value as before; it is only what a new
   session starts from. It is set on every planner pick, and when the user sends
   a message in a session planning with another choice. No turn the user did not
   start changes it.
4. **`settings.update`** (`PATCH /api/settings`) with the `sessionId` of a
   session this daemon holds: a planner change in the body (`env.AI_PROVIDER`,
   `orchestratorModel` or `env.ORCHESTRATOR_MODEL`, `plannerThinkingEffort` or
   `env.ORDEWELL_PLANNER_EFFORT`, the same body as before) sets that session's
   choice and the default, and no other session's. Without a `sessionId`, or
   with one the daemon does not hold, it sets the default alone. Every key that
   is not about the planner behaves as before.
5. **`settings.get`** with a held `sessionId` answers with that session's
   planner (`aiProvider`, `orchestratorModel`, `plannerThinkingEffort`); without
   one, with the default. **`models.list`** takes an optional `sessionId` the
   same way for `orchestratorModel`.
6. **Creating a session.** The request that starts a session's first turn
   (`GoalRequest`: `plans.converseStart`, `plans.generate`) takes an optional
   `planner: { provider, model?, effort? }`. It is applied to the new session
   through `PlannerChangeApplier`, as a pick made in it is: a provider with no
   model recalls its remembered pick, a model the planner cannot start is
   refused before the session takes anyone's place, and the default follows it.
   A `planner` that names no planner Ordewell knows is refused with a 400.
   Without one the session takes the default.
7. **An unusable saved choice** plans with the default as it stood when the
   choice stopped planning, pinned so no later pick moves it, while it cannot
   plan, and `settings.get` shows the planner the next turn will really use.
   The session's socket is sent a `notice` when it starts planning with that
   stand-in and when its own choice plans again.
8. **Frames.** A settings write is told to every connected client
   (`settings_changed`) as before, so a client showing session A hears when A's
   choice changes; each client reads its settings back with its own session's
   id, so no client of another session shows A's choice.
9. **Contract version.** `DAEMON_CONTRACT` is 8: a client relying on per-session
   answers must not attach to a contract-7 daemon, which answers and changes one
   planner for every session.

### Hosts

The daemon's planner change goes through `PlannerChangeApplier` as before, with
one store per target: `sessionPlannerChoice` (the session, a whole choice, a
part left out staying as the session plans now) for a session, and
`daemonPlannerChoice` for the default. One applier serves both, so every
planner write in the daemon lands after the ones made before it (ADR-0040).
Each backend's remembered pick (`PlannerModelMemory`) stays one per machine.

**What a session spawns names its planner.** The default lives in the daemon's
environment, which every process it spawns inherits, and a coding agent's key
route reads `AI_PROVIDER` and `ORCHESTRATOR_MODEL` there to choose the vendor
whose key it hands and the model (`ordewellProvider`, [ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md)), as Qwen's
and Cline's credential hooks do. So each session hands its processes its own:
`SessionDeps.spawnEnv` gives the planner the session plans with, as resolved
for its next turn, under those names and `ORDEWELL_PLANNER_EFFORT`, set under
the workspace's own variables ([ADR-0016](../platform/0016-per-workspace-environment.md)) for its planner's processes and its
tasks' runners, and its child plans'. A pick in another session never changes
the vendor, key or model a runner of this one is handed. A variable the
workspace itself sets still wins, as it did over the daemon's.

**A joined session's planner is its holder's.** `settings.get` and
`models.list` with a `sessionId`, and `settings.update` with one in its body,
carry the row's `sessionIn` mark: for a session a desktop window joined from
another daemon, main sends them to the holder, which plans it (amending
[ADR-0063](../surfaces/0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md) H8, which kept settings and models on the app's own daemon). The holder
is on the same machine as the app's own daemon, so the settings file and the
catalogs it answers with are that machine's. A write is sent there whole, and
its machine-wide part (keys, endpoints, web-search variables, Parallel tasks,
the model allowlist, Full/Guarded: all but the planner pick, `run` and the
`sessionId`) goes to the app's own daemon first, naming no session, since that
daemon reads saved keys only when it starts and keeps Parallel tasks in its
environment alone. A refusal there stops the write. A call that names no
session stays on the app's own daemon.

VS Code runs one session per window in its own process and keeps its choice in
VS Code's settings (`vsCodePlannerChoice`); it seeds no session choice and its
config never reads one. A plan it loads keeps a saved `planner` as it was.

## Testing decisions

The seam is the pool's public surface (`writeSettings`, `getSettings`,
`getProviderModels`, `startPlanning`, `continuePlanning`, `forceSendPrompt`,
`adoptSavedSession`) and the routes over it, with two held sessions in one
pool, the vendor transports' `startConversation` spied as the record of who
served a turn, as the mid-session planner switch tests do. A restart is a fresh
`OrchestratorPool` adopting the saved session. `WebConfig` is tested directly
for a session's choice against the environment's default and for each reason a
choice cannot plan. `Session` is tested through `makeSession` for what is saved
and restored. A turn the user did not send is a turn run on the session
directly, not through the pool's message routes, which is where a wake-up turn
starts.

## Out of scope

- The enabled-runner list per session: [ADR-0086](../routing/0086-each-session-holds-its-own-enabled-runner-list.md) (#463), which follows
  this pattern, with `enabledRunners` beside `planner` in the plan state.
- `ordewell plan` forwarding an inherited `AI_PROVIDER`, which it sends with no
  session and so sets the default alone, unsaved.
- VS Code, subplanners and child plans: a child's planner is its own
  ([ADR-0055](../supervision/0055-a-delegated-task-is-a-child-plan-behind-the-runner-seam.md)).
- The Desktop pickers and the TUI and CLI sending the session's id, and the
  planner a new session starts with: clients of this contract.

## Considered options

- **The design until 2026-12-14: one planner choice per daemon.** Rejected: a
  pick in one session moved every other, and a reopened session planned with
  whatever was last picked anywhere.
- **Keep one value and stamp it on a session at each turn.** Rejected: a pick in
  B still showed in A until A's next turn, and A's surfaces had no answer of
  their own to show.
- **A session with no choice follows the default live, and takes one only at a
  pick.** Rejected: a pick in another session would move it, which the
  maintainer ruled out; only the brief wait for the installed-planner probe
  follows the default.
- **Replace an unusable saved choice with the default at open.** Rejected: a key
  removed for a minute or an agent being reinstalled would lose the session's
  choice for good; read live, the choice comes back on its own.
- **While a choice cannot plan, follow the default live.** The first build.
  Rejected: a pick in another session moved the session through its stand-in,
  and it moved back with no word when its own could plan again.
- **Leave the daemon's environment to every spawn, the default in it.** The
  first build, accepted as a consequence. Rejected: a pick in another session
  changed the vendor and key a session's runners were handed, which the
  maintainer's rule forbids.
- **Disable the planner pickers in a joined desktop session.** Rejected: the
  holder can answer for its session, and a picker that is off leaves the person
  no way to change the planner from the window they are in.
- **Judge a vendor's saved model against the vendor's catalog.** Rejected: a
  vendor serves models its listing omits, and a pick of one is the user's word
  ([ADR-0040](../routing/0040-a-slow-model-discovery-never-gates-the-planner-pick.md)); a missing key is what strands a vendor.
- **Keep each session's choice in the daemon's memory only.** Rejected: a
  daemon restart would lose it, which the maintainer ruled out.

## Consequences

- Two windows on one machine plan with different planners side by side.
- A client that does not send its session's id changes only the default, which
  no open session follows: the TUI, the CLI and the desktop app must send it to
  change a session's planner.
- The daemon's environment still holds the default; what a session spawns has
  its own planner over it. Model discovery for a key-routed agent still reads
  the daemon's environment, since a catalog is the machine's, not a session's.
- `unusedPlanningKey` reads whether the default names a planner, so a session
  seeded from a detected agent still hears of a passed-over key.

## History

- 2026-12-14 — accepted and implemented in core and the daemon; the clients
  follow.
- 2026-12-14 — review round 1: a fork or a rewind carries the session's choice;
  each session's processes are spawned with its own planner variables; an
  unusable choice pins its stand-in and says so; the default waits for the
  installed-planner probe behind open sessions' seeds; a joined desktop
  session's planner calls go to its holder (ADR-0063 H8 amended).
- 2026-12-14 — review round 2: a joined session's settings write also sends
  its machine-wide part to the app's own daemon; a new session's first message
  waits for a pick made just before it, so it carries it.
- 2026-12-14 — the daemon saves the default and Parallel tasks to
  `~/.ordewell/.env` as they change and loads them at start (#451), so a new
  session after a restart starts from the last default.
- 2026-12-14 — #451 review round 1: a failed save of the default or Parallel
  tasks is held and named on every settings read, so one made by a message or
  a new session is reported too, and the desktop says it; an empty line in the
  file is the same value as none.
- 2026-12-14 — the daemon loads the rest of `~/.ordewell/.env` after the saved keys and choice, leaving those to their own loaders ([ADR-0087](../platform/0087-every-daemon-loads-the-whole-saved-env-file-at-start.md)).
- 2026-12-14 — the enabled-runner list is per session too, on this pattern ([ADR-0086](../routing/0086-each-session-holds-its-own-enabled-runner-list.md), #463).
- 2026-12-18 — `ordewell plan` sends the shell's `AI_PROVIDER`, with the `ORCHESTRATOR_MODEL` and `ORDEWELL_PLANNER_EFFORT` the shell sets beside it (never the saved default's, which `~/.ordewell/.env` filled in and which belong to the default's own planner: the session recalls the named planner's own), as the new session's `inheritedPlanner`, no longer as settings writes with no session: the session plans with them (a vendor's slug left for a coding agent read past, to the agent's own pick), the default follows neither them nor a message sent in that session until a pick is made there, so nothing is saved to `~/.ordewell/.env` for them, and nothing in them is remembered as that planner's pick.
- 2026-12-19 — `DAEMON_CONTRACT` is 10: a contract-9 daemon drops the `inheritedPlanner` without a word and plans with the saved default, so a CLI that sends it must not attach to one.
