# Planners and runners

Ordewell uses a model in two roles. The **planner** reads your repository and writes
the plan; it never writes code. A **runner** runs one task of the plan in its own session: either a coding-agent
CLI, such as Claude Code, Codex or OpenCode, or Ordewell's own
[built-in runner](#the-built-in-runner), which needs only a provider key. The two
get their models and credentials in different ways, described below.
[CONTEXT.md](../CONTEXT.md) defines these terms.

## Who plans

`ordewell planner` lists the two kinds of planner. `/planner` (or `/model`, its alias) in the terminal UI or in
VS Code, or the planner bar in VS Code, picks one. A task's own model is a different choice: in the terminal UI, press `o` on the task in the plan pane.

A **harness planner** is a coding agent planning: pick a runner such as `claude-code`,
`codex`, `opencode` or `pi`, and the planner conversation runs through that agent
([ADR-0009](adr/planner/0009-coding-agents-as-planners.md)). Ordewell asks for no API
key, because the agent is signed in on its own and the account you already use with
it pays for planning. The planner's models and effort levels come from the same list
Ordewell discovers for that runner's tasks, described below. Kimi Code, Grok Build and
DeepSeek Harness are the exception: each starts its planner apart from its own sign-in,
so it plans only on a provider key saved in Ordewell, and the planner pickers say which
key it needs.

A harness planner explores with its own subagents within its turn: Claude Code's
`Agent` tool, Codex's subagents. OpenCode's own would run with whatever permission their
agent has, so Ordewell denies them and offers its own read-only research agent instead,
as the tool `spawn_research_agent`. The agent only reads the workspace: no shell, web or
MCP tool, and no agent of its own
([ADR-0066](adr/planner-envelope/0066-opencode-planners-get-ordewells-research-agent.md)).
A Pi planner has no agents of its own, so it delegates exploration through research tasks, as the ACP planners do.

On OpenCode 2.x it needs no setting: it runs on your own OpenCode login and the
planner's model, in a second `opencode serve` that Ordewell starts on the planner's
first call and closes when the planner session ends. That serve loads none of your
OpenCode configuration, MCP servers or plugins, and Ordewell checks what it loaded
before using it. Each call is a session in your OpenCode history, titled
`Ordewell research: …`. If the serve fails that check or cannot start, or your login
cannot run the planner's model, the chat says why once and the planner delegates with
research tasks for the rest of the session
([troubleshooting](troubleshooting.md#the-research-agent-is-unavailable-on-opencode)).
On OpenCode 1.x the planner always delegates with research tasks.

To run it on an API provider instead, on OpenCode 1.x or 2.x, name its model:

```bash
# .ordewell/env, or exported where the daemon starts
ORDEWELL_RESEARCH_AGENT_MODEL=openrouter:deepseek/deepseek-v4.1-flash
```

The value is `<provider>:<model>`, the provider one `ordewell planner` lists, and the
agent pays with that provider's own key, `OPENROUTER_API_KEY` here, billed apart from
the planner's login. Google Gemini cannot serve it. Set, the variable wins over the
login; with a value that cannot serve an agent, such as a provider whose key is
missing, the planner delegates with research tasks and the chat says why.

A planner on Claude Code, Codex, OpenCode, Antigravity CLI, GitHub Copilot CLI or
Qwen Code can use the MCP servers you set up in that agent. Tools with a read-like
name, such as `list*` or `get*`, run at once by default, and Ordewell asks you about
the others, each server's tool on its own. Qwen Code runs a server you marked
`trust: true` without asking. Ordewell refuses a call when the agent's request does
not say for certain which server it is for. On Qwen Code that is a server or tool with
`__` in its name, or a full name of 63 characters or more. On GitHub Copilot CLI it is a
server or tool with anything but letters, digits and `_` in its name (`my-server`), a
full name of 64 characters or more, or a call with a `description` argument. A planner
on any other agent does not get your servers' tools, or has them refused.

An **API planner** calls a provider's API, with your key where the provider needs
one. It reaches Anthropic natively through the Messages API, with prompt caching and
extended thinking at the planner's effort, and OpenAI through the Responses API;
Google Gemini and every other provider have their own paths, all through one
provider-neutral client that also retries and reports usage limits. Providers include OpenRouter, Google Gemini, DeepSeek, Moonshot / Kimi and xAI;
`ordewell planner` shows the full list and marks each provider whose key is missing
with the environment variable it reads, such as `(no DEEPSEEK_API_KEY)`. The
planner's model is one of that provider's models.

Until you pick a planner, an installed coding agent that is signed in plans, ahead
of any provider key Ordewell finds in your shell or saved in Ordewell: a key on its
own never switches planning to its provider, or spends its credit. That provider
plans when you pick it with `/planner` (or `ordewell planner <id>`), when you saved a
planner model for it, or when no coding agent is installed. The first screen names
who plans, and Settings (`/planner` in the terminal) shows a key that was passed over
([ADR-0076](adr/planner/0076-an-installed-coding-agent-outranks-a-found-api-key.md)).

A provider key adds an API planner and also lets the built-in runner run tasks on
that provider's models; an installed coding-agent CLI is separate. A `DEEPSEEK_API_KEY` or
`MOONSHOT_API_KEY` lets DeepSeek or Kimi models plan, and the built-in runner run
tasks on them. An installed Qwen Code, Cline or Kimi Code does run on that key, though, so none
needs a login of its own: the key of the provider `AI_PROVIDER` names, else the first
one configured, is handed to it at each start, its start as the planner included.
Qwen Code takes any OpenAI-compatible provider's key; Cline takes the key of a
provider it offers at the same address, such as OpenRouter; Kimi Code takes any OpenAI-compatible provider's key, Anthropic's aside. Gemini CLI can also use a paid Google Gemini key saved in Ordewell; it is handed
to Gemini CLI as `GEMINI_API_KEY` unless an explicit Gemini credential route
is already configured. Where Ordewell holds no applicable key, each agent uses
its own sign-in.

## Supported agents

Claude Code, Codex, OpenCode, Pi, GitHub Copilot CLI, Qwen Code, Cline, Gemini CLI, Cursor, goose, Antigravity CLI, DeepSeek Harness, Grok Build and Kimi Code mix freely in one plan,
and a signed-in agent needs no extra API key. A provider API key adds the
built-in runner, which needs no coding agent installed
([the built-in runner](#the-built-in-runner)).
Gemini CLI needs a paid Gemini API key, Vertex AI or a Gemini Code Assist Standard or Enterprise licence; Google stopped serving free, AI Pro and AI Ultra accounts on 2026-06-18.
DeepSeek Harness runs on a DeepSeek or OpenRouter API key saved in Ordewell (`/key-set`).

The vendor of Cursor and Grok Build now ships one [unified CLI](#the-unified-grok-cli) under both names.
Ordewell runs tasks that may write on it, but plans and runs read-only tasks only on the two CLIs that came
before it: the Cursor CLI (`cursor-agent`) and the Grok CLI ([Grok Build](#grok-build)). Install the Cursor
CLI with its own installer, then sign in with `cursor-agent login`:

```bash
curl https://cursor.com/install -fsS | bash
```

On Windows, in PowerShell: `irm 'https://cursor.com/install?win32=true' | iex`.

### The unified Grok CLI

The vendor's current pages install this one (`https://x.ai/cli/unified/install.sh`). It takes over `grok`,
and `cursor-agent` too where nothing has that name, so Ordewell's Cursor and Grok Build runners may both
start it. `cursor-agent --version` or `grok --version` then says `grok 2.` and ends in `[unified]`.

| On the unified CLI | Cursor runner | Grok Build runner |
|---|---|---|
| Task that may write | runs | runs |
| Read-only task | refused | has no read-only mode |
| Planner | refused | refused |

Ordewell refuses those starts, and says so, because version 2.0.31 does not keep the limits they need: it
ran a command and read files with nobody asked in Cursor's read-only start, and ignored the four-tool limit
of the Grok Build planner. A command whose `--version` names neither earlier CLI is refused the same way.
This was checked on macOS with a scripted model and no account. A task on a signed-in account has not been
checked; its sign-in is `grok login`. The first time a task starts there on that sign-in, from either
runner, Ordewell says once [what xAI's terms say](#grok-build) about such use.

A Cursor task in `Ask before commands` asks more here than on the Cursor CLI, and less: file edits wait for
your approval too, but commands the CLI judges safe, `touch` among them, run without asking.

To plan with Cursor or give it read-only tasks, run the Cursor installer above. It points `cursor-agent`
back at the Cursor CLI and leaves `grok` on the unified one. If you switched with
`cursor-agent update --channel grok`, the vendor's way back is `cursor-agent update --channel cursor`.

## Who runs tasks

Every AI task runs on a runner. A coding-agent CLI is set up outside Ordewell, and the
[built-in runner](#the-built-in-runner) needs only a provider key:

- **Installed.** The runner's CLI must be on your PATH. `ordewell runners` lists the
  runners and marks the ones offered to the planner. On a slow machine the runner
  list shows the agents that answered within a few seconds and fills in the rest as
  they answer. An agent whose `--version` times out is listed as installed, and is
  asked again the next time the list is read.
- **Signed in.** A runner uses its own login, set up with its own CLI. `/login`, in
  the terminal UI or VS Code, runs the sign-in command of an agent that has one.
- **Its own models.** A task's model comes from its runner's choices. Ordewell
  discovers each runner's models from the runner itself where it can. When it cannot,
  or when the runner leaves some out, the list can include the runner's cached catalog
  or Ordewell's built-in defaults for that runner, and a model that reports no effort
  levels can get Ordewell's built-in effort levels for that runner. The model pickers
  group the models by runner and by the backend that serves them, such as
  `OpenCode · openrouter`.

`/refresh` in VS Code, the terminal UI and the CLI, `ordewell refresh`, and the
desktop app's Settings Refresh run runner model discovery again
in the daemon, so a runner signed in, given a key or installed since shows its
models. Otherwise a list that loaded successfully stays until the daemon restarts
or a provider key or base URL changes.

A runner that runs both on its own sign-in and on a provider key saved in
Ordewell (Kimi Code, Grok Build) lists the models of both, each route asked
apart, so one that fails or is signed out leaves the other's models listed. A
model of its own sign-in has an id that starts with `sign-in:` and is grouped
under that sign-in (`Kimi Code sign-in`); a task on it runs on that sign-in even
while Ordewell holds a key. Every other model of such a runner runs on the key,
as before, so a plan saved earlier keeps its route. A planner on these runners
plans only on the key, so a `sign-in:` model is refused there: no planner model
list offers one, none is picked by default, and a settings change naming one is
refused. With no other model to choose, the list says to save a key. A planner
model saved earlier that its planner cannot start stays saved and is marked as
such, even while the list no longer names it, until you pick another. Task model
lists keep both.

The planner gives each AI task a runner, a model, a thinking effort and a mode, and
you can change any of them before the run. A model an API planner can use is not
thereby one a runner offers: pick a task's model from its runner's choices.

Claude Code tasks and subplanners start without the claude.ai connectors of your
account (mail, documents and the like). Your planner keeps them, so ask it when a
goal needs one. To let tasks use them, turn on **Let tasks use my claude.ai
connectors**: the desktop app's Settings, under Advanced; `/settings` in the
terminal UI; the Run block of Settings in VS Code; or `ordewell connectors on`.
It applies from the next task that starts, and to nothing but the connectors: a
task still loads your skills, settings, plugins and MCP servers. A
`taskRunnerConfig` of `minimal` in `settings.json` leaves the connectors out even
when this is on. A subplanner's tasks start `minimal` unless that is set to `user`.

## Tasks in a workspace of several repositories

A workspace that is one repository needs nothing here: a change task writes it, as
it always has.

In a workspace that is a folder of several git repositories, a change task may
declare its repos, the repositories it is meant to change. The planner declares
them by default, and leaves the list out only for a task that must write every
repository. Either way, the task reads every repository at its usual path.

- **No list.** The task may write every repository, as before tasks declared
  any. Each repository it changed lands, and its landing refuses none of them.
- **A list.** The task writes only the repositories it lists. Each of the others
  is a read-only snapshot of where the run started, there to read. Where a task
  it depends on, directly or through another, has landed work in one of them, the
  snapshot is of that repository as it stood when the task started, with that
  work in it. If the task's work changes one of them, its landing refuses that
  work: none of it lands, and the task waits on you.

The wait names the repository, such as `it wrote web, which is not among its
repos`. The task's work is kept. Ask the planner to add that repository to the
task's repos, then land the kept work, or retry the task to go on from it. A
retry before the repository is added starts afresh. A write made inside a
snapshot itself, rather than in the task's own checkout, cannot be kept: the
wait says that write is gone, and a retry starts afresh.

A declared list is not yet a sandbox. A change task's runner can still write
files in another repository of the workspace during its run, and only the
landing refuses those writes.

## Several accounts for one agent

You can keep more than one sign-in for Claude Code, Codex, Pi, Qwen Code or Kimi
Code, such as a work and a personal account. Each account is a runner of its own,
`claude-code:work` shown as "Claude Code · Work", that a task can be given and,
since each of these agents plans, that you can pick as the planner. The plain `claude-code` stays your default sign-in,
the one in `~/.claude`, or the one your workspace's `.envrc` or `.ordewell/env`
chooses. An `.ordewell/env` chooses it only inside a git repository that does not
track the file; in a folder that is not a git repository, such as the folder that
holds a group of repositories, add a named account or set the variable in an `.envrc`
you have allowed with direnv ([below](#what-a-workspaces-environment-may-set)).

```bash
ordewell accounts add claude-code Work                       # signs in under ~/.ordewell/accounts/claude-code/work
ordewell accounts add claude-code Personal --home ~/.claude-personal   # an existing folder
ordewell accounts login claude-code:work                     # runs `claude auth login` for that account
ordewell accounts                                            # each account, its folder and its sign-in
ordewell accounts remove claude-code:work                    # forgets it; the folder is left
```

In the terminal UI, `/accounts` lists them under each agent that takes accounts.
Pick the row that adds one (its name, then optionally an existing folder), or pick
an account to sign it in, rename it or remove it. `/login claude-code:work` signs
that account in too.

In VS Code, run **Ordewell: Manage accounts…** from the Command Palette: add an
account (its name, then optionally an existing folder), or pick one to sign it in,
rename it or remove it. Adding one switches its runner on, removing it switches it
off, and the folder is left either way. The VS Code chat does not show an account's
usage limits yet.

An account is its folder: Ordewell starts the agent with one variable set to it
for every task, planner turn, sign-in check, model list and usage-limit read on that
account, over any value your workspace sets. Its sign-in, models and usage limits
are its own. The accounts are yours, kept in `~/.ordewell/accounts.json`, and the
same in every project.

| Agent | Variable | Default folder | Signing an account in |
| --- | --- | --- | --- |
| Claude Code | `CLAUDE_CONFIG_DIR` | `~/.claude` | `ordewell accounts login claude-code:<id>` |
| Codex | `CODEX_HOME` | `~/.codex` | `ordewell accounts login codex:<id>` |
| Pi | `PI_CODING_AGENT_DIR` | `~/.pi/agent` | `PI_CODING_AGENT_DIR=<folder> pi auth login <provider>` |
| Qwen Code | `QWEN_HOME` | `~/.qwen` | `QWEN_HOME=<folder> qwen`, then sign in there |
| Kimi Code | `KIMI_CODE_HOME` | `~/.kimi-code` | `ordewell accounts login kimi-code:<id>` (`kimi login`) |

Pi and Qwen Code have no one login command for Ordewell to run, so sign their
accounts in yourself with the variable set, as the table shows; `ordewell accounts`,
the terminal UI, the desktop app and VS Code print that command for such an account
in place of a Sign in action. On Windows they name the variable and the
folder plainly, since cmd and PowerShell each set a variable their own way:
`$env:QWEN_HOME = '<folder>'` in PowerShell, `set QWEN_HOME=<folder>` in cmd.
Qwen Code and
Kimi Code run on a provider key you saved in Ordewell whenever they would without
an account; an account's own sign-in is what they run on where Ordewell hands them
no key. A Kimi Code planner plans only on that key, in a home of its own, account
or not.

Other agents do not take accounts: each one needs proof that a fresh folder holds a
sign-in of its own without touching the default one, and
[ADR-0082](adr/runners/0082-a-runner-account-is-a-named-sign-in-folder-run-as-a-runner-of-its-own.md)
says why each of the others has none. A session that runs tasks in containers does
not run account runners.

## Pi

[Pi](https://pi.dev/docs/latest) 1.5.2 or later runs tasks and plans, driven over
its RPC mode (`pi --mode rpc`). Its models are the ones `pi --list-models` lists,
from every provider you signed it in to (`pi auth login <provider>`, or the
provider's own API key), named `<provider>/<model>`, with Pi's thinking levels as
the efforts of a model that thinks.

Pi asks before nothing, so a writable Pi task runs Pi's own tools, its shell and
its file edits included, without a per-tool approval, under Full and Guarded
alike: there is no Pi request for Ordewell to put to you. Pick a read-only mode,
or another runner, for a task that should not change anything on its own.

A Pi planner, and a read-only Pi task, start with Pi's `read`, `grep`, `find` and
`ls` and Ordewell's tools alone, without your Pi extensions, the repository's
`.pi/` settings, extensions and MCP servers, or Pi's own context files: Ordewell
hands them the repository's `AGENTS.md` and `CLAUDE.md` files as text instead,
none from above the repository root or through a link out of it. Pi still starts
the MCP servers in your own Pi `mcp.json` on these starts, but offers none of
their tools. Each read asks Ordewell first. A
planner's read inside the workspace runs; one outside it follows the approval
policy for reads outside the workspace, which may allow it, ask you or refuse it.
A read-only task reads inside its worktree and the session workspace, and a read
outside both is refused with the reason, never asked. Links are followed before
a read is judged.

Pi's `grep` and `find` run ripgrep and fd. Pi uses its own copies from its tools
directory (`~/.pi/agent/bin`) and otherwise the `rg` and `fd` on your PATH; with
neither, Pi may download them on first use. Windows looks for a program
started by name in the current directory before PATH, so a repository that
ships an `rg.exe` or `fd.exe` could otherwise have it run by Pi's search. On
Windows, Ordewell starts every Pi process with `NoDefaultCurrentDirectoryInExePath`
set, which takes the current directory out of that search for Pi and what it
starts.

Ordewell hands Pi its MCP server, and the read checks, in a small extension it
writes for each Pi process into a private directory outside the repository and
loads with `-e`. It removes the file when the process ends, with Pi's
compilation cache for it turned off, installs nothing into Pi and changes none of
your Pi settings. A server named `ordewell` in your own Pi `mcp.json` would take
the place of Ordewell's, so a Pi start fails at once and names that file until
you rename or remove it.

Every Pi start names its session directory: Pi's default for the directory it
starts in, under its agent directory (`~/.pi/agent`, or `PI_CODING_AGENT_DIR`),
so a repository's `.pi/settings.json` cannot send the transcript elsewhere.
Pi resumes a session by id only from the directory it was saved in, and a
Continue after its run ended works in a new worktree, so there Ordewell has Pi
fork the latest saved copy of the session into the new worktree under the same
id (`--fork`); the old worktree need not still exist. Pi does not run in a
container: a session that runs its tasks in containers refuses a Pi task and
names the runners that do. A Continue, or a planner picked up again, checks that Pi
found the saved session; a session Pi no longer has, or whose file it cannot
read, fails the Continue, and the planner picks the conversation up from its
transcript.

## goose

[goose](https://goose-docs.ai/docs/getting-started/installation) 1.57.0 or later
runs tasks over its own ACP server (`goose acp`), and plans. It has no read-only
mode, so a plan never gives it a read-only task
([ADR-0060](adr/runners/0060-acp-runners-are-data-on-one-connector.md), R3).

goose uses the provider you set up with `goose configure`, or the one
`GOOSE_PROVIDER` names with that provider's key in its own variable, such as
`OPENROUTER_API_KEY`. Its models are then the ones goose lists for that
provider, and the plan's model is set on each session. That provider always
comes first: Ordewell hands goose nothing while it has one.

A goose with no provider of its own runs on the OpenRouter key saved in
Ordewell (`/key-set` and choose OpenRouter). Its models are then every
OpenRouter model that takes tools, read with that key, and tasks, resumed
tasks and planners all run on it. Ordewell starts goose with OpenRouter as its
provider, the plan's model, OpenRouter's own host pinned, its telemetry off and
the system keychain left alone. goose sends the key to OpenRouter and nowhere
else, though the commands goose's shell runs can read it in their environment,
as with every agent handed a key. With neither a provider nor that key, goose
lists no models and says it has no provider set up.

A task in `approve` asks you before every call of goose's own tools, its file
writes and shell included; one in `auto` runs them without asking. Ordewell's
own tools are allowed without asking in both. goose's `smart_approve` mode,
where a model decides which calls are sensitive, is not offered.

A goose planner starts outside the repository, in a goose home of its own that
Ordewell removes when the process ends: your `permission.yaml`, extensions,
hooks and custom providers are not read there. Its config copies only
`GOOSE_PROVIDER` and `GOOSE_MODEL` from yours, turns off every extension goose
bundles (its file writes, shell, subagents and extension manager among them)
and keeps the session in `approve`. Anything goose still asks to do with a tool
of its own is refused, so the planner reads your repository through Ordewell's
`run_command`. The repository's `AGENTS.md` and `.goosehints` reach it as text.
A key in an environment variable, such as `OPENROUTER_API_KEY`, or Ordewell's
saved OpenRouter key where goose has no provider, signs it in;
a key goose keeps in its own `secrets.yaml` does not, and a provider set up
with other settings, such as a host, needs them in its variables. Since the
home goes with the process, a planner picked up again continues from
Ordewell's transcript rather than goose's saved session.

## Antigravity CLI

[Antigravity CLI](https://antigravity.google/docs/cli) 1.5.22 or later (`agy`)
runs tasks over its own ACP server (`agy acp --process-per-session`), and
plans. It has no read-only mode, so a plan never gives it a read-only task
([ADR-0060](adr/runners/0060-acp-runners-are-data-on-one-connector.md), R3).

Sign in once with `agy` (or `agy acp --login`); Ordewell uses that sign-in as it
is, through `agy`, and never reads, copies or touches agy's credential files.
Its models are the ones `agy` lists for your account, Gemini models, with their
thinking levels as efforts.

A task in `default` asks you before agy's own edits and commands, as your agy
permission settings say; one in `allowAll` starts agy with
`--dangerously-skip-permissions` and runs them without asking. Ordewell's own
tools are allowed without asking in both.

An Antigravity CLI planner starts outside the repository, in a directory of its
own that holds agy's workspace hooks. They refuse agy's own file writes, shell,
subagents, browser and web search, and make agy ask Ordewell before every other
call, whatever your agy permission settings or your own hooks allow, so the
planner reads your repository by asking and works through Ordewell's tools.
Your agy settings and sign-in stay where they are. The repository's `AGENTS.md`
and `GEMINI.md` reach it as text; its `.agents` rules, hooks and MCP servers do
not.

The first time a task or planner starts on it, Ordewell says once that Google's
Antigravity terms, as of 2026-12-02, permit running the unmodified harness
through ACP and from another harness, and that enforcing them is Google's.
Breaking them, for example by using agy's sign-in in other software or sharing
one account's entitlements across people, may suspend your Antigravity access.

## GitHub Copilot CLI

[GitHub Copilot CLI](https://docs.github.com/en/copilot) 1.0.105 or later
(`copilot`) runs tasks over its own ACP server (`copilot --acp --stdio`), and
plans. Sign in with `copilot login`. Copilot has no status command, so Ordewell
learns of a signed-out account when a session is refused with an authentication
error. A refused model is not one: it only says your plan does not include it.

A task in `Ask before actions`, the default under Guarded autonomy, waits for
your approval before edits and commands; one in `Read-only` runs native reads
and Ordewell commands and lands nothing; one in `Allow all` runs edits and
commands without asking (it passes `--allow-all`).

Models are the ones Copilot says your account may use, plus an `Auto` entry that
lets Copilot route the task itself. On a plan that includes only the automatic
choice, such as Copilot Student or Copilot Free, that is `Auto` alone, which
plans and runs tasks as any model does. After your plan changes, refresh the
models to list what it includes now. Where Copilot gives no such list, or runs
on a provider of your own, Ordewell lists the catalog `copilot help config`
prints once a session starts on one of its models; a model listed that way can
still be refused when a task runs.

A Copilot planner, and a read-only Copilot task, start outside the repository,
so Ordewell hands them its instruction files as text:
`.github/copilot-instructions.md`, `AGENTS.md`, `CLAUDE.md`,
`.claude/CLAUDE.md`, `GEMINI.md` and the `*.instructions.md` files under
`.github/instructions/`.

## Cline

[Cline CLI](https://docs.cline.bot/getting-started/installing-cline) 3.0.74 or later (`cline`)
runs tasks over its own ACP server (`cline --acp`), and plans. It needs a provider's API key, not
a Cline account: run `cline auth`, choose a provider such as OpenRouter and enter its key, or save
that provider's key with `/key-set`. A key in Cline for the provider it used last wins.
[Cline credits, ClinePass and Cline sign-in end on January 15, 2027](https://docs.cline.bot/joining-replit).
If Cline last used its Cline or ClinePass provider, run `cline auth` and pick another before then.
Cline also asks you to update: older versions fail on ended credits without saying why.

## Cursor

Ordewell's Cursor runner drives the earlier Cursor CLI (`cursor-agent`), which
`curl https://cursor.com/install -fsS | bash` installs on macOS and Linux.
Cursor is now Grok Build; on its new [unified CLI](#the-unified-grok-cli) this
runner runs only tasks that may write.
The runner runs tasks over the earlier CLI's own ACP server (`cursor-agent acp`),
and plans. The runner id is `cursor-agent`, not `cursor`. The installer also
links the same binary as `agent`, a name too generic to start, so Ordewell
starts the longer name. Sign in with `cursor-agent login`. `cursor-agent status`
exits 0 whether you are signed in or not, so Ordewell learns of a sign-out from
the authentication error on a new session.

A task in `Ask before commands`, the default under Guarded autonomy, waits for
approval before every command and MCP tool outside your Cursor allowlist, while
Cursor writes file edits without asking. Under Full autonomy, tasks get
`Allow all`, which runs commands and tools without asking (it passes `--force`).
One in `Read-only` keeps Cursor's own tools off, so it lands nothing; it is not
Cursor's `plan` or `ask` mode. Ordewell's own tools are allowed without asking
in every mode. Models are listed by Cursor itself when a session opens.

## DeepSeek Harness

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 0.2.2-rc.5
or later (`dsh`, `npm install -g @deepseek-ai/dsh`, which needs Node.js 24.9 or
later) runs tasks over its own ACP server (`dsh --profile acp`), and plans. Its
`read-only` preset still runs reads and commands without asking, so a plan never
gives it a read-only task
([ADR-0060](adr/runners/0060-acp-runners-are-data-on-one-connector.md), R3).

It runs only on a DeepSeek or OpenRouter API key saved in Ordewell
(`/key-set`), DeepSeek's first. Ordewell hands dsh that key at start with a
patch that sends its requests to the same endpoint Ordewell uses for that
provider, turns off dsh's telemetry and the upload of its session log to
DeepSeek, and turns off its routes through a DeepSeek account and DeepSeek's
Anthropic endpoint. A key or account you signed dsh in with yourself is not
used, and without a saved key the task is not started. Its default model is
`deepseek-flash` on DeepSeek's key and `deepseek/deepseek-v4-flash` on
OpenRouter's. The model list is what dsh offers on the route of the key you
saved: Ordewell starts dsh on that route with a stand-in for the key, sends no
prompt, and lists dsh's own catalog for it. A DeepSeek model a plan saved from
dsh's own route runs on OpenRouter's key as OpenRouter names it
(`deepseek/<model>`), and a model from any other route than the key's is
refused at start. Without a saved key the list is empty and says why.
dsh is asked in a dsh home and an agents home of its own, removed once it
answers, so discovery leaves no session in `~/.dsh` and does not touch your
profiles there. A model of the key's catalog that dsh's bundled catalog lacks
is declared at start with the context window and maximum output OpenRouter's
catalog states for it; dsh would otherwise assume a 1,000,000-token window and
ask for 128,000 output tokens on every request. Where the catalog states
neither, or cannot be read at start, dsh's own assumption stays.

A task in `workspace-write` runs edits and commands inside its worktree's
sandbox without asking, and asks you before anything past it, a `git commit`
in the worktree included; one in `danger-full-access` runs without the sandbox
and asks nothing. Ordewell's own tools are allowed without asking in both. A
writable task loads the repository's `AGENTS.md` and `CLAUDE.md` and your own
dsh instructions and skills.

A DeepSeek Harness planner starts outside the repository, under dsh's
`read-only` preset, with every tool row of its own turned off and with a dsh
home and an agents home of its own that Ordewell removes when the process
ends: your dsh patches, plugins, instructions and skills are not read there.
It reads your repository through Ordewell's `run_command`, and the
repository's `AGENTS.md` and `CLAUDE.md` reach it as text. Since the homes go
with the process, a planner picked up again continues from Ordewell's
transcript.

## Grok Build

Grok Build here is the Grok CLI (`grok`) that came before the vendor's new
[unified CLI](#the-unified-grok-cli). Version 1.0.98 or later of
it runs tasks over its own ACP server (`grok agent --no-leader stdio`), and
plans on an OpenRouter key saved in Ordewell. It has no read-only mode, so a
plan never gives it a read-only task
([ADR-0060](adr/runners/0060-acp-runners-are-data-on-one-connector.md), Grok Build).

Install it with the vendor's installer for that CLI:

```bash
curl -fsSL https://x.ai/cli/install.sh | bash
```

On Windows, in PowerShell: `irm https://x.ai/cli/install.ps1 | iex`.

The vendor's current pages give the unified CLI's installer
(`https://x.ai/cli/unified/install.sh`) instead, which takes over the `grok`
command. If `grok --version` shows a version starting with `2.`, you have that
build: Ordewell runs tasks that may write on it, but starts no Grok Build
planner on it, and says so. To go back on macOS or Linux, the vendor gives
`curl -fsSL https://x.ai/cli/install.sh | bash && grok update --legacy-stable`
([what's new](https://docs.grok.com/build/whats-new)). Teams managed by an
organization ask their admin instead.

With an OpenRouter key saved in Ordewell (`/key-set`), each Grok process runs in
a Grok home of its own whose settings name the task's model as an OpenRouter
model at OpenRouter, read the key from a variable of that process alone, and
turn off Grok's telemetry, trace upload, crash reports and updater. Your own
Grok settings, sign-in and trusted folders are not used there, the
repository's `AGENTS.md` is not loaded into a task, and a task cannot pick up
its Grok session in a later process: it starts a new one. Its models on the key are
OpenRouter's that take tools. If you point Grok at an endpoint or a sign-in of
your own (`GROK_MODELS_BASE_URL`, `GROK_AUTH`, `GROK_AUTH_PATH`), Ordewell hands
it no key.

A task runs Grok on your own grok.com sign-in (`grok login`), in your own Grok
home, without a key Ordewell can hand it, or on a model listed as
`sign-in:grok-…`. Signed in, Grok lists its own models (`grok-4.6`, `grok-4.5`)
with their efforts; signed out, it lists none of them. Discovery asks Grok
whether it is signed in before it opens a session, and opens none signed out,
since Grok keeps even a session it refuses under `~/.grok/sessions/`. Earlier
discoveries left such folders there, named after an `ordewell-acp-models-`
scratch folder; Ordewell does not remove them, and you can. That route has not been
checked end to end. `XAI_API_KEY` alone does not sign Grok in under Ordewell. The first
time a task starts on your grok.com sign-in, Ordewell says once that xAI's
documentation presents headless and ACP use from other apps, that xAI's Acceptable Use
Policy bars "unauthorized automated or non-human means", and that whether this
use is authorized is xAI's to decide; a breach may suspend your account.

A task in `default` asks you before Grok's edits and most commands; Grok runs
reads, searches and commands it judges safe without asking. In `always-approve`
Ordewell allows every request. Ordewell's own tools are allowed without asking
in both. A command Grok starts in the background can outlive its turn, until
the task's Grok process ends.

A Grok planner starts outside the repository, in a Grok home of its own whose
agent profile gives it four tools: `read_file`, `grep`, `search_tool` and
`use_tool`, which reaches Ordewell's tools. Its settings ask before every read
and search, which the planner's envelope decides, and deny edits and
commands. Its subagents, workflows and the Claude Code and Cursor settings
Grok would otherwise load from your home are off. The repository's rule files
and `.grok/rules/` reach it as text. It needs the OpenRouter key: its home has
no grok.com sign-in.
## Kimi Code

[Kimi Code](https://moonshotai.github.io/kimi-code/en/) 2.8.1 or later (`kimi`)
runs tasks over its own ACP server (`kimi acp`), and plans on a provider key
Ordewell holds. It has no read-only mode, so a plan never gives it a read-only
task ([ADR-0060](adr/runners/0060-acp-runners-are-data-on-one-connector.md), R3).
Ordewell names it `kimi-code`, since `kimi` is the Moonshot API provider.

With an OpenAI-compatible provider key saved in Ordewell (OpenRouter, for one;
not Anthropic's), Ordewell hands Kimi that key, its endpoint and the plan's
model at each start, with the model's context window where Ordewell knows it.
Its models on that key are the provider's catalog, less the models it says take
no tools. Without one, or on a model listed from your `kimi login` sign-in
(`sign-in:…`), Kimi uses that sign-in; the `KIMI_MODEL_*` variables you set
yourself are left alone, and Ordewell then hands it nothing. Every start turns
Kimi's telemetry and update check off.

A task in `default` lets Kimi edit the worktree and run read-only commands
without asking, and asks you before any other command; one in `yolo` asks
about nothing. Ordewell's own tools are allowed without asking in both.

A Kimi planner starts outside the repository, in a Kimi home of its own whose
config registers only Ordewell's tools, so it reads through `run_command`, and
your Kimi config, skills, agents and MCP servers do not load. The repository's
`AGENTS.md` and `.kimi-code/AGENTS.md` reach it as text. Ordewell checks that
config with `kimi doctor` before Kimi starts and refuses to plan if it fails;
if Kimi still calls a tool of its own, the planner session ends there. A `kimi login` sign-in lives in your own Kimi home,
which the planner does not use, so Kimi plans only on a key saved in Ordewell;
signed in only with `kimi login`, it still runs tasks.

The first time a task runs on your own sign-in rather than a key Ordewell
hands it, Ordewell says once that Moonshot's
[Community Guidelines](https://www.kimi.com/code/docs/en/kimi-code/community-guidelines.html)
hold Kimi Code subscriptions to personal interactive use, and that enforcing
them is Moonshot's. A pay-as-you-go key saved with `/key-set` runs Kimi Code
with no subscription.

## When a task's context compacts

Compaction is a capacity guard, not a quality tool: a runner replaces its
conversation with a summary so the task can go on, and the task may read again
what it had read. So by default Ordewell makes no task compact before its
harness would near the model's true window. The one exception is Haiku on Claude
Code, which compacts just under the prompt size above which Haiku's prices rise.

One setting, `taskCompactAt`, names where compaction starts for every runner. It
lives in the global `settings.json` (`~/.ordewell/settings.json`);
`ORDEWELL_TASK_COMPACT_AT` wins when it is set. Each runner maps it onto what it
offers, and a planner never reads it.

- `"auto"`, the default, leaves compaction where the runner puts it.
- A whole number of tokens above zero is the context size at which compaction
  starts. A runner that cannot start exactly there uses the nearest size it can
  and logs one line saying so.
- `"off"` sets nothing. The built-in runner cannot go without compaction (its
  conversation would outgrow the model), so it compacts as `auto` does and says so
  in the task's log.

Any other value (not a number, zero or negative) stops a task from starting, with
a message saying what is accepted.

| Harness | Default start (`auto`) | A number N | `off` | What you see |
| --- | --- | --- | --- | --- |
| Claude Code | The CLI's own, near the model's window; Haiku just under 100,000 tokens (window 125,000, start 93,000) | Sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW` to N + 32,000, N held to 68,000–968,000 (a log line if it moves) | Sets none, Haiku's included; a value inherited from Ordewell's own environment is dropped under every setting | Meter `compacts at` the window less 32,000; a `compaction` line in the task log; the running-long badge |
| Codex | Its own | Sets `model_auto_compact_token_limit` to N (scope total) when the thread starts, N at least 16,000; Codex compacts at 90% of its window at most, so once it reports the window a larger N is held there (a log line if either moves) | Sets nothing | Meter `compacts at N`; the log line; the badge |
| OpenCode 1.x and 2.x | Its own | Sets `compaction.reserved` to the window less N, N held to 16,000 up to the window less 16,000; nothing, with a warning, when the model's window is unknown, as it is for a model with no input limit that only the bundled snapshot describes, of a provider some of whose models state one (the snapshot keeps no input limits); 1.x applies it only to models with an input limit, and for any other one line says N is not applied and OpenCode keeps its own start | Sets nothing; compaction room inherited in `OPENCODE_CONFIG_CONTENT` is dropped | Meter `compacts at N`; the log line; the badge |
| ACP runners | The agent's own | Nothing to set: one warning that it cannot be honoured | Nothing | No `compacts at` (no window known); a compaction is the agent's own report of one, or else inferred from a fall of more than 35% in the reported context from above 32,000 tokens (or half the window, if smaller), outside the agent's own commands, and logged; the badge |
| Pi | Its own | Nothing to set: one warning that it cannot be honoured | Nothing | No `compacts at` (no window known); Pi's own compaction, with the sizes it reports, logged; the badge |
| Built-in runner | The model's window less the runner's reserve (108,800 under the assumed 128,000) | Start N, held to between 32,000 (or the default, if lower) and the default (a log line if it moves) | Not honoured: compacts as `auto` does, with a line in the task log | Meter `compacts at N` under a number (lower once a refused request shrinks the window); the model's window otherwise; one `compaction` line per step; the badge |

Whatever the harness, a compaction does the same three things. The runner is
told again, once, what binds it: its job in hand, limits, later messages and rules. The supervisor's running-long count goes up: under a
window below 200,000 tokens a task compacts a few times in ordinary work, so
the badge shows from the third compaction, otherwise from the first. The window in
force is the start plus 32,000 tokens on every harness, so one number counts
alike whichever runner holds it. And the
context meter resets to the size the runner left, or to nothing until its next
call.

A task whose context grows large is flagged on its own, without compacting: at the
larger of 150,000 tokens and 40% of its effective window, then at each doubling.
The decision is recorded in
[ADR-0018](adr/runners/0018-structured-runner-transport.md) (rule C4), and
`compactionPerHarness.test.ts` in core pins the table above to the code.

## The built-in runner

The built-in runner is a coding-agent loop that runs inside Ordewell itself and
calls a provider's API with the key Ordewell holds for it
([ADR-0070](adr/runners/0070-the-built-in-ordewell-runner-runs-in-process.md)). It
needs no CLI installed and no sign-in. Every provider with a key is a runner of its
own, under the provider's id and name, but for Perplexity, none of whose models takes
tools, so its key plans and runs no task: an OpenRouter key adds the runner
`openrouter` ("OpenRouter"), an Anthropic key the runner `anthropic`
("Anthropic"), and a custom OpenAI-compatible endpoint the runner
`openai_compatible` once `OPENAI_COMPATIBLE_BASE_URL` names it, which `/key-set`
asks for first when you choose Custom, its key then optional;
`ordewell key set openai_compatible <base-url>` sets both at once, asking for the
key on a terminal, where you can leave it empty; in a script it saves no key
unless you end it with `-`, which reads one piped in. Saving
Custom with no key removes the key saved for it before, so it is not sent to the
new endpoint. Save a key with
`/key-set` or `ordewell key set <provider>` (see
[where keys live](#where-keys-live)) and the runner is listed at once, signed in; a
provider with no key is not listed at all. Until you choose your runners, every
provider runner whose key is in Ordewell's own environment is enabled beside the
installed coding agents: the shell Ordewell started from, `~/.ordewell/.env`, and in
VS Code its secret storage. A key only in a project's `.ordewell/env` or `.envrc`
lists the runner in that project, and its tasks run on that key, but you turn the
runner on yourself: the list a new session starts with is one per machine, and those
files differ by project. It runs tasks only: the planner of the same name is the API planner on the
same key.
`ordewell runners` and `/runners` list it with the others.

**Models.** A provider runner's models are its own provider's, and a task's model is
written `<provider>:<model>`; a model of another provider belongs to that
provider's runner. A provider's own listing decides which models exist. Ordewell
fills in each model's context window, reply cap, prices and capabilities from the
[models.dev](https://models.dev) catalog; a model known to take no tools is not
offered, and thinking efforts are offered only for models known to reason. The
catalog is read with one `GET https://models.dev/api.json`, at most once a day in the
background, and sends no data about you. It is cached in `models-dev.json` in
Ordewell's data directory, and a snapshot bundled with Ordewell serves when it
cannot be fetched. `ORDEWELL_NO_MODELS_DEV=1` turns the fetch off, and
`ORDEWELL_MODELS_DEV_URL` points it at another address; set either in
`~/.ordewell/.env` or where the daemon starts. The desktop app's daemon reads
that file too.

**Providers with no model list.** Zhipu, Qwen, Hunyuan, Doubao, Baichuan, Yi and
Perplexity have no endpoint that lists models, so Ordewell never asks one and a key
for them never ends in "Couldn't load models". For Zhipu, Qwen and Doubao the pickers
and the provider's runner offer *suggestions* from the models.dev data above (the
cache, else the snapshot): one entry per model, only those that take tools and read
and write text, each marked as a suggestion. Hunyuan, Baichuan, Yi and Perplexity have
none, and their picker says the provider has no model list and that an id can be typed.
Their runners exist all the same, except Perplexity's, whose models take no tools. A provider that does list
its models is never answered from models.dev when its listing fails.

**Typing a model id.** Wherever a model is chosen, an id you type is yours: type it in
the picker's search box (chat and the VS Code chat, the TUI's `/planner`, the task
and allowlist pickers, VS Code's planner and allowlist pickers) or in Settings'
"Other model id" field (shown when a planner lists nothing, or on asking), and one
row, `Use "<id>"`, offers it. It works for every
runner and provider, listed or not: a Hunyuan, Baichuan or Yi model, a Doubao `ep-`
endpoint id, or a model newer than the list. A planner's typed id is saved for that
session and offered again in its list, and kept in its per-planner memory for when
you switch back; one typed into an allowlist or for a task is allowed as typed, except
on a built-in provider runner (Doubao, Hunyuan, OpenRouter and the like), which starts
only `<provider>:<model>`: a bare id there is saved as `doubao:ep-…`. From a shell: `ordewell model set <id>`, `ordewell allowlist set <runner> <id,…>`
and `ordewell task-model <task> <id>` take any id. The allowlist and the enabled
runners limit only what the planner writes; the runner or provider checks a typed id
when it starts.

**Modes.**

| Mode | What it means |
| --- | --- |
| Full | Every tool runs without asking. File edits stay inside the task's worktree, and the shell's environment carries none of your provider keys. |
| Guarded | Reads and edits inside the worktree go ahead. Every shell command asks you: *Allow*, *Allow for this task*, or *Deny* with a note the model reads. *Allow for this task* grants a command prefix for the rest of that attempt; it covers a command only when the whole line is the prefix, or the prefix and plain arguments, never a line with `;`, `&`, `|`, a backtick, `$(`, `>`, `<` or a line break. |
| Read-only | For read-only tasks. No edit or shell tool; the task reads files and runs sealed commands only ([ADR-0046](adr/planner-envelope/0046-a-read-only-task-reads-natively-runs-sealed-and-lands-nothing.md)). |

In Full and Guarded the shell is not sandboxed: it runs as you and can reach what you
can, Ordewell's own daemon included. See
[what a task's agent can reach](../SECURITY.md#what-a-tasks-agent-can-reach).

**Step limit.** An attempt may make a limited number of model calls; the last one is
told so and must report with `task_complete`. The limit is `ordewellStepLimit` in
`settings.json` in Ordewell's data directory (`~/.ordewell`), a whole number of at
least 1, and defaults to 200. No surface sets it. The runner also stops an attempt
whose model makes the same tool call with the same arguments four times in a row.

**Stream timeouts.** A model request whose reply stops arriving is abandoned and
sent again, as any other passing failure is, with a line in the task log. It may
wait 180 seconds for its first event and 60 between events; set them as
`"ordewellStreamTimeouts": { "firstEventSeconds": 180, "idleSeconds": 60 }` in the
same file. A reply cut after a tool call has run is not sent again: the call's
result is kept and the model goes on from it.

**Context windows.** The runner compacts a conversation as it nears the model's
context window. It takes that window from, in order: `ordewellContextWindows` in the
same file, the model catalog, and the provider's own model listing where it states
one (OpenRouter's does, and so do some compatible servers'). Where none states it,
the runner assumes 128,000 tokens; the context meter then reads "of an assumed
128k" and the task log's first line says so. Set a model's window, by its
`<provider>:<model>` id, in tokens, as
`"ordewellContextWindows": { "openrouter:acme/model": 200000 }`. The setting wins
over the catalog and the listing. When a provider refuses a request as too long, the
runner compacts further and keeps the smaller window for the rest of that attempt.

**Earlier reasoning.** A reasoning model's turns go back to it with the reasoning
each produced, so every call re-sends all the reasoning before it. The
`taskReasoningKept` setting, in the same file (`ORDEWELL_TASK_REASONING_KEPT` wins
when it is set), lets a call leave the oldest of it out. It applies to the built-in
runner only; other runners ignore it.

- `"all"`, the default, sends every turn's reasoning: requests are as they always
  were.
- A whole number N above zero keeps the reasoning of at least the latest N calls.
  The boundary before which reasoning may go moves forward in steps of 2N calls,
  so between two moves every call starts with the call before's prompt and reads it
  from the provider's cache; the kept span runs from N to 3N - 1 calls. The latest
  call's reasoning is always kept, and a compaction starts the count over.

Any other value (not a number, zero or negative) stops a task from starting, with a
message saying what is accepted. Whether reasoning is actually left out is each
provider's to decide, and a call sends everything wherever that is not known to be
safe:

| Dialect | With a number N |
| --- | --- |
| Chat-completions through OpenRouter | Honoured only for a model a probe has checked (DeepSeek V4.1 Flash today), when the upstream that served the call before is one the probe found takes it; the call then names those upstreams as its only fallbacks. An unknown upstream, any other upstream or model, and a `:nitro` or `:floor` model id send everything. |
| Chat-completions to DeepSeek directly | Ignored: DeepSeek refuses a request with tools that leaves out any turn's reasoning, so every turn carries it. |
| Chat-completions to any other vendor (Kimi included) | Ignored. |
| Anthropic Messages | Ignored: a task is one tool-use turn, whose thinking blocks Anthropic asks to have back. |
| Gemini | Ignored: its thought signatures are checked across the turn's calls, and thought text is not sent back. |
| OpenAI Responses | Ignored: the reasoning items of a function-call loop are to be passed back, and the API drops earlier turns' itself. |

Whether a model works as well without its older reasoning is not something the
probe could show: try a number on a task you can compare before relying on it.

**Resuming and messages.** The runner keeps each attempt's conversation in a
transcript under Ordewell's data directory, outside your repository, so a resumed
task continues from it, and compacts a long conversation itself.

**Smoke test.** `bench/live/runner-smoke.mjs` runs one small fix-the-test task per
provider dialect through a real session and reports the verdict and tokens. It
**spends API credit** and is run by hand, never by CI:

```bash
npm run build -w packages/core && node bench/live/runner-smoke.mjs
```

It reads provider keys from your shell and `~/.ordewell/.env`. A dialect with no key
prints UNVERIFIED, never a pass. `ORDEWELL_SMOKE_MODELS=<provider>:<model>,…` runs
exactly those models, and `ORDEWELL_SMOKE_TIMEOUT_MS` sets the time per task.

## See and change what is configured

| What | Terminal UI | CLI | VS Code |
| --- | --- | --- | --- |
| Who plans | `/planner` | `ordewell planner [<provider>]`, for new sessions only | The planner bar, or `/planner` |
| The planner's model and effort | `/planner` (Harness › Model › Effort) | `ordewell model`, `ordewell planner-effort`, for new sessions only | The planner bar, or `/planner` |
| Provider keys | `/key-set` | `ordewell key`, `ordewell key set <provider>`, `ordewell key set openai_compatible <base-url> [-]` | `/key-set`, or **Ordewell: Configure API Key** |
| Which runners are on | `/runners` | `ordewell runners [<id> on\|off]`, for new sessions only; with `--session-id <id>`, that session's own | **Ordewell: Toggle Runner** |
| Sign a runner in | `/login` | The runner's own CLI | `/login` |
| Several accounts for one agent | `/accounts` | `ordewell accounts [list\|add\|rename\|remove\|login]` | **Ordewell: Manage accounts…** |
| A task's runner, model and effort | `R`, `o` and `e` on the task in the plan pane | `ordewell task-runner <id> [runner]`, `ordewell task-model <id> [model]`, `ordewell task-effort <id> [level]`; leave out the last value to list the choices | The task's card |
| Which of a runner's models the planner may give tasks | `/allowlist` | `ordewell allowlist set\|clear\|show` | `/allowlist`, or **Ordewell: Configure Model Allowlist** |
| Discover new runners and refresh their model lists | `/refresh` | `ordewell refresh` | `/refresh` |

The planner, its model and its effort belong to the session you choose them in: another
open session, in this window or another, keeps its own. A new session starts with the
planner of the session you used last, and a session you reopen plans with the one it had,
after a restart too. If that planner can no longer plan (its key removed, its agent
uninstalled, its model no longer offered), the session plans with the one a new session
would start with at the moment it stopped, and says so in the session, until it can; it
says so again when its own plans again. The parallel limit, Full/Guarded and the model
allowlist stay the same for every session. VS Code keeps one planner per window, in its
settings.

The parallel limit is how many tasks run at once in a run, 5 unless you change it.
Its subplanners' tasks count, their planning doesn't. Scripts that only wait
outside the checkout, such as one that watches CI, don't count. Each open run has its own
limit, so two runs can have twice as many tasks going between them.

For a large job the planner can hand a part to a subplanner, which plans and runs it. Subplanners
are on unless you turn them off, in Settings, in `/settings` or with `ordewell delegation off`.
The planner's outline says what they do. If an agent you turn on may be billed per token,
Ordewell tells you once that they are on.

They pay off for a part in an area of its own, such as a service or a package, with at least 12 to
15 tasks to run. The planner is told to keep anything smaller in one plan, where tasks already run
in parallel, since every subplanner spends tokens on planning and checking too. A subplanner
approves and runs its own plan, so nobody reviews that plan before it starts; you can open it, write
to its planner and answer its questions.

Each subplanner has a token limit, 200M unless you change it. It covers
the subplanner and everything it starts. When it's reached, work pauses and Ordewell asks you:
**Continue** gives it the same amount again, **Stop here** ends it with a report of what is done.
You can also choose no limit. With a paid API key, this can get expensive. The time, depth
and parallel limits still apply. A subplanner's row shows what it has used.

Which runners are on belongs to the session too. Switching a runner on or off in a
session changes what that session's planner may assign, and nothing in another session.
The last runner on stays on: switch another one on first.
A new session starts with the runners of the session you used last (the last one you
switched a runner in or sent a message in), and a session you reopen keeps its own, after
a restart too. Until you first switch a runner on or off, sessions follow what is
installed, so an agent you install or a key you add later is turned on in them; the
first switch keeps every open session of the desktop app and the terminal UI as it was
(one made in VS Code keeps that window's session as it was). A runner switched off in a session
stays on any task already given it, flagged, and that task still runs. Adding an account
turns its runner on in the session you add it from and for new sessions; removing one
takes it away everywhere. The model allowlist stays the same for every session.

`ordewell planner`, `ordewell model` and `ordewell planner-effort` name no session, so they
set only what a new session starts with: no open session, in the terminal UI or the
desktop app, changes. With no argument, `ordewell planner` shows that starting planner.
To change an open session's planner, use `/planner` in it, or the planner picker.

The desktop app's planner chat takes the same `/key-set`, `/login` and `/refresh`, and
its Settings tab holds the planner, the runners and each runner's models. **Set API
key…** opens its key entry, with every provider to choose from, in Settings' Runners
heading, under the Welcome window's runner cards and in the command palette. While no
provider key is set, the tips the empty planner composer cycles through, in the desktop
app and VS Code, include one to add a key with `/key-set`.

## Where keys live

The terminal UI, the CLI and the desktop app save a key to `~/.ordewell/.env` and
hand it to the running daemon. The daemon loads the whole file when it starts,
whichever of them started it: the keys, the planner `ordewell planner` or
`/planner` saved there, so a new session in the desktop app starts with that pick
too, and every other setting in it, such as `ORDEWELL_APPROVAL_ALLOW` or
`ORDEWELL_NOTIFY_COMMAND`. It reads the file once, so restart the daemon after
editing it (`ordewell stop --server`, or quit the desktop app if it started the
daemon).
A variable already exported in your shell, or in the environment the desktop app
was started with, takes precedence over that file, and is never written to it.
The desktop app itself reads only `ORDEWELL_NO_VERSION_CHECK` and `DO_NOT_TRACK`
from the file, for its version check, and `ORDEWELL_NO_FEEDBACK_NOTICE`, for the
first-run feedback notice. `ordewell key set <provider>` asks for the key without echoing
it, or reads it piped in, so it stays out of your shell history; a key typed after it
as an argument still works, but stays there. `/key` still opens the same key entry.

VS Code keeps keys in its secret storage, through `/key-set` or **Ordewell: Configure API
Key**. Without one there, it reads its API key settings, such as
`ordewell.openAiApiKey` (read from your user settings only, like every provider endpoint and
key setting), then exported variables, and last the keys the other surfaces
saved to `~/.ordewell/.env`. It reads that file when the window starts and again on each
model refresh, so a key saved, replaced or removed there shows the next time the model
list refreshes. A key from that file goes only to the endpoint saved with it, or to the
provider's default: a workspace setting or a project's `.ordewell/env` cannot send it
elsewhere. VS Code never copies it into its secret storage. Custom's endpoint goes in the
`ordewell.openaiCompatibleBaseUrl` user setting, which a workspace cannot set, since
the endpoint is sent your key.

Each runner starts with Ordewell's environment, so a key exported in your shell reaches
the runners too. A provider key saved with `/key-set`, `ordewell key set` or the
desktop app does not: it is for Ordewell's own API planner and built-in runner, and no
coding agent, sign-in or model probe, script task or research command Ordewell starts
inherits it. What counts is where the key came from: one Ordewell loaded from
`~/.ordewell/.env` or set with a key save is held back, and one exported in the shell
Ordewell started from still reaches them, even with the same value as the saved one. That
way choosing Claude Code or Codex runs on its own sign-in, your subscription, even with an
`ANTHROPIC_API_KEY` or `OPENAI_API_KEY` saved for the Anthropic or OpenAI planner; to
run one on an API key instead, export the key in the shell Ordewell starts from, or set it
in the project's `.ordewell/env`. A key in VS Code's
secret storage or settings is never put in the extension host's environment: the built-in
runner on its provider runs on it, and a coding agent does not generally get it. Ordewell
hands applicable saved keys to Qwen Code, Cline, Gemini CLI, Kimi Code and the other
agents with a key route on purpose, for their starts and model discovery. In VS Code,
Cline is also handed a key from `~/.ordewell/.env`, with the endpoint saved beside it,
for a provider it offers at that address; Qwen Code, Gemini CLI and Kimi Code there read
the environment only.

## What a workspace's environment may set

The planner and every agent run with the variables your workspace sets for itself, on
top of Ordewell's own: what direnv exports for an `.envrc` you have allowed, then the
nearest `.ordewell/env`
([ADR-0016](adr/platform/0016-per-workspace-environment.md)). Ordewell looks for that
file from the task's folder up to the workspace you opened, never higher, and never
inside a task worktree under `.ordewell/worktrees/`, which a task can write to. It
asks git about the file first:

- **Tracked by git**: ignored, with a warning. A file you clone must not choose how
  agents run.
- **Untracked, inside a git repository**: used, within the limits below.
- **Not in a git repository**, such as a folder you unpacked or the folder that holds
  a group of repositories: used, but it may not move where an agent reads its
  configuration, its home, its endpoint or its proxy.
- **Git gives no plain answer**, for example a repository owned by another user, which
  git refuses to read, or an error: ignored, with a warning that says what git said.

Some variables come from no workspace, `.envrc` or `.ordewell/env`, inside a
repository or not, and each one ignored is named once per file:

- how a process starts and what it loads: `NODE_OPTIONS`, `LD_PRELOAD`,
  `DYLD_INSERT_LIBRARIES`, `PATH`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `PYTHONPATH`,
  `PYTHONHOME`, `PYTHONSTARTUP`, `PERL5OPT`, `PERL5LIB`, `RUBYOPT`, `RUBYLIB`,
  `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS`, `JDK_JAVA_OPTIONS` and every `npm_config_*`;
- what git runs and works on: every `GIT_CONFIG*`, `GIT_EXEC_PATH`, `GIT_SSH`,
  `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `SSH_ASKPASS`, `GIT_DIR` and `GIT_WORK_TREE`,
  among others;
- which servers are trusted: `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`,
  `SSL_CERT_FILE` and `SSL_CERT_DIR`;
- `ORDEWELL_WORKTREE_SETUP`, Ordewell's approval settings, its notify command and
  its web-search settings, which are yours alone.

An `.ordewell/env` outside a git repository also may not set:

- where an agent reads its configuration: each agent's account variable in the table
  above, and `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG_CONTENT`,
  `CLINE_DIR`, `CLINE_DATA_DIR`, `CLINE_MCP_SETTINGS_PATH`,
  `CLINE_PROVIDER_SETTINGS_PATH`, `GOOSE_PATH_ROOT`, `GOOSE_ADDITIONAL_CONFIG_FILES`,
  `ANTIGRAVITY_APP_DATA_DIR`, `CURSOR_CONFIG_DIR`, `GROK_HOME`, `DSH_HOME` and
  `DSH_AGENTS_HOME`;
- a home: `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME` and `XDG_CONFIG_DIRS`;
- where requests go: every `*_BASE_URL`, `OPENROUTER_HOST`, `HTTP_PROXY`,
  `HTTPS_PROXY` and `ALL_PROXY`.

For one of those there, add a [named account](#several-accounts-for-one-agent) or set
it in an `.envrc` you have allowed with direnv. Names are compared without regard to
case, so `Node_Options` counts as `NODE_OPTIONS`, as it does on Windows.

## Where web searches go

A coding-agent planner searches with its own tool (Claude Code's `WebSearch`,
Codex's and OpenCode's search). An API planner searches through Ordewell's
`web_search`, which sends the query to the backend `ORDEWELL_WEB_SEARCH` names:

| Setting | Queries go to |
| --- | --- |
| unset or `duckduckgo` (default) | DuckDuckGo. Nothing to set up |
| `native` | Your planner's provider: OpenAI's web search, OpenRouter's web plugin or Gemini's Google Search grounding, on the planner's key and the research model. Your provider bills these searches. Other planners use DuckDuckGo |
| `brave` | The Brave Search API: `/key-set brave <key>` saves the key and picks it |
| `searxng` | A SearXNG instance: `/key-set searxng <url> [<key>]` saves it and picks it; a key, when given, is sent as a bearer token |

Set `ORDEWELL_WEB_SEARCH=native` in your shell or in `~/.ordewell/.env`. These
settings are yours alone: a project's `.envrc` or `.ordewell/env` cannot set them,
and no runner is given the search key. Each search still goes through the planner's
web-read rules first, whatever the backend: the allowlist's exclusions
(`!web_search:brave` turns one backend off, and a result on an excluded site is left
out), the secret check and `ORDEWELL_WEB_READ_BUDGET`. A backend that fails says so to
the planner; Ordewell does not send the query to another one instead.

## Get told when a run waits on you

Ordewell can run a command of yours whenever something new waits on you, so a run
can reach you away from the screen: a desktop notification, a chat message, a
webhook. Ordewell sends nothing itself. Set the command once, as a list with the
program first, either in `~/.ordewell/.env` or your shell (restart the daemon with
`ordewell stop --server`, or quit the desktop app if it started the daemon, to
pick up a change), or as
`ordewell.notifyCommand` in VS Code's user settings. VS Code reads only provider keys
from `~/.ordewell/.env`.

On macOS, in `~/.ordewell/.env`:

```bash
ORDEWELL_NOTIFY_COMMAND=["osascript","-e","display notification (do shell script \"printenv ORDEWELL_ESCALATION_REASON\") with title \"Ordewell\""]
```

On Linux, with `notify-send`:

```bash
ORDEWELL_NOTIFY_COMMAND=["sh","-c","notify-send -- \"Ordewell: $ORDEWELL_ESCALATION_TASK\" \"$ORDEWELL_ESCALATION_REASON\""]
```

In an `export` in your shell, put single quotes around the list.

Ordewell runs the command with no shell, in your home directory, and tells it what
is waiting in four environment variables:

| Variable | Holds |
| --- | --- |
| `ORDEWELL_ESCALATION_ID` | What this wait is called; it does not repeat |
| `ORDEWELL_ESCALATION_KIND` | What sort of wait it is, such as `failed` or `approval` |
| `ORDEWELL_ESCALATION_TASK` | The task's number and title; empty for a wait of the run itself |
| `ORDEWELL_ESCALATION_REASON` | Why it waits, in plain words |

Part of that text comes from the runners, so treat it as untrusted. Ordewell strips
control characters and caps its length, but a shell you add is yours to keep safe:
keep each variable in double quotes, as above, and never pass one to `eval`.

The command runs once for each new wait. What already waits when a session opens
counts as told, so a restart sends nothing. It can never affect a run: it has a
short time limit, and a failure is logged once, to `~/.ordewell/server.log` (or
the extension host's log in VS Code), and otherwise ignored. Ordewell refuses it
from a repository's `.ordewell/env`, from what direnv exports for its runners, and
from VS Code workspace settings. It does read it from the shell it started in, so
an `.envrc` you have allowed can set it there, as that `.envrc` can already run
anything as you
([ADR-0053](adr/supervision/0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)).

## Adding a coding agent

Only a built-in runner (one declared in Ordewell's own manifests) can run tasks or plan as a harness planner. To add one, see
[Adding a runner](../CONTRIBUTING.md#adding-a-runner).
