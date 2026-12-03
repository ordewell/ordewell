---
status: accepted
amends: ["0016"]
note: "Core and the daemon API; the Desktop Settings, VS Code and TUI screens build on the API below."
---

# 0082 — A runner account is a named sign-in folder, run as a runner of its own

## Problem

A person often holds several sign-ins for one coding agent: Claude Code for
work and for personal use, or two Codex logins. Ordewell knew one sign-in per
agent. [ADR-0016](../platform/0016-per-workspace-environment.md) lets a
workspace's `.envrc` or `.ordewell/env` pick another one (`CLAUDE_CONFIG_DIR`),
but only one per workspace, so a single plan could not put one task on the work
account and another on the personal one, and the planner picker could not
offer both. A user, Fegendet, patched their copy to read
`~/.ordewell/runner-profiles.json`, a list of `{id, runner, label, env}`
entries, and listed each as a runner of its own
([discussion #150](https://github.com/ordewell/ordewell/discussions/150)).

Every path that starts or asks an agent already takes an environment: task and
planner spawns, the status probe, model discovery and the account-limit reads.
An account needs a name, a folder, and the one variable that moves the agent's
sign-in there, fed through those paths.

## Decision

**A runner account is a name and a folder for one coding agent's sign-in; it
runs as the runner `<agent>:<account>`, which every spawn and probe starts with
the agent's declared sign-in variable set to that folder.**

`claude-code:work` is Claude Code signed in under its own folder. It is listed
as a runner, picked for a task, offered as a planner when its agent plans,
probed for its sign-in, discovered for its models and read for its usage
limits, each as its own: anything keyed by runner id (the enabled list, model
allowlists, recorded sign-in verdicts, catalogs, limits) keys it apart from
`claude-code`. Its connector, manifest, modes and models are its agent's.

## Key properties

- **The plain id is the default sign-in (A1).** `claude-code` stays the agent
  under its own default folder, or the one the workspace's environment names
  (ADR-0016). No existing plan, setting or allowlist changes meaning.
- **Identity (A2).** An account's runner id is `<runner>:<account>`, the account
  a lowercase name of letters, digits and inner dashes, at most 32 characters
  (`ACCOUNT_ID`). No other runner id holds a `:`. It is what a plan's
  `assignedRunner`, `enabledRunners`, a planner setting (`aiProvider`), the
  catalog, `list_runners` and the planner picker name it by. Its label is
  `<Agent> · <Account>` ("Claude Code · Work"). The id never changes: a rename
  changes the label only.
- **Storage (A3).** Accounts are the user's, in `~/.ordewell/accounts.json`
  (`{version: 1, accounts: [{runner, id, label, home}]}`), never in a
  repository: which logins a person holds is not a project's to choose. A new
  account's folder is created at `~/.ordewell/accounts/<runner>/<id>` unless the
  user points at one, such as an existing `~/.claude-personal`, which is
  created if missing. Removing an account forgets it and never deletes a
  folder. The agent's own default folder is refused (it is the plain runner's
  sign-in), as is a folder another account of that agent uses.
- **Which agents take accounts (A4).** An agent takes accounts only where its
  manifest declares `accounts: {homeVariable, defaultHome}`, and that is
  declared only for an agent proven, in scratch folders, to read a fresh folder
  as signed out and to sign in there without touching its default sign-in.
  Others get no account support and no Add button.
- **Precedence (A5).** An account's variable goes on top of the workspace's
  variables for every spawn and probe of the account's runner: the account was
  picked by name, so a workspace `.envrc` setting the same variable does not
  move it back. Every other workspace variable still applies. The plain runner
  keeps ADR-0016's behaviour.
- **A missing account refuses (A6).** A plan or setting naming an account this
  machine does not hold is refused at its start with "No account "work" for
  Claude Code on this machine", never run on the default sign-in, since that is
  another account than the plan names (ADR-0001's rule that what runs is what
  the plan says).
- **Containers refuse account runners (A7).** A session that runs tasks in
  containers refuses a task on an account's runner, naming the plain runner,
  whose sign-in the container's login volume holds. Per-account login volumes
  are not built.

## Which agents take accounts

| Agent | Variable | Proof |
| --- | --- | --- |
| Claude Code | `CLAUDE_CONFIG_DIR` (default `~/.claude`) | 2.1.335 on macOS: `claude auth status` in a fresh folder answers `loggedIn: false`, the default still `true`. Its login is a Keychain item named `Claude Code-credentials-<first 8 hex of sha256(folder)>`, beside the default's `Claude Code-credentials`: a scratch item under that name made the folder read signed in; `claude auth logout` there removed that item only, and the default item's modification date did not change. On Linux and Windows the login is the folder's own `.credentials.json`. |
| Codex | `CODEX_HOME` (default `~/.codex`) | 0.172.0: `codex login status` in a fresh folder answers "Not logged in"; `codex login --with-api-key` there wrote that folder's `auth.json`, and `codex logout` removed it; the default `~/.codex/auth.json` kept its hash and modification time throughout. |
| Pi | `PI_CODING_AGENT_DIR` (default `~/.pi/agent`) | 1.8.0: in a fresh folder `pi auth check --provider openrouter` answers `not_ready` and `pi --list-models` lists none; `pi auth login openrouter --api-key` there wrote that folder's `auth.json`, after which it answered `ready` and listed 243 models while a second fresh folder stayed `not_ready`; `pi auth logout openrouter` emptied that folder's login alone. `~/.pi` was never created. The adapter files the account's sessions in its folder. |
| Qwen Code | `QWEN_HOME` (default `~/.qwen`) | 0.26.6: Ordewell's ACP ask (`discoverAcpModels`) of a fresh folder answers signed out while the default answers signed in; a key in that folder's `settings.json` (`security.auth`, as Qwen's `/auth` writes it) signed it in, listing that sign-in's one model against the default's three; every file under `~/.qwen` kept its hash and modification time. Its `oauth_creds.json` is read from the same folder (`Storage.getGlobalQwenDir`). Qwen has no logout command: emptying the folder's `security.auth` signs that folder out alone. A planner's restriction is flags and a directory of its own, which the folder does not touch. |
| Kimi Code | `KIMI_CODE_HOME` (default `~/.kimi-code`) | 2.8.1: Ordewell's ACP ask of a fresh folder answers signed out; a provider key in that folder's `config.toml` signed it in, listing that folder's model alone, while the default stayed signed out. `kimi login` keeps its tokens in `<folder>/credentials` (`FileTokenStorage`), and Kimi's own ACP auth method names `KIMI_CODE_HOME` as the folder to log in under. No `kimi logout` command was run: none ships. A planner still starts in its own restricted home: the profile's `configDirs` is set at launch, over the account's folder, and it plans only on a key Ordewell holds, as without an account. |

No interactive OAuth login was completed in a scratch folder: it needs a
person at a browser. The status reads, the per-folder credential stores and a
scripted sign-in and sign-out above are the proof. Where an agent has no status
command, Ordewell's sign-in check is its ACP ask (`discoverAcpModels`, whose
`signed-out` answer is recorded as the verdict), or, for Pi, its model list.
Only Claude Code and Codex have usage limits Ordewell reads.

Qwen Code and Kimi Code take a provider key Ordewell holds over their own
sign-in, account or not (ADR-0060, R9): an account's sign-in is what they run on
where Ordewell hands them no key.

No support, each checked on macOS on 2026-12-03 in scratch folders:

| Agent | Variable that moves its home | Why not |
| --- | --- | --- |
| OpenCode | `XDG_DATA_HOME` | It moves the data of every XDG program the agent's commands run, not the sign-in alone. |
| GitHub Copilot CLI | `COPILOT_HOME` | 1.0.115: a fresh folder reads signed in through Ordewell's ACP ask, with no token in the environment: the login is not the folder's. |
| Cline | `CLINE_DIR` | 3.0.74: a fresh folder reads signed out, and `cline auth -p openrouter -k …` there left the default's files unchanged, but an ACP start reads no key from the folder (Ordewell hands it one), so the folder still read signed out; its own account login needs a browser. |
| Gemini CLI | `GEMINI_CLI_HOME` | 0.66.0: a fresh folder reads signed in with the default's models and no key in the environment: its Keychain items (`gemini-cli-api-key`, `gemini-cli-oauth`) are named for the agent, not the folder. |
| Cursor | `CURSOR_CONFIG_DIR` | Its login is a browser login, so a scratch sign-in was not proven; the variable is also its planner's private home (ADR-0060, R3). |
| goose | `GOOSE_PATH_ROOT` | It keeps its keys in the system keyring, not the folder, unless `GOOSE_DISABLE_KEYRING` is set; the variable is also its planner's private home. |
| Antigravity CLI | (not looked for) | Its terms bar moving its credentials, so its sign-in was not touched. |
| DeepSeek Harness | `DSH_HOME` | Ordewell starts it only on a key Ordewell holds, never on a sign-in in its home; the variable is also its planner's private home. |
| Grok Build | `GROK_HOME` | Its own sign-in is a grok.com browser login, so a scratch sign-in was not proven; the variable is also the home its planner and key route start in. |

The built-in runner runs on a provider key, not a sign-in.

## Sign-in, models and limits per account

- **Sign-in.** The agent's own login (`claude auth login`, `codex login`,
  `kimi login`) runs as any runner's does (ADR-0052): in the client's login terminal, with the
  client's environment, the workspace's on top, then the account's variable.
  The daemon names the command and the variable (`accounts.login`); the
  desktop's login terminal applies an account's variable itself when asked to
  log in `claude-code:work`. An agent with no login command of its own (Pi,
  Qwen Code) gets none: `accounts.login` refuses, and the person signs the
  account in with its variable set. The account's entry carries that sentence
  (`byHand`, from `accountSignIn`), and every client shows it in place of its
  Sign in action, so none offers a login the daemon refuses. The status probe, run as for any runner, reads the
  account's folder, and its verdict is recorded under the account's runner id.
- **Models.** Discovery asks the account's runner under its folder, so the
  catalog an account's login can reach is the one it offers.
- **Usage limits.** Each Claude Code and Codex account gets a limit collector
  of its own, filed under its runner id and labelled as the runner, so a task
  on `claude-code:work` invalidates that account's limits only.

## Daemon API

What the Desktop Settings, VS Code and TUI screens build on. Route ids are
`DAEMON_ROUTES` rows; bodies are `daemonContract` types. `:id` is the account's
runner id (`claude-code:work`); a client may percent-encode the `:`.
`workspace` names the workspace whose sign-in verdicts are read.

| Route id | Method and path | Body | Answer |
| --- | --- | --- | --- |
| `accounts.list` | `GET /api/accounts?workspace=` | | `AccountsResponse` |
| `accounts.add` | `POST /api/accounts?workspace=` | `AddAccountRequest {runner, label, id?, home?}` | `AccountChangeResponse` |
| `accounts.rename` | `PATCH /api/accounts/:id?workspace=` | `{label}` | `AccountChangeResponse` |
| `accounts.remove` | `DELETE /api/accounts/:id?workspace=` | | `AccountChangeResponse` |
| `accounts.login` | `POST /api/accounts/:id/login?workspace=` | | `AccountLoginResponse` |

- `AccountsResponse` is `{accounts: RunnerAccountEntry[], agents: AccountAgent[]}`.
  `AccountAgent` is `{runner, label, homeVariable, defaultHome}`, one per agent
  that takes accounts, in picker order: what an Add form offers.
- `RunnerAccountEntry` is `{runner, id, runnerId, label, agentLabel, name,
  home, homeVariable, enabled, plans, auth?, reason?}`: `name` is the runner's
  label, `auth` the account's sign-in verdict as `RunnerEntry.auth`, `reason`
  why its runner cannot be used (its agent not installed).
- `AccountChangeResponse` is `AccountsResponse` plus `account`, the account as
  it is after the change, or as it was for a removal.
- `AccountLoginResponse` is `{runner, label, argv, env}`: run `argv` with the
  client's environment, the workspace's on top, then `env`. Then read
  `runners.list` with `recheck=<runnerId>` for the outcome, as after any login.
- Errors use the daemon's `ErrorBody`: 400 `refused` for a bad request or an
  agent without accounts, 409 `refused` for a clash (an id or folder taken, the
  agent's default folder), 404 `account_not_found` for an id this machine does
  not hold.
- Adding switches the account's runner on (`enabledRunners`); it reads as
  signed out until its login runs, which every picker already flags (ADR-0052).
  Removing switches it off. Turning it on or off later is `runners.setEnabled`.
- **Event.** Every add, rename and remove sends `AccountsChangedFrame`
  `{type: 'accounts_changed', accounts: RunnerAccountRef[]}` on every open
  session socket, unstamped and whole: a surface replaces its list and reads
  `runners.list` again for the runners and planners it offers. A screen with
  no session socket reads `accounts.list` after its own change.
- **Runner and planner lists.** `runners.list` lists each account's runner right
  after its agent's, with `account: RunnerAccountRef` set. A host's
  `plannerBackendEntries` adds account planners from the user's accounts; a
  renderer passes the accounts it received to `builtinPlannerBackends(usability,
  configured, accounts)`. `withAccountPlanners` does the same for any planner
  list. Browser-safe helpers (`splitRunnerId`, `baseRunnerOf`,
  `isAccountRunnerId`, `accountRunnerLabel`) are in `plan-utils`.
- **CLI.** `ordewell accounts [list] | add <runner> <name> [--id <id>] [--home
  <folder>] | rename <runner:id> <name> | remove <runner:id> | login
  <runner:id>`; `login` runs the agent's login on the terminal and rechecks.

## Testing decisions

The store is tested through its functions under a home of the test's own
(`setEnv(homeEnv(dir))`), so a file and folders are real. The spawn seam is
`accountProcessDeps` in `connectors.ts`: one test proves the account's variable
wins over a workspace's, and that a missing account refuses for a task and a
planner alike. The probes are tested where each reads its environment: the
status probe's `authExec`, discovery's credential file, each limit collector's
spawned environment. The daemon endpoints run against a real pool and store
with only the sign-in probe stubbed.

## Out of scope

- The Desktop Settings, VS Code and TUI screens for accounts.
- Account runners in containers (A7): a login volume per account.
- Importing `runner-profiles.json`: its `env` could set any variable, which
  this design refuses (below); a user re-adds each entry with `--home`.

## Considered options

- **Arbitrary `env` per account, as in `runner-profiles.json`.** Rejected: an
  account would then be any environment, not a sign-in, and could set `PATH`,
  a loader or a key under a friendly name. One declared variable per agent is
  what can be proven to move the sign-in and nothing else.
- **Accounts per workspace, in `.ordewell/env` or `.envrc`.** Rejected: that is
  ADR-0016, one account per workspace; a plan could not mix two, and a cloned
  repository must not choose a person's logins.
- **An account field on the task beside `assignedRunner`.** Rejected: every
  place keyed by runner id (enabled runners, allowlists, sign-in records,
  catalogs, limits, the planner setting) would need a second key. A runner id
  of its own gets all of them for free, and the agent's connector is found by
  stripping the account.
- **Workspace wins over the account for the same variable.** Rejected: the
  account was chosen by name for this task; a project-wide `.envrc` silently
  moving it to another login is the failure ADR-0016 was written to end.
- **Run the login inside the daemon.** Rejected: every agent's login is
  interactive (a browser, sometimes a pasted code) and the daemon has no
  terminal; the clients already run logins in one (ADR-0052).
- **Run a missing account on the default sign-in.** Rejected: A6.

## Consequences

- A user can hold any number of sign-ins per supported agent and mix them in
  one plan, and pick any of them as the planner.
- Each account costs its own status probe, discovery and limit read.
- An agent gains account support only with recorded proof in this ADR.
- Code that compares a runner id with an agent's (`runner === 'codex'`) treats
  an account's runner as another runner; comparisons that mean the agent use
  `baseRunnerOf`.

## History

- 2026-12-03 — accepted.
- 2026-12-03 — Pi, Qwen Code and Kimi Code take accounts; why each other agent does not.
- 2026-12-03 — An account with no login to run says how to sign in by hand, and no client offers Sign in for it.
