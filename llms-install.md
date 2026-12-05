# Installing Ordewell's MCP server (for AI assistants such as Cline)

The server is `ordewell mcp`, local, over stdio. It plans and reads; it never
runs, approves or merges a plan. It needs no API key and no environment
variables of its own.

1. Check for Ordewell: `ordewell --version`. It must be newer than 0.15.4.
2. If it is missing or older, install or update it. Ask the user first.
   - macOS and Linux: `curl -fsSL https://ordewell.ai/install.sh | sh`
   - Windows, or with Node.js 20.3 or newer: `npm install -g ordewell`
   - Already installed: `ordewell update`

   Do not configure the client to run it through `npx`: a cold download can
   exceed the client's startup timeout.
3. Add this to the MCP settings file, keeping the servers already there. Use
   the key `ordewell-plans`, never `ordewell`.

   ```json
   {
     "mcpServers": {
       "ordewell-plans": { "command": "ordewell", "args": ["mcp"], "disabled": false, "autoApprove": [] }
     }
   }
   ```

   If the command is not found, use the full path from `which ordewell`
   (`where ordewell` on Windows). If Windows cannot start it, use
   `"command": "cmd", "args": ["/c", "ordewell", "mcp"]`.
4. Check it: call `list_sessions` with the absolute path of the user's project
   as `workspace`. "No sessions in this workspace." is a success.
5. Tell the user that planning needs a coding agent (such as Claude Code or
   Codex) installed and signed in, or a provider API key, and that they run a
   plan themselves with `ordewell run --session-id <id>`.

Setup for other clients: [docs/mcp.md](docs/mcp.md).
