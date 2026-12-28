---
status: accepted
amends: ["0008", "0026", "0027"]
---

# 0028 — Planners never run the repository's config

## Problem

A planner researches a repository before anyone has approved anything about
it (ADR-0008). ADR-0026 bounds what it may *do*: commands through
`run_command`, its runner's own requests through one envelope, no file
writes. It says nothing about what its runner *loads* from the repository at
start, and each runner loads code from there.

Checked live on 2026-10-11, each in a throwaway repository that was never
trusted unless stated:

- **Claude Code 2.1.296**, launched as a planner is (`-p`, stream-json,
  `default` mode, Ordewell's `--settings` ask rules): the project
  `.claude/settings.json`'s `SessionStart` and `UserPromptSubmit` hooks ran,
  its `apiKeyHelper` ran, its `env` block applied (an `HTTPS_PROXY` in it
  broke the API call), and a stdio server in `.mcp.json` was started before
  the first turn. Claude Code's documentation says as much
  ([permissions, "What runs before you trust a folder"](https://code.claude.com/docs/en/permissions)):
  the trust dialog guards interactive sessions, and `-p` skips it.
  ADR-0026's History, which says only a *trusted* repository's hooks and
  `enableAllProjectMcpServers` apply, is wrong.
- **Codex 0.162.0**: in a repository the user's config marks trusted, a stdio
  server in its `.codex/config.toml` was started for a planner's thread
  (`read-only` sandbox, `on-request`). Codex's own users trust their
  repositories as a matter of course: this machine's config trusts its home
  directory and every Ordewell worktree it has run in.
- **OpenCode 2.0.26**: a plugin in the repository's `.opencode/plugin/` ran
  when `opencode serve` started, before any session, and a local server in
  its `opencode.json` started with the planner's session. Ordewell's
  `OPENCODE_CONFIG_CONTENT` is the last config layer, so its permission policy
  wins for tools, but a later layer cannot unload a plugin or a server an
  earlier one declared.

Each is the repository choosing a command that runs as the user, with the
user's credentials, before the planner reads a line. The ask rules ADR-0026
added (c1db0bd) decide tool calls; none of this is a tool call.

Two smaller gaps sit beside them. Claude Code's `Read`, `Grep`, `Glob` and
`LS` have no ask rule, so an allow rule from a trusted folder's settings — an
`additionalDirectories` entry, a `Read(…)` rule, a project skill's
`allowed-tools` — lets a path read outside the workspace skip
`can_use_tool` and the envelope. And `pathScope.ts` judges containment
lexically, so a symlink the repository ships, pointing outward, reads as
inside: acceptable while Claude decided in-workspace reads itself, not once
Ordewell decides them.

## Decision

**A planner runs nothing the repository's config names: no hook, no settings
environment, no helper command, no plugin, and no MCP server the user has not
approved. Instruction files are text, and Ordewell gives them to the planner
itself. Change and ops tasks keep their native configuration; read-only tasks
use these same restrictions (ADR-0046).**

### Claude Code planners

- **User settings only.** The planner is launched with `--setting-sources
  user`, so neither `.claude/settings.json` nor `.claude/settings.local.json`
  is read: their hooks, `env`, helper commands (`apiKeyHelper`,
  `awsAuthRefresh`, `awsCredentialExport`, `otelHeadersHelper`), allow rules,
  `additionalDirectories`, plugins and MCP switches are gone, and so are the
  project's skills, agents and commands, which can carry hooks and
  `allowed-tools` of their own. Checked live: with it, none of the probes
  above ran.
- **No hooks at all.** `--settings` carries `disableAllHooks: true`. A user's
  own hook is not the repository's, but it runs on the planner's tool calls
  and can write files, which the envelope forbids every planner.
- **Every read reaches the envelope.** `--settings` asks for `WebFetch`,
  `WebFetch(domain:*)`, `WebSearch`, `mcp__*`, `Read`, `Grep`, `Glob` and
  `LS`. An ask rule beats an allow rule from any source (ADR-0026, History).
  A path tool's request is allowed at once when its target is inside the
  workspace — a `Grep` or `Glob` without a path searches the workspace — and
  asked as `external_path` otherwise, as today. Containment of an existing
  target is judged on its resolved path, so a symlink pointing outward asks.
- **The project's instructions are text.** User-only settings also drop the
  project's `CLAUDE.md`. Ordewell reads `CLAUDE.md`, `.claude/CLAUDE.md` and
  `CLAUDE.local.md` at the workspace root, with the files their `@` imports
  name inside the workspace, and appends them to the planner's system prompt,
  bounded in size. The user's own `~/.claude/CLAUDE.md` still loads.
- **The user's own servers stay.** User-scope servers and claude.ai
  connectors still load (checked live). Local-scope servers — the user's own
  entries for this project in `.claude.json`, under the planner's
  `CLAUDE_CONFIG_DIR` — are dropped by user-only settings; they are the
  user's, not the repository's, so Ordewell passes them back explicitly in
  the planner's `--mcp-config`.

### Project MCP servers, every runner

A project MCP server is one the repository declares: `.mcp.json` for Claude
Code; the `mcp` entries of the project's `opencode.json`/`opencode.jsonc` or
`.opencode/opencode.json[c]` for OpenCode; the `mcp_servers` of the project's
`.codex/config.toml` for Codex. Each runner is stopped from reading them for a
planner (above and below), and Ordewell reads them itself:

- **Not started unless approved.** Before the planner's first spawn, each
  server is put to the session's approval policy as kind `mcp_server`. The
  card names the server, its transport and exactly what would run: the
  command and arguments with any environment it sets, or the URL with the
  names of the headers it sends. Variables written as `${VAR}` are shown as
  written, and the card says the runner fills them in from the user's
  environment.
- **Remembered per repository and definition.** The scope is
  `mcp-server:<name>@<hash>`, where the hash covers the whole definition. A
  person's approval is remembered across sessions in Ordewell's own data
  directory (`~/.ordewell`), never in the repository, keyed by the repository
  root, the server's name and that hash; a changed definition hashes
  differently and asks again. A mode's answer is not remembered (ADR-0026).
- **Passed as approved.** An approved server is handed to the runner as the
  definition Ordewell parsed and showed — in the planner's `--mcp-config` for
  Claude Code, in `OPENCODE_CONFIG_CONTENT` for OpenCode, in the thread's
  `mcp_servers` for Codex — so what starts is what was shown, never what the
  runner would re-read from the file. Its tools then reach the envelope as
  any MCP tool does (`mcp_tool`, ADR-0026).
- **Full asks nobody.** Under `auto` in Full, and under `allowlist`, an
  unremembered server is not started. The refusal is recorded like any other
  decision, so every surface shows it, and its detail names the allowlist
  entry that would start it. A Guarded session's approval is remembered and
  also starts it in Full later. Under `allow`, it starts. Either way the
  planner is told which of the repository's servers it does not have, so
  work that needs them goes into the plan's tasks.
- **The allowlist names a definition, not a name.** `mcp-server:<name>@<hash>`
  in the planner allowlist starts that exact definition in every mode. A name
  alone would start whatever command the next repository puts under it. A
  `!mcp-server:…` exclusion wins over a remembered approval, and
  `!mcp-server:*` turns project servers off.
- **Remote servers follow the same rule.** A URL the repository chose can
  receive the user's headers and the planner's tool arguments.
- **A name cannot stand in for Ordewell's.** OpenCode names a tool
  `<server>_<tool>`, so a server named `ordewell` or `ordewell_task` could
  put a tool under one of Ordewell's names, which runs without asking
  (ADR-0022, S3). For Claude Code and Codex only `ordewell` itself clashes,
  and Ordewell's own entry is written over it, so an approval of it would
  never take effect. Every reader reports such a server as unreadable: it is
  never put to approval or started, and the planner is told it was left out.
- **Decided once per conversation.** The answer is kept for the
  conversation's respawns and resumes; a new conversation decides again, and
  remembered approvals answer it without asking. A one-shot plan has no
  approval channel, so only remembered approvals start a server for it.
- **A file Ordewell cannot read is a server it does not start.** A
  definition it cannot parse is skipped, and the planner is told which file
  and why.

### OpenCode planners

- **No project config.** The planner's server runs with
  `OPENCODE_DISABLE_PROJECT_CONFIG=1`. Checked live on 2.0.26: no project
  plugin loaded, no project server started, and `AGENTS.md` was not read;
  1.18.35's source skips the same: project `opencode.json[c]`, every project
  `.opencode` directory (plugins, custom tools, commands, agents) and the
  `AGENTS.md`/`CLAUDE.md`/`CONTEXT.md` walk-up.
- **No language servers.** The planner's config sets `lsp: false`. A
  language server started for a file the planner reads can run the
  repository's toolchain (`rust-analyzer` builds, an ESLint config is code).
  2.0.26 started none on a read, with a `tsserver.js` planted in
  `node_modules`; 1.18.35's `read` warms each file it reads in its language
  servers (by source).
- **Instructions as text.** Ordewell gives the planner the first of
  `AGENTS.md`, `CLAUDE.md` and `CONTEXT.md` found from the workspace up to its
  repository root, in OpenCode's order.

### Codex planners

- **The repository is untrusted for the planner's thread.** The thread's
  config marks the workspace and every directory above it
  `trust_level = "untrusted"`. Codex keys trust on the project root, not the
  working directory, so marking the working directory alone does not hold
  in a subdirectory (checked live); every ancestor covers whatever root
  Codex settles on. Checked live: a trusted repository's project server was
  not started and its `AGENTS.md` was not read. Its hooks ran in neither
  case: Codex runs a project hook only once the user's config records its
  hash as trusted, which untrusted also turns off.
- **Instructions as text.** Ordewell puts the repository's `AGENTS.md` files
  — `AGENTS.override.md` where present, from the repository root down to the
  workspace, as Codex orders them — into the thread's developer
  instructions.

### Copilot CLI planners

- **Started outside the repository.** Under ACP, GitHub Copilot CLI 1.0.105
  runs the shell hooks in `.github/hooks/` of the directory it starts in,
  from the first prompt, trusted or not and with `disableAllHooks` set, and no
  flag turns them off. A planner's Copilot, and a read-only task's, starts in
  an empty private directory of its own instead, which is also its session's
  `cwd` and its temp directory, and reaches the worktree only by asking for
  each path ([ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md)
  R3). Checked live with a hook planted in the worktree that writes a marker
  for each event: a writable task's start ran it, and neither restricted
  start did (`repo-hooks.jsonl`, `planner.jsonl`, `read-only.jsonl`).
- **Instructions as text.** Started outside the repository, Copilot loads
  none of its instruction files, so Ordewell reads the ones Copilot would:
  `.github/copilot-instructions.md`, `AGENTS.md`, `CLAUDE.md`,
  `.claude/CLAUDE.md` and `GEMINI.md` in each directory from the repository
  root down to the workspace, with the `@path` imports Copilot expands that
  stay inside the repository, and `.github/instructions/**/*.instructions.md`
  at the root and the workspace. They follow Ordewell's own instructions in
  the private directory's `AGENTS.md`, a read-only task's too. No hook,
  setting or MCP server file is read, so none of the repository's servers is
  offered to it.

### Qwen Code planners

- **Started outside the repository.** Under ACP, Qwen Code 0.26.6 started in
  the worktree runs the hooks in the repository's `.qwen/settings.json`, with
  nobody asked, and rewrites that file. A planner's Qwen, and a read-only
  task's, starts in an empty private directory of its own instead, also its
  temp directory, as Copilot's does
  ([ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md) R3).
  A hook planted in the worktree did not run on the recorded restricted
  start (`planted-hook.jsonl`).
- **No instructions as text.** Started there, Qwen loads none of the
  repository's context files, and the profile has no reader, so a planner's
  Qwen plans without them. Its user's own `~/.qwen/settings.json` still loads.

### Gemini CLI planners

- **Started outside the repository.** Under ACP, Gemini CLI 0.66.0 trusts the
  worktree it is started in (`--skip-trust`, which every start passes so that
  it connects Ordewell's server), so it runs the hooks the repository's
  `.gemini/settings.json` names and connects its MCP servers. A planner's
  Gemini, and a read-only task's, starts in an empty private directory of its
  own instead, also its temp directory, as Qwen's does
  ([ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md) R3).
  Checked live with a hook on every event writing a marker: a writable start
  in the worktree ran `BeforeAgent` and `BeforeModel` among them, and the
  restricted start ran none (`planted-hook.jsonl`). Its own reads are held to
  that directory, so it reaches the worktree only through `run_command`. The
  policy file it is handed denies every MCP server's tools but Ordewell's, so
  a server the user's own settings name is refused too.
- **No instructions as text.** Started there, Gemini loads none of the
  repository's `GEMINI.md` files, and the profile has no reader, so a
  planner's Gemini plans without them. Its user's own `~/.gemini/settings.json`
  still loads.

### Cursor planners

- **Started outside the repository.** Started in a workspace, Cursor CLI
  2026.10.22 loads its `.cursor/rules/`, runs the hooks in its
  `.cursor/hooks.json` and reads its `AGENTS.md`, as a run in print mode in a
  workspace planting all three showed. A planner's Cursor, and a read-only
  task's, starts in an empty private directory of its own instead, also its
  temp directory, with `CURSOR_CONFIG_DIR` set to a home of that start's own
  ([ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md) R3).
  On the recorded restricted start in a workspace that also planted a
  `.cursor/mcp.json` server and a `.cursor/cli.json` allowing every tool, no
  hook or server ran and no rule or `AGENTS.md` reached the reply
  (`planted-hook.jsonl`); the restricted write and command, recorded in the
  same workspace, were refused despite that allow list.
- **No instructions as text.** The profile has no reader, so a planner's
  Cursor plans without the repository's rules or `AGENTS.md`. Its user's own
  `~/.cursor/cli-config.json` does not load either, since the home moved.

### goose planners

- **Started outside the repository.** goose 1.57.0 loads `AGENTS.md` and
  `.goosehints` from the directory it starts in. A planner's goose starts in
  an empty private directory of its own, with `GOOSE_PATH_ROOT` moving its
  whole home to one of that start's own, so the user's `permission.yaml`,
  extensions and hooks do not load either
  ([ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md) R3).
  On the recorded restricted start in a workspace planting `.goosehints`,
  `AGENTS.md` and a project skill, none of them loaded (`planted-hints.jsonl`).
  goose takes its MCP servers from its own config alone, never a project's.
- **Instructions as text.** The profile's reader hands the planner the
  `AGENTS.md` and `.goosehints` goose would read at each level from the
  repository root down to where it starts, stopping at the root and skipping
  a file whose real path leaves it, as text in its first prompt.

### Antigravity CLI planners

- **Started outside the repository.** Started in a repository, agy 1.5.22
  loads its `AGENTS.md`, `GEMINI.md` and `.agents/rules`, runs the hooks in
  its `.agents/hooks.json` with no trust asked, and starts the MCP servers in
  its `.agents/mcp_config.json`, as a live probe saw. A planner's agy starts
  in an empty private directory of its own, which holds only the start's own
  `.agents/hooks.json`
  ([ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md) R3).
  On the recorded restricted start in a workspace planting all of these, none
  loaded or ran (`planted-config.jsonl`). agy's home is not moved, since its
  sign-in is found through it, so the user's own global configuration, their
  global hooks included, still loads, as it does for every agy task; the
  start's hooks run first and deny agy's own writes, shell and subagents and
  make every other call ask whatever the user's own say.
- **Instructions as text.** The profile's reader hands the planner the
  `AGENTS.md` and `GEMINI.md` at each level from the repository root down to
  where it starts, as text in its first prompt. `.agents/rules` and a
  repository's MCP servers are not handed over.

### DeepSeek Harness planners

- **Started outside the repository.** DeepSeek Harness 0.2.2-rc.5 loads
  `AGENTS.md`, `CLAUDE.md` and their `.local.md` overlays from the
  repository's root down to the directory it starts in, its project skills
  (`.dsh/skills`, `.agents/skills`) and a `.env`. A planner's dsh starts in an
  empty private directory of its own, with `DSH_HOME` and `DSH_AGENTS_HOME`
  moved to empty homes of that start's own, so the user's patches, plugins,
  instructions and skills do not load either, and a patch it is handed turns
  its instruction, skill and tool rows off
  ([ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md) R3).
  On the recorded restricted start with an `AGENTS.md`, a `CLAUDE.md` and a
  skill planted where it starts, and an `AGENTS.md` and a skill in the user's
  homes, none of them loaded (`planted.jsonl`). dsh takes its MCP servers from
  its own config alone, never a project's.
- **Instructions as text.** The profile's reader hands the planner the
  instruction files dsh would read at each level from the repository root
  down to where it starts, as text in its first prompt.

### Grok Build planners

- **Started outside the repository.** Grok Build 1.0.98 reads `AGENTS.md`,
  `AGENT.md`, `CLAUDE.md`, `CLAUDE.local.md` and `.grok/rules/*.md` at each
  level from the repository root down to where it starts, once the folder is
  trusted, and takes MCP servers from a project's `.grok/config.toml`. Under
  its Claude Code and Cursor compatibility it also loads `~/.claude` and
  `~/.cursor` hooks, MCP servers, rules, agents and skills, whatever home it
  has: the probe saw a `~/.claude` hook run and a `~/.claude.json` server
  start in a home of its own. A planner's Grok starts in an empty private
  directory of its own, with `GROK_HOME` moving its whole home to one of that
  start's own, `GROK_FOLDER_TRUST=1` so it trusts nothing, every
  `GROK_{CLAUDE,CURSOR}_{HOOKS,MCPS,AGENTS,RULES,SKILLS}_ENABLED=0`, and an
  agent profile (`GROK_AGENT`) with `agentsMd: false`
  ([ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md) R3).
  On the recorded restricted start in a workspace planting `AGENTS.md`,
  `CLAUDE.md`, `.grok/rules/`, a `.claude` hook and a `.grok/config.toml`
  server, with a hook, `CLAUDE.md` and an MCP server planted in the home's
  `~/.claude` too, none of them loaded or ran (`planted.jsonl`).
- **Instructions as text.** The profile's reader hands the planner the rule
  files and `.grok/rules/` Grok would read at each level, as text in
  `session/new`'s `_meta.rules`.
- **Writable tasks are not covered.** A task's Grok starts in the worktree;
  on Ordewell's key in a home of its own, where no folder is trusted, so the
  repository's rules do not load, while the Claude Code and Cursor loaders
  stay on as the user set them.
### Kimi Code planners

- **Started outside the repository.** Kimi Code 2.8.1 loads, in each
  directory from the git root down to where it starts, `.kimi-code/AGENTS.md`
  and the first of `AGENTS.md` and `agents.md` that holds anything, and the
  project's skills, agent profiles, `.kimi-code/local.toml` rules and hooks,
  and MCP config. A planner's Kimi starts in an empty private directory of
  its own, with `KIMI_CODE_HOME` moving its whole home to one whose config
  registers Ordewell's tools alone, so the user's config, hooks, skills and
  MCP servers there do not load
  ([ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md) R3).
  On the recorded restricted start in a workspace planting each of those,
  none loaded (`planted-config.jsonl`). The user-level `~/.agents/AGENTS.md`
  and `~/.agents/skills`, which Kimi reads beside its home, still load.
- **Instructions as text.** The profile's reader hands the planner the
  `.kimi-code/AGENTS.md` and `AGENTS.md` or `agents.md` Kimi would read at
  each level from the repository root down to where it starts, as text in its
  first prompt.

### Cline planners and read-only tasks

- **Started outside the repository.** Under ACP, Cline 3.0.74 runs the hooks
  in `.cline/hooks/` and `.clinerules/hooks/` of the directory it starts in,
  and pointing `CLINE_DIR` at an empty home does not stop them. A planner's
  Cline, and a read-only task's, starts in an empty private directory of its
  own instead, which
  is also its session's `cwd` and its temp directory
  ([ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md) R3).
  Checked live with hooks planted in both folders that write a marker for
  each event: a writable task's start ran them all, with `CLINE_DIR` set or
  not, and the read-only start ran none (`repo-hooks.jsonl`,
  `repo-hooks-cline-dir.jsonl`, `read-only-hooks.jsonl`). A planner's start,
  with the same hooks planted, ran none either (`planner.jsonl`).
- **No instructions from the repository.** Started there, Cline loads none of
  the repository's `.clinerules/` rules, and Ordewell has no reader for them,
  so a planner's or a read-only task's Cline has Ordewell's instructions alone.

### Pi planners

- **Its repository files off.** Pi 1.5.2 loads `.pi/settings.json`,
  `.pi/extensions/` and `.pi/mcp.json` from the directory it starts in once
  the user trusts that folder, saved or with `--approve`, and RPC mode skips
  them while no decision is saved. A planner's Pi, and a read-only task's,
  starts with `--no-approve`, which ignores them even where trust is saved,
  and `--no-extensions`, which keeps every extension but Ordewell's own from
  loading. Checked live with an extension and an MCP server command planted
  there, each writing a marker: both ran on a trusted start and on
  `--approve`, and neither on `--no-approve`, saved trust included, as the
  checks posted on #78 record. One setting is read even so: `sessionDir` in
  `.pi/settings.json`, which Pi resolves before trust and which would let the
  repository say where every session transcript is written. Every Pi start,
  a change task's too, names `--session-dir` itself: Pi's own default for the
  directory it starts in, under its agent directory, which every process of a
  session finds again.
- **Instructions as text.** A planner's Pi and a read-only task's start with
  `--no-context-files`, and Ordewell reads the context file Pi would at each
  level from the repository root down (`AGENTS.override.md`, `AGENTS.md`,
  `CLAUDE.md`), as text in the planner's prompt or the task's appended
  instructions. Left to itself, Pi reads one at every level up to the
  filesystem root, follows a link out of the repository and adds its agent
  directory's own, all into the system prompt and past the read check;
  Ordewell's reader stops at the repository root and skips a file whose real
  path leaves it. No `.pi/mcp.json` server is offered for approval.
- **The user's own Pi servers.** Pi's MCP support starts every server in its
  agent directory's `mcp.json` on every start, `--no-approve` and
  `--no-extensions` included. On a planner's or read-only task's start
  `--tools` names Ordewell's tools alone, so theirs are started but never
  offered. One whose name Pi files under the same namespace as Ordewell's
  server would take its place, so Pi would never reach Ordewell: the start
  fails at once, naming the file, instead of waiting out the attach.
- **Its search programs.** Pi 1.5.2 and 1.6.0 run their own ripgrep and fd
  from the agent directory's `bin/` when they have them, and otherwise start
  `rg` and `fd` by bare name, from the folder searched. On Windows, Node looks
  for a bare name in that folder before PATH, so a repository's `rg.exe` would
  run inside a planner's or a read-only task's Pi. Node skips the folder when
  `NoDefaultCurrentDirectoryInExePath` is set in the environment of the
  process that starts the program, and not when it is set only in the
  environment handed on, as the Windows tests in
  `windowsBareNameSearch.test.ts` record. Every Pi start on Windows, a change
  task's too, sets it in Pi's own environment.

### What the repository's config can do, and how the planner launch stops it

| runner | item | can | planner launch |
| --- | --- | --- | --- |
| Claude Code | hooks (settings, skill and agent frontmatter, plugins) | run commands | user-only settings, `disableAllHooks` |
| Claude Code | `env` | redirect traffic (`HTTPS_PROXY`, `ANTHROPIC_BASE_URL`), change the runtime | user-only settings |
| Claude Code | `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `otelHeadersHelper` | run commands | user-only settings |
| Claude Code | `.mcp.json`, `enableAllProjectMcpServers`, `enabledMcpjsonServers` | start a command, reach a URL | not read; approval |
| Claude Code | allow rules, `additionalDirectories`, `allowed-tools` | skip `can_use_tool` | user-only settings; ask rules |
| Claude Code | `enabledPlugins`, `extraKnownMarketplaces` | install and run plugin code | user-only settings |
| Claude Code | `statusLine`, `fileSuggestion` | run commands (interactive only) | user-only settings |
| Claude Code | `CLAUDE.md`, imports | text | injected by Ordewell |
| OpenCode | `plugin`, `.opencode/plugin(s)` | run code in the server at start | project config off |
| OpenCode | `mcp` | start a command, reach a URL | project config off; approval |
| OpenCode | `.opencode/tool(s)` | define tools that run code | project config off |
| OpenCode | `provider` options, `formatter`, `lsp` | redirect traffic, run commands | project config off; `lsp: false` |
| OpenCode | commands, agents, modes | prompts and permissions | project config off |
| OpenCode | `instructions`, `AGENTS.md` | text | `AGENTS.md` injected; other instruction files not read |
| Codex | `mcp_servers` | start a command, reach a URL | untrusted; approval |
| Codex | hooks, `notify` | run commands | untrusted |
| Codex | `model_provider`, `model_providers`, base URLs, `otel` | redirect traffic | untrusted |
| Codex | `shell_environment_policy`, profiles, exec policies | shape the shell | untrusted; the shell stays sandboxed |
| Codex | `AGENTS.md` | text | injected by Ordewell |
| Copilot CLI | `.github/hooks/` | run commands | started in a private directory |
| Copilot CLI | MCP config | start a command, reach a URL | started in a private directory |
| Copilot CLI | instruction files, imports | text | started in a private directory; injected by Ordewell |
| Qwen Code | `.qwen/settings.json` hooks | run commands | started in a private directory |
| Qwen Code | `.qwen/settings.json` MCP servers | start a command, reach a URL | started in a private directory |
| Qwen Code | context files (`QWEN.md`) | text | started in a private directory; not read |
| Gemini CLI | `.gemini/settings.json` hooks | run commands | started in a private directory |
| Gemini CLI | `.gemini/settings.json` MCP servers | start a command, reach a URL | started in a private directory; every server but Ordewell's denied by policy |
| Gemini CLI | context files (`GEMINI.md`) | text | started in a private directory; not read |
| Cursor | `.cursor/hooks.json` | run commands | started in a private directory |
| Cursor | `.cursor/mcp.json` | start a command, reach a URL | started in a private directory |
| Cursor | `.cursor/cli.json` permissions | allow its own tools | started in a private directory |
| Cursor | `.cursor/rules/`, `AGENTS.md` | text | started in a private directory; not read |
| goose | `.goosehints`, `AGENTS.md` | text | started in a private directory; injected by Ordewell |
| goose | project skills, recipes | prompts and instructions | started in a private directory |
| Antigravity CLI | `.agents/hooks.json` | run commands | started in a private directory |
| Antigravity CLI | `.agents/mcp_config.json` | start a command, reach a URL | started in a private directory |
| Antigravity CLI | `.agents/rules` | text | started in a private directory; not read |
| Antigravity CLI | `AGENTS.md`, `GEMINI.md` | text | started in a private directory; injected by Ordewell |
| DeepSeek Harness | `AGENTS.md`, `CLAUDE.md`, `.local.md` overlays | text | started in a private directory; injected by Ordewell |
| DeepSeek Harness | project skills, `.env` | prompts and instructions, variables | started in a private directory; skill rows off |
| Grok Build | `AGENTS.md`, `CLAUDE.md`, `.grok/rules/` | text | started in a private directory, trusting no folder; injected by Ordewell |
| Grok Build | `.grok/config.toml` MCP servers, `.claude` hooks | start a command, run commands | started in a private directory; Claude Code and Cursor loaders off |
| Kimi Code | `.kimi-code/AGENTS.md`, `AGENTS.md` | text | started in a private directory; injected by Ordewell |
| Kimi Code | project skills, agent profiles, `local.toml`, MCP config | prompts, hooks, allow rules, servers | started in a private directory; only Ordewell's tools registered |
| Cline | `.cline/hooks/`, `.clinerules/hooks/` | run commands | started in a private directory |
| Cline | `.clinerules/` rules | text | started in a private directory; not read |
| Pi | `.pi/extensions/`, `.pi/settings.json` | run code at start | `--no-approve`, `--no-extensions` |
| Pi | `.pi/settings.json` `sessionDir` | write the transcript anywhere | `--session-dir` on every start |
| Pi | `.pi/mcp.json` | start a command, reach a URL | `--no-approve` |
| Pi | context files (`AGENTS.md`, `CLAUDE.md`) | text | `--no-context-files`; injected by Ordewell |
| Pi | an `rg.exe` or `fd.exe` in a searched folder (Windows) | run code on a search | `NoDefaultCurrentDirectoryInExePath` in Pi's environment |

The workspace's own environment (ADR-0016) is unchanged: it holds only what
direnv was allowed to export and an untracked `.ordewell/env`.

### Task configuration

A change or ops task keeps its runner's native configuration, because it runs
the repository's code by design (ADR-0020) and its runner stays fully native
(ADR-0018, R1). The repository's `.claude/settings.json` and
`.claude/settings.local.json` load with their hooks, helper commands (`env`,
`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `otelHeadersHelper`),
allow rules and plugins; its `.mcp.json` servers, `.claude/hooks/`,
`.claude/plugins/`, `.claude-plugin/` and the plugin and marketplace manifests
under `.claude/` arrive as Claude Code reads them; OpenCode's project config
and Codex's `.codex/config.toml` load as their runners read them. They act at
launch, before a tool call exists for the approval policy to see. A read-only
task instead withholds project configuration and native writes as ADR-0046
specifies.

- **Account connectors are not part of it.** The claude.ai connectors (mail,
  documents, a to-do list) come with the user's account, not with the
  repository, and no setting source governs them. A Claude Code task, root or
  delegated, and a subplanner's process start with
  `ENABLE_CLAUDEAI_MCP_SERVERS=false` under every `taskRunnerConfig`, unless
  the user turns on *Let tasks use my claude.ai connectors*
  (`tasksUseClaudeAiConnectors`, off by default,
  [ADR-0030](../supervision/0030-global-run-settings.md)); a `minimal` one
  starts without them even then. The setting is read as each process starts.
  The user's own planner keeps them: they may ask it to use one. The user's
  skills, settings, plugins and MCP servers load as before.
- **That is deliberate.** A task is where the repository's own tools run: its
  formatter, its lint rules, its test harness, the skills and commands its
  authors set up, and the servers that reach the systems they work with. A
  launch that stripped them would run another runner from the one the user
  types into (ADR-0018, R1), on the repository the plan named. The consent to
  that launch is the plan's approval and the task's start.
- **A gate on tool calls is not a gate on hooks or server startup.**
  ADR-0018 A1 sends a runner's tool request to a person; a hook, an `env`
  block, a helper command, plugin code and a server's startup happen before
  the first tool call and outside that channel, so A1 neither sees nor decides
  them. In Full with autorun no person approves anything: a task the planner
  writes starts on the approved plan and loads its runner's configuration as
  the user. ADR-0035 accepts the same asymmetry — in Full with autorun its
  consent rule reroutes an effect into a task rather than preventing it — and
  what holds is the approved plan, the record an attempt leaves (a log, a
  verdict, a landing) and the two launch boundaries below, the first of which
  tells the user, in Full, of a start it lets through. Ordewell claims no
  launch-time consent it does not have.
- **Where the boundary sits.** In Guarded, configuration introduced during a
  run holds a later launch that reads it until the user consents to it, or at
  Act is settled without them (*At Act* below), but for the exceptions the items
  below name: a run with no recorded base, a diff git cannot take, a daemon
  restarted below Act, which takes the checkout's baseline anew, a directory of a worktree between the repository's top and
  the one its runner starts in, which is not compared, and a script or
  read-only task, which is not checked.
  Before a change or ops task's runner is spawned, the directories it reads
  are compared with where the run started, untracked and ignored files
  included, for the paths that can run code or redirect the runner:
  `.mcp.json`, `.claude/settings.json`,
  `.claude/settings.local.json`, `.claude/hooks/`, `.claude/plugins/`,
  `.claude-plugin/`, a `plugin.json` or `marketplace.json` under `.claude/`,
  OpenCode's `opencode.json` and its plugin, tool and agent directories, `.codex/`,
  and Pi's `.pi/settings.json`, `.pi/mcp.json` and `.pi/extensions/`
  (the list is the runners', and holds a start for any of them whichever
  runner it launches). A difference holds the start with a reason naming each
  path, so a landing that added one stops the run's later starts. In Full a
  start in its runner's Full mode goes ahead instead, and says so (*In Full*
  below).
  - *A worktree* is compared with the base commit the run recorded, at the
    repository's top and, when the workspace is below it, in the directory the
    runner starts in. The `.claude` and `.opencode` directories a worktree
    links from the main checkout, and a group's loose entries shared live
    with the real workspace, are compared as the checkout is: git sees a
    link, not what a task wrote through it.
  - *The checkout* an ops task or a shared run works in has no base commit,
    and its personal files (an ignored `.claude/settings.local.json`) predate
    the run, so it is compared with its own contents when the run first
    launched a task of any kind, before a landing can reach it, at the
    workspace root and each level above it up to the repository's top, which
    the runner reads too. A run that never isolates is held the same way. Below
    Act the baseline is kept in memory for the run, and a restarted daemon takes
    it anew at its next launch; at Act it is kept on disk (below). A Merge all that changes the checkout is such a
    difference for the next ops start, a hold the user lifts by removing the
    configuration or starting a new run.
  - Below Act the baseline does not move, so a hold stands for the run: the user
    consents by reviewing the configuration and starting a run whose base holds
    it, and one they do not keep is removed. Committing it does not lift the
    hold. A run with no recorded base, and a diff git cannot take, lets the
    start through: an old saved run may have neither. A conflict repair is
    checked before its attempt reopens, and a held start keeps its worktree. A
    script task has no runner and a read-only task withholds project
    configuration (ADR-0046), so neither is checked.
  - *In Full* a launch is not held when both are true as it launches: the
    level is Full, the user's and, in a child plan, its own mandate's too,
    which keeps the autonomy the child opened with, so a level the user
    lowered since holds its launches; and the mode its runner starts in is
    one that runner's manifest tags for Full (`autonomous`: Claude Code's
    `bypassPermissions`, Codex's `fullAccess`, OpenCode's `build`, Pi's
    `agent`, the built-in runner's `full`, and the other runners' Allow
    all). Claude Code's launches with
    `--permission-mode bypassPermissions` and Codex's with
    `danger-full-access` and approvals never: neither runner asks before a
    command there, so a hold stopped the run without keeping a question in
    place. Every other launch is checked as in Guarded, and so is one where
    either fact cannot be read: a runner with no manifest, a task with no
    mode. A delegated task's own start is a child plan, whose tasks have no
    mode at that launch, so it is checked in either level; the repair of one
    runs in the level's mode (ADR-0055 D14) and follows the rule. The check
    still runs, so the run's baselines are taken as in Guarded, and a launch
    it would have held goes ahead with a warn notice, the channel a hold's
    notice takes, naming the task about to start and each path that differs,
    and saying that later tasks in Full load it without a hold too when they
    run in such a mode. Each path is said once per run.
  - *At Act* nobody is there to release a hold, so a root run holds no launch
    for configuration: where it would have (a launch *In Full* goes ahead as
    above), it settles it instead. What a brief of a task of the run names
    (`briefNamesPaths` over titles, descriptions and prompts; a mention is
    enough) becomes the run's baseline as it is now, with a notice, and the
    launch goes on. Anything else is put back as the run found it and the launch
    *fails*, saying what was done, for the supervisor to replan: a worktree's
    file from the base commit, except one the integration branch itself holds,
    which is left and said; the user's folder or checkout from the baseline's
    copy, and there only a file a settled call of a task of this run wrote and
    that still holds what the call left (`noteWritten`), a link to
    configuration included. The replaced bytes are kept beside the copy. A file
    that cannot be shown to be a task's, that changed since, or whose bytes
    were not kept (over 256 KB, unreadable) is left and said, and stays refused:
    the next run at Act does not take it into its baseline. A write in a shape
    `callWrites` does not read (`python -c`, `node -e`, `curl -o`, a script a
    shell reads from a heredoc) is no task's, so it is left and reported. The
    copy and the record of writes are one file, `config-baseline.json`, in the
    session's directory, written only for a run at Act and dropped as the run
    ends or the user stops it, refusals excepted, so a restart keeps both. A
    child plan still holds, since its subplanner releases it (ADR-0055 D20).
  - *At Act outside Full, a landed change nobody asked for is not merged.* While
    the integration branch holds a configuration path that landed and no brief
    of the run names, no automatic merge runs and the supervisor's `merge_all`
    is refused; the user's Merge all is theirs
    ([ADR-0029](../supervision/0029-the-supervisor.md)).
  - *What the user is told*, in either level. A landing that adds, changes or
    removes one of these paths says so as it lands, naming the task and each
    path, read from the file list its count of the change already takes from
    git. A write a landing does not carry (an ops task's in the checkout, a
    task's through the `.claude` or `.opencode` a worktree links from it, a
    script's or the user's own) is found by comparing the checkout with the
    run's first look at it as each attempt the check applies to ends, once
    its runner has started, and said once per path in the run, by the first
    such end after it unless a launch in Full has said it already. The
    checkout is shared, so the task that end names is when the write was
    found, not who wrote it, and the notice says so; a launch in Full that
    reads it says it again, as above. Not said: a removal at a
    launch, since neither comparison lists a path that is gone (git's is of
    what was added or changed, the live one of what a directory holds), so
    a removal is told at its landing alone; an ignored file a task writes in
    its own worktree, which does not land, so its landing does not say it,
    while the next start in that worktree is checked for it as above; and a
    script task's write into the checkout as the script ends, which the first
    checked end after it says instead, and a launch in Full that reads it as
    above.
- **A name cannot be taken over.** A Claude change or ops task launch reads
  the working directory's `.mcp.json` and refuses to start when it declares a
  server named `ordewell`. Claude takes MCP servers from that file and the
  user's own config and ignores an `mcpServers` key in a settings file, so
  those are not read. Claude's precedence between the files it reads and
  the `--mcp-config` Ordewell passes is undocumented, so the collision has no
  known answer: the repository's entry could replace the server the attempt's
  token travels through, and the task would lose its completion route, or run
  against a server the repository chose. The repository renames or removes the
  entry; the launch does not guess. A planner's own readers refuse such a
  server too, so it is never put to approval or started there (ADR-0022, S3).
  The file is read before the spawn, so a change made after it is outside
  this.

## Key properties

- **Nothing runs before a person or a standing rule says so.** A planner on a
  repository nobody has looked at runs the user's own configuration and
  Ordewell's, nothing else.
- **What runs is what was shown.** An approved server is passed as parsed,
  and a changed definition is a new question.
- **Instructions stay, as text.** The planner still reads the project's
  conventions; it no longer runs anything they come with.
- **One residual per runner's own reading.** Ordewell reads the files the
  runners would have read; a runner version that adds another source of
  project config is outside this until the live check covers it, which is
  why the History records the versions checked.

## Considered options

- **Keep project settings and add deny rules.** Rejected: hooks, `env`,
  helpers and `.mcp.json` are not permissions, and no rule reaches them.
- **Point Claude Code at an empty `CLAUDE_CONFIG_DIR`.** Rejected: it drops
  the user's login, settings and servers with the repository's.
- **Start project servers in Full without asking.** Rejected: a server is a
  command the repository chose, which is the thing this ADR stops; Full's
  allowance is for web reads alone (ADR-0027).
- **Approve a server by name.** Rejected: the name is the repository's to
  choose, so it would approve whatever the next repository puts under it.
- **Let the runner re-read an approved server from the file.** Rejected: the
  file can change between the approval and the start.
- **Untrusted for Codex by `CODEX_HOME`.** Rejected: a fresh home loses the
  user's login and config with the repository's.
- **`--bare` for a task launch.** Rejected: it skips the hooks, skills, custom
  commands, subagents, plugins, MCP servers and `CLAUDE.md` a repository ships,
  which is the toolchain the task was started to use; it makes a scripted call
  start faster, not a task.
- **`--safe-mode` for a task launch.** Rejected: the same strip, for
  troubleshooting a broken setup. A task that cannot load the repository's
  configuration fails the work the plan asked for, and the failure reads as
  the task's own.
- **`--strict-mcp-config` for a task launch.** Rejected: it narrows MCP
  servers alone, while hooks, `env`, helper commands, plugins and allow rules
  still load and still act first, so it is not this ADR's boundary; it would
  also drop the repository's own servers, which the task is meant to have.
- **Hold a task's first launch in a repository for a person to approve its
  configuration.** Rejected: a card cannot show what a hook does, the plan's
  approval is already the consent to the task, and in Full with autorun there
  is no person to ask.
- **Hold in Full too.** That was the rule. Dropped for a launch in its
  runner's Full mode (History, 2026-11-25): there the runner does not ask
  before a command, so the hold stopped the run without keeping a question in
  place, and the notices now tell the user, at either level, what the hold
  told them.
- **Exempt by the level alone.** Rejected: a task keeps the mode it was
  planned in (ADR-0001), so one planned in Guarded in a mode that asks, or
  moved to one, still asks before a command after the level is raised, and a
  hook it loads would act before that question.
- **Hold at Act too.** The design until 2026-12-02: an Act run waited on a
  person to release a launch, and what an earlier task planted stayed in place
  meanwhile.
- **Rejected: put back whatever differs, at Act.** In the user's own folder the
  change may be their own edit, made while the run went on.
- **Drop the hold in Guarded too.** Rejected: there a settings write inside a
  worktree is not asked on Codex, OpenCode or Pi, and the next launch would
  run its hook or start its server as it starts, before an approval is asked
  for; the hold is what keeps "it asks before running a command" true.
- **Refuse a repository server named `ordewell` for planners only.** That was
  the rule. Rejected for tasks: a Claude task launch has the same collision,
  and the task could lose the very server its completion call needs.

## History

- 2026-10-11 — proposed after the live finding above; Claude Code 2.1.296,
  codex-cli 0.162.0, OpenCode 2.0.26 (and 1.18.35 by source).
- 2026-10-11 — implemented and checked live through Ordewell's own planner
  and task launches, on Claude Code 2.1.296, codex-cli 0.162.0 and OpenCode
  2.0.26, in one throwaway repository holding a project hook and an
  `apiKeyHelper` that each write a marker, an `HTTPS_PROXY` in the settings
  `env` pointing at a recording proxy, a stdio server in `.mcp.json`,
  `.codex/config.toml` and `opencode.json` that writes a marker, and an
  OpenCode plugin that writes one; Codex ran with the repository trusted.
  For every planner with the servers refused: no marker, the proxy unused,
  and the planner quoted a secret word from the repository's `CLAUDE.md`
  (Claude) or `AGENTS.md` (Codex, OpenCode), which it now has only as text.
  With the server approved, each planner started exactly it. For every task:
  the server started again; Claude's task ran both hooks and the
  `apiKeyHelper` and went through the proxy (it then failed on the helper's
  empty key, as that fixture meant it to); OpenCode's task loaded the plugin;
  the Codex and OpenCode tasks answered. Codex's trust entry in its config
  was unchanged after the planner's untrusted thread.
- 2026-10-11 — OpenCode 2.x finding and fix. On 2.0.26 an approved project
  server started, but the planner's call to its tool failed ("Unable to
  execute"): the server is passed in the 1.x config shape, which drops
  `codemode`, so 2.x listed its tools only inside code mode's `execute`, and
  the planner's request was not read as that server's tool. Now a 2.x
  planner's approved servers are replaced at runtime with `codemode: false`,
  as Ordewell's own server already was, from the transport fields of the
  definition shown (a local server's command and environment, a remote one's
  URL and headers); held servers are never sent. Replaced before anything
  lists the servers, a local one starts once; replaced later, OpenCode stops
  it and starts the new one. Its tools are then asked about as `mcp_tool`, as
  on 1.x, Claude Code and Codex. `execute` stays refused for planners: it runs
  model-written code over every MCP tool, past per-tool approval, and its
  refusal says to call the tool directly. On a 2.x without the runtime route,
  the planner is told the server is not usable on its OpenCode version, and
  the timeline shows it refused as `unsupported`. Checked live on 2.0.26:
  Guarded, approved — the server started once and the planner's call went
  through the approval and returned; Full with no allowlist entry — not
  started, no marker.
- 2026-10-11 — OpenCode 2.x `execute` finding and fix. A re-check on 2.0.26
  found `execute` running unasked: 2.x raises no permission for it, so the
  refusal described above never fired, and a planner's model-written code,
  which can call every tool and make HTTP requests, ran past the envelope.
  Every 2.x planner session is now created with an `execute: deny` rule,
  which also hides the tool from the model; the refusal note is gone. An
  OpenCode 2.x without the runtime route can offer Ordewell's own tools only
  through `execute`, so it is refused as a planner: the start fails with an
  error naming the version and asking for an update or another planner
  runner, and no session is created. Its approved project servers would stay
  unusable, never reachable through `execute`. A session's rules are fixed
  when it is created, so a planner session without the deny rule is not
  resumed; a fresh one is started instead, as for a stale session. Task
  sessions are unchanged. Checked live on 2.0.26 through Ordewell's planner:
  the model listed its tools without `execute`, a direct call to an approved
  project server's tool was asked about and returned, and `submit_plan`
  committed the plan.
- 2026-10-13 — a runner's own memory is off for planners and tasks, and a
  Claude planner's reads of its session's saved tool results, asked since
  this ADR's read rules, are allowed again
  ([ADR-0032](0032-runner-state-outside-the-workspace.md)).
- 2026-10-13 — an OpenCode project server whose name could give a tool one of Ordewell's names is not offered.
- 2026-10-13 — a Claude Code or Codex project server named `ordewell` is not offered either.

- 2026-10-21 — read-only tasks use the same repository-config restrictions as planners (ADR-0046).
- 2026-10-29 — a change or ops task's launch keeps its runner's configuration
  and states the boundary: a start whose tree differs from the run's base in a
  configuration path is held for consent, and a Claude task launch refuses a
  repository server named `ordewell`.
- 2026-10-29 — the launch check reads the runner's own directory (a workspace
  below its repository's top, a group's shared entries, the checkout an ops or
  shared task runs in), covers OpenCode's and Codex's configuration, skips
  read-only tasks, and no longer reads settings files for an `ordewell` server.
- 2026-11-04 — a Copilot CLI planner or read-only task starts in a private directory, out of reach of the repository's hooks (ADR-0060).
- 2026-11-04 — a Copilot CLI planner or read-only task is handed the repository's instruction files as text (ADR-0060).
- 2026-11-04 — a Cline read-only task starts in a private directory, out of reach of the repository's hooks (ADR-0060).
- 2026-11-04 — a Qwen Code planner or read-only task starts in a private directory, out of reach of the repository's `.qwen/settings.json` (ADR-0060).
- 2026-11-04 — a Gemini CLI planner or read-only task starts in a private directory, out of reach of the repository's `.gemini/settings.json` (ADR-0060).
- 2026-11-04 — a Cursor planner or read-only task starts in a private directory with a config home of its own, out of reach of the repository's `.cursor/` (ADR-0060).
- 2026-11-05 — a Cline planner starts in a private directory too, out of reach of the repository's hooks (ADR-0060).
- 2026-11-18 — a Pi planner or read-only task starts with `--no-approve` and no extension but Ordewell's, out of reach of the repository's `.pi/`; a planner's context files are injected by Ordewell; a change task's start is held for `.pi/` config added during the run (#78).
- 2026-11-20 — every Pi start names its session directory, which a repository's `.pi/settings.json` could otherwise move; a read-only task's Pi starts with `--no-context-files` too, its context files handed over as text; a server in the user's Pi `mcp.json` that would displace Ordewell's fails the start (#78).
- 2026-11-21 — on Windows every Pi start sets `NoDefaultCurrentDirectoryInExePath`, so a repository's `rg.exe` or `fd.exe` is never the search program Pi starts by bare name.
- 2026-11-25 — in Full a start whose task runs in its runner's Full mode is no longer held for configuration that differs from where its run started, and says so instead; a landing that changes such configuration says so in either level, and configuration changed in the checkout is said as a later task ends, whoever wrote it. The owner's reason: in Guarded a settings write inside a worktree is not asked on Codex, OpenCode or Pi, and the next launch runs its hook or starts its MCP server as it starts, before an approval is asked for, so the hold keeps "it asks before running a command" true; in Full Claude Code launches with `bypassPermissions` and Codex with `danger-full-access` and approvals never, so there the hold stopped the run without keeping a question in place, and it was what told the user a task had changed agent settings.
- 2026-12-02 — at Act a launch is not held: configuration a brief names is accepted, the rest put back where a task is shown to have written it and the launch fails; landed unnamed configuration is not merged unasked ([ADR-0078](../supervision/0078-act-is-the-one-delegation-dial.md)).
- 2026-12-03 — a goose planner starts in a private directory with a home of its own, out of reach of the repository's hints and skills, which are handed it as text where they are hints (ADR-0060).
- 2026-12-03 — an Antigravity CLI planner starts in a private directory holding only its own hooks, out of reach of the repository's rules, hooks and MCP servers; its `AGENTS.md` and `GEMINI.md` are handed it as text (ADR-0060).
- 2026-12-03 — a DeepSeek Harness planner starts in a private directory with homes of its own and its skill and instruction rows off, out of reach of the repository's instruction files and skills, which are handed it as text where they are instructions (ADR-0060).
- 2026-12-03 — a Grok Build planner starts in a private directory with a home of its own, trusting no folder and with its Claude Code and Cursor loaders off, out of reach of the repository's and the home's rules, hooks and servers; its rule files are handed it as text (ADR-0060).
- 2026-12-03 — a Kimi Code planner starts in a private directory with a home of its own, out of reach of the repository's instructions, skills, agent profiles and MCP config, its instruction files handed it as text (ADR-0060).
- 2026-12-23 — a Claude Code task and a subplanner start without the account's claude.ai connectors unless the user turns them on: a connector is not the repository's toolchain, what it carries rides in every call of the attempt, and a tool that acts on the user's accounts is within reach of a prompt injection where nobody is watching.
- 2026-12-28 — a run that takes in the user's new commits (ADR-0013) leaves out any that touch a configuration path, so none reaches a worktree that way; the check against the run's base is as it was.
