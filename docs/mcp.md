# Ordewell over MCP

`ordewell mcp` is a local MCP server over stdio, so an MCP client can use
Ordewell. Add it under the key `ordewell-plans`.

## What it does and does not do

It **plans and reads**:

- starts planning a goal in a project folder and follows it until the plan is
  ready (planning takes minutes);
- lists sessions, and reads a plan, a run's status and what finished tasks
  handed over;
- tells you how to run a plan.

It **never runs, approves or merges** anything. Run a plan yourself with
`ordewell run --session-id <id>`, or in the TUI, desktop app or VS Code.
Approvals and merges stay there too.

The tools, and what each is for:

| Tool | Use it to | Not for |
| --- | --- | --- |
| `start_plan` | start planning a goal; returns a session id at once | reading a plan, or running one |
| `plan_status` | wait up to 45 seconds on a planning you started: progress, the finished plan or the planner's question | a plan already made (`plan_result`) |
| `list_sessions` | find a session id, newest first | a session's content |
| `plan_result` | read one session's plan: tasks, runners, models, modes, dependencies | run state (`run_status`) or output (`task_result`) |
| `run_status` | read each task's status and the run's branch | the plan, or what tasks produced |
| `task_result` | read what finished tasks handed over: summaries and findings | status alone (`run_status`) |
| `how_to_run` | get the command the person runs for a session; returns text only | running anything |

### When the planner asks a question

`plan_status` returns the planner's question when it answers without a plan.
No tool here can answer it or stop a planning: both stay with the person, as
approving and merging do. The person answers in the Ordewell TUI (run
`ordewell` in the project folder, type `/sessions`, pick the session and reply
in the chat), or in the desktop app or VS Code, which open the same session.
They stop a planning that is still running with Stop in those surfaces. After
they answer, call `plan_status` again and it follows the planning from there.

Your client's model chooses when to call these tools, and planning uses your
planner's quota. Every tool takes the project folder as an absolute path.

## Install first

Install Ordewell before adding it to a client. A cold `npx` download can take
longer than a client waits for a server to start.

```bash
# macOS and Linux
curl -fsSL https://ordewell.ai/install.sh | sh

# or with npm (Node.js 20.3 or newer; use this on Windows)
npm install -g ordewell
```

Already installed? Run `ordewell update`: `ordewell mcp` needs a release newer
than 0.15.4. Then run `ordewell` in a project once, to check that a planner
coding agent is found and signed in.

If a desktop app cannot find `ordewell`, give the full path as the command
(`which ordewell`, or `where ordewell` on Windows). If a client on Windows
cannot start it, use the command `cmd` with the arguments
`/c`, `ordewell`, `mcp`.

## Claude Code

```bash
claude mcp add --scope user ordewell-plans -- ordewell mcp
```

[Claude Code's MCP guide](https://code.claude.com/docs/en/mcp)

## Claude Desktop

Open **Settings > Developer > Edit Config**, add the server to
`claude_desktop_config.json`, then quit and reopen Claude Desktop.

```json
{
  "mcpServers": {
    "ordewell-plans": { "command": "ordewell", "args": ["mcp"] }
  }
}
```

[Connect local servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers)

## Codex

```bash
codex mcp add ordewell-plans -- ordewell mcp
```

Or in `~/.codex/config.toml`:

```toml
[mcp_servers.ordewell-plans]
command = "ordewell"
args = ["mcp"]
```

[Codex's MCP guide](https://learn.chatgpt.com/docs/extend/mcp)

## Cursor

Paste this install link into your browser, and Cursor asks to add the server:

```
cursor://anysphere.cursor-deeplink/mcp/install?name=ordewell-plans&config=eyJjb21tYW5kIjoib3JkZXdlbGwiLCJhcmdzIjpbIm1jcCJdLCJlbnYiOnsiT1JERVdFTExfUlVOTkVSIjoiJHtlbnY6T1JERVdFTExfUlVOTkVSfSJ9fQ%3D%3D
```

Or add it to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "ordewell-plans": {
      "type": "stdio", "command": "ordewell", "args": ["mcp"],
      "env": { "ORDEWELL_RUNNER": "${env:ORDEWELL_RUNNER}" }
    }
  }
}
```

Keep the `env` line. Cursor hands a server only a few of its own variables,
so this line is what tells `ordewell mcp` that a Cursor agent Ordewell runs is
asking, and stops it planning from inside a run.

[Cursor's install links](https://cursor.com/docs/context/mcp/install-links)

## VS Code with GitHub Copilot

Run **MCP: Add Server** from the Command Palette and choose **Command (stdio)**,
or add this to `~/.copilot/mcp-config.json`:

```json
{
  "mcpServers": {
    "ordewell-plans": { "type": "stdio", "command": "ordewell", "args": ["mcp"] }
  }
}
```

[MCP servers in VS Code](https://code.visualstudio.com/docs/copilot/customization/mcp-servers)

## Zed

Run **zed: open settings file** and add:

```json
{
  "context_servers": {
    "ordewell-plans": { "command": "ordewell", "args": ["mcp"], "env": {} }
  }
}
```

[Zed's MCP guide](https://zed.dev/docs/ai/mcp)

## Cline

In the Cline panel, open **MCP Servers > Configure > Configure MCP Servers**
and add:

```json
{
  "mcpServers": {
    "ordewell-plans": { "command": "ordewell", "args": ["mcp"], "disabled": false, "autoApprove": [] }
  }
}
```

[Configuring MCP servers in Cline](https://docs.cline.bot/mcp/configuring-mcp-servers)

## Windsurf (now Devin Desktop)

Add this to `~/.config/devin/mcp_config.json`
(`%APPDATA%\devin\mcp_config.json` on Windows):

```json
{
  "mcpServers": {
    "ordewell-plans": { "command": "ordewell", "args": ["mcp"] }
  }
}
```

[MCP in Devin Desktop](https://docs.devin.ai/desktop/cascade/mcp)

## Glama listing

Ordewell's MCP server is listed on
[Glama](https://glama.ai/mcp/servers/ordewell/ordewell). There you can browse
its tools, check its quality score and try it in the
[MCP Inspector](https://glama.ai/mcp/inspector).
