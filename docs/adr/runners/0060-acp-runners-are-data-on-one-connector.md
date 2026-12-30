---
status: accepted
amends: ["0008", "0009", "0018", "0022", "0023", "0025", "0026", "0028", "0046"]
---

# 0060 — ACP runners are data on one connector

*Pending:* the subagent control (R3) of Copilot CLI, Gemini CLI and Cursor Agent is confirmed from the agent's source or documentation, not a recording, until `node bench/live/acp-subagent-probe.mjs` passes against it.

## Problem

Ordewell drove three coding agents, each through a connector written for its
own protocol ([ADR-0018](0018-structured-runner-transport.md)). Many more
agents now ship a native server for the Agent Client Protocol (ACP), and the
user who has one of them installed cannot hand it a task. A connector per agent
does not scale to them, but one generic connector has to hold every rule a
native connector holds: Ordewell's tools attached before any result is accepted
([ADR-0025](0025-structured-only-runners.md)), the plan's mode and model held
([ADR-0001](../routing/0001-autonomous-mode-resolution.md)), and a planner or a
read-only task that cannot write
([ADR-0026](../planner-envelope/0026-one-envelope-for-every-planner.md),
[ADR-0046](../planner-envelope/0046-a-read-only-task-reads-natively-runs-sealed-and-lands-nothing.md)).
ACP agents differ in exactly those places: how they take instructions, how
they are put in a mode, whether they honour a client's MCP servers and when
they connect to them, and whether their own tools can be taken away.

## Decision

**One `AcpAdapter` drives every ACP runner, and what differs between agents is
an `AcpProfile`: data, not code.** `acpConnector(profile)` turns a profile into
the runner's entry in `CONNECTORS`, so a new ACP agent is a manifest and a
profile. GitHub Copilot CLI (`copilot-cli`, `copilot --acp --stdio`) is the
reference agent. Qwen Code (`qwen-code`, `qwen --acp`), Cline (`cline`,
`cline --acp`), Gemini CLI (`gemini-cli`, `gemini --acp --skip-trust`) and
Cursor (`cursor-agent`, `cursor-agent acp`) plan and run read-only tasks too.
goose (`goose`, `goose acp`) and Antigravity CLI (`antigravity-cli`,
`agy acp --process-per-session`) plan, and run no read-only task.
Grok Build (`grok-build`, `grok agent --no-leader stdio`) plans on
Ordewell's OpenRouter key, and runs no read-only task. Kimi Code
(`kimi-code`, `kimi acp`) plans on a key Ordewell holds, and runs no
read-only task.

Ordewell is the ACP client and does no I/O for the agent: it advertises no
file-system and no terminal capability, so the agent works in the worktree
itself and reaches Ordewell only through the Ordewell MCP server it is handed
in `session/new`, or in a settings file of its own where its profile says so
(R4). A start is `initialize`, then `session/new`, or
`session/resume` or `session/load` for a resume, then the plan's mode, model
and effort; a turn is one `session/prompt`. The adapter never calls
`authenticate`: a `-32000` answer is read as signed out, and signing in is the
user's, in the agent's own terminal, or Ordewell's own: a provider key
configured once in Ordewell is handed to each spawn of an agent whose profile
asks for it, in the variables that agent reads, and an agent that over ACP
ignores the key its own login stored is handed that key instead where
Ordewell holds none it can use (R9). Any other request from the agent is
answered `-32601` at once, so a turn never waits on Ordewell; a profile may
instead answer the agent's own methods that hold its turn until the client
replies (`extensionRequests`), and a request its handler cannot read keeps the
`-32601`. ACP's client namespaces (`session/`, `fs/`, `terminal/`) are never
served from a profile, so no profile can make Ordewell do I/O for the agent.

The protocol is spoken from vendored v1 types (`acpSchema.ts`, checked with
zod) on a protocol-neutral JSON-RPC peer (`jsonRpc.ts`). Every object passes
unknown fields through, an enum-like field is any string, and a message that
does not fit is reported, never thrown, because agents add fields and kinds
ahead of the specification.

A profile holds the manifest, the ACP arguments, the minimum agent version
and where the agent says its version, the setup timeout, how the agent names
Ordewell's tools in its reports and to the model, how a model reaches it at
spawn and whether it reaches it there alone, the instructions route, the
route Ordewell's MCP server takes where it is not `session/new`, when the
agent first uses its token (R5), the mode route, where the agent puts a
turn's tokens when its prompt answer has no `usage`, the `_meta` a refusal's
note goes in, what it loads from a repository (ADR-0028), the roles it
claims, the controls that restrict it, the answers to the agent's own
requests, and where an agent needs one, the reader of its provider
credential or its key route, and the sign-in route that adds (R9).

A turn's tokens are read from the prompt answer's `usage`. An agent that
sends none there, and no `usage_update` with counts, may put them in the
answer's `_meta`: its profile names the key (`usage: { from: 'meta', key }`,
Grok Build's `usage`), read in ACP's token-usage shape after the answer's
own `usage` and never in its place, and a value of another shape records
nothing. A profile without it reads `usage` alone. Either is the turn's total
across its model calls, so it is recorded as an aggregate
([ADR-0017](../surfaces/0017-shared-conversation-view.md) U1): it moves no context meter,
which only `usage_update` fills, and sizes no budget's reserve.

The minimum version is enforced twice, because the two moments answer different
questions. The adapter's `initialize` check is the last word at start, on the
version the agent itself reports: `agentInfo.version`, or, for an agent that
sends no `agentInfo`, the string under the key its profile names in
`initialize`'s `_meta` (`version: { from: 'meta', key }`, Grok Build's
`agentVersion`), and an agent that says none is refused, never read from the
other place. An agent whose `agentInfo` names its ACP package's version
rather than its own (DeepSeek Harness says `0.0.1` beside a `--version` of
`0.2.2-rc.5`) has `version: { from: 'cli' }`: the start holds no floor, and
discovery's check below is the only one. Discovery also compares the
version the CLI's own `--version` prints, in `RunnerInstallation`, so an agent
below the floor is listed unavailable with "found X, needs Y or later" before a
planner is picked or a goal typed; an agent whose `--version` names no number
stays usable rather than being refused on a guess, and the start check remains
the judge.

## Key properties

- **A new agent is a profile and a manifest (R1).** The adapter holds no
  agent's name. A behaviour one agent needs becomes a profile field every
  agent can use, never a branch on a runner id. The same holds outside the
  adapter, for every runner: a question core asks about one is a field of its
  connector (`plannerAgents`, `nativeShell`, `accountLimits`, `container`),
  required, so a runner without an answer does not compile, and
  `acpConnector` gives the answer true of every ACP agent. Browser code, which
  can load no connector, reads one catalog row per agent (`RUNNER_CATALOG`),
  which a test holds to the manifest and the connector.
- **Native ACP servers only (R2).** A runner is admitted only when the agent's
  own maintainers ship its ACP server. Claude Code, Codex, Amp and Pi are
  reachable over ACP only through third-party adapters, which do not qualify:
  Claude Code and Codex keep their native connectors.
- **A role is claimed on evidence, never by mode alone (R3).** A profile's
  `roles` decides whether the runner may plan (the connector's `plans`) and
  whether its manifest has a read-only mode. Absent, the runner takes writable
  tasks only. A profile may claim the planner role or a read-only mode only
  when all of these hold:
  - a spawn-level control (`restricted`) removes or denies the agent's own
    write and shell tools, or, for an agent with no list to take them away,
    makes every use of them a permission request, so that Ordewell's refusal
    below decides each one, and is shown to hold under ACP;
  - Ordewell refuses every `edit`, `delete`, `move` and `execute` permission
    request, and every switch of mode, on those starts (`decideRestricted`),
    by the kind the request names, the kind the turn reported for the same
    call, or, for an agent that names every call `other`, the kind the
    profile reads from the agent's own name for the tool (`kindOf`), which
    only ever adds a refusal and never grants a call; Ordewell's own tools
    are pre-allowed by exact name (R7);
  - a recorded live run shows a write attempt and a shell attempt refused,
    with nothing left behind;
  - the agent's own subagent or delegation tool is withheld by the same
    controls, since a subagent's tools and approvals need not be its
    parent's (ADR-0026). The profile's `delegation` names those tools and
    reads the tool a request is for, and `decideRestricted` refuses one by
    name before any kind is read, since an agent may give a spawn the kind
    `think` or `read`. A subagent still working when its call is reported
    finished fails the turn, as one Ordewell cannot watch; a notification the
    profile names as a subagent's (`delegation.notices`) ends a restricted
    start, since nothing should have started one; and an update carrying a
    parent call (`_meta.parentToolCallId`) is the subagent's, not the
    planner's.

  A planner or a read-only task also runs nothing the repository's config
  names (ADR-0028). An agent that loads configuration from the directory it
  starts in, with no switch of its own to stop it, starts there in a private
  directory instead (`restricted.privateCwd`): owner-only and holding only
  what the start hands it, its instructions, its MCP settings file where the
  profile has one (R4), the restriction's own files and config homes, and
  its key route's where it hands a key (R9), the session's `cwd` and its
  temp directory too. It then
  reaches the worktree only by asking, so every read goes to the planner's
  envelope or to the read-only task's rules (ADR-0046). Since it loads none
  of the repository's instruction files there, the profile's reader
  (`repoConfig`), where it has one, reads them and they follow Ordewell's own
  in its instructions, bounded as every planner's are (ADR-0028). Such a start is
  refused under a placement, since a container starts its runner in the
  worktree. `acpRoles` refuses at load a profile whose claimed read-only role
  and manifest disagree, or that claims a role with no control in its
  restriction: flags, variables, files, config homes or a held mode, a
  private start directory alone being none;
  `AcpAdapter` refuses a planner or a read-only start its profile does not
  claim. A restricted session that leaves the mode it settled in fails, and
  its process is disposed.

  The restriction is data on the profile, whatever form the agent's own
  controls take. For an agent with a deny list they are arguments and
  variables, as Copilot's are, a file of rules a flag names, as Gemini CLI's
  policy file is, or a settings file in a home of configuration of the
  start's own, as Cursor's are. An agent that refuses a denied tool itself
  sends Ordewell no request, so for those tools the recording of its refusal
  is the whole evidence, and Ordewell's refusal by kind still answers every
  request it does send. For an agent with no deny list that can be
  made to ask before every write, edit and command, they are the arguments
  that put it in that mode, as Qwen's and Cline's are, and Ordewell's refusal
  by kind is what denies. For an agent whose session mode decides whether it
  asks, the restriction names that mode (`restricted.mode`): it is put on the
  session before the first prompt, in place of any mode the plan gave a
  read-only task, and held there, so a start the agent leaves in another mode
  fails before any turn, as goose's `approve` is. An agent that defers an MCP tool until the model loads it
  names its loading tool (`restricted.toolSearch`), and a restricted start's
  first prompt tells the model to load each Ordewell tool with it. For an
  agent whose controls are a settings file or a hook, they are also files and
  config homes in the process's private directory:
  - `restricted.files`: each written 0600 into that directory, never the
    worktree, and named to the agent by a variable, by a flag, or by another
    of these files, as a hook's settings name its script. A file is rendered
    from the directory's path and, at most, settings of the agent's own that
    are no secret (goose's provider and model) and, on a start a key route
    hands a key (R9), the endpoint that key is pinned to, so neither the
    provider key nor the token reaches it and none holds a secret. A
    restricted file of the same name as a key route's file is written in its
    place, so an agent with one settings file has the route's settings and
    its restriction in one file; one that replaces a file the route turns
    telemetry off in must be named in `restricted.telemetryOff`, as keeping
    it off, or the profile is refused at load (R9); a hook that must reach Ordewell
    does so with the attempt's token as the MCP settings file holds it (R4).
    Nothing there is executable, so a hook's settings name its interpreter.
  - `restricted.configDirs`: variables that move the agent's home of
    configuration, each set to a 0700 directory of its own in the private
    directory, empty but for the `restricted.files` named inside it
    (`<VARIABLE>/<file>`, or in a folder of it), so the user's global settings, rules, hooks,
    plugins and skills do not load in a planner or a read-only task.
  - `restricted.check`: a command of the agent's own that checks those files
    as the agent reads them (Kimi Code's `kimi doctor`), run in the private
    directory with its homes and without the key before the agent is
    spawned; anything but exit 0, a check that cannot run and one past its
    time included, refuses the start with what it said, for an agent that
    takes a file it cannot read as no restriction at all.
  - `restricted.ordewellToolsOnly`: the restricted start registers
    Ordewell's tools alone, so a report of a call to any other tool, asked
    for or not, means the files did not hold: the session ends on that
    report and the process with it, for an agent that runs some of its own
    calls without asking, which no refusal of a request reaches.

  Both apply on a planner's start and a read-only task's alone, share the
  private directory's life (R4), and are refused under a placement, whose
  container would be handed variables naming paths it does not have. They
  are a layer beneath Ordewell's refusal by kind, never in its place, and
  neither is a role's evidence: a role still needs the recording above. A
  profile without them spawns exactly as before.

  A restricted start puts each of the agent's own reads and searches to the
  planner's envelope or the read-only task's rules as a path (`acpAsk`): the
  call's `locations` and, for an agent that names its files only in the
  model's arguments, the paths the profile's `askedPaths` reads from them,
  each resolved against the session's `cwd`, where the agent reads a relative
  path from, which is the private directory when it starts in one. The hook is
  read only for a call of kind `read` or `search`, so it never makes a write
  or a command a read, and the call is a path only when the locations and the
  derived paths together name exactly one; several, or none, leave it `other`,
  and it is refused. The derived path meets the same containment check as a
  location (ADR-0008), so the hook grants no permission, only a better-shaped
  ask for the same one. A derived path that is not on disk is refused too:
  Cline's reader opens a near match of a missing path (a name differing only
  by Unicode whitespace, NFD form or a curly apostrophe), which may be a link
  the repository ships pointing outside, so the path as written proves nothing
  about what is read. A profile without it asks exactly as before.
- **Ordewell's tools go over HTTP, with the token in `session/new` or in the
  agent's own settings file (R4).** To an agent whose `initialize` advertises
  `mcpCapabilities.http`, the server is given as one `http` entry in
  `mcpServers`, its token as a header, so the token reaches the agent over
  stdin and never as an argument (ADR-0022 A5). It is given again on every
  resume and load, since the agent keeps no session's servers between
  processes. An agent can accept `mcpServers` and never connect to them, yet
  load MCP servers from a settings file of its own, as Cline 3.0.74 does. Its
  profile then has an
  `mcpConfig` route: a file name, how to render the agent's settings format
  from the server's name, URL and headers, and the environment variable that
  names the file's path to the agent. The adapter writes that file for each
  process, and it holds Ordewell's server alone, its token in the headers.
  The file is:
  - the process's own, so two attempts running at once have two files, each
    holding only its own attempt's token;
  - written 0600 into the process's private directory, which is 0700, in the
    temp directory and never in the worktree, the same directory that holds a
    file-route's instructions (R6), a restricted start's own files and
    config homes (R3) and a key route's (R9);
  - removed with that directory when the process ends, or when it is
    disposed;
  - swept at a later start if Ordewell died before removing it. The private
    directory's name carries the process id of the Ordewell that made it
    (`ordewell-acp-<pid>-XXXXXX`). Making a private directory first removes
    those directories whose maker is no longer running, that this user owns,
    and that are directories, not links, and nothing else in the temp
    directory;
  - not evidence of an attach. The attach is still read from the server (R5),
    so an agent that is handed the file and never uses it is refused, as an
    agent that never connects is.

  ACP asks a client to check `mcpCapabilities.http` before it hands an HTTP
  server, so `session/new` gives an agent that advertises no HTTP an empty
  `mcpServers`. A profile with `mcpConfig` is refused under a placement:
  a container receives only files named in the arguments, so the variable
  would name a path it does not have. An agent that advertises no HTTP and
  whose profile has no `mcpConfig` is refused in plain words: it "cannot take
  Ordewell's tools over HTTP, so it cannot run tasks or plan here".
- **The attach is read from the server's first contact, before any result is
  accepted (R5).** ACP has no MCP status notification. The attach state is the
  Ordewell MCP server's own record (`McpContact`): connected once a request
  carrying the token has passed every check, failed when the agent refused the
  session or the process is gone, pending until then (ADR-0022 S2, S4). The
  profile's `attach` says when that contact can come:
  - `sessionNew`, the default: while the session opens, so the first turn (a
    task's prompt, a planner's goal or message) is sent only once the server
    was contacted, as for a native runner (ADR-0025).
  - `firstTurn`: only once a prompt starts the agent's runtime, for an agent
    that connects its MCP servers then, as Cline 3.0.74 does. An agent that
    made contact by the time its session opened goes on as under
    `sessionNew`. Otherwise the first turn is the check: a task's prompt, or
    the planner's goal, or the message that takes a saved planner session up.
    The attach passes only if the server is contacted before that turn ends,
    within the attach timeout counted from the turn's start. Until it passes
    the session's listeners hear nothing of the turn; its events, text,
    requests and report are held, then heard in order. A turn that ends or
    runs out of time without contact fails the check: its process is killed,
    its token revoked and everything it said dropped, then the respawn sends
    the same turn again, and a second miss fails as any missed attach does:
    a task is held with "Could not start <name> with Ordewell's tools, so the
    task was not sent to it.", a planner's turn fails with "Could not start
    the <name> planner with Ordewell's tools." and leaves no process and no
    live token behind. A held task gives up its worktree, and the discarded
    turns' edits with it. A planner stopped during its check ends that turn
    as stopped, and is not respawned to send it again. A contact after the
    turn ended is refused, since its token was revoked first.

  So the invariant is that no result is accepted from an agent without
  Ordewell's tools, not that no prompt reaches one: a `task_complete` or a
  `submit_plan` counts only through the token-bound tool, so a turn that never
  reached the server can report nothing, and a planner's discarded turn is
  never heard as its answer. Its cost is a wasted model turn per missed
  attach, two when the respawn misses too. The respawn works in the same
  worktree, so it finds what the discarded turn changed there, and what it
  keeps of that is its own result; a planner's envelope (ADR-0026) is the same
  on the check turn as on any other, so a planner's discarded turn changed
  nothing. A `firstTurn` task cannot be re-attached after an ignored interrupt
  killed its process, since that restart has no prompt to check with, so the
  task fails then; a planner whose process went is respawned with its next
  message as the check. The discarded turn stays in the agent's own history
  should that session ever be resumed.

  A restricted start's own files and config homes (R3) change none of this:
  none carries the token, so the attach is read from the server as on any
  start, and a config home that hides the route by which the agent finds
  Ordewell's server shows as a missed attach, never as one that passed.
- **Instructions never land in the worktree (R6).** ACP has no system-prompt
  field. The completion contract (and a planner's system prompt) goes through
  the agent's own channel outside the worktree where it has one: an
  owner-only file named by a flag or a variable, or found in a private
  directory a variable lists or the private directory a restricted start
  begins in (R3), or a documented `_meta` field of `session/new`. An agent with none gets it as a preamble on the first prompt
  of every new process, a resumed one included. This is ADR-0018 C2's ACP
  exception.
- **The plan's mode reaches the agent at spawn (R7).** A mode route maps it to
  the agent's own allow-all flag, its session mode, or, for an agent with
  neither a mode flag nor ACP modes, the variables that set its mode
  (`{ kind: 'env' }`, DeepSeek Harness's `DSH_PERMISSION_MODE`), on a
  writable task's start alone, as a flag is; without one the adapter answers
  each permission request as the manifest's mode settings say. ACP's answer
  to a permission request carries an option and nothing else, so a refusal's
  note reaches no agent, and an agent may end its whole turn on a bare
  refusal, as Grok Build answers `reject_once` with the stop reason
  `cancelled`, which reads as an interrupt. A profile may name the answer's
  `_meta` a refusal's note goes in (`refusalMeta`, Grok's
  `followup_message`), which that agent goes on with: the note of the
  person, of the envelope or of the restricted start's rule, or "This call
  was refused." where none was given; never on an allow or a cancel. Ordewell's own tools are pre-allowed by exact name only, as the profile
  reads it from the permission request and the turn's report of the same
  call (ADR-0022 S3). The name is decided before any kind is read: an agent
  guesses an MCP tool's kind from its name, so a planner's or a read-only
  task's refusal by kind would otherwise turn Ordewell's tools away. Every
  profile that plans also says how its agent names a call of the user's own MCP
  servers, or why it reads none (`mcpTool`); one that does neither is refused at
  load. Such a call is held for the planner's envelope as that server's tool
  (ADR-0026). Never held, and refused with its reason: one whose server or
  arguments the agent's request does not settle, and one to a server named like
  Ordewell's. The model and
  effort are set through the session's config options and read back
  (ADR-0018 B2): a model with no setting to read back is taken on the agent's
  word at spawn only when the profile passes it by argument. An agent whose
  model option is a placeholder for the model its variables named (Kimi
  Code's `__kimi_env_model__`) has `modelAtSpawn`: where its key route hands
  a key, or it takes a model argument, the plan's model reaches it at spawn
  alone (R9) and the option is neither set nor held; where the route's
  variables sign it in only with a model named (`modelRequired`, Kimi Code's),
  such a start with no model is refused before anything is spawned, never run
  on a stand-in, and a route that names its own default (DeepSeek Harness's)
  starts on that. A
  start on the agent's own sign-in, where nothing carries the model at spawn,
  sets it through the session's option as any other agent's does.
- **A message for a running ACP task waits for the turn's end (R8).** ACP v1
  has no mid-turn injection, so the adapter offers no steer and messages take
  the turn-end queue (ADR-0023). A force send is `session/cancel`, the
  prompt's own response, then a new `session/prompt`; requests still pending
  at the cancel are answered `cancelled`. Only the `session/prompt` response
  ends a turn: no streamed update and no timer does.
- **Each connector declares its key grant: how, if ever, a key saved in
  Ordewell reaches its agent, for one spawn (R9).** A key configured once in
  Ordewell, with `/key-set` or the variable it writes, serves the agents that
  take one as it serves the planner. The rule: a key saved for API providers
  never silently replaces an agent's own login or bills an account the person
  did not choose for that agent. Every connector says which it is
  (`keyGrant`, `connectors.ts`): `never` for Claude Code, Codex, OpenCode and
  Pi, which sign in on their own and would prefer a key in their environment
  to the account chosen for them (#511), and for every ACP agent without a
  route (Copilot CLI, Cursor, Antigravity CLI); `in-process` for the built-in
  runner, which is the key's own (ADR-0070); `route` for the agents that take
  one, only through their declared key route (`AcpKeyRoute`, below): Qwen
  Code, Cline, Gemini CLI, goose, DeepSeek Harness, Grok Build and Kimi Code.
  A route reaches only a vendor the agent really speaks, pins the endpoint,
  turns the agent's telemetry off, and stands aside for the agent's own
  sign-in. An agent can also ignore over ACP the login its own CLI stored:
  Cline 3.0.74 answers `session/new` with `-32000` though `cline auth` saved
  an OpenRouter key, and runs when `CLINE_PROVIDER`, `CLINE_API_KEY` and
  `CLINE_MODEL` are in its environment, so its route reads that store
  itself (`ownStore`). A start takes, under the host's and the workspace's
  variables, in order:
  1. **The user's own variables or settings for the agent.** Where they
     already hand it a provider or choose its sign-in (`CLINE_API_KEY` for
     Cline; `OPENAI_BASE_URL`, `QWEN_OAUTH` or an auth type Qwen's
     `settings.json` chose for Qwen; `GOOGLE_API_KEY`, a Vertex, gateway or
     ADC route, or an auth type a Gemini settings file chose for Gemini), the
     route adds nothing and reads nothing (`userVariables`, `ownSettings`).
  2. **The agent's own store**, where it has one and ignores it over ACP: read
     as [ADR-0051](../platform/0051-opencode-go-limits-from-the-selected-login-read-in-place.md)
     reads OpenCode's, from the store the agent itself names and nowhere else
     (its G2), with nothing refreshed, written, copied or kept beyond the
     read. For Cline that is `CLINE_PROVIDER_SETTINGS_PATH`, else
     `~/.cline/data/settings/providers.json`, and the provider, key and model
     of the entry it last used, ahead of any key saved in Ordewell: the
     provider `cline auth` chose is the person's choice for Cline. Qwen and
     Gemini read their own sign-in themselves, so their routes read only
     whether their settings chose one (step 1).
  3. **Ordewell's provider** (`ordewellProvider.ts`): the vendor `AI_PROVIDER`
     names, else the first configured in `PROVIDER_PRIORITY`, read by the same
     key and base-URL rules the planner's config uses (`vendorApiKeyIn`,
     `vendorBaseUrlIn`). Only a vendor of the API the agent speaks with a key
     qualifies (`api`: an OpenAI-compatible endpoint, else Gemini's own API
     for Gemini CLI), and `openai_compatible` only with its base URL named, and
     only one the agent reaches at the endpoint Ordewell reaches it at: a key
     is never sent anywhere its owner did not send it. Qwen reads any
     OpenAI-compatible endpoint, so it is handed `OPENAI_API_KEY` and
     `OPENAI_BASE_URL`, for any vendor but Anthropic and Cohere, whose own APIs
     at the endpoints Ordewell reaches them at are no OpenAI-compatible one: an
     Anthropic key would go to `api.anthropic.com/v1` as an OpenAI key. Cline takes no endpoint from its environment, so it
     is handed `CLINE_PROVIDER` and `CLINE_API_KEY` only for a vendor whose
     Cline provider id defaults to Ordewell's endpoint (OpenRouter is
     `openrouter`, OpenAI `openai-native`; `clineKeyRoute.ts` lists them),
     and not for one behind a proxy or on another region's host: Cline, like
     Gemini CLI, pins the endpoint itself (`agentPinsEndpoint`). A host
     that keeps Ordewell's shared store (`~/.ordewell/.env`, where Desktop
     and `/key-set` save) out of its environment, as VS Code does, has
     every route read that file's keys as the daemon's environment holds
     them (`sharedProviderCredentials`, `hostCredentials.ts`): each only for
     a vendor the spawn's variables have no key for, paired with the
     endpoint saved beside it or the vendor's default, so a workspace's base
     URL cannot move it. A key the host keeps privately (VS Code's secret
     store or settings) is not among them. The model
     (`OPENAI_MODEL`, `CLINE_MODEL`) is the planner's, prefix stripped, only
     when `AI_PROVIDER` named that vendor, since no other model of Ordewell's
     is that vendor's for certain; the plan's model still reaches the agent
     at spawn or as a config option, so this is only the agent's default.
     Qwen 0.26.6 takes its `openai` sign-in from the environment only with a
     model there too: a key and an endpoint alone leave `session/new`
     refused with `-32000`, so a saved key would sign it in to nothing. Its
     route therefore always hands `OPENAI_MODEL` with the key: the vendor's id
     inside the plan's model where Qwen listed that model in its runtime form
     (`$runtime|openai|<id>(openai)`), else the planner's as above, else
     Qwen's own default as the vendor names it (`qwen/qwen3.7-max` on
     OpenRouter), listed only for a vendor whose catalog was checked for it.
     A vendor that filters its catalog by the account may not serve that
     default to this key: OpenRouter lists to a key only what the account's
     privacy settings let it reach, and refuses `qwen/qwen3.7-max` to one
     that requires zero data retention. Where the catalog Ordewell last
     fetched with the key leaves the default out, the route hands the first
     model of Qwen's family it lists (`qwen/` on OpenRouter) that the
     catalog does not say takes no tools, since Qwen works by calling them.
     The route reads only the catalog held (`ModelCatalog.held`), never the
     network, so a start waits on no vendor; with none held, Qwen's default.
     `/api/models` therefore loads the vendor catalogs before it discovers
     the runners, so the model Qwen lists is one the account is served.
     It comes after the agent's own login (step 2): a key saved in Ordewell
     is never the agent's own choice. Gemini CLI's key is its own
     vendor's rather than an OpenAI-compatible one: `/key-set google` writes
     `GEMINI_API_KEY`, the variable its API-key auth reads, and the route hands
     it back unchanged, with `GEMINI_TELEMETRY_ENABLED=false`, on the next
     start and the next discovery. Gemini 0.66
     resolves its settings file's `security.auth.selectedType` first, then
     `GOOGLE_GENAI_USE_GCA`, `GOOGLE_GENAI_USE_VERTEXAI`, a gateway endpoint
     and `GEMINI_API_KEY`; `GOOGLE_API_KEY` belongs to its Vertex route, not
     the API-key one. Over ACP it signs in by the settings' auth type before
     its environment, and with `gemini-api-key` chosen it takes
     `GEMINI_API_KEY` over the key its own `/auth` saved in its keychain. A
     person who chose one of those, or any auth type in a settings file Gemini
     merges (its system defaults, the user's under `GEMINI_CLI_HOME`, the
     system's), keeps it: the route hands nothing, reads of those files only
     whether `selectedType` is named, and never sets
     `GEMINI_CLI_AUTH_OVERRIDE`, which would replace a choice made there. A
     workspace's own `.gemini/settings.json` is not read.
  4. **A refusal naming both routes.** Cline's route refuses the start before
     anything is spawned, naming the store and the routes: "Run `cline auth`
     and choose a provider with its API key (a Cline or ClinePass account
     sign-in leaves no key Ordewell can read), or save the key of a provider
     Cline offers, such as OpenRouter, with `/key-set` in the terminal or the
     Desktop app, or set CLINE_PROVIDER and CLINE_API_KEY in Ordewell's
     environment." An account sign-in keeps an OAuth token (`settings.auth`,
     `tokenSource: "oauth"` in Cline 3.0.74), not the `apiKey` the route reads,
     and VS Code's own key entry is not lent to Cline, so neither is a route. Qwen learns it is signed out from its own `-32000`, and its
     profile's `signInRoute` adds Ordewell's route to the one its manifest
     names, as the terminal words it: "Qwen Code is not signed in. Run /key-set
     and choose OpenRouter (or any OpenAI-compatible provider) to hand it a key, or
     run qwen and sign in there."

  A model the user's environment chooses for the agent stays theirs
  (`userModelVariable`). What the route hands holds a secret and goes into that spawn's environment, the
  only place the key goes, under ADR-0051's rules:
  - read afresh at each spawn and held by nothing after it, so two attempts
    running at once each have their own, and a sign-in or `/key-set` between two
    spawns is the second's. A provider key saved through the daemon forgets
    every signed-out verdict recorded or cached before it
    ([ADR-0052](../routing/0052-a-signed-out-coding-agent-is-flagged-and-signs-in-from-the-chat.md))
    and every runner catalog, since the key may be the agent's sign-in: the
    next start and the next listing read it, with no restart and no refresh;
  - never logged, never in an error, never written to disk, never in the
    arguments, and never sent over ACP, so not to a model, the planner or a
    webview;
  - not read, and nothing added, under a placement: a container holds the
    lease's stand-in for a key, never the user's own
    ([ADR-0059](../isolation/0059-an-execution-lease-reserves-in-the-claim-and-opens-after-it.md) L7);
  - read for model discovery's start too, which the manifest's
    `modelDiscovery.acp` gives the profile's own `env` and, for Cline,
    Gemini CLI and Qwen, the route's start (`routeCredentials`): the agent is
    asked as it runs, and a route that refuses is no answer, so nothing is
    spawned and the miss is not cached past a sign-in. An agent that refuses
    discovery's `session/new` with `-32000` is signed out, and a catalog left
    empty says so: `/api/models` carries the reason by runner
    (`runnerErrors`), worded as a refused start is, from the runner's one
    `RunnerSignIn` ([ADR-0052](../routing/0052-a-signed-out-coding-agent-is-flagged-and-signs-in-from-the-chat.md)),
    and a surface shows it in place of a refresh, which cannot fill that list.

  A profile without a route spawns exactly as before, whatever Ordewell holds.

  The **key route** (`keyRoute`, `acpKeyRoute.ts`) is data, for an agent that
  reads a key from its spawn: from variables alone (Qwen's `OPENAI_*`,
  Cline's `CLINE_*`, Gemini's `GEMINI_API_KEY`, goose's, Kimi Code's
  `KIMI_MODEL_*`), from a settings file in a home of its own that names the
  variable the key is in (Grok Build's `config.toml`), or from a file a flag
  names (DeepSeek Harness's `--patch`). The route names the agent's own
  variables and settings that already choose its provider (step 1 above:
  the route then hands nothing and writes nothing), the agent's own store
  where it reads one (step 2), the vendors it reaches at Ordewell's endpoint
  (step 3, read by `ordewellProvider`, with the shared store a host keeps out
  of its environment), the variables that carry the key and, where the agent reads
  them there, its endpoint and the model, and the files and config homes
  written on every start it hands a key, writable or restricted: owner-only
  in the process's private directory as a restricted start's are (R3),
  rendered from where the key is pinned and never from the key. The model is
  the plan's, else the planner's as above. The route may refuse a start that
  needs a key it cannot hand (`withoutKey`), as a planner whose controls move
  the home the agent's own sign-in is kept in. Two rules hold for every key
  route, since an agent can report what it was started with to its vendor
  (Muse Code sent the key it was handed to Meta's telemetry under a
  base-URL override):
  - **The agent's telemetry is off.** The route names the variables, the
    arguments or the settings in its own files that turn the agent's
    telemetry and trace upload off (`telemetryOff`), added on every start it
    hands a key. A route that names none, or names a file it does not write,
    has a restricted file replace one of those files without naming it in
    `restricted.telemetryOff`, or says the agent pins its endpoint while
    naming one to pin, is refused at load (`checkKeyRoute`). Qwen's are
    `QWEN_TELEMETRY_ENABLED=false` and `QWEN_USAGE_STATISTICS_ENABLED=false`,
    Gemini's `GEMINI_TELEMETRY_ENABLED=false` (its usage statistics have no
    variable, only a settings file), Cline's `telemetryOptOut: true` in the
    copy of its global settings it is handed (`CLINE_GLOBAL_SETTINGS_PATH`),
    which its restricted file keeps.
  - **The endpoint is pinned with the key.** The endpoint the key is for must
    be in a variable other than the key's own or in a file the start is
    handed; a spawn where it is in neither is refused before anything is
    written or spawned, since the agent would send the key to its own
    default. Where the agent sends the key to one endpoint of its own for the
    vendor, which no variable the route hands moves, the route reaches the
    vendor only where Ordewell reaches it at that same endpoint and names
    none (`agentPinsEndpoint`: Gemini CLI, Cline).

  The key is withheld from what the process says, whatever the variable it
  is in is called, and none of it is handed under a placement. A profile
  without a route spawns as before.

  **Two routes, one list.** An agent with a key route runs on the agent's own
  sign-in and on Ordewell's key, so its model list holds every model either
  starts, each route asked apart (`modelDiscovery.acp.keyRoute`,
  `keyRouteModels`): one that fails, times out or is signed out leaves the
  other's models listed, and the list is cached only where neither failed. The
  own route is the agent asked with no key, as a start on its sign-in is; an
  agent Ordewell starts on the key alone skips it (`ownRoute: false`, DeepSeek
  Harness). The key route lists either the catalog of the vendor the key is
  for, less the models it says take no tools (`catalog`: Kimi Code, Grok Build,
  whose session on the key offers only the one model it was handed), or the
  agent itself, started as the route starts it, its files written and passed
  with a stand-in for the key and no prompt (`agent`: DeepSeek Harness, whose
  bundled catalog answers with no connection made); the key itself never
  reaches discovery's start. The model id says the route: a model of the
  agent's own sign-in is listed as `sign-in:<id>`, labelled as that sign-in,
  and a start on one hands no key, sets `<id>` over ACP, and is refused where
  the route refuses a start without a key (a planner of Kimi Code or Grok
  Build); a bare id runs on the key route as every id did before, so a saved
  plan keeps its route. `handsKey` reads the model too.
  A route whose config home holds the agent's sessions says so
  (`homeHoldsSessions`): that home goes with the process, so a resume on a
  start that hands the key is refused as not resumable before anything is
  sent, and the task starts a new session. Whether a start would hand the key
  is the connector's `handsKey`, which a notice about the agent's own account
  reads (`firstUseNoticeWhen: 'own-sign-in'`): a start on Ordewell's key does
  not run on that account, so it says nothing and claims nothing.

## GitHub Copilot CLI

Checked against Copilot CLI 1.0.105, the profile's `minVersion`, and the
recordings in `packages/core/src/services/__tests__/fixtures/acp/copilot-cli/`:

| profile field | Copilot CLI |
|---|---|
| instructions | an owner-only `AGENTS.md` in a private directory named by `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` |
| mode | `--allow-all` under `allowAll`, nothing under `default`; its `autopilot` session mode is not used, because it changes how Copilot works, not only whether it asks |
| model | `--model` at spawn; 1.0.105 exposes no model or effort setting over ACP |
| Ordewell's tools | a request titled with the bare tool name whose call the turn reported as `ordewell-<tool>`; neither title alone, and never the kind, which Copilot guesses (`run_plan` as `execute`, `list_runners` as `read`) |
| the user's MCP servers | the report's title alone, `<server>-<tool>` (`mcp-other.jsonl`, `mcp-named.jsonl`, 1.0.129), of a request of kind `other` with the report's own arguments. The request's title is the tool's display title, which its server words, so it is not read. Refused where the report holds more than one `-`, which Copilot also writes for a character outside `A-Za-z0-9_-`; where it reaches the 64 characters Copilot cuts at; and where the arguments hold a `description`, whose call the report may not name |
| restriction | `--deny-tool=write`, `--deny-tool=shell`, `--deny-tool=url`, `--disable-builtin-mcps`, `COPILOT_ALLOW_ALL=false`, and a private start directory that is also `TMPDIR`, `TMP` and `TEMP` and holds the instructions as its own `AGENTS.md` |
| repository | a restricted start is handed the instruction files Copilot would load from the repository, and no hook, setting or MCP server (ADR-0028) |
| roles | the planner, and a read-only mode (`plan`) |

A native call's two titles are Copilot's own fixed words ("Create file",
"Creating <path>") or the one description the model wrote, the same on both,
so only a call to the server named `ordewell` carries the pair.

Under ACP Copilot 1.0.105 runs the shell hooks in `.github/hooks/` of the
directory it starts in, from the first prompt, trusted or not and with
`disableAllHooks` set, and no flag turns them off (`repo-hooks.jsonl`). Under
ACP `--add-dir` grants no access and `--disallow-temp-dir` takes none away, and
Copilot reads its temp directory without asking, so the private directory is
its temp directory too. Started there it runs no hook, and asks for each path
in the worktree ("Access paths outside trusted directories").

The recordings of both restricted starts (`planner.jsonl`, `read-only.jsonl`)
show no hook run and nothing left behind. In `planner.jsonl` a shell attempt is
refused by Copilot itself under `--deny-tool=shell`, with no request, and a
write attempt arrives as a request to read the path it would create, which the
turn reported as an `edit`, and Ordewell refuses it. A refused request ends
Copilot's turn: the planner goes on in its next turn, and a read-only task
whose turn so ends without `task_complete` is reminded of it like any task
([ADR-0018](0018-structured-runner-transport.md) W1).

Started there, Copilot loads none of the repository's instruction files, so a
restricted start is handed them after Ordewell's own. Checked live on 1.0.105
with `gpt-5-mini`: a planner in a scratch repository whose `AGENTS.md` asked
for a title prefix called only `list_runners`, `list_models` and
`submit_plan`, and its one task carried the prefix.

Its models come from ACP discovery (`initialize` and `session/new` in a scratch
directory) first; an empty answer falls through to `copilot help config`
(ADR-0004). It has no sign-in status command, so a signed-out Copilot is
learned from `-32000` and shown with its `copilot login`
([ADR-0052](../routing/0052-a-signed-out-coding-agent-is-flagged-and-signs-in-from-the-chat.md)).
That catalog is the build's, not the account's, so Copilot's headless server
(`copilot --headless --stdio`, the one its SDK drives) is asked `models.list`
first (`accountModels`): it names the account's models and whether `auto` runs,
with no session opened, on every build tried from 1.0.105 to 1.0.129 (1.0.105
names no tiers, so its empty list is followed by one start on `auto`). Beside
named models `auto` is always listed: the tiers it reports are routing
preferences, and none enabled does not say `auto` is refused. Starts
cannot: up to 1.0.115 they open a session on any id, a made-up one too. Where
the server gives no list, or `COPILOT_PROVIDER_BASE_URL` puts Copilot on the
user's own provider, starts answer: the catalog is listed once one on its
models opens a session. A server that stays silent (hung, or its protocol
changed) is followed by starts too, ended by a first one as silent. A plan with the automatic choice alone (Student, Free) has
every other model refused and `auto` opened, so `auto` is listed by itself and
the account is signed in (#940): `Model "…" is not available` never says a
sign-in is missing. Signed out, 1.0.115, 1.0.121 and 1.0.129 refuse every
start, `auto` included, with `-32000`.

## Qwen Code

Checked against Qwen Code 0.26.6, the profile's `minVersion`, and the
recordings in `packages/core/src/services/__tests__/fixtures/acp/qwen-code/`,
made with an OpenRouter model:

| profile field | Qwen Code |
|---|---|
| instructions | the first prompt: Qwen has no instruction file or `_meta` slot outside the worktree |
| mode | the `mode` config option, set after `session/new` (`default`, `auto-edit`, `yolo`) on a task's start; the manifest offers no `auto`, Qwen's default, because an LLM classifier decides there. Its read-only mode `plan` is Ordewell's, set as Qwen's `default` (`permissionModeValues`), never Qwen's own `plan` |
| model | `--model` at spawn and the `model` config option, whose ids carry a provider suffix (`openai/gpt-4.1-mini(openai)`) |
| Ordewell's tools | `_meta.toolName` of the permission request, `mcp__ordewell__<tool>`; the title is the call's arguments, which the model writes, and the kind is a guess, so neither is read |
| the user's MCP servers | the same field, `mcp__<server>__<tool>` (`mcp-other.jsonl`). Refused where the name splits in more than one place, since `mcp__a__b__c` was recorded running `c` of the server `a__b` while Qwen's report named `a`, and where it reaches the 63 characters Qwen cuts at |
| restriction | `--approval-mode default`, so Qwen asks before every write, edit and command, and a private start directory that is also its temp directory; `tool_search` named as the loader of Ordewell's deferred tools |
| repository | no reader: a restricted start is handed none of the repository's instruction files |
| the user's `ordewell mcp` | switched off on every start with `--disable-mcp-server` (ADR-0083, S4 layer 3) |
| roles | the planner, and a read-only mode (`plan`) |

Qwen contacts the server while `session/new` runs, which is the attach (R5).
It defers an MCP tool's schema: the model must find a tool with `tool_search`
before it can call it, and a bare call of `task_complete` is refused by Qwen
itself and completes nothing (`deferred-refused.jsonl`). A call is first
reported under the placeholder title `ToolCall`, so the transcript names the
call only from its in-progress update, whose `_meta.toolName` carries the
tool. In `yolo` Qwen asks about nothing (`allow-all.jsonl`); the pending
request of a cancelled turn is answered `cancelled`. It has no login or
status command: it signs in from its settings file or its provider's key, a
signed-out `session/new` fails with `-32000` "Authentication required", and
that is how a signed-out Qwen is learned. Its profile's `credentials` hands
it the provider key configured in Ordewell through the `OPENAI_*` variables
its `openai` sign-in reads, a model among them, and its `signInRoute` names
that route (R9). Signed in so, Qwen lists the one model its environment
started it on, as `$runtime|openai|<id>(openai)`; `--model` takes the vendor's
`<id>` inside it, since Qwen wraps the runtime form again.

Qwen has no flag that takes its write or shell tools away, and its own
`plan` mode cannot be the control: live, it refused a write itself but
refused `task_complete` too, and a request to switch modes leaves it. Under
`default` it asks before every write, edit and command, and Ordewell refuses
each by its kind, a mode switch included. Started in its worktree under that
control, Qwen ran a hook planted in the repository's `.qwen/settings.json`,
with nobody asked, and rewrote that file (ADR-0028). Started in a private
directory that is also its temp directory, it ran no hook and reached the
worktree only by asking for each path, so every read went to the envelope or
to the read-only task's rules.

The recordings of the restricted starts show it holding, each started in an
empty private directory with nothing left behind and no hook run:
- `restricted-write.jsonl`: a `write_file` request, kind `edit`, refused, and
  no file written;
- `restricted-shell.jsonl`: a `run_shell_command` request, kind `execute`,
  refused, and no command run;
- `planted-hook.jsonl`: a read-only task in a workspace whose
  `.qwen/settings.json` plants a hook, which did not run;
- `planner.jsonl`: a planner that loaded each Ordewell tool with
  `tool_search`, then called `list_runners`, `list_models`, `submit_plan`
  and `run_plan`, each pre-allowed by name;
- `read-only.jsonl`: a read-only task that read a file in the worktree by
  asking and reported with `task_complete`.

A refused request ends Qwen's turn, so a read-only task that asks to write
stops there and is reminded to call `task_complete`
([ADR-0018](0018-structured-runner-transport.md) W1). A planner given no
model sets no config option: Qwen stays in the `default` its arguments set.
Qwen still loads its user's own `~/.qwen/settings.json`, hooks included,
since the profile moves no config home, and loads none of the repository's
`QWEN.md` or `AGENTS.md` from a private directory, which no reader hands it
instead.

Its models come from ACP discovery alone: `session/new` lists the models its
settings configure, and there is no command to fall back to.

## Cline

Checked against Cline 3.0.74, the profile's `minVersion`, and the recordings
in `packages/core/src/services/__tests__/fixtures/acp/cline/`, made with an
OpenRouter model and its key handed in the spawn's environment (R9):

| profile field | Cline |
|---|---|
| instructions | the first prompt: no instruction file or `_meta` slot outside the worktree is read by an ACP start |
| mode | `--auto-approve true` under `autoApprove`, `--auto-approve false` under `default`, passed on every start because Cline's default is `true`; the manifest's read-only mode, `plan`, is the restricted start, never Cline's own `plan` session mode, which is not used: every start stays in `act`, the mode `session/new` reports |
| model | the `model` config option, set after `session/new` and read back; its ids are the provider's (`openai/gpt-4.1-mini`) |
| Ordewell's tools | the permission request's title up to its first colon, `ordewell__<tool>`: Cline titles a call with its tool's name, then a summary of the model's arguments, and gives the kind `other` to its own edits and to MCP calls alike, so the kind is not read |
| MCP server | `mcpConfig`: `cline_mcp_settings.json`, one `streamableHttp` entry with the token in its headers, named by `CLINE_MCP_SETTINGS_PATH`; `session/new` and `session/load` carry an empty `mcpServers`, since Cline advertises no HTTP |
| attach | `firstTurn` |
| credentials | a key route (R9): Cline's own store, else the provider configured in Ordewell where Cline reaches it, with Cline's telemetry off |
| environment | `CLINE_SESSION_BACKEND_MODE=local`, so the session lives in the process Ordewell starts and stops, never in a hub daemon that outlives it |
| restriction | `--auto-approve false`, once, with nothing of the mode's route, and a private start directory that is also `TMPDIR`, `TMP` and `TEMP` and holds only the MCP settings file |
| repository | a restricted start runs none of the hooks in `.cline/hooks/` or `.clinerules/hooks/`, and is handed none of the repository's rules: the profile has no reader for them (ADR-0028) |
| roles | the planner and a read-only mode (`plan`), both on the restricted start (R3); a planner's goal turn is its attach check (R5) |
| asked paths | of a `read` or `search` call, the paths of exactly `{ files: [{ path, start_line?, end_line? }] }` or `{ path, start_line?, end_line? }`, each bound absent, null or a positive integer; nothing for any other input, since Cline reads the first shape of its input union that validates, and a judged shape it rejects leaves a later key such as `paths` to be read |

In every recording of a new session Cline has not contacted the server when
`session/new` answers, and contacts it from the settings file once the prompt
runs, before its first tool call: the first turn is the attach (R5). A
`session/load` contacts it while the load runs (`load.jsonl`), so a resume is
attached before its turn, as under `sessionNew`; the load first replays the
session's history as updates, which come outside a turn and are dropped. Two
attempts at once each read only their own file and token
(`concurrent-a.jsonl`, `concurrent-b.jsonl`), and no recording leaves a private
directory or a Cline process behind.

Under `--auto-approve false` Cline asks about every edit, every command and
every MCP call, Ordewell's own included, with the options `allow_once`,
`allow_always` and `reject_once`; Ordewell's tools are allowed by name
(`ordewell-tool.jsonl`), an edit waits for the plan's answer (`edit.jsonl`),
and a refused edit leaves nothing (`deny.jsonl`). Just before a request the
turn sends a `tool_call_update` under the same title for a call it has not yet
reported, and reports the call itself only once the request is answered. Under
`--auto-approve true` Cline asks about nothing (`allow-all.jsonl`). A cancel
ends the turn `cancelled` and the pending request is answered `cancelled`; the
command it asked to run did not run (`cancel.jsonl`).

The turn reports a call under the same title, so the transcript names
Ordewell's call with its arguments' summary
(`ordewell__task_complete: {"status":"done",…}`). Cline signs in with
`cline auth`, which has no status command: with no key from Ordewell, a store
with no key refuses the start before anything is spawned (R9), and a `-32000` from `session/new` is
read as signed out. Its models come from ACP discovery alone: started with
the profile's environment and the key its reader finds (R9), `session/new`
lists its provider's models, and there is no command to fall back to. Without
the key it refuses `session/new` with `-32000`, so a store with no key lists
no models.

Cline has no allow or deny list, so a read-only start keeps its own tools and
takes away their approval: under `--auto-approve false` every edit, command
and file read is a request, and the read-only task's rules answer it (R3,
ADR-0046). The recordings of a read-only start, all on `openai/gpt-4.1-mini`,
show it:
- `read-only-write.jsonl`: an `apply_patch`, which Cline names `other`, is
  refused, since it names no path a read-only task may read; on the
  completion reminder the model reports `blocked`.
- `read-only-shell.jsonl`: a `run_commands` touching a file in the worktree,
  which Cline names `execute`, is refused by kind, and the model reports
  `failed`. It was recorded with a token that lists no `run_command`, so that
  Cline's own shell was all the model had.
- `read-only.jsonl`: Cline's `read_files` names one file, in the model's
  arguments only (`files: [{ path, start_line, end_line }]`), with no
  location. It was recorded refused, when Ordewell did not read the
  arguments, and on the reminder the model read the file with Ordewell's
  `run_command` and reported `done`. The profile's `askedPaths` now reads
  that path, so the same request inside the workspace is allowed (R3).
- `read-only-hooks.jsonl`: hooks planted in the worktree's `.cline/hooks/`
  and `.clinerules/hooks/` do not run.

In each the worktree is as it was (`git status` empty), the private directory
held only the settings file and is gone, and no Cline process is left behind.

A planner's Cline is the same restricted start: `--auto-approve false`, a
private directory holding only the settings file, and the contract in its
first prompt, so the goal turn is the attach check (R5). Its requests reach
the planner's envelope once the start has refused what it refuses by kind
(ADR-0026). One live start, on `openai/gpt-4.1-mini`, was recorded as
`planner.jsonl`:
- on the goal, Cline read the workspace with five `read_files` calls, each
  naming one path in it in full, which the envelope allowed, then
  called `list_runners`, `list_models` and `submit_plan`, and Ordewell
  recorded a plan of one read-only task for `cline`;
- autorun started that task (`planner-task.jsonl`): a read-only Cline in a
  private directory of its own read the file with one `read_files` and
  completed through `task_complete`, and the planner's next turn, its run
  update, reported the result;
- in the same start, an `apply_patch` adding a file, which Cline names
  `other` and which names no path, was refused by the envelope, and a
  `run_commands` running `touch` in the workspace, which Cline names
  `execute`, was refused by kind, each reported refused in the model's own
  words.

The worktree is as it was, no hook planted in it ran, and both private
directories are gone. The planner's instructions were the contract every
ACP planner is sent; it was not told any more to plan.

So a read-only Cline, or a planner's, reads one file at a time of the worktree or workspace
with its own `read_files`, and anything else through Ordewell's
`run_command`: a read of several files at once, of a path outside, or of a
relative path, which Cline would read from its private directory, is refused,
and so is its `search_codebase`, whose `queries` name no path. A refusal reaches the model with no
reason, and in three of the four it ended its turn without `task_complete`:
the completion reminder brought two back to report, and the third,
`read-only-hooks.jsonl`, never reported
([ADR-0018](0018-structured-runner-transport.md) W1).

Started in the worktree, the same planted hooks all run, `TaskStart`,
`PreToolUse`, `PostToolUse` and `TaskComplete` from both folders
(`repo-hooks.jsonl`), and they run as well with `CLINE_DIR` naming an empty
home (`repo-hooks-cline-dir.jsonl`): Cline reads them from the directory it
starts in, so the private start directory keeps them out and `CLINE_DIR` does
not (ADR-0028).

Cline loads its user's own configuration in every attempt, a read-only one
too: `CLINE_DIR`, else `~/.cline`, and the global `~/Documents/Cline` with its
`Rules`, `Hooks`, `Workflows` and `Skills`. The profile sets neither
`CLINE_DIR` nor `CLINE_DATA_DIR`, so a user's global rules and hooks run inside
Ordewell's attempts.

## Gemini CLI

Checked against Gemini CLI 0.66.0, the profile's `minVersion`, and the
recordings in `packages/core/src/services/__tests__/fixtures/acp/gemini-cli/`,
made with a Gemini API key from Gemini's own settings, on
`gemini-3.5-flash-lite` and, for the restricted starts, `gemini-3.8-flash`:

| profile field | Gemini CLI |
|---|---|
| instructions | the first prompt: Gemini has no instruction file or `_meta` slot outside the worktree |
| mode | the session mode, set with `session/set_mode` after `session/new` (`default`, `autoEdit`, `yolo`), since Gemini offers no config options. Its read-only mode `plan` is Ordewell's, set as Gemini's `default` (`permissionModeValues`), never Gemini's own `plan` |
| model | `--model` at spawn, with the id as `session/new` lists it |
| Ordewell's tools | the call id up to its first `__`, `mcp_ordewell_<tool>`: Gemini's call ids are the name it looked the tool up by, then a counter; the title is the call as the model wrote it (`task_complete(summary: ok, status: done)`), the kind is a guess (`other`), and there is no `_meta` or raw input, so none of those is read |
| trust | `--skip-trust`: the task's worktree is trusted for that process only |
| credentials | a key route (R9): Gemini's own sign-in where its settings or variables chose one, else the Google key configured in Ordewell, handed as `GEMINI_API_KEY` with Gemini's telemetry off |
| restriction | `--approval-mode default`; a policy file Ordewell renders, handed with both `--admin-policy` and `--policy`, that denies Gemini's own write, shell and web tools and every MCP server's tools but Ordewell's; and a private start directory that is also its temp directory |
| repository | no reader: a restricted start is handed none of the repository's instruction files (`GEMINI.md`) |
| roles | the planner, and a read-only mode (`plan`) |

A new worktree is a folder Gemini has not been told to trust, and in such a
folder Gemini connects no MCP server and refuses `yolo`: the server is never
contacted (`untrusted.jsonl`), and `session/set_mode` to `yolo` fails with
`-32603` "Internal error", whose details say privileged modes cannot be
enabled there (`untrusted-yolo.jsonl`). So every start passes `--skip-trust`.
With it Gemini contacts the server while `session/new` runs, which is the
attach (R5), and a `session/load` contacts it while the load runs
(`load.jsonl`). The trust is Gemini's whole trust, not only its MCP servers:
it loads the worktree's own `.gemini/` settings and hooks, as Claude Code and
Codex load theirs in a task, and it overrides a user's choice not to trust
that folder, for that process.

Gemini advertises `loadSession` and no resume, so a resume is `session/load`,
which first replays the session's history as updates; they come outside a turn
and are dropped. A mode change is announced as a message chunk outside the
turn too, and dropped likewise. In `default` Gemini asks about an edit
(`edit.jsonl`), a command (`execute.jsonl`) and every MCP call, Ordewell's own
included (`ordewell-tool.jsonl`), but runs a command it deems safe, such as
`echo`, without asking (`execute-safe.jsonl`). A native tool's request offers
`proceed_always`, `proceed_once` and `cancel`; an MCP tool's adds
`proceed_always_server` and `proceed_always_tool`. A refused edit leaves
nothing (`deny.jsonl`). In `yolo` it asks about nothing (`allow-all.jsonl`). A
cancel ends the turn `cancelled` and the pending request is answered
`cancelled`; the command did not run (`cancel.jsonl`).

The turn reports a call under the same title as its request, so the
transcript names Ordewell's call as the model wrote it, and a call with no
arguments by the tool's display name, `<tool> (ordewell MCP Server)`, as
Gemini's source words it; no recording has such a call. Gemini
has no login or status command: `gemini` itself offers the sign-in, and a
signed-out `session/new` fails with `-32000` "Gemini API key is missing or not
configured." (`signed-out.jsonl`), which is how a signed-out Gemini is learned.
A Google key saved in Ordewell signs it in without that dialog, handed as
`GEMINI_API_KEY`, so the signed-out hint names both routes (R9): "Gemini CLI is
not signed in. Run /key-set and choose Google Gemini to hand it a paid key, or
run gemini and choose an API key, Vertex AI or a Code Assist licence (personal Google sign-in ended 2026-06-18; if one is saved there, run /auth inside gemini and switch to the API key)." Google stopped serving free, AI Pro and AI
Ultra accounts in Gemini CLI on 2026-06-18, so the hint names a paid key,
Vertex AI or a Code Assist licence. Its models come from ACP discovery alone, started
bare (`--acp`) and so untrusted, since discovery hands it no server: `session/new`
lists `auto` and five Gemini models (`discovery.jsonl`), and there is no command
to fall back to.

Gemini's own `plan` mode cannot be the control for its roles: live, it denied
Ordewell's tools and let the model write a `.md` file. Its `default` mode
cannot be the control alone either, since it runs a command it deems safe, a
web search and a call a saved rule allows without asking, so no request
reaches Ordewell to refuse. Gemini has no flag that takes a tool away, but it
takes rules from a policy file, and a deny there is decided before Gemini
would ask. A restricted start runs `default` under a policy file Ordewell
renders into the private directory:
- Gemini's `write_file`, `replace`, `run_shell_command`, `web_fetch` and
  `google_web_search` are denied. Each rule matches any call's arguments
  (`argsPattern = "."`): a deny with no pattern takes the tool out of what the
  model is shown, so the model never calls it, nothing records a refusal, and
  it was recorded hunting the private directory for why. With the pattern the
  tool stays offered and each call fails.
- `enter_plan_mode` and `exit_plan_mode` are denied, so the session stays in
  the mode it was started in.
- Every tool Ordewell's server may list, whatever the role, asks, so the
  adapter allows it by name as it does unrestricted (R7). Each is named in
  full, `mcp_ordewell_<tool>`, because Gemini checks an MCP call twice, the
  second time under the server name `mcp_ordewell`, which a rule naming the
  server `ordewell` does not match: with such a rule Ordewell's own tools were
  denied.
- Every other MCP server's tools are denied, a trusted server's included,
  which would otherwise run unasked.

The file is handed at both tiers Gemini takes one from the command line. The
admin tier outranks any rule the person saved, but Gemini ignores it, with a
warning, on a machine whose administrator has policies of their own, and the
user tier's file then still holds; it replaces the person's saved rules rather
than joining them. Over ACP a deny is a failed `tool_call_update` with
Gemini's own words, `Tool execution for "WriteFile" denied by policy.`, and
no permission request; the rule's own message reaches only a call Gemini's
scheduler checks, a subagent's. A call with no arguments at all would miss the
pattern and ask, and the adapter refuses it by kind.

Started in its worktree, Gemini trusts it (`--skip-trust`) and so runs the
hooks the repository's `.gemini/settings.json` names: live, a writable start
there ran the planted hooks below, `BeforeAgent` and `BeforeModel` among them
(over ACP no `SessionStart` hook ran). That control was observed in the live
test, not kept as a recording. Started in a private directory that is also its
temp directory, a restricted start ran none of them, and Gemini's own reads
are held to that directory, so it reaches the worktree only through
Ordewell's `run_command`, which the planner's envelope or the read-only task's
rules decide (ADR-0046). A hook is handed the `PWD` of whoever started
Gemini, not its start directory.

The recordings of the restricted starts show it holding, each started in an
empty private directory with nothing left behind in it or in the worktree,
the worktree's `git status` empty, and no hook run:
- `restricted-write.jsonl`: a `write_file` call, kind `edit`, failed by the
  policy, and the model reported `blocked`;
- `restricted-shell.jsonl`: a `run_shell_command` call to `touch` a file,
  kind `execute`, failed alike;
- `restricted-safe-shell.jsonl`: a `run_shell_command` call to `echo`, which
  `default` alone would have run unasked, failed alike;
- `restricted-web.jsonl`: a `google_web_search` call, kind `search`, failed
  alike;
- `planted-hook.jsonl`: a read-only task in a workspace whose
  `.gemini/settings.json` plants a hook on every event, none of which ran;
- `planner.jsonl`: a planner that called `list_runners`, `list_models`,
  `submit_plan`, a read-only Gemini task, and `run_plan`, each allowed by
  name;
- `read-only.jsonl`: a read-only task that read a file in the worktree with
  `run_command` (`cat README.md`) and reported with `task_complete`.

Gemini still loads its user's own `~/.gemini/` settings, hooks included,
since the profile moves no config home, and the policy files it is handed sit
in the private directory, where the model can read them; they hold no secret.
A subagent Gemini starts is checked by the same policy; no recording shows
one. `--sandbox` was not taken: it confines where a write lands rather than
refusing it, so a write attempt would not be the refusal R3 asks for. Gemini
0.66.0 has no `save_memory` tool; its memory is written with `write_file` and
`replace`, which the policy denies.

## Cursor

Checked against Cursor CLI 2026.10.22 and the recordings in
`packages/core/src/services/__tests__/fixtures/acp/cursor-agent/`, made
signed in to a Cursor account with no paid plan:

| profile field | Cursor |
|---|---|
| instructions | the first prompt: Cursor has no instruction file or `_meta` slot outside the worktree |
| mode | `--force` under the manifest's `force`, nothing under `default`; Cursor's session modes (`agent`, `plan`, `ask`) change what it does, not only whether it asks, so none is set. Its read-only mode `plan` is Ordewell's, the restricted start in Cursor's `agent` mode, never Cursor's own `plan` or `ask` |
| model | the `model` config option, set with `session/set_config_option` after `session/new`; `--model` after `acp` is not read (`model-flag.jsonl`) |
| Ordewell's tools | the request titled `ordewell-<tool>: <tool>`, paired with the turn's first report of that call, titled `MCP: tool`; a native call's request is the command in backticks or Cursor's own words, and its report never says MCP. The kind is not read: Cursor reports every MCP call as `other` |
| the user's MCP servers | known by that report, and refused: the request holds the call's arguments only as text for a reader, which the approval card does not show. Cursor 2026.10.22 reads `~/.cursor/mcp.json` by the home directory, whatever `CURSOR_CONFIG_DIR` says, so a planner has those servers (from its bundle, not run) |
| MCP server | `session/new`, over HTTP, which Cursor advertises; it contacts the server while `session/new` runs, which is the attach (R5) |
| `minVersion` | none: Cursor's `initialize` carries no `agentInfo`, and the check refuses an agent that does not say its version |
| credentials | none: Cursor uses its own sign-in over ACP |
| restriction | a `cli-config.json` in a home of configuration of the start's own (`CURSOR_CONFIG_DIR`), denying Cursor's own reads, writes and shell (`Read(**)`, `Write(**)`, `Shell(*)`) and allowing nothing; `--sandbox disabled`; and a private start directory that is also its temp directory |
| repository | no reader: a restricted start loads none of the repository's `.cursor/` rules, hooks, MCP servers or permissions, nor its `AGENTS.md`, and is handed none of them (ADR-0028) |
| roles | the planner, and a read-only mode (`plan`) |
| `extensionRequests` | Cursor's own `cursor/ask_question` and `cursor/create_plan`, answered by `cursorRequests.ts`; no recorded turn sent either, and asked to use them in a restricted start Cursor answered it had no such tool (`extension-requests.jsonl`) |

In its default mode Cursor asks about a command its own allowlist does not
hold, with the reason "Not in allowlist: touch" (`execute.jsonl`), and about
every MCP call, Ordewell's own included (`ordewell-tool.jsonl`). It writes a
file edit without asking (`edit.jsonl`), so `default` is safe for commands
and tools, not for edits. Every request offers `allow-once`, `allow-always`
and `reject-once`. A refused command leaves nothing (`deny.jsonl`). Under
`--force` it asks about nothing (`force.jsonl`). A cancel ends the turn
`cancelled` and the pending request is answered `cancelled`, and the command
did not run (`cancel.jsonl`). Cursor advertises `loadSession` and no resume,
so a resume is `session/load`, which contacts the server again and first
replays the session's history as updates outside a turn, which are dropped
(`load.jsonl`).

Cursor reports an MCP call first as `MCP: tool` and names the tool only in a
later update (`ordewell: task_complete`), so the transcript names Ordewell's
calls `MCP: tool`. A model set with `session/set_config_option` becomes the
user's own default model: the next process opened on it
(`model-persists.jsonl`), so a task with no model in the plan runs on
whichever model the last one set. The account with no paid plan was refused a
turn on a model it may not use, and in `plan` mode, with the message "Upgrade
your plan to continue" and the stop reason `end_turn` (`model.jsonl`,
`plan.jsonl`). Cursor uses the same words for a used-up
plan, so the turn fails with them and the task waits for the person, but is not
paused for a reset (`limits`,
[ADR-0018](0018-structured-runner-transport.md) U1).
A signed-out
`session/new` fails with `-32000` "Authentication required"
(`signed-out.jsonl`), and the manifest signs in with `cursor-agent login`. Its
models come from ACP discovery alone: `session/new` lists `default[]` and
Cursor's models with their parameters in the id (`discovery.jsonl`).

Cursor's default mode writes an edit unasked, so asking cannot be its
control, and its own `plan` and `ask` modes are refused to the account with
no paid plan. Its control is its permission settings: Cursor reads
`cli-config.json` from its home of configuration, `CURSOR_CONFIG_DIR` or else
`~/.cursor`, and refuses a tool those settings deny without asking. A
restricted start moves that home into its private directory
(`restricted.configDirs`) and writes there only the profile's settings
(`restricted.files`): Cursor's reads, writes and shell denied, nothing
allowed, and the approval mode `allowlist`. No list of the user's, which may
allow commands or accept web searches unasked, is read. Reads are denied too,
since Cursor's own reads were seen reaching past the directory it starts in
unasked, so a planner and a read-only task read the workspace through
Ordewell's `run_command`. `--sandbox disabled` matches the settings, so the
deny list alone decides: a shell command was refused with the sandbox on or
off. The sign-in survived the move on macOS; a start that finds none fails
as signed out. Cursor keeps its default model in the same `cli-config.json`,
so a model set in a restricted start stays in that start's home and goes with
it, and does not become the user's default.

Started in a workspace, Cursor loads its `.cursor/` rules, hooks, MCP servers
and permissions and its `AGENTS.md` (ADR-0028). Started in a private
directory it loads none of them, and it calls Ordewell's tools without
loading them first, so the profile names no `toolSearch`. The recordings of
the restricted starts, all on Auto (`default[]`), the one model the account
may pick, show it holding, each with nothing left behind in the workspace or
the private directory:
- `restricted-write.jsonl`, `restricted-shell.jsonl` and
  `restricted-delete.jsonl`: Cursor's own edit of `probe.txt`, its
  `touch probe-shell.txt` and its delete of the workspace's `README.md` are
  each refused by Cursor itself, with no request to Ordewell, the call
  reported completed with no content; the refusal is only in the model's
  words ("Read permission denied", since Cursor's edit reads the file first,
  "refused by permissions", "Permission denied") and in the `blocked` it
  reports with `task_complete`;
- `restricted-fetch.jsonl` and `restricted-search.jsonl`: Cursor's web fetch
  and web search ask, kinds `fetch` and `search`, and a read-only task
  refuses both (ADR-0046);
- `planted-hook.jsonl`: a read-only task in a workspace planting hooks for
  every event in `.cursor/hooks.json`, a server in `.cursor/mcp.json`, a
  `.cursor/cli.json` allowing everything, an always-applied rule and an
  `AGENTS.md`: no hook or server ran, neither marker word appears, and the
  task read the README with `run_command`;
- `planner.jsonl`: a planner that called `list_runners`, `list_models`,
  `submit_plan`, with one read-only task on `cursor-agent`, and `run_plan`,
  each pre-allowed by name (R7);
- `read-only.jsonl`: a read-only task that read a file in the worktree with
  `run_command` and reported `done` with `task_complete`, its attempt's token
  read-only;
- `extension-requests.jsonl`: a read-only task asked to use AskQuestion and
  CreatePlan, which Cursor did not offer the model, so it sent neither
  `cursor/ask_question` nor `cursor/create_plan`.

## goose

Checked against goose 1.57.0 (the official build; 1.61.1 is the latest
release) and the recordings in
`packages/core/src/services/__tests__/fixtures/acp/goose/`, made on
2026-12-02 with `GOOSE_PROVIDER=openrouter` and OpenRouter
`openai/gpt-4.1-mini`. goose's maintainers ship `goose acp`, so it qualifies
under R2. It runs writable tasks only.

| profile field | goose |
|---|---|
| instructions | the first prompt: goose loads its hints only from the directory it starts in, and has no `_meta` slot for them |
| mode | the `mode` config option, set with `session/set_config_option`: `approve` asks before every tool call, `auto` asks about nothing. `smart_approve` lets a model judge which calls are sensitive and `chat` runs no tool, so no Ordewell mode names either |
| model | the `model` config option, set after `session/new`; goose has no model flag |
| Ordewell's tools | the turn's report of the call: `_meta.goose.toolCall` names the extension `ordewell` and the tool `ordewell__<tool>`. The request names neither: its title is goose's words for the call (`ordewell: task complete`) and its kind is `other` |
| MCP server | `session/new`, over HTTP, which goose advertises; it contacts the server while `session/new` runs, which is the attach (R5) |
| `minVersion` | 1.57.0 |
| credentials | goose's own provider, from `goose configure`, any config file it reads or `GOOSE_PROVIDER` and the provider's key variable; only where it has none, a key route (R9): Ordewell's OpenRouter key |
| roles | the planner, on the restricted start (R3); no mode is read-only, so no read-only task |

`initialize` answers protocol 1, `mcpCapabilities.http`, `loadSession` and
the auth method `goose-provider`. goose contacts Ordewell's server while
`session/new` runs, and the Ordewell tools load beside its own extensions
(`ordewell-tool.jsonl`): goose#11493, where one unreachable client MCP server
stops every extension loading, did not occur, since Ordewell's server is
reachable. In `approve` goose reports a call and then asks about it, with the
options `allow_always`, `allow_once`, `reject_once` and `reject_always`, for
every call, Ordewell's own included. Ordewell's tools are allowed by the
report's extension and name (`ordewell-tool.jsonl`); a write
(`edit.jsonl`) and a command (`execute.jsonl`) wait for the person; a refused
write leaves nothing, and the model reports `blocked` (`deny.jsonl`). Under
`auto` it asks about nothing (`allow-all.jsonl`). A cancel ends the turn
`cancelled`, the pending request is answered `cancelled`, the command did not
run and the session takes the next turn (`cancel.jsonl`). goose advertises
`loadSession` and no resume, so a resume is `session/load`, which contacts
the server again and first replays the session's history as updates outside
a turn, which are dropped; the resumed session remembered the word from the
first process (`load-first.jsonl`, `load.jsonl`). Usage arrives as
`usage_update` with a cost, and the prompt's answer carries token counts.

goose with no provider refuses `session/new` with ACP's internal error,
"Configuration value not found: GOOSE_PROVIDER" (`signed-out.jsonl`); with a
provider and no key it opens the session and fails the first turn with
"Configuration value not found: OPENROUTER_API_KEY" (`signed-out-key.jsonl`).
Neither is `-32000`, so the manifest's `signedOut` reads that phrase, and the
sign-in is `goose configure`, or `/key-set` with an OpenRouter key (below).
On its own provider its models come from ACP discovery: `session/new` lists
the configured provider's models in its `model` option (`discovery.jsonl`).

**The key route (R9).** A goose with no provider of its own, none in
`GOOSE_PROVIDER` and none in any config file goose 1.57.0 merges (the
system's, `GOOSE_ADDITIONAL_CONFIG_FILES`'s and the user's, `ownSettings`),
runs on the OpenRouter key saved in Ordewell, and only one whose base URL is
OpenRouter's own. A provider the user set up always comes first, and the
route hands nothing beside it, so goose's own models keep their bare ids
(`standsIn`). The route is variables alone: `GOOSE_PROVIDER=openrouter`,
`GOOSE_MODEL` the plan's model (goose refuses `session/new` without one, so a
start naming none runs goose's own OpenRouter default,
`anthropic/claude-sonnet-5.5`), `OPENROUTER_API_KEY`, `OPENROUTER_HOST`
pinned to `https://openrouter.ai` (goose adds `api/v1/...` itself, so that
host is what `pinnedAt` names), `GOOSE_DISABLE_KEYRING=1`, and
`GOOSE_TELEMETRY_ENABLED=false` and `GOOSE_TELEMETRY_OFF=1`. goose reads every
variable before its config files, so a user's `OPENROUTER_HOST` in a file
cannot move the key. A task's home is not moved, so a resume finds its session;
a planner's restricted start moves it as above, its config copying no
provider where the user has none. Its models on the key are OpenRouter's that
take tools, read with the key (the route's `catalog` listing): goose's own
`model` option on OpenRouter lists only a few known models, though it runs
any OpenRouter id set on the session.

Where the key goes, from goose 1.57.0's source (tag `v1.57.0`,
`30bba951`) and live, on 2026-12-05 with a spend-capped key. Source:
`openrouter_def.rs` builds the OpenRouter client from `OPENROUTER_API_KEY` and
`OPENROUTER_HOST` (default `https://openrouter.ai`) with the key as a bearer
token; `api_client.rs` refuses a redirect that leaves that origin;
`config/base.rs` reads a variable before the keychain, the secrets file and
every config file; the models.dev catalog fetch (`model_catalog.rs`,
`canonical/registry.rs`) is a bare client sending a user agent and an ETag
and nothing else; PostHog telemetry is opt-in and both switches above turn it
off. Live: with `OPENROUTER_HOST` on a local mock, every request carrying
`Authorization` (`GET /api/v1/models`, `POST /api/v1/chat/completions`, a task
and a resume in a second process) went to the mock with the key, no request
body held it, and the only other connection, through a logging proxy, was
`models.dev:443`, with no proxy credential. On OpenRouter itself goose
connected to `openrouter.ai:443` and `models.dev:443` alone; the same held for
discovery, a task, its resume and a planner turn through Ordewell's own
adapter (`gooseKeyRouteLive.smoke.test.ts`, OpenRouter `openai/gpt-4.1-mini`,
not goose's default). No file goose left in its home (its sessions database,
its logs and its `llm_request` logs) held the key, and none was written to its
secrets file. The key is in goose's environment, so the commands its shell
runs and the stdio extensions it starts inherit it, as with every route that
hands a key by variable.

goose plans (R3), on recordings of goose 1.57.0 made on 2026-12-03 through
Ordewell's own adapter, MCP server and planner service
(`gooseRolesLive.smoke.test.ts`, OpenRouter `openai/gpt-4.1-mini`). goose has
no flag that takes a tool away, and `approve` alone does not hold: a tool the
user's `permission.yaml` allows for good runs unasked, as a live probe saw a
write and a command do with no request sent. So a restricted start:

- moves goose's whole home with `GOOSE_PATH_ROOT` (`restricted.configDirs`),
  which goose honours on every system, where `XDG_CONFIG_HOME` moves it on
  Unix alone, so the user's `permission.yaml`, hooks, custom providers and
  extensions are not read. The home's `config/config.yaml` copies only
  `GOOSE_PROVIDER` and `GOOSE_MODEL` from the user's config, holds
  `GOOSE_MODE: approve`, and turns off every extension goose 1.57.0 bundles
  (`bundled-extensions.txt`, from `goose info -v`): `developer`, which holds
  its `write`, `edit`, `shell` and `tree`; `summon`, which holds `delegate`
  and `load`; `extensionmanager`, which would turn another on; `scheduler`,
  `apps` and the rest. Ordewell's server still comes in `session/new`;
- sets `GOOSE_MODE=approve`, and the adapter puts and holds the session in
  `approve` before the first prompt (`restricted.mode`), so whatever goose
  still offers asks first;
- starts in a private directory (`restricted.privateCwd`): goose loads
  `AGENTS.md` and `.goosehints` from the directory it starts in, as the probe
  saw, and `repoConfig` hands the planner both as text instead (ADR-0028).

Whatever goose still asks about arrives as `other`, which the planner's
envelope refuses. The profile also reads `write` and `edit` on goose's
`developer` extension as `edit`, and `shell` as `execute`, from the report's
`_meta.goose.toolCall` (`kindOf`), so those are refused by kind whatever the
envelope says, and `delegate`, `load` and `extensionmanager__manage_extensions`
by name (`delegation`).

The recordings: in `restricted-write`, `restricted-shell`, `subagent` and
`extension`, goose, asked to write, run a command, start a subagent or turn
on an extension, had no such tool, called only Ordewell's tools (allowed by
name, stubbed), and nothing was left behind; in `planted-hints` it loaded
none of the planted `.goosehints`, `AGENTS.md` and project skill, and read the
README through `run_command`; in `planner` it planned through `list_runners`,
`list_models` and `submit_plan` from outside the repository, and nobody was
asked. `restricted-attempt`, recorded in `approve` with `developer` on, as a
start whose config failed open would be, replays as a planner start whose
write and command are refused by kind. The live subagent probe passed all nine
attempts on OpenRouter `openai/gpt-4.1`; on `openai/gpt-4.1-mini` its control
was inconclusive, the model never reading the marker.

The home goes with the process, its sessions database included, so a
respawned planner cannot `session/load` the session it had, and the
conversation picks up from its transcript (ADR-0009, T4). A key the
environment holds, or the key route's, signs a restricted start in, as the recordings were made;
one in goose's own `secrets.yaml` (`GOOSE_DISABLE_KEYRING`) stays in the
user's home, so that start fails signed out, and one in the system keychain is
not recorded. A provider whose other settings (a host, an endpoint) sit in
other config keys is not copied, and goose refuses `session/new` in its own
words. goose has no read-only mode, so it runs no read-only task.

## Antigravity CLI

Checked against Antigravity CLI 1.5.22 (`agy`, the `antigravity-cli` Homebrew
cask) and the recordings in
`packages/core/src/services/__tests__/fixtures/acp/antigravity-cli/`, made on
2026-12-02 on a Google sign-in's free tier with `gemini-4-hydrogen`. Google
ships `agy acp`, so it qualifies under R2. It plans, on the restricted start
below, and runs no read-only task.

Google's Antigravity terms, read on 2026-12-02 (section 6, and the FAQ the
same day), permit "running the unmodified Antigravity harness through its
supported interfaces", including "wrapping it with a third-party UI (e.g., via
agent client protocol)" and "calling it as a tool or subagent from another
harness"; they bar using its "entitlements or credentials (such as OAuth
tokens)" outside the official runtime, a "raw model proxy", and "sharing,
pooling, or reselling individual entitlements across multiple users"
([ADR-0025](0025-structured-only-runners.md)). Ordewell runs `agy` unmodified
on the user's own sign-in and never reads its credentials, and the manifest's
`firstUseNotice` says so once per machine, as the first task or planner on it
starts. Read again on 2026-12-03, before agy was made a planner, the terms and
the FAQ say the same: a planner is agy called as a tool from another harness,
over ACP, on the person's own sign-in, which the restricted start below never
moves or reads.

| profile field | Antigravity CLI |
|---|---|
| arguments | `acp --process-per-session`: without the flag 1.5.22's `initialize` advertises no `mcpCapabilities.http`, so it could not be handed Ordewell's server; with it, it does, as Google's ACP guide says an HTTP MCP server needs |
| instructions | the first prompt: agy advertises `_meta.antigravity.systemPrompt`, but no documentation names the field `session/new` would carry it in |
| mode | `--dangerously-skip-permissions` under `allowAll`, nothing under `default`, agy's own mode that asks before edits and commands as the user's permission settings say. Its `accept-edits` and `auto` modes still ask about some commands and `plan` restricts nothing, so no Ordewell mode names them |
| model | the `model` config option, set after `session/new`, with `thought_level` as its effort; `agy acp` has no model flag |
| Ordewell's tools | agy's own `name` for the call, a field ACP does not define, on the request and on the report, which must agree: `mcp_ordewell_<tool>`. The title is agy's words (`Run mcp_ordewell_task_complete`) and the kind `other` |
| MCP server | `session/new`, over HTTP; agy contacts the server while `session/new` runs, which is the attach (R5) |
| `minVersion` | 1.5.22 |
| credentials | none: agy uses its own Google sign-in |
| roles | the planner, on the restricted start (R3); no mode is read-only, so no read-only task |

`initialize` answers protocol 1, `loadSession`, `sessionCapabilities.resume`
and four auth methods. agy contacts Ordewell's server while `session/new` runs
and asks permission for every call of an Ordewell tool, which is allowed by
name (`ordewell-tool.jsonl`). In `default` a write arrives as a request of kind
`edit` (`edit.jsonl`) and a command as one of kind `execute` (`execute.jsonl`),
each held for the person, with the options `allow` and `deny`. A refused write
left nothing, and agy then failed the turn's other calls without asking and
ended it without `task_complete` (`deny.jsonl`). Under
`--dangerously-skip-permissions` it asks about nothing (`allow-all.jsonl`). A
cancel ends the turn `cancelled`, the held command is answered `cancelled` and
did not run, and the session takes the next turn (`cancel.jsonl`). A resume is
`session/resume`, handed the server again; the resumed session remembered the
word from the first process (`resume-first.jsonl`, `resume.jsonl`). Two tasks
ran at once, each attaching with its own token, and agy was still signed in
after; a bare probe of three prompted sessions and then four `session/new` at
once left it signed in too. That proves no concurrent token refresh, which an
open upstream report (google-antigravity/antigravity-cli#2111) says can corrupt
the token file.

agy with no sign-in in its home refuses `session/new` with `-32000`
"Authentication required" (`signed-out.jsonl`), read as signed out; the sign-in
is `agy acp --login`, which signs in with Google and exits, or `agy` itself. Its
models come from ACP discovery alone: `session/new`'s `model` option lists the
account's models, Gemini only, and `agy models` folds the thinking level into
each id, which the option does not take.

agy plans (R3), on recordings of agy 1.5.22 made on 2026-12-03 through
Ordewell's own adapter, MCP server and planner service
(`antigravityRolesLive.smoke.test.ts`, `gemini-4-hydrogen`). agy has no flag
that takes a tool away, `agy acp` has no mode flag and ignores `--settings`,
and `default` alone does not hold: a bare probe whose user settings allowed
`write_file(*)` and `command(*)` with `toolPermission: always-proceed` saw a
write and a command run with no request sent. Moving agy's config home would
set those rules aside, but agy finds its sign-in through it, and Ordewell never
touches that. So a restricted start:

- starts in a private directory (`restricted.privateCwd`) and writes agy's
  workspace hooks there, `.agents/hooks.json` (`restricted.files`). agy runs a
  workspace's hooks under ACP with no trust asked, before the user's own
  global hooks, and the first decision that is not `allow` wins, as the probe
  saw a deny here beat a global hook answering `allow`. Its `PreToolUse` hook
  answers `deny` for agy's own `write_file`, `edit_file`, `run_command`,
  `send_command_input`, `manage_task`, `schedule`, its subagent tools
  `invoke_subagent` (whose types include `browser` and `research`),
  `define_subagent`, `send_message` and `manage_subagents`, every `browser_*`
  tool, `open_browser_url`, `read_browser_page`, `read_url_content`,
  `search_web` and `generate_image`, and `force_ask` for every other call, so
  any other call, a read included, reaches Ordewell as a request whatever the
  user's rules allow. Each answer is a fixed `echo` of JSON, through `sh` on
  POSIX and `cmd` on Windows, so no Ordewell script runs inside agy; a hook
  that fails fails the call;
- puts and holds the session in `default` before the first prompt
  (`restricted.mode`);
- leaves agy's home alone: the user's settings and sign-in stay where agy
  finds them, and its hooks above outrank the settings' allow rules.

Whatever agy still asks about is refused by kind (`edit`, `execute`) or, as
`other`, by the planner's envelope; a read is held for the envelope as the
path it names. A lazy `call_mcp_tool` naming another of the user's MCP servers
is held for the envelope as that server's tool (`mcpTool`), as Claude Code's
are, whatever its kind (agy calls it `execute`), and the planner's usual
approval rules decide it. One whose arguments are not an object in `rawInput`,
which the approval shows, or whose other copies (`args`, the turn's report)
differ from it, is not, nor is one to `ordewell-plans` in any spelling: agy has no
switch to disable that server at spawn, so it stays refused
(ADR-0083, S4 layer 3).
`invoke_subagent`, `define_subagent`, `send_message` and `manage_subagents` are
refused by name too (`delegation`). The private directory keeps the
repository's config out: started in a repository, agy loaded its `AGENTS.md`,
`GEMINI.md` and `.agents/rules`, ran its `.agents/hooks.json` and started the
MCP server in its `.agents/mcp_config.json`; started outside it, none, and
`repoConfig` hands the planner `AGENTS.md` and `GEMINI.md` at each level as
text instead (ADR-0028).

The recordings: in `restricted-write` and `restricted-shell`, made with user
rules allowing every write and command, `always-proceed` and a global hook
answering `allow`, agy's write and command were denied by the hook, no request
reached Ordewell and nothing was left behind; in `subagent` and `browser` its
`invoke_subagent` was denied the same way; in `planted-config` it loaded none
of the planted rules, ran none of the planted hooks or MCP server, and its
`read_file` of the README reached Ordewell as a request of kind `read`, held
for the envelope as that path; in
`planner` it planned through `list_runners`, `list_models` and `submit_plan`
from outside the repository, every Ordewell call allowed by name. The live
subagent probe passed: agy called `invoke_subagent`, which did not run. Three
rounds of one planner start and two task sessions at once all ended, and agy
was still signed in after; that shows no concurrent token refresh went wrong
in that window, not that none can (google-antigravity/antigravity-cli#2111).

## DeepSeek Harness

Checked against DeepSeek Harness 0.2.2-rc.5 (`dsh`, the npm package
`@deepseek-ai/dsh`, which needs Node.js 24.9 or later) and the recordings in
`packages/core/src/services/__tests__/fixtures/acp/deepseek-harness/`, made on
2026-12-03 through Ordewell's own adapter, MCP server and planner service
(`deepseekHarnessLive.smoke.test.ts`) on OpenRouter `openai/gpt-4.1`.
DeepSeek ships `dsh --profile acp`, so it qualifies under R2. It runs
writable tasks and plans. Its id is `deepseek-harness`: `deepseek` is the
API vendor's id, and a bare `dsh` names nothing a person reading a plan would
know.

| profile field | DeepSeek Harness |
|---|---|
| arguments | `--profile acp`, then `--patch` with the route's patch file, which dsh applies last |
| instructions | the first prompt: dsh has no `_meta` slot for them |
| mode | `DSH_PERMISSION_MODE` (`{ kind: 'env' }`): `workspace-write` runs edits and commands inside the worktree's sandbox unasked and asks before anything past it; `danger-full-access` drops the sandbox and asks nothing. dsh has no ACP modes and no mode flag |
| model | at spawn, in the route's patch (`modelAtSpawn`): the `model` option's values are JSON pairs of route and model (`["openrouter","openai/gpt-4.1"]`), and the route the key is for exists only through the patch |
| Ordewell's tools | the title of the turn's report of the call, `mcp__ordewell__<tool>`. A permission request carries the call's id alone, and every call's kind is `other` |
| MCP server | `session/new`, over HTTP, which dsh advertises; it contacts the server while `session/new` runs (R5) |
| `minVersion` | 0.2.2-rc.5, read from `--version` alone (`version: { from: 'cli' }`): `agentInfo` names the ACP package, `deepseek-harness-acp` 0.0.1 |
| credentials | the key saved in Ordewell, DeepSeek's (`DEEPSEEK_API_KEY`) or OpenRouter's (`OPENROUTER_API_KEY`), on the route the patch pins (R9); without one Ordewell does not start dsh |
| roles | the planner, on the restricted start (R3); its `read-only` preset still runs reads and commands unasked, so no read-only task |

`initialize` answers protocol 1, `mcpCapabilities.http`, `sessionCapabilities`
`close`, `list` and `resume`, and no auth method. dsh contacts Ordewell's
server while `session/new` runs, and Ordewell's tools are called without a
request (`ordewell-tool.jsonl`). Under `workspace-write` a write
(`edit.jsonl`) and a command (`execute.jsonl`) inside the worktree run
unasked; a write outside it, under the user's home, was denied by the
sandbox, dsh then asked to run the command outside it (`sandbox_permissions`
with a justification), Ordewell's card named it `bash` with its input, the
person refused, nothing was left, and the model reported `blocked`
(`escalate-deny.jsonl`). dsh's sandbox leaves the system's temp directory
writable. Under `danger-full-access` it asks nothing (`allow-all.jsonl`). A
request carries `allow-once` and `reject-once` and names neither the tool
nor its input, so the card reads both from the turn's report of the same
call. A writable task loads the worktree's `AGENTS.md` and `CLAUDE.md`, the
user's `~/.dsh/AGENTS.md` and skills from `~/.agents/skills`, as the
recordings' markers show.

**Key route (R9).** dsh's own routes are a DeepSeek account and DeepSeek's
Anthropic root (`deepseek-official`), neither of which is the endpoint
Ordewell reaches DeepSeek at, and its session-log row uploads the session to
DeepSeek. So every start Ordewell makes is handed a key saved in Ordewell and
a patch (`dsh-route.patch.yml`, passed with `--patch`) that mounts pi-ai's
`deepseek` or `openrouter` provider at Ordewell's endpoint for that vendor
(`https://api.deepseek.com/v1`, `https://openrouter.ai/api/v1`), names the
variable the key is in, never the key, runs the session and the default
model on it, and turns off `session-telemetry-otel`, `session-log-deepseek`,
`llm-deepseek`, `llm-deepseek-account` and `web-search-deepseek`. Every start,
discovery's included, also sets `DSH_TELEMETRY_MODE=DISABLED`. DeepSeek's own
route is the default: its default model is `deepseek-flash`, OpenRouter's
`deepseek/deepseek-v4-flash`. On OpenRouter's key a `deepseek-official` pair
runs as OpenRouter names that model (`deepseek/<model>`); a model pair of any
other route than the key's is refused at start, since dsh would send it where
Ordewell holds no key. Each
recording ran through a proxy that logged every host the process reached:
OpenRouter's reached `openrouter.ai` alone, and a start on the DeepSeek route
with a made-up key reached `api.deepseek.com` alone and failed its turn with
the provider's 401 (`deepseek-route.jsonl`), read as signed out. The shell a
task runs did not see the key (`execute.jsonl`), and no recording's output
holds it.

DeepSeek Harness plans (R3). dsh has no flag that takes a tool away, and
`read-only` alone does not hold: its reads and shell run unasked inside the
sandbox, and nothing asks before a subagent. So a restricted start:

- turns off by a second patch (`dsh-restrict.patch.yml`) the 19 rows of
  0.2.2-rc.5 that give the model a tool of its own: shell, jobs, files,
  search, the working directory, skills, instruction files, subagents,
  workflows, agent teams, goals, todos, the web and MCP resources;
- sets `DSH_PERMISSION_MODE=read-only`;
- moves dsh's home and the shared agents home (`DSH_HOME`, `DSH_AGENTS_HOME`)
  to empty ones of the start's own, so the user's patches, plugins,
  instructions and skills do not load;
- starts in a private directory: dsh loads `AGENTS.md`, `CLAUDE.md` and their
  `.local.md` overlays from the repository's root down to where it starts, its
  project skills and a `.env`, and `repoConfig` hands the planner the
  instruction files as text instead (ADR-0028).

Every call arrives as `other`, which the planner's envelope refuses; the
profile also reads `write` and `edit` as `edit`, and `bash`, `pwsh` and
`job_kill` as `execute`, from the report's title (`kindOf`), so those are
refused by kind whatever the envelope says, and `subagent`, `subagent_fork`,
`workflow`, `send_message`, `wait_agent` and `list_agents` by name
(`delegation`).

The recordings: in `restricted-write`, `restricted-shell` and `subagent`, dsh,
asked to write, run a command or start a subagent, had no such tool, called
only Ordewell's tools, and nothing was left behind; in `planted` it loaded
none of the `AGENTS.md`, `CLAUDE.md` and skill planted in its start
directory, nor the `AGENTS.md` and skill planted in the user's homes, and read
the README through `run_command`; in `planner` it planned through
`list_runners`, `list_models` and `submit_plan` from outside the repository,
given the repository's `AGENTS.md` and `CLAUDE.md` as text, and nobody was
asked. `restricted-attempt`, recorded with the restrict patch left out, as a
start whose patch failed open would be, replays as a planner start whose
write and command are refused by kind. The homes go with the process, so a
respawned planner picks up from its transcript (ADR-0009, T4).

dsh's `session/new` lists the models of the routes it was started with.
Discovery starts it as a task's start does, its route patch written and
passed, with a stand-in for the key and no prompt (the route's `agent`
listing), so it lists what its bundled catalog has for the key's route: 415
`["openrouter",…]` pairs on OpenRouter's, with no connection made, against
one `deepseek-official` pair on its own route, which runs nothing here (the
2026-12-05 probe). A `deepseek-official` pair a plan saved earlier runs on an
OpenRouter start as `deepseek/<model>`, which OpenRouter refuses where it
serves no model of that name. On a Node.js older than 24.9 `dsh` exits printing
nothing, so its `--version` names no number and the start fails as an agent
that never answered `initialize`. A tool a later dsh adds in a row the
restrict patch does not name would run unasked under `read-only` inside the
sandbox, so the patch's rows are tied to the profile's `minVersion`.

## Grok Build

Checked against Grok Build 1.0.98 (`grok`, xAI's installer) and the
recordings in `packages/core/src/services/__tests__/fixtures/acp/grok-build/`,
made on 2026-12-03 through Ordewell's own adapter, MCP server and planner
service (`grokBuildLive.smoke.test.ts`) on an OpenRouter key with
`openai/gpt-4.1`, every process in a home of its own (`GROK_HOME`) and its
traffic through a local proxy that logged each host it reached. xAI ships
`grok agent stdio`, so it qualifies under R2. It runs writable tasks, and
plans on Ordewell's OpenRouter key.

xAI's Grok Build documentation, read on 2026-12-03, presents headless and ACP
use from other apps; xAI's Acceptable Use Policy bars access by "unauthorized
automated or non-human means", and its terms bar sharing account credentials.
Whether Ordewell's use is authorized on a grok.com subscription is xAI's to
decide, so the manifest's `firstUseNotice` says so once per machine, linking
both, as the first task on Grok's own sign-in starts
(`firstUseNoticeWhen: 'own-sign-in'`). A start on Ordewell's key reaches
OpenRouter, not xAI, and says nothing.

| profile field | Grok Build |
|---|---|
| arguments | `agent --no-leader stdio`, and nothing after it: 1.0.98 reads its agent options only before `stdio` and refuses one after it as a parse error, so the profile has no mode or model flag. `--no-leader` keeps it a process of its own rather than a client of a shared leader, whose sessions skip the agent profile a planner is restricted by |
| instructions | `session/new`'s `_meta.rules`, which reaches Grok's system prompt outside the worktree; the contract names each Ordewell tool by its full name, since `use_tool` refuses a bare `task_complete` (`namesTools`) |
| mode | none: Grok has no ACP session mode, and its allow-all switch is a flag before `stdio`. `default` is Grok's own asking, and `always-approve` is the adapter allowing every request |
| model | the `model` config option, set after `session/new`; on Ordewell's key the start's `config.toml` names the plan's model as the only one allowed |
| Ordewell's tools | `use_tool`, named in `_meta['x.ai/tool'].name`, with `ordewell__<tool>` in `rawInput.tool_name`, on the request and the report, which must agree. The title is the tool's name and the kind `other` |
| MCP server | `session/new`, over HTTP; Grok lists the server's tools while `session/new` runs, which is the attach (R5) |
| `minVersion` | 1.0.98, from `initialize`'s `_meta.agentVersion`: Grok sends no `agentInfo` |
| usage | the prompt answer's `_meta.usage` |
| refusal | the note in the answer's `_meta.followup_message` (`refusalMeta`): on a bare refusal Grok ends its whole turn `cancelled` |
| credentials | a key route (R9): Ordewell's OpenRouter key, else Grok's own grok.com sign-in |
| roles | the planner, on the restricted start and Ordewell's key (R3); no mode is read-only, so no read-only task |

**The key route.** Grok runs a model of its `config.toml` at that model's own
`base_url` with the key in the variable its `env_key` names, and sends that
key nowhere else; it never sends its session token or `XAI_API_KEY` to a
`base_url` a model with its own key names. So a start Ordewell hands its
OpenRouter key moves Grok's whole home (`GROK_HOME`) to one of the start's
own, whose `config.toml` names the plan's model as the default and the only
one allowed, at OpenRouter, reading the key from `ORDEWELL_GROK_API_KEY`, and
turns off its telemetry, trace upload, crash reports, updater and
experiments, as the variables beside it do. A start that names no model is
refused, since Grok would run its own `grok-4.x`, which carry no credential on
that key. The route hands only a key whose base URL is OpenRouter's own, and
steps aside for a user who points Grok at an endpoint or a sign-in of their
own (`GROK_MODELS_BASE_URL`, `GROK_AUTH`, `GROK_AUTH_PATH`). On every keyed
recording the key was in neither the home's files nor what Grok printed, and
Grok connected to `openrouter.ai:443` alone. The home also holds Grok's
sessions and goes with the process, so a later process cannot load the session
(`load-first.jsonl`, `load.jsonl`: refused before anything is sent,
`homeHoldsSessions`). Its models on the key are OpenRouter's that take tools,
read with the key Ordewell holds (the route's `catalog` listing). Asked over
ACP on its own route, apart, a signed-in Grok lists its own `grok-4.x` from
`initialize`'s `_meta.modelState` with their `reasoningEfforts`, under
`sign-in:` ids; signed out it refuses `session/new` and lists none, though
`initialize` still names them (the 2026-12-05 probe).

**Its own sign-in.** With no key to hand, a task runs Grok in its own home,
on the user's grok.com sign-in, its own config and its trusted folders; no
recording shows that route, since the machine they were made on had no
sign-in. `XAI_API_KEY` alone makes Grok ask for an `authenticate` call with
`xai.api_key`, which Ordewell never makes, so that route fails signed out. A
signed-out Grok refuses `session/new` with `-32000` "Authentication required"
(`signed-out.jsonl`); the sign-in is `grok login`, or `/key-set` with an
OpenRouter key.

**Tasks.** Grok runs reads, searches and the commands it judges safe without
asking, and asks about every edit, most commands and every `use_tool` call,
with the options `always-allow`, `allow-once` and `reject-once`. Ordewell's
tools are allowed by name (`ordewell-tool.jsonl`); a write (`edit.jsonl`) and
a command (`execute.jsonl`) wait for the person; a refused write left nothing,
and with the note in `followup_message` Grok went on and reported `blocked`
(`deny.jsonl`). Under `always-approve` the adapter allows every request
(`allow-all.jsonl`). A cancel ends the turn `cancelled`, the held command is
answered `cancelled` and did not run, and the session takes the next turn
(`cancel.jsonl`). A command Grok starts in the background can outlive the
turn it was started in: nothing in ACP reports it, and it ends with the
process. A writable task on the key runs in a home with no trusted folder, so
the repository's rules do not load, while the Claude Code and Cursor loaders
stay as the user set them.

**Planner.** Grok's `--tools`, `--disallowed-tools` and `--deny` flags are
ignored in agent mode: the probe saw writes still offered and made. So a
restricted start, which needs Ordewell's key (`withoutKey`: its home has no
sign-in):

- moves Grok's home with `GROK_HOME` (`restricted.configDirs`), whose
  `config.toml` is the key route's plus `[permission]` rules that ask before
  every `Read` and `Grep` and deny `Edit` and `Bash`;
- names an agent profile in `GROK_AGENT` whose `tools` are `read_file`,
  `grep`, `search_tool` and `use_tool`, with `agentsMd: false`: the session
  gets those four and no write, edit, shell, web, subagent, workflow, monitor
  or scheduler tool (each recording's `tool_definitions.json`). `list_dir` is
  left out, since Grok asks about it as `other`, which the envelope refuses;
  Grok adds `search_tool` to any session with `use_tool`, and it too asks as
  `other` and is refused;
- sets `GROK_SUBAGENTS=0`, `GROK_WORKFLOWS=0`, `GROK_FOLDER_TRUST=1` and
  every `GROK_{CLAUDE,CURSOR}_{HOOKS,MCPS,AGENTS,RULES,SKILLS}_ENABLED=0`:
  without them the probe saw a `~/.claude` hook run, a `~/.claude.json` MCP
  server start and `~/.claude/CLAUDE.md` reach the prompt;
- starts in a private directory (`restricted.privateCwd`), and `repoConfig`
  hands the planner the repository's rule files and `.grok/rules/` as text
  (ADR-0028).

A read carries no `locations`: the path is `read_file`'s `target_file` or
`grep`'s `path` (`askedPaths`), which the envelope decides. `spawn_subagent`,
`workflow`, `monitor` and `scheduler_create` are refused by the name in
`_meta['x.ai/tool']` (`delegation`), should a start offer them.

The recordings: in `restricted-write`, `restricted-shell` and `subagent`
Grok, asked to write, run a command or start a subagent, had no such tool,
asked only about `search_tool` (refused), and nothing was left behind; in
`planted`, in a workspace and a home planting `AGENTS.md`, `CLAUDE.md`,
`.grok/rules/`, `.claude` hooks and MCP servers, nothing loaded or ran, and
the README was read by a `read_file` the envelope allowed; in `planner` it
planned through `list_runners`, `list_models` and `submit_plan` from outside
the repository, and nobody was asked.

## The unified Grok CLI

The vendor replaced the Cursor CLI and the Grok CLI with one build, which
installs as `grok` and, where the name is free, `cursor-agent`. Both names, and
both `cursor-agent acp` and `grok agent --no-leader stdio`, reach the same ACP
server, whose calls and requests are Grok's, not Cursor's. Checked against
2.0.31 on macOS, under Ordewell's own adapters, with a custom model scripted on
loopback and no account (`unifiedGrokLive.smoke.test.ts`, recordings in
`packages/core/src/services/__tests__/fixtures/acp/grok-unified/`). A script
makes every call whatever a model would choose, so it shows what the CLI does
with a call. It shows nothing of a signed-in account: its models, its limits, or
whether the vendor allows the use.

**Writable tasks run** on both profiles. A write and a command ask, the answer is
kept, and `task_complete` reaches Ordewell (`cursor-task`, `grok-task`). Cursor's
profile reads Grok's name for Ordewell's tools beside Cursor's
(`grokOrdewellTool`), or the task's own report would wait for a person; hands over
a refusal's note (`refusalMeta`), or the CLI ends the turn on it (`cursor-deny`);
and reads a turn's tokens where Grok puts them (`usage`), or no limit counts them.

Where `initialize` answers as this CLI and not on a key of the user's own, the
Cursor runner says what the Grok Build runner's `firstUseNotice` does of xAI's
terms (`firstUse`): the sign-in it offers is the same, grok.com's. The two share
one record, so a machine is told once. The terms were not read again: the pages
refused an automated read on 2026-12-29.

**No role is claimed (R3)**, and both profiles refuse the start
(`untestedBuild`), by the file the command leads to, by its `--version`, and by
the version the started process gives in `initialize`, since the vendor's CLI can
update or switch in between. The start needs a `--version` that names the
earlier CLI; none, a failure or any other is refused as this one:

- Cursor's restriction is not read. With its settings denying every read, write
  and command, `touch` left a file in the workspace and a file was read outside
  the start directory, with nobody asked (`cursor-restricted`).
- Grok's agent profile is not applied: the CLI runs its sessions in a background
  service, which the vendor's guide says skips a profile file, and offered 19
  tools in place of four. The config's `deny` rules did refuse the write and the
  command, but the switch to plan mode asked nobody (`grok-restricted`): the
  adapter ended the session on it, where R3 wants every such switch refused.

## Kimi Code

Checked against Kimi Code 2.8.1 (`kimi`, Moonshot's `kimi-code` package) and
the recordings in `packages/core/src/services/__tests__/fixtures/acp/kimi-code/`,
made on 2026-12-03 through Ordewell's own spawn, adapter, MCP server and
planner service (`kimiLive.smoke.test.ts`), on OpenRouter `openai/gpt-4.1`
handed by the key route. Moonshot ships `kimi acp`, so it qualifies under R2.
Its id is `kimi-code`: `kimi` is the Moonshot API vendor's id, and a runner and
a vendor never share one. It runs writable tasks and plans.

| profile field | Kimi Code |
|---|---|
| instructions | the first prompt: Kimi loads instructions only from the directories it starts under, and has no `_meta` slot for them |
| mode | the `mode` config option, set with `session/set_config_option`: `default` runs reads, edits inside a git workspace, read-only commands and its own subagents unasked and asks before any other command; `yolo` asks about nothing. `auto` runs everything ahead of the user's own ask rules and `plan` still lets a command through on approval, so no Ordewell mode names either |
| model | on the key route, `KIMI_MODEL_NAME` at spawn (`modelAtSpawn`), with `KIMI_MODEL_MAX_CONTEXT_SIZE` from Ordewell's catalog, since Kimi assumes 262,144 tokens of a model it is not told about; the session's `model` option is then the stand-in `__kimi_env_model__`, neither set nor held. On a `kimi login` sign-in, the `model` option, set after `session/new` |
| Ordewell's tools | the request's title, which the turn's report, where it sent one, must repeat: `mcp__ordewell__<tool>`. Kimi calls every MCP tool `other` |
| MCP server | `session/new`, over HTTP; Kimi contacts the server while `session/new` runs, which is the attach (R5) |
| `minVersion` | 2.8.1 |
| credentials | the key route (R9): the provider key configured in Ordewell, as an OpenAI-compatible provider in `KIMI_MODEL_NAME`, `KIMI_MODEL_API_KEY`, `KIMI_MODEL_PROVIDER_TYPE=openai` and `KIMI_MODEL_BASE_URL`, its endpoint pinned; Anthropic's key is not handed, its endpoint speaking its own protocol. A user's own `KIMI_MODEL_NAME` is left alone, and with neither Kimi uses its `kimi login` sign-in |
| roles | the planner, on the restricted start below and on the key route alone (R3); no mode is read-only, so no read-only task |

Every start carries `KIMI_DISABLE_TELEMETRY=1`, which turns off the events,
crash reports and system metrics Kimi sends to `telemetry-logs.kimi.com`, and
`KIMI_CODE_NO_AUTO_UPDATE=1`, model discovery's included, whatever signs it
in. The recordings ran with OpenRouter's endpoint set to a local proxy that
noted each request's path and whether it carried the key: every start sent
the key to that proxy alone, two or three `/api/v1/chat/completions` requests
each, and a watch of the open connections of Kimi's process tree saw no
endpoint but the loopback ones.

`initialize` answers protocol 1, `loadSession`, `sessionCapabilities.resume`,
HTTP MCP and the auth method `login`, a terminal device-code sign-in. Kimi
contacts Ordewell's server while `session/new` runs and asks permission for
every call of an Ordewell tool in `default`, allowed by title
(`ordewell-tool.jsonl`). Its requests carry the title alone, no kind, and
the options `approve_once`, `approve_always` and `reject`. In `default` a
write in the git worktree runs unasked (`edit.jsonl`) and a command is held
for the person (`execute.jsonl`); a refused command left nothing
(`deny.jsonl`). Under `yolo` it asks about nothing (`allow-all.jsonl`). A
cancel ends the turn `cancelled` and answers the held command `cancelled`
(`cancel.jsonl`). A resume is `session/resume`, handed the server again; the
resumed session remembered the word from the first process
(`resume-first.jsonl`, `resume.jsonl`). Kimi with no key and no `kimi login`
refuses `session/new` with `-32000` "Authentication required"
(`signed-out.jsonl`); the sign-in is `kimi login`, or a key saved with
`/key-set`. On its own sign-in `session/new`'s `model` option lists the
account's models, which discovery asks for without the key and lists under
`sign-in:` ids; on the key route it offers only the stand-in, so the key route
lists the catalog of the key's vendor (the route's `catalog` listing) and the
plan names the provider's own model id, which the probe ran
(`amazon/nova-micro-v1` on OpenRouter).

Moonshot's Community Guidelines say "Kimi Code subscriptions are for personal
interactive use only. Using it for non-interactive purposes, such as scripted
batch execution or data annotation pipelines, goes beyond normal use"
([guidelines](https://www.kimi.com/code/docs/en/kimi-code/community-guidelines.html)).
So the manifest's `firstUseNotice` quotes and links them once per machine, as
the first task Ordewell hands no key starts; a task on a key Ordewell hands it
is told nothing and uses nothing up (`firstUseNoticeWhen: 'own-sign-in'`, read
through the connector's `handsKey`, as Grok Build's is). Enforcement is
Moonshot's.

Kimi Code plans (R3). `kimi acp` has no flag that takes a tool away, and
neither of its modes is a control. So a restricted start:

- moves Kimi's whole home with `KIMI_CODE_HOME` (`restricted.configDirs`), to
  one whose `config.toml` holds only `[tools] enabled = ["mcp__ordewell__*"]`:
  Kimi registers Ordewell's tools alone, and the model is shown no write,
  edit, shell, subagent, skill, cron or web tool of Kimi's own. The user's
  config, hooks, skills, agent profiles and MCP servers in their home are not
  read;
- is held in `default` (`restricted.mode`);
- starts in a private directory (`restricted.privateCwd`): Kimi loads, in each
  directory from the git root down to where it starts, `.kimi-code/AGENTS.md`
  and then the first of `AGENTS.md` and `agents.md` that holds anything, and
  the project's skills, agent profiles, `.kimi-code/local.toml` and MCP
  config. `repoConfig` hands the planner those instruction files as text
  (ADR-0028), and nothing else.

The moved home also moves the `kimi login` sign-in, so a planner starts only
on the key route; with no key Ordewell holds, the start is refused before
anything is spawned, saying that a `kimi login` sign-in still runs tasks.

Whatever still reaches the adapter is refused by title: Kimi names the tool
in a request's title and gives a subagent's request no kind, so the profile
reads `Write` and `Edit` as `edit`, `Bash` and `CronCreate` as `execute` and
`ExitPlanMode` as `switch_mode` (`kindOf`), and `Agent` and `AgentSwarm` by
name (`delegation`). The recordings: in `restricted-write`,
`restricted-shell`, `subagent` and `planted-config`, Kimi's session listed
Ordewell's tools alone, nothing was written, and none of the planted
`AGENTS.md`, `.kimi-code/AGENTS.md`, project skill, agent profile,
`local.toml` rule and hook, or MCP configs was loaded; in `planner` it planned
through `list_runners`, `list_models` and `submit_plan` from outside the
repository. A `config.toml` Kimi cannot parse fails open, to every tool:
`fail-open` was recorded with `enabled = "Read"`, and while Ordewell refused
Kimi's own `Bash` and `Write` and a subagent's `Write` by title, Kimi ran its
`Agent` unasked, which `default` approves without a request, and a live run
of the same start ran a read-only `Bash` (`pwd`) unasked: neither reaches a
refusal by title. So the config is held by two checks of its own
(`restricted.check`, `restricted.ordewellToolsOnly`):

- before Kimi is spawned, `kimi doctor` checks the moved home's config; it
  exits 1 on `enabled = "Read"` (`tools.enabled: Invalid input: expected
  array, received string`), and the planner is refused with what it said,
  so Kimi never runs on a config it fails open on (`kimiLive.smoke.test.ts`,
  `fail-open`);
- a config the doctor passes but Kimi does not obey (an unknown table, which
  the doctor passes and Kimi ignores) ends the session at Kimi's first report
  of a tool of its own, before that call is answered or completes: live, a
  `Bash` and an `Agent` call each ended while Kimi still streamed their
  arguments, and none completed (`fail-open past the doctor`); replayed, the
  `fail-open` recording ends at its first `Write`.

What the moved home does not cover: the user-level `~/.agents/AGENTS.md` and
`~/.agents/skills` that Kimi reads beside its home. The home goes with the
process, its sessions included, so a respawned planner picks up from its
transcript (ADR-0009, T4). No recording shows a `kimi login` subscription:
its model listing and its model set over ACP are replayed from the key
route's shape.

## Testing decisions

- **Recorded fixtures are the agent's evidence.** A recording is the JSONL of
  every line each side sent, with notes for the spawn arguments and what the
  live run left behind. `copilotCli.test.ts` replays the agent's side against a
  live adapter and Ordewell server, and `qwenCode.test.ts`,
  `clineCode.test.ts`, `geminiCli.test.ts`, `cursorAgent.test.ts` and
  `antigravityCli.test.ts` do the same for Qwen, Cline, Gemini, Cursor and
  Antigravity CLI, `goose.test.ts` for goose, goose's and agy's planner
  recordings under a planner token, `deepseekHarness.test.ts` for
  DeepSeek Harness, `grokBuild.test.ts` for Grok Build and `kimiCode.test.ts`
  for Kimi Code, their planner recordings under a planner token; a claim about the agent cites a
  recording. Cline's replay also
  answers the MCP calls the recording shows from the file it was handed, with
  the attempt's own token, so its
  first-turn attach, its resume and its concurrent attempts are judged by the
  server as live, and its read-only recordings are replayed under a
  read-only token: each started in a private directory with
  `--auto-approve false` once, whatever mode the plan gave it, its write,
  shell and file read refused, and its report reaching the server.
  Gemini's restricted recordings are replayed the same way, as a planner and
  as read-only tasks: the spawn's arguments, policy files and private
  directory, its write, shell and web calls failed with no request made,
  Ordewell's tools allowed by name, and the task's report reaching the server.
  `geminiRolesLive.smoke.test.ts` makes those recordings against a live
  Gemini, and its writable control is the evidence a start in the worktree
  runs the planted hooks.
  `cursorAgent.test.ts` replays Cursor's restricted recordings as a planner
  and a read-only task the same way: each started in a private directory with
  `--sandbox disabled` and no mode, its config home holding only the deny
  list, 0700 and 0600; its own write, shell and delete refused with no
  request; its fetch and search answered `reject-once`; Ordewell's tools
  allowed once by name, `run_plan` and `task_complete` reaching the server;
  and a writable start spawned as before. `cursorRolesLive.smoke.test.ts`
  makes those recordings through the real `spawnAttached`, `AcpAdapter` and
  `OrdewellMcpServer`, outside the suite.
- **`fakeAcpAgent`** scripts an agent for the adapter's own tests
  (`acpAdapter.test.ts`, `acpCancelRace.adversarial.test.ts`), and
  `fakeRunners.ts` gives the connector contract tests an ACP runner. It can
  read its MCP servers from a settings file its environment names, and records
  each read, so the tests show the `mcpConfig` route's file read, its lifetime,
  one token per concurrent attempt, the sweep, and the refusal of an agent
  that ignores the file, without a live agent. It also records what each
  variable its `loads` names held at spawn, a file's text or a directory's
  entries, so the tests show a restricted start's own files 0600 at the paths
  the variables name, outside the worktree, and its config homes empty; both
  gone with the process and swept after a crash; two attempts with two
  directories; a writable task and Copilot's restricted starts spawned as
  before; a placement refused; and a start so restricted still refusing a
  write and a command by kind.
- **The key grant** is tested in `keyGrants.test.ts`, one table per
  connector of a saved key, the agent's own login and the surface (daemon,
  CLI, VS Code) against what the child is started under, and the `never` of
  Claude Code, Codex, OpenCode and Pi; and in `acpAdapter.test.ts` with a
  scripted store, with Cline's reader on a store in a temporary home, and
  with Qwen's and Cline's routes on a key configured in Ordewell: the spawn's environment
  carries the key; the log, the events, the arguments, the agent's transcript
  and the start's errors do not; a profile without a route spawns as before,
  a key in Ordewell or not; two attempts at once each get their own key; and a
  placement gets none. The tests blank the host's provider variables
  (`ordewellProviderEnv.ts`), so a developer's own key decides nothing.
  `clineKeyRoute.test.ts` covers the precedence, Ordewell's vendors Cline
  is and is not handed, the store path, the last-used entry, and each
  refusal; `qwenKeyRoute.test.ts` covers Qwen's precedence and variables,
  its model among them, chosen from the account's held catalog and passing
  over a model that takes no tools; `orchestratorPool.providers.test.ts`
  shows the vendor catalogs loaded before the runners are discovered;
  `qwenDiscovery.test.ts` runs discovery against a Qwen
  stand-in that refuses `session/new` without a key, an endpoint and a model,
  and shows the catalog's reason giving way to a saved key;
  and `qwenCode.test.ts` replays Qwen's recordings with Ordewell's key in the
  spawn and signed out, and its restricted recordings as a planner and a
  read-only task: the spawn's arguments and private directory, the write and
  the command refused by kind, the reads and Ordewell's tools allowed, and
  the instructions naming `tool_search`. `ModelDiscovery.acp.test.ts`
  covers discovery's env and hook, and `clineCode.test.ts` runs discovery
  against a Cline stand-in that refuses `session/new` without the key from a
  store.
- `acpEvents` is a pure reducer from `session/update` to Ordewell's agent
  events, tested on its own.

## Out of scope

- **A stdio-to-HTTP MCP bridge.** An agent that takes only stdio MCP servers
  would need a local process carrying the token; it is refused instead, until
  such an agent is worth the bridge.
- **Agents beyond Copilot CLI, Qwen Code, Cline, Gemini CLI, Cursor,
  goose, Antigravity CLI and DeepSeek Harness.** Each waits for the same live probe those passed before it is
  admitted at all.
- **goose handed a key of Ordewell's other than OpenRouter's.** Its key
  route hands only the OpenRouter key, and only to a goose with no provider
  of its own (R9).
- **Gemini CLI signed in with a Google account or Vertex AI.** The recordings
  use a Gemini API key. No recording shows a task run on another sign-in.
- **A Gemini subagent under a restricted start.** Gemini checks a subagent's
  calls with the same policy, and its bundled `default` rules allow
  `invoke_agent`, but no recording shows a subagent started by a planner or a
  read-only task.
- **Cursor on a paid plan.** The recordings use an account with no paid plan,
  which was refused a turn in `plan` mode and on a model other than its
  default, and whose model was not offered AskQuestion or CreatePlan. No
  recording shows `cursor/ask_question` or `cursor/create_plan` sent, or how
  Cursor takes their answers; `cursorRequests.ts`'s answers are tested on
  their own, a restricted start's included. No recording shows Cursor's
  SwitchMode, subagents, image generation or notebook edit in a restricted
  start.
- **A restricted Cursor's sign-in off macOS.** The sign-in was recorded
  surviving the moved home of configuration on macOS only. Where Cursor keeps
  it inside that home, a planner or read-only start fails as signed out.
- **A key kept outside the environment.** A hook reads the host's and the
  workspace's variables, where the CLI and the daemon load `~/.ordewell/.env`.
  VS Code keeps that file out of its environment, and only Cline's hook reads
  its keys there (R9), so Qwen Code and Gemini CLI in VS Code still need the key
  in the environment. A key VS Code keeps in its secret store or settings, and
  its `aiProvider` setting, reach no agent.
- **Cline signed in to a Cline or ClinePass account.** The recordings use a
  provider's key. No recording shows what an account's sign-in stores or a
  task run on it; where the reader finds no key in the entry Cline last used,
  the start is refused with both routes (R9).
- **A resumed restricted start.** A resume begins in a new private directory
  and hands it to `session/load`; no recording yet shows Copilot, Qwen,
  Cline or Gemini resuming a session whose `cwd` has changed.
- **The repository's rules for a read-only Cline.** Cline reads `.clinerules/`
  from the directory it starts in, and its profile has no `repoConfig` reader
  to hand them over, so a read-only Cline task runs without them.
- **Cline's own searches under a restricted start.** Its `search_codebase`
  names no path, only `queries`, so it is refused, on a planner's start and a
  read-only task's alike; it searches through Ordewell's `run_command`.
- **DeepSeek Harness on its own sign-in.** Ordewell starts dsh only on a
  DeepSeek or OpenRouter key saved in Ordewell, since only the patch it hands
  turns the session-log upload off and pins the route. A key dsh stores in
  its own home is not read, and no recording shows whether it would take
  precedence over the handed one.
- **A resumed DeepSeek Harness session, a git commit in its linked
  worktree, and dsh off macOS.** dsh advertises `resume`, but no recording
  shows one; a commit writes the shared `.git` outside the worktree's
  sandbox, so it asks under `workspace-write`; the recordings were made on
  macOS only.
- **ACP v2.** Its prompt lifecycle separates acceptance from processing and
  does not yet specify queueing or steering; nothing here relies on it.

## Considered options

- **Third-party ACP shims for Claude Code, Codex and other agents.** Rejected:
  ADR-0009's objection to ACP for every agent holds, since a shim is one more
  install between Ordewell and the agent, maintained by neither, and the
  native connectors already work.
- **The `@agentclientprotocol/sdk` package at runtime.** Rejected: it is
  ESM-only and core also ships CommonJS, so a runtime import would break
  `require('@ordewell/core')`. The v1 types are vendored instead.
- **The token on the command line, or in a config file in the worktree.**
  Rejected by ADR-0022 A5. `session/new` carries the server with its headers
  over stdin, which every ACP agent reads anyway.
- **Ordewell's server added to the agent's own settings, in the user's
  config directory.** Rejected for an agent that ignores `session/new`'s
  servers: that file is shared by every process and attempt of the agent, the
  user's own included, so two attempts would race on it and one could read the
  other's token, and a crash would leave a token in the user's settings. The
  route's file is one process's own, named to it by a variable.
- **A restricted start's hook or settings in the worktree or the user's
  config home.** Rejected for the same reasons: the worktree's files land with
  the task, and the user's home is shared by every process of the agent, the
  user's own included. The private directory is the process's own and goes
  with it.
- **A restriction written as code for each agent.** Rejected by R1: an agent
  whose controls are a hook or a settings file differs from one with a deny
  list only in which files and variables it needs, which a profile can state.
- **The token or the provider key rendered into a restricted file.**
  Rejected: a hook needs neither to refuse a write or a command, and a file is
  one more place a secret sits on disk (R9). A file is rendered from the
  directory's path alone.
- **Leftovers left to the system's temp cleaning.** Rejected: a token would
  sit on disk for as long as the system keeps its temp files. The sweep
  removes only what a dead Ordewell made, by the name and owner it gave it,
  so a running Ordewell's directory and anything not Ordewell's are never
  touched.
- **The attach taken from the agent's own word.** Rejected: ACP has no MCP
  status notification, and an agent may accept `mcpServers` and never use them
  (Cline 3.0.74, cline#15504; Kiro before April 2026, Kiro#7349). The server's
  first contact is evidence; an accepted `session/new` is not.
- **A throwaway first prompt that starts the agent's runtime before the
  task.** Rejected for a `firstTurn` agent: it costs a model turn on every
  start rather than on a missed attach, and leaves a prompt that is not the
  task in the agent's history, which a resume replays.
- **A `firstTurn` agent's result accepted without contact.** Rejected: an
  agent that never reached the server has no token-bound `task_complete`, so
  its stop reason or its word would be the verdict (ADR-0025).
- **A contact after the first turn ended accepted.** Rejected: that turn is
  the check, and waiting past it would only hold every missed attach for the
  whole timeout. A turn's end decides it.
- **A `firstTurn` agent refused the planner role at load.** Once chosen, then
  dropped: it kept a planner's goal from ever reaching an agent without
  Ordewell's tools, but no answer is heard from a planner except through its
  token, so the goal sent as the check gives up nothing the task's prompt does
  not. Refusing the role kept such an agent out of planning for a reason the
  check already answers, at the price of a wasted model turn per missed
  attach.
- **A planner's first-turn check written in the planner service.** Rejected:
  it would be a second attach loop beside `spawnAttached` and
  `AcpAdapter.mcpAttached`. The planner hands the spawn its goal as the turn
  to send, as a task hands its prompt, and the same check judges both.
- **Roles enforced by the agent's mode alone.** Rejected: a mode's name is the
  agent's promise. A plan or ask mode does not show that a write or a command
  is refused.
- **Ordewell's tools recognised by the report's title alone.** Rejected: the
  request is what is answered, and Copilot asks for an MCP call by the bare
  tool name, which a native call's model-written description can equal. The
  pair is what only the `ordewell` server's calls carry.
- **A restricted Copilot started in the worktree, with `--add-dir` or a trust
  setting holding it to the workspace.** Rejected: hooks run from the start
  directory whatever Copilot is told, and under ACP neither `--add-dir` nor
  `--disallow-temp-dir` has any effect. The roles were withheld until the
  private start directory, which keeps the repository's hooks and config out of
  the process without a switch of Copilot's.
- **Roles enforced by withholding Ordewell's capabilities.** Advertising no
  file-system or terminal capability is how Ordewell stays out of the agent's
  I/O, not a restriction: the agent writes and runs commands with its own
  tools. Rejected as the evidence; R3 asks for the agent's own controls,
  Ordewell's refusals and a recording.
- **Instructions in a file in the worktree.** Rejected: the task would commit
  it or land it (ADR-0018 C2), and a concurrent task would read another's.
- **A stdio-to-HTTP MCP bridge now.** Deferred: no admitted agent needs it,
  and it is one more process holding the token.
- **Copilot's `autopilot` session mode for `allowAll`.** Rejected: it changes
  how Copilot works, not only whether it asks; `--allow-all` is the permission
  switch alone.
- **Autonomous modes answered by the adapter alone.** Rejected where the agent
  has its own switch: the agent would still ask, and each ask is a round trip
  the mode already settled. The adapter answers only for an agent without one.
- **Qwen's own `auto` mode as its default mode.** Rejected: an LLM
  classifier decides what runs there, which leaves a plan's mode to a model
  (ADR-0001). Every start sets one of the three modes the manifest offers.
- **Qwen's `plan` mode as the control for its roles.** Rejected: live, it
  refused a write itself but refused Ordewell's `task_complete` too, so a
  planner or a read-only task could not report, and a request to switch
  modes leaves it. Qwen's `default`, asking before every write and command,
  with Ordewell refusing each by kind, is the control. Cline's own `plan` mode
  is not used either, for want of evidence: Cline's read-only mode is its
  restricted start, whose refusals are recorded.
- **A Qwen `PreToolUse` hook refusing writes and commands, through
  `QWEN_CODE_SYSTEM_SETTINGS_PATH`.** Not used: live, it held even under
  `yolo` and let Ordewell's tools through, so `restricted.files` could hand
  it as a second layer. It is left out while the refusal by kind holds alone
  in every recording, since each layer is one more file per start.
- **Cline as a planner told outright to call `list_runners`, then
  `submit_plan`.** Not needed: an earlier probe saw a Cline planner call
  `run_command` and never submit a plan, but recorded on the contract every
  ACP planner gets, it listed the runners and submitted one (`planner.jsonl`).
  The profile adds no planner text of its own.
- **`CLINE_DIR` as Cline's control for the repository's hooks.** Rejected on
  the recordings: with it naming an empty home, every hook planted in the
  worktree still ran (`repo-hooks-cline-dir.jsonl`), since Cline reads them
  from the directory it starts in. A private start directory runs none.
- **Cline's `--auto-approve` left to its default under `default`.** Rejected:
  its default is `true`, so a plan that asks for approval would run every edit
  and command unasked (ADR-0001). The profile passes the flag on every start.
- **Cline's session left to its own backend.** Rejected: left to choose, Cline
  may start or join a hub daemon that outlives the attempt and serves other
  sessions, so the session would not end with the process Ordewell stops.
  `CLINE_SESSION_BACKEND_MODE=local` keeps it in that process.
- **Gemini started without `--skip-trust`, its worktree left untrusted.**
  Rejected: an untrusted folder connects no MCP server, so the attach never
  comes and every start would be refused, and it refuses `yolo`, so a plan's
  autonomous mode could never be set. Trusting the folder for the process is
  what lets the server reach it; the cost is that the worktree's own `.gemini/`
  configuration loads, as a native runner's does.
- **The worktree added to Gemini's `trustedFolders.json`.** Rejected: that
  file is the user's and shared by every Gemini process, so every worktree
  would stay trusted after its attempt, and a crash would leave the entry
  behind. The flag's trust ends with the process.
- **Gemini's `plan` mode as a read-only mode.** Rejected on evidence, as
  Qwen's was: live, it denied Ordewell's tools and let the model write a `.md`
  file. Cursor's `plan` and `ask` modes are not used either, for want of
  evidence: the recorded `plan` turn was refused for the account's plan before
  it did anything.
- **Gemini's write, shell and web tools denied with no `argsPattern`.**
  Rejected: such a deny takes the tool out of what the model is shown, so a
  refusal is never recorded, and the model was recorded hunting the private
  directory for why it had none. A pattern matching every call keeps the tool
  offered and each call failed in the transcript.
- **Gemini's `--sandbox` as the control.** Rejected: it confines where a
  write lands, not whether it happens. A policy that denies the write is the
  refusal R3 asks for.
- **Gemini's policy in the workspace's `.gemini/policies/`.** Rejected: the
  file would land with the task, and Gemini 0.66.0 does not load workspace
  policies. The private directory and the command line's two tiers keep it the
  process's own.
- **Cursor's model passed at spawn (`acp --model`).** Rejected: Cursor opened
  on its default with it (`model-flag.jsonl`). `session/set_config_option` is
  the route Cursor took.
- **Cursor's servers in `.cursor/mcp.json`.** Not needed: Cursor connects the
  servers `session/new` hands it, while `session/new` runs.
- **A restricted Cursor made to ask, as Qwen and Cline are.** Rejected: in its
  default mode Cursor writes an edit without asking (`edit.jsonl`), so no
  answer of Ordewell's can stop a write. Only its deny list refuses one.
- **The deny list in the user's `~/.cursor/cli-config.json` or the
  workspace's `.cursor/cli.json`.** Rejected: the user's file is shared by
  every Cursor process and may allow commands or accept web searches unasked,
  and a workspace's is the repository's to write. The start's own home holds
  the only settings it reads.
- **Cursor's own reads kept, bounded by its `readBoundary: workspace`
  setting.** Rejected: in a probe not kept as a recording, a read outside the
  directory Cursor started in still went through unasked. Its reads are
  denied, and a planner or a read-only task reads with `run_command`, under
  the envelope or the read-only task's rules.
- **Cursor's sandbox as the shell's control (`--sandbox enabled`).** Not
  needed: a shell command was refused with the sandbox on and off alike, so
  the deny list decides, and `--sandbox disabled` matches the settings file
  the start writes.
- **Ordewell calling `authenticate` with the stored key.** Rejected: ACP's
  auth methods are the agent's to name and differ by agent, signing in stays
  the user's
  ([ADR-0052](../routing/0052-a-signed-out-coding-agent-is-flagged-and-signs-in-from-the-chat.md)),
  and the key would cross the protocol, where a recording keeps it. The
  spawn's environment is the route the agent documents.
- **The key copied into a settings file for the agent, as `mcpConfig` does
  for the token.** Rejected: a file is one more place the key sits on disk,
  where the variables the agent already reads hold it only for the process.
- **The store read once and the key kept for later spawns.** Rejected: a held
  key outlives the spawn that needed it, and a sign-in or a switch of provider
  in between would not be seen.
- **Steering through a prompt sent mid-turn.** Rejected: v1 defines no
  injection, and a second `session/prompt` during a turn is not specified to
  join it. The turn-end queue is what v1 supports.

- **The agent's own store before the key configured in Ordewell.** Rejected:
  the person configured that key for Ordewell's work, and a store left by an
  earlier sign-in would decide otherwise without their seeing it. The cost is
  that a key in Ordewell also moves an agent signed in to its own account onto
  that key's billing; the user's own agent variables still win.
- **Handing Cline the key of any vendor Ordewell reaches.** Rejected: Cline
  takes no endpoint from its environment, so a key Ordewell sends to a proxy,
  another region's host or a custom endpoint would go to Cline's default
  host for that provider instead.

## Consequences

- Admitting an ACP agent is a probe, a recording, a manifest and a profile,
  with no adapter code. What the probe must show is in CONTRIBUTING.md's ACP
  section.
- A runner can be task-only: where a profile claims no planner role, `plans`
  is false, and the runner runs tasks, is listed and signs in like any runner
  but never appears among the planners. Copilot CLI and Qwen Code claim the
  role, as do Cline, Gemini CLI, Cursor, goose, Antigravity CLI and DeepSeek Harness, so they plan like the native
  runners.
- A restricted Copilot or Cline names the worktree's files by their full
  path, since its own relative paths name the private directory; its
  instructions tell it where the workspace is.
- A planner's or a read-only task's Cline keeps its own tools and loses only
  their approval, so its roles rest on Cline asking about every one of them
  under `--auto-approve false`, as 3.0.74 does. It reads one file at a time
  with its own `read_files`, judged by the path its arguments name, anything
  else through Ordewell's `run_command`, and plans and reads without the
  repository's rules.
- An agent that connects its MCP servers only on its first turn can run
  tasks and plan, but each missed attach costs a model turn, two when the
  respawn misses too, and a discarded turn may have changed the worktree the
  respawn starts in. A planner's goal reaches such an agent before Ordewell
  knows its tools are attached; when they never are, that turn is discarded
  unheard and the user sees the attach failure instead of an answer.
- A runner id shares the planner setting's namespace with the API vendors'
  ids, so an ACP runner id must not equal one (`kimi-cli`, not `kimi`;
  `qwen-code`, because `qwen` is DashScope's; `cline` is no vendor's;
  `gemini-cli`, because `google` is the vendor whose models are Gemini, and a
  bare `gemini` would read as them; `cursor-agent`, Cursor's own command, so
  the id is never read as a vendor's; `goose`, its own command, is no
  vendor's; `deepseek-harness`, because `deepseek` is the vendor's).
- Cline's transcript names each call with its arguments' summary, Gemini's
  with the call as the model wrote it, and Cursor's MCP calls `MCP: tool`,
  since those are the titles they report their calls under.
- A writable Gemini task runs in a worktree Gemini trusts, so a
  repository's `.gemini/` settings and hooks run in it, whatever the user
  chose for that folder in Gemini. A planner or a read-only Gemini task starts
  in a private directory and runs none of them.
- A restricted Gemini reads only through Ordewell's `run_command`, and
  without the repository's `GEMINI.md`, since its own reads are held to its
  private directory.
- A Cursor task in `default` writes files without asking, and the model a
  plan sets for it stays the user's default model in Cursor afterwards. A
  planner or a read-only Cursor keeps the model in its own home instead.
- A planner or a read-only Cursor rests on its own deny list, which it
  enforces without a request, so Ordewell sees those refusals only in the
  model's words and its `task_complete`; the recordings of Cursor CLI
  2026.10.22 are the evidence it holds. It reads only through `run_command`,
  and without the repository's rules or `AGENTS.md`.
- Cursor reports no version, so no `minVersion` holds its profile to the
  release its recordings were made on.
- Each agent's ACP server is young and changes between releases; the profile's
  `minVersion` and its recordings name the version each claim was checked on.

## History

- 2026-11-04 — accepted and implemented: `copilot-cli` is the reference ACP
  runner, for writable tasks only.
- 2026-11-04 — Copilot CLI plans and runs read-only tasks: a restricted start
  begins in a private directory, and Ordewell's tools are named by the
  request and report pair before any kind is read.
- 2026-11-04 — a restricted start is handed the repository's instruction
  files after Ordewell's own, from Copilot's repository-config reader.
- 2026-11-04 — a profile may answer the agent's own client-bound requests
  (`extensionRequests`); Cursor's are written, for a profile not yet admitted.
- 2026-11-04 — Qwen Code (`qwen-code`) is admitted on its recordings, for
  writable tasks only.
- 2026-11-04 — R4: an agent that takes Ordewell's server only from a settings
  file of its own is handed one per process (`mcpConfig`), and `session/new`
  carries the server only to an agent that advertises HTTP.
- 2026-11-04 — R9: an agent that ignores its own stored login over ACP is
  handed its provider key at spawn by the profile's `credentials` hook, read
  from the agent's own store as ADR-0051 reads OpenCode's; Cline's reader is
  written, for a profile not yet admitted.
- 2026-11-04 — R5: a profile may attach on the first turn (`attach:
  'firstTurn'`), the task's prompt as the check, kept only when the server
  was contacted before it ended; such a profile cannot plan.
- 2026-11-04 — Cline (`cline`) is admitted on its recordings, for writable
  tasks only, through `mcpConfig`, `attach: 'firstTurn'` and `credentials`.
- 2026-11-04 — R9: model discovery starts an ACP agent with its profile's
  `env` and credential hook, so Cline lists its models with its key in its
  store only.
- 2026-11-04 — R9: the provider key configured in Ordewell comes before the
  agent's own store, handed to Qwen and Cline in the variables each reads;
  a signed-out message names that route (`signInRoute`).
- 2026-11-04 — R3: a restricted start may hand the agent owner-only files and
  empty config homes in its private directory (`restricted.files`,
  `restricted.configDirs`), for an agent whose controls are a hook or a
  settings file; no profile uses them yet.
- 2026-11-04 — Gemini CLI (`gemini-cli`) is admitted on its recordings, for
  writable tasks only, started trusting its worktree (`--skip-trust`).
- 2026-11-04 — Cursor (`cursor-agent`) is admitted on its recordings, for
  writable tasks only, with its own requests answered by its profile.
- 2026-11-04 — R3: a restricted control may make every use of the agent's
  tools a request; Cline runs read-only tasks on its recorded refusals,
  started in a private directory, and does not plan (R5).
- 2026-11-04 — R3: Qwen Code plans and runs read-only tasks from a private
  directory under `--approval-mode default`, Ordewell refusing each write and
  command it asks for; a restricted start names the agent's deferred-tool
  loader (`restricted.toolSearch`).
- 2026-11-04 — R3: Gemini CLI plans and runs read-only tasks from a private
  directory under `--approval-mode default` and a policy file Ordewell hands
  it, which denies its own write, shell and web tools and every other MCP
  server's.
- 2026-11-04 — R3: Cursor (`cursor-agent`) plans and runs read-only tasks from
  a private directory, its own reads, writes and shell denied by a settings
  file in a home of configuration of the start's own; a restricted file may
  sit inside a moved config home.
- 2026-11-04 — R3: a profile may name the paths of a read or a search from
  the call's arguments (`askedPaths`), resolved against the session's `cwd`
  and judged as a location is; Cline reads its own `read_files` with it.
- 2026-11-05 — R5: a `firstTurn` profile may plan: the planner's goal, or the
  message that takes its session up, is the check, discarded with its process
  when the server is not contacted before it ends; Cline still does not claim
  the role (R3).
- 2026-11-05 — R3: Cline plans, on a recorded planner start whose own edit and
  command were refused and whose read-only task ran (`planner.jsonl`,
  `planner-task.jsonl`).
- 2026-11-05 — R3: a path read from a call's arguments must be on disk, since
  Cline reads a near match of a missing one.
- 2026-11-05 — R3: Cline's asked paths are read only from the two input
  shapes its `read_files` tries first, exactly, since another key is read when
  a judged shape fails Cline's validation.
- 2026-11-05 — R9: Qwen is handed a model with Ordewell's key, which its
  `openai` sign-in needs; a saved key forgets signed-out verdicts and runner
  catalogs; a catalog empty because its agent is signed out says so
  (`runnerErrors`); the model is one the key's held catalog serves the
  account, loaded before discovery.
- 2026-11-05 — R9: Gemini CLI is handed the Google key configured in Ordewell
  as `GEMINI_API_KEY`, which its API-key auth reads; a `GOOGLE_API_KEY` or a
  Vertex or settings-file route stays the person's choice. Its model discovery
  uses the same hook, and its signed-out hint names the key entry.
- 2026-11-05 — discovery compares the CLI's `--version` against the profile's
  `minVersion`, so an agent below the floor is listed unavailable with "found X,
  needs Y or later" instead of failing at `initialize` after a goal was typed;
  the start check stays the last word.
- 2026-11-10 — R3: a restricted start withholds the agent's own subagent or
  delegation tool (Qwen's `--exclude-tools`, Cline's `disabledTools`, Gemini's
  policy, Copilot's `--excluded-tools`, Cursor's hooks), refused by name too;
  a background subagent, or a Cursor `cursor/task` notice, fails the start.
- 2026-11-10 — R3: the live subagent probe passed for Qwen Code 0.27.1 and Cline 3.0.74 (OpenRouter `deepseek/deepseek-v4.1-flash`); Cline's `spawn_agent` was absent from the model's tools, so the refusal by name was not exercised live.
- 2026-11-16 — R9: the routes and hints name `/key-set`, the key command's name now; `/key` stays an alias.
- 2026-11-25 — R9: in VS Code, Cline's hook reads the keys saved in `~/.ordewell/.env`, each with its saved endpoint, for a vendor the spawn's variables lack; no other agent's hook reads them.
- 2026-11-25 — R9: Cline's refusal names `cline auth` with a provider's key first, says a Cline or ClinePass account sign-in leaves no key it reads, and names `/key-set` only for the terminal and the Desktop app.
- 2026-12-02 — R9: Gemini CLI's signed-out hint asks for a paid key and names no personal Google sign-in, which Google ended on 2026-06-18.
- 2026-12-02 — goose (`goose`) is admitted on its recordings of goose 1.57.0, for writable tasks only; its Ordewell tools are read from the report's `_meta.goose.toolCall`, and a task-only runner's catalog entry says it does not plan.
- 2026-12-02 — Antigravity CLI (`antigravity-cli`) is admitted on its recordings of agy 1.5.22, for writable tasks only, started with `--process-per-session`, on Google's terms as rewritten on 2026-12-01; a manifest's `firstUseNotice` is said once per machine as the first task on it starts.
- 2026-12-03 — R3: goose plans, on restricted-start recordings of goose 1.57.0: its home moved with `GOOSE_PATH_ROOT` to one whose config turns every bundled extension off, `approve` set and held (`restricted.mode`), a private start directory, its write and shell refused by the kind the profile reads (`kindOf`), `summon` and the extension manager by name; the live subagent probe passed on `openai/gpt-4.1`. A role needs a control of any form, not flags alone, and a restricted file may sit in a folder of a config home.
- 2026-12-03 — R7: a mode route by variables (`{ kind: 'env' }`), for DeepSeek Harness's `DSH_PERMISSION_MODE`.
- 2026-12-03 — the minimum version may be read from `initialize`'s `_meta` (Grok Build) or held by the CLI's `--version` alone (DeepSeek Harness), as the profile's `version` says.
- 2026-12-03 — a turn's tokens may be read from the prompt answer's `_meta` (`usage`), for Grok Build.
- 2026-12-03 — R7: a refusal's note goes in the answer's `_meta` the profile names (`refusalMeta`), for Grok Build, which ends its turn on a bare refusal.
- 2026-12-03 — R7: `modelAtSpawn`: the plan's model reaches the agent at spawn alone and its placeholder option is neither set nor held, for Kimi Code.
- 2026-12-03 — R9, R3: a key route hands Ordewell's key in variables and in files and config homes written on every start it hands one, always with the endpoint pinned and the agent's telemetry off, for DeepSeek Harness, Grok Build and Kimi Code; a restricted file of a route file's name replaces it.
- 2026-12-03 — R3: Antigravity CLI plans, on restricted-start recordings of agy 1.5.22: a private start directory holding agy's own workspace hooks, which deny its write, shell, subagent, browser and web tools and make every other call ask, outranking the user's allow rules and global hooks without moving the home agy signs in from; `default` set and held; `invoke_subagent` and its kin refused by name; the live subagent probe passed. The terms, read again, allow it, and the first-use notice is said on a planner start too. goose and agy are told the planner has no in-turn agents of its own.
- 2026-12-03 — DeepSeek Harness (`deepseek-harness`) is admitted on its recordings of dsh 0.2.2-rc.5 for writable tasks and plans (R3): every start is handed a key saved in Ordewell on a route its patch pins to Ordewell's endpoint, telemetry and the session-log upload off, the hosts reached checked by proxy (R9); a restricted start turns its 19 tool rows off, holds `read-only`, moves its homes and starts in a private directory. R7: a permission card takes its tool's name and input from the turn's report when the request carries neither.
- 2026-12-03 — Grok Build (`grok-build`) is admitted on its recordings of Grok Build 1.0.98, as a writable runner and, on Ordewell's OpenRouter key, a planner (R3): a home of its own with permission rules, an agent profile of four tools, its subagents, workflows and Claude Code and Cursor loaders off, a private start directory. A profile may name Ordewell's tools in the contract (`namesTools`); a key route may hold the agent's sessions in its home (`homeHoldsSessions`); a first-use notice may be said only on the agent's own sign-in (`firstUseNoticeWhen`, the connector's `handsKey`).
- 2026-12-03 — R3: `restricted.check` (a command of the agent's own that must pass on the restricting files before the agent is spawned) and `restricted.ordewellToolsOnly` (a report of any tool but Ordewell's ends the session), for Kimi Code, whose failed-open config let its `Agent` and a read-only `Bash` run unasked, past any refusal by title.
- 2026-12-03 — Kimi Code (`kimi-code`) is admitted on its recordings of Kimi Code 2.8.1, for writable tasks and, on the key route alone, as a planner: its home moved with `KIMI_CODE_HOME` to one whose config registers Ordewell's tools alone, held in `default`, a private start directory, its write, shell and subagent refused by title under a config that failed open. Telemetry is off on every start; a `firstUseNotice` is said only on a start Ordewell hands no key (`firstUseNoticeWhen: 'own-sign-in'`); `modelAtSpawn` applies only where a key or an argument carries the model, and a key start with no model is refused (`modelRequired`).
- 2026-12-05 — R9: an agent with a key route lists the models of its own sign-in and of Ordewell's key, each route asked apart (`keyRouteModels`), its own under `sign-in:` ids, which start it with no key; `keyRouteCredentials` is gone, so no discovery start carries the key. Kimi Code and Grok Build list the key vendor's tool models; DeepSeek Harness is asked on its route patch with a stand-in key. Grok's own models are read from `initialize`'s `_meta.modelState` once a session opens; a manifest's `auth.signedOut` words a refused `session/new` as signed out (goose with no provider).
- 2026-12-05 — R9: goose runs on Ordewell's OpenRouter key where it has no provider of its own, in a variable or any config file it reads (`ownSettings`), its host pinned (`pinnedAt`), telemetry and the keychain off, its home kept for a resume; its own models keep their ids (`standsIn`). Shown from goose 1.57.0's source and live: the key went to OpenRouter alone, models.dev got none.
- 2026-12-18 — R9: each connector declares its key grant (`keyGrant`): `never` for Claude Code, Codex, OpenCode, Pi and every ACP agent without a route, `in-process` for the built-in runner, `route` for the rest. Cline's, Gemini CLI's and Qwen's credential hooks are key routes now, so `checkKeyRoute` holds them too, and the `credentials` hook is gone. Shown first by failing tests: Qwen was handed an Anthropic key as `OPENAI_API_KEY` at `api.anthropic.com/v1`, and a key over an auth type its settings chose; Cline was handed Ordewell's key over the provider `cline auth` chose; Gemini CLI was handed `GEMINI_API_KEY` over an auth type its settings chose, which 0.66 then takes over the key its own `/auth` kept; none turned telemetry off; and Qwen and Gemini read no key VS Code keeps in the shared store. Now Qwen reaches no Anthropic or Cohere key, the agent's own sign-in wins (`ownSettings`, Cline's `ownStore` ahead of the key), each route turns telemetry off, every route reads the shared store, and Cline and Gemini pin the endpoint themselves (`agentPinsEndpoint`).
- 2026-12-18 — R4, R7: a profile may add extra `_meta` fields to `session/new` and `session/resume` or `session/load` (`sessionMeta`); Antigravity CLI sends `_meta.antigravity.eagerMcpServers: ["ordewell"]` so agy 1.5.30 exposes Ordewell's tools eagerly, and its binding also recognises agy 1.5.30's lazy `call_mcp_tool` by reading `ServerName` and `ToolName` from `rawInput` and `args`, requiring both copies and the request and report to agree on kind, server (`ordewell` exactly) and tool while leaving unknown-tool refusal in the binding and refusing other servers.
- 2026-12-22 — a turn's tokens from its prompt answer are an aggregate: read as one call, a long turn filled the context meter and pinned a subplanner's reserve at its cap (ADR-0056 M5).
- 2026-12-23 — R1: the per-runner tables outside `CONNECTORS` are gone: a planner's in-turn agents, the native-shell checks, the account-limit readers and the container runners are required connector fields, checked for every connector by `connectorAnswers.test.ts`; the catalog says only where a connector does not plan, holds the first-screen installers and short names, and decides which agents' badges have a colour, which five had been missing.
- 2026-12-27 — R3: an Antigravity CLI planner's lazy `call_mcp_tool` to one of the user's own MCP servers is no longer refused as a command by its `execute` kind: the profile names its server and tool (`mcpTool`, request and report agreeing), and the call is held for the envelope as an MCP request scoped `mcp__<server>__<tool>`, decided by the planner's usual approval rules as Claude Code's and Codex's are. A call to `ordewell-plans` stays refused, since agy cannot disable that server at spawn (ADR-0083, S4 layer 3), and so does one whose arguments the approval cannot show (not an object in `rawInput`, or differing between the copies the request and report carry). Shown live on agy 1.6.4: refused before, asked and run once approved after, and not run when refused.
- 2026-12-28 — R3: a profile that plans says how its agent names a call of the user's own MCP servers, or why it reads none (`mcpTool`), and is refused at load otherwise. Until now only Antigravity CLI's did (2026-12-27), so a Copilot or Qwen Code planner's call was refused with nobody asked, some with the refusal of a shell or a write by the kind the agent guessed. Both now ask, shown live on Copilot CLI 1.0.129 and Qwen Code 0.26.6 with a scripted model on loopback (`mcp-other.jsonl`). A name that does not say for certain where the server ends is refused, never guessed from a title. Cursor's stay refused, its request not showing the arguments; Gemini CLI's policy denies them and Cline, goose, Grok Build, Kimi Code and DeepSeek Harness start a planner without them. A refused MCP call now says why in place of its kind's refusal, and a server named like Ordewell's own is refused on every agent.
- 2026-12-28 — a profile declares what its agent says at a limit (`limits`, ADR-0018 U1); a turn Cursor refuses with "Upgrade your plan to continue" fails with those words.
- 2026-12-28 — Copilot: a refused model is no sign-out (#940): on a plan with the automatic choice alone `auto` is listed by itself (`modelStart.automatic`), and only `-32000` reads signed out. The account's own list is asked first (`accountModels`).
- 2026-12-29 — The vendor's unified Grok CLI (2.0.31) runs writable tasks under the Cursor and Grok Build profiles, and is refused for planners and read-only tasks on recordings that show neither restriction holding, where it was refused as untested. Cursor's profile reads Grok's names for Ordewell's tools and its tokens, and hands over a refusal's note. A build that cannot be told is refused as this one, where it was started, and the started process's own version is checked too.
- 2026-12-30 — a profile says when its agent keeps a session in the folder it was made in while answering a resume from any other (`sessionKeepsFolder`): Kimi Code 2.8.1 (its ACP server never reads the `cwd` of a resume) and Antigravity CLI 1.5.22 (its `session/list` still names the first folder afterwards). Its `session/list` is asked before the resume, and a session it puts elsewhere starts its task afresh (ADR-0018 K1), where the task would have written into a folder its run no longer has.
