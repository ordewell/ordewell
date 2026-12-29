---
status: accepted
implemented: partial
amends: ["0048"]
note: "The stdio command, its seven tools, its two prompts and the recursion guard's three layers (S4) are in, and S6 drops what VS Code sets; the other clients' variables (S6) and the listings land in later changes."
---

# 0083 — `ordewell mcp` is a stdio surface for any MCP client: it plans and reads, and never runs a plan

## Problem

Ordewell reaches coding-agent users through its CLI, TUI, desktop app, VS Code
extension and three plugins (Claude Code, Codex, Antigravity). Each plugin is a
set of skills the user types, which shell out to the `ordewell` CLI. Cursor, VS
Code Copilot, Cline, Zed, Windsurf and Claude Desktop have no plugin, and a
sandboxed Claude Code or Codex session cannot run the CLI without asking for
every command. All of them speak MCP.

Ordewell already serves MCP, but only to its own runners:
[ADR-0022](../runners/0022-ordewell-mcp-server.md)'s loopback server, where
every request carries a per-caller token. An outside client has no token, and
handing it one would break ADR-0022's rules. ADR-0022 also rejected a stdio
helper (`ordewell mcp`) for runners.

Serving an outside client is hard to reverse: the client key and registry name
are public once listed, and the tool set becomes what other clients' users rely
on. It is surprising without context, because a client's model, not the person,
picks which tool to call, and several clients approve every call on their own
(Cursor's auto-run, Claude Code's bypassPermissions, VS Code's and Cline's
auto-approve, Codex's never or full-access approvals). And it can recurse: a
runner Ordewell starts loads the user's MCP servers too.

## Decision

**`ordewell mcp` is a CLI subcommand that speaks MCP over stdio as a surface:
a client of the daemon, like `ordewell plan` and `ordewell status`. Its tools
start planning and read sessions, and none of them runs, approves or lands
anything.**

It reaches the daemon the way every CLI command does (`ensureDaemon`, the
daemon's token file, `ApiClient` over the daemon routes). It is not ADR-0022's
server: it never carries a task or planner token, it is never handed to a runner,
and it is not the stdio-to-HTTP bridge
[ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md) leaves
out of scope.

Running a plan stays a host action: the person types `ordewell run`, or runs it
in the TUI, desktop app or VS Code. `how_to_run` tells the client's model what
to tell the person.

## Key properties

- **The names (S1).** Users add it under the client key `ordewell-plans`, and
  it is listed in the official MCP registry as
  `io.github.ordewell/ordewell-plans`. The key is never `ordewell`, and never
  starts with `ordewell_` or `ordewell__`. `ordewell` is the injected server's
  name (`ORDEWELL_MCP_SERVER_NAME`), which a runner's config writes over
  (`takesOrdewellsName`). Runners name Ordewell's tools by joining that name and
  the tool: `mcp__ordewell__` for Claude Code and Codex, `ordewell_` for
  OpenCode, `ordewell-` for Cursor and Copilot, `ordewell__` for Cline and Grok
  Build. A key
  under those prefixes would put its tools under Ordewell's. `ordewell-plans`
  produces none of those names, because each check is exact (`prefixedToolNames`,
  the ACP profiles' `ordewellTool`), and its tool names are not in
  `ORDEWELL_TOOL_NAMES`.
- **The tools (S2).**

  | Tool | Annotations | What it does |
  |---|---|---|
  | `start_plan(goal, workspace, runners?)` | readOnlyHint false, destructiveHint false | Starts the planner on the goal in the daemon, its first turn asking nobody, and returns the session id once the goal is admitted. |
  | `plan_status(session, wait_seconds)` | readOnlyHint true | Waits at most 45 seconds for the planning to change, sending progress notifications, and returns the plan, or the planner's question or message. |
  | `list_sessions(workspace)` | readOnlyHint true | The workspace's sessions. |
  | `plan_result(session)` | readOnlyHint true | Each task's title, runner, model and mode. |
  | `run_status(session)` | readOnlyHint true | Each task's status and the run's branch. |
  | `task_result(session, task?)` | readOnlyHint true | Each handoff's summary and findings ([ADR-0047](../supervision/0047-structured-task-handoffs.md)), never a transcript. |
  | `how_to_run(session)` | readOnlyHint true | The exact `ordewell run --session-id <id>` for the person's terminal, or the step at the TUI, desktop app or VS Code. |

  `workspace` is an absolute path passed as an argument and echoed in every
  result. `start_plan`'s description says to call it only when the user asks.
  The server also offers two MCP prompts, `plan` and `status`, which clients
  such as Claude Code show as commands the user types.
- **What no tool does (S3).** No tool runs or approves a plan: running a plan
  is what approves it
  ([ADR-0035](../supervision/0035-effects-are-consented-and-recorded.md)).
  None answers a checkpoint or an approval, merges
  ([ADR-0062](../isolation/0062-user-git-actions-are-confirmed-at-a-host-and-a-live-run-holds-only-its-landing-branch.md)),
  or changes autonomy, autorun or the supervisor. Nor does one answer the
  planner's question or stop a planning, though the daemon can: both stay the
  person's at a surface, and `plan_status` names where (the TUI's `/sessions`,
  the desktop app or VS Code). A client that approves calls
  on its own can then at most spend the user's planner quota on a plan.
- **No recursion, in three layers (S4).** Planners and change tasks load the
  user's own MCP servers, so a runner could find `ordewell-plans` and plan from
  inside a run. Each layer covers what the one before it misses:
  1. `runnerEnv` sets `ORDEWELL_RUNNER=<host pid>` on every runner and planner.
     `ordewell mcp` that sees it refuses `start_plan` and points to delegation
     ([ADR-0055](../supervision/0055-a-delegated-task-is-a-child-plan-behind-the-runner-seam.md)).
     Claude Code, OpenCode and most ACP agents pass their environment to the
     stdio servers they start. Cursor passes a short list, so the config
     `docs/mcp.md` gives it forwards the marker with `${env:ORDEWELL_RUNNER}`.
     Copilot passes only PATH and a few platform variables, so layer 3 covers
     it.
  2. Codex gives a stdio server only a short whitelisted environment, so the
     marker does not reach it. The daemon therefore refuses a `start_plan`
     whose caller's ancestor PIDs include a runner process group recorded in a
     live session lease
     ([ADR-0049](../isolation/0049-a-session-has-one-live-host.md)) of the
     workspace or a folder above it, so a task's worktree and a subfolder
     count as the workspace. It
     compares groups, never host PIDs, since a VS Code Copilot server may share
     the Ordewell extension's host. On Windows `spawnInOwnGroup` makes no
     process groups, so no lease records one and this layer holds nothing
     there: layer 1 carries the guard, with layer 3 where the agent has it. Elsewhere `ordewell mcp` refuses
     `start_plan` when `ps` cannot give it the chain.
  3. Where the agent has a switch for one server, spawned runners and planners
     get the `ordewell-plans` key disabled: a deny rule for the whole server
     for Claude Code, `mcp_servers.ordewell-plans.enabled=false` in Codex's
     thread config, the same through `OPENCODE_CONFIG_CONTENT` for OpenCode,
     and `--disable-mcp-server ordewell-plans` for Copilot and Qwen Code. Qwen
     needs it most: it loads the user's servers for a planner too, and asks
     nothing about one set `trust: true`.

     Ordewell sets no such switch for the other ACP agents, so something else
     holds. Their planners do not reach the server: Grok, Kimi, Cline, DeepSeek
     Harness and Goose start with a config home or server list of the start's
     own; Gemini's policy denies every server but Ordewell's; and a call to it
     through Antigravity's `call_mcp_tool` is refused by the server's name.
     Cursor's config folder is moved too, but its `mcp.json` does not move with
     it (read from its 2026.10.22 bundle), so the start refuses every call of the
     user's servers that Cursor asks about. A read-only task has its agent's restricted start as well.
     Their tasks that write rest on layers 1 and 2 to keep `start_plan` from
     them, on Windows on layer 1 alone, which reaches a server only where the
     agent passes the marker on; the read tools can answer there. Cline is the
     exception: its server list is Ordewell's on every start.
- **Silent but for JSON-RPC (S5).** `ordewell mcp` starts no version check
  and sends no ping. Its stderr goes to a client log nobody reads, so
  [ADR-0048](../platform/0048-a-daily-version-check-with-a-notice-first-and-one-install-per-machine.md)'s
  notice could never be shown first. stdout carries JSON-RPC only; logs go to
  stderr. A result may name a newer version the shared state file already
  remembers, which sends nothing.
- **A daemon it starts is clean (S6).** A daemon first started by `ordewell mcp`
  is shared by every later surface, so it must not keep the MCP client's
  session variables. `PARENT_SESSION_VARIABLES`, which `childEnv('daemon')`
  drops before the daemon starts, gains the variables Claude Code, Cursor, VS
  Code Copilot, Cline, Zed, Windsurf and Claude Desktop set for the servers
  they start.

## Planning that outlasts a tool call

Planning takes minutes. Claude Desktop and clients built on the TypeScript SDK
drop a call after about 60 seconds, and Codex's per-call deadline is fixed and
not reset by progress (ADR-0022 T5). So `start_plan` returns before planning
ends, and `plan_status` waits at most 45 seconds, sending progress notifications
on the same pattern as `serveTools`' heartbeat. MCP tasks are not relied on:
the 2026-07-28 specification moved them to an extension.

`start_plan` opens the planner dialogue the other surfaces open, so
`plan_status` reads what they read: the plan once the dialogue records one, or
the planner's last word, a question the person answers at a surface. The daemon
answers the start once the goal is admitted, past every refusal, and the first
turn runs on. Nobody is at a surface to answer that turn's approval prompts, so
they are denied, as `--no-chat` denies them, and autorun does not start what it
submits. No execution tool of the planner's runs in that turn either, whatever
autonomy and autorun say: `run_plan`, `run_task`, `run_script` and the rest
are refused at once, with no card (S3). A later turn, the person's own, asks as before. A signed-out
planner ([ADR-0052](../routing/0052-a-signed-out-coding-agent-is-flagged-and-signs-in-from-the-chat.md))
or no enabled runner is refused with the CLI's own words.

## Testing decisions

- Tool handlers are tested against an `ApiClient` fake, as the CLI commands
  are; one end-to-end test runs `ordewell mcp` over a real stdio pipe and
  asserts that stdout holds only JSON-RPC.
- A table test joins `ordewell-plans` and each tool name the way every client
  does and asserts that no binding's `isToolName` or profile's `ordewellTool`
  accepts the result.
- The recursion layers are tested one at a time: the marker through
  `runnerEnv`, the ancestor check against a lease with a fake runner group, and
  each runner's launch config for the disabled key.

## Out of scope

- A run tool (see Considered options).
- MCP tasks: offered later as `execution.taskSupport: 'optional'`.
- Listings beyond the official registry, and an MCPB bundle.

## Considered options

- **Give outside clients ADR-0022's server.** Rejected: it needs a per-caller
  token for each attempt, and its tools act on a live session as that
  attempt. A token handed to an outside client would outlive the attempt and
  carry no attempt.
- **Name the key `ordewell`.** Rejected: it is the injected server's name, so a
  runner would have the user's entry replaced, or its tools taken for
  Ordewell's (S1).
- **An environment marker alone as the recursion guard.** Rejected: Codex does
  not pass it to stdio servers (S4).
- **One `plan` tool that waits for the plan.** Rejected: clients drop the call
  before planning ends.
- **`start_run` in this version.** Rejected for now. Running approves the plan,
  and with a client that approves calls on its own that would be the model's
  choice, not the person's. A run tool needs an elicitation the person answers,
  naming the plan, the workspace, each task's runner and whether the folder is
  a git repository ([ADR-0071](../planner-envelope/0071-any-folder-is-a-workspace.md)),
  and must be refused where the client cannot elicit (Zed offers only tools and
  prompts). It never falls back to the client's ordinary tool approval. That is
  a decision of its own.

## Consequences

- Clients without a plugin can plan with Ordewell, and the server can be listed
  in registries that feed client galleries.
- The plugins' guarantee that only the user starts a step is weaker here: the
  tool descriptions, the prompts and the read-only scope carry it instead.
- Runner launches carry one more environment variable and a disabled server
  entry, which each runner's launch tests must keep.
- `PARENT_SESSION_VARIABLES` must follow what each MCP client sets.

## History

- 2026-12-04 — accepted.
- 2026-12-04 — `ordewell mcp` serves the read tools over stdio.
- 2026-12-04 — `start_plan`, `plan_status`, the prompts and the daemon's ancestry check (S4 layer 2); planning starts as a dialogue with an unattended first turn.
- 2026-12-04 — review fixes: the unattended turn refuses every execution tool; Copilot gets layer 3 and Cursor's config forwards the marker; layer 2 reads leases above the workspace and refuses an unreadable chain; daemon contract 5 for `plans.start`.
- 2026-12-27 — S4 layer 3: Qwen Code gets the switch too, since it asks nothing about a server set `trust: true` (checked live on 0.26.6); the text now says which agents have no switch and what holds for them.
- 2026-12-28 — S4 layer 3: Cursor's `mcp.json` is read by the home directory and does not move with its config folder, which the text had left open.
