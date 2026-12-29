import { containersOffered } from '@ordewell/core';
import { plannerIdList, runnerIdList } from './runnerNames';
import { SCRIPTED } from './commands/demoView';
import { tracesUsage } from './commands/traces';

// The options most commands share, worded once for the global help and every page.
const SESSION = '  --session-id <id>   Session to act on (default: last planned session)';
const WORKSPACE = '  --workspace /path   Workspace directory (default: cwd)';
const PORT = '  --port N            Target a daemon on port N (default: ORDEWELL_PORT, else 3742)';
const HELP = '  -h, --help          Show this help';

const STOP_HELP = `Usage: ordewell stop [--session-id <id>]
       ordewell stop --server

Stop the last session's execution, or the server.

Options:
  --server            Stop the background server daemon
  --session-id <id>   Stop a specific execution
${WORKSPACE}
${PORT}
${HELP}`;

/**
 * Usage for the commands that have text of their own, built when asked for,
 * since some of it lists the registered runners. Every other command's
 * `--help` prints the global help, which holds all there is to say of it.
 */
const COMMAND_HELP: Record<string, () => string> = {
  demo: () => `Usage: ordewell demo

${SCRIPTED} Watch a whole run in about a minute: a goal
becomes six tasks, stand-in runners work in parallel in git worktrees, a check
fails and is fixed, and the work is merged.

Ordewell's real plan engine, scheduler and worktrees run it, in a throwaway
repository deleted at the end. It needs an interactive terminal, Node and git
2.38 or newer; no coding agent, sign-in, API key or network. Your repositories
and settings are not touched. Ctrl-C stops it and cleans up.

To run for real: install a coding agent such as Claude Code or Codex, sign
in, then run \`ordewell\` in your project.

Exit status: 0 passed, 1 could not run or did not pass, 130 stopped with Ctrl-C.

Options:
  -h, --help  Show this help`,
  mcp: () => `Usage: ordewell mcp [--port N]

Serve Ordewell to an MCP client (Cursor, VS Code, Claude Desktop and others)
over stdio. Add it to the client under the key ordewell-plans, with the command
\`ordewell mcp\`. Its tools start a planner on a goal, follow it to the plan,
and read sessions, plans, runs and handoffs; none of them runs a plan: you run
it with \`ordewell run\` or in the TUI. Its prompts, plan and status, are the
commands a client shows you.

stdout carries the MCP messages only; logs go to stderr.

Options:
  --port N    Talk to the daemon on port N
  -h, --help  Show this help`,
  pair: () => `Usage: ordewell pair
       ordewell pair list
       ordewell pair remove <phone>
       ordewell pair on|off

Pair an iPhone, to follow and control this computer's sessions from
the Ordewell app. It shows a code to scan, or to paste as text, and waits until
a phone takes it. The code works once, for five minutes, and only while the
command waits. A paired phone has full control of this computer's sessions.

list shows the paired phones. remove takes a phone's id or name and locks it
out at once.

Phones connect through Ordewell's relay, end-to-end encrypted, once remote
access is on. It is off until you turn it on; pair asks. on and off do it
without pairing, and paired phones stay listed. Running your own relay:
https://github.com/ordewell/ordewell/blob/main/docs/phone.md

Options:
  --port N    Talk to the daemon on port N
  -h, --help  Show this help`,
  update: () => `Usage: ordewell update [--dry-run]

Update Ordewell the way it was installed: the installer for a standalone
binary, \`brew upgrade ordewell\` for Homebrew, \`npm install -g\` for an npm copy.
A copy no command can update in place (npx, a project's own install, a source
checkout) is told what would, and nothing runs.

Options:
  --dry-run   Print the command that would run; run nothing
  -h, --help  Show this help`,
  tui: () => `Usage: ordewell [tui] [--workspace /path] [--port N]
       ordewell tui --ssh <host> [path]

Open the full-screen terminal UI. --ssh opens it on a folder of another machine,
over your ssh; path starts from your home there.

Options:
${WORKSPACE}
  --port N            Target a daemon on port N
${HELP}

Keys in the composer:
  ctrl-s              Send now: stop the running planner turn and send every queued prompt,
                      then this message, as one message

Keys in a task's view (enter on a task; /help lists them all):
  ctrl-s              Send now: interrupt the running step and deliver every queued message
                      and the composer text, in the order typed
  esc                 Take back the newest queued message (into the composer when it is empty),
                      then clear the draft, then go back to the plan
  ctrl-n / ctrl-p     Pick a pending message; ctrl-r removes it
  ctrl-x              Interrupt the running turn`,
  plan: () => `Usage: ordewell plan --goal "text" [options]
       ordewell plan --reply "text" [--session-id <id>] [options]
       ordewell plan --full | --json [--session-id <id>]

Plan a goal in a conversation. \`ordewell run\` then starts the plan. With --full
or --json and no goal, print the last plan and change nothing.

Options:
  --goal "text"       What to plan
  --reply "text"      Answer the planner of a saved session, and print its reply and the plan
  --full              Print all you approve of each task: its brief, agent, model, mode,
                      what it waits for, and a script whole; then the conversation
                      and all else the session's fingerprint covers, and the fingerprint
  --json              The same as JSON, alone on stdout
  --runner <id>       Runner to use (repeatable; default: all enabled runners)
  --no-chat           Plan in one shot, with no dialogue
  --yes               Grant the planner's own approval prompts without asking: a command,
                      fetch, search or MCP tool, or a task start. It does not start the plan
  --verbose           Show each planning step as it happens
  --session-id <id>   With no goal: the session to act on (default: the last planned)
${WORKSPACE}
${PORT}
${HELP}

Exit status:
  0  there is a plan
  1  the command itself failed, or planning did, or the planner cannot answer a --reply
     yet: it is saved and goes with the planner's next turn
  3  the planner replied with no plan, usually a question, and no input is left to
     answer it: the session is saved, and --reply answers it`,
  run: () => `Usage: ordewell run [options]

Run the last generated plan and stream its status until the run ends. With the
supervisor at Act that is after its closing turn, and a run that turn continues
is followed on. Without --unattended, a wait on a person is waited out, however
long.

Options:
  --stash             Stash a dirty tree and continue in the task's worktree
  --from-last-commit  Start from your last commit: your uncommitted edits stay as they
                      are, and the agents do not see them
  --without-isolation Run the plan in your checkout; tasks share it
  --unattended        Exit 3 when the run waits on a person: a checkpoint, an input, an
                      approval, a task on hold, a landing conflict, a landing git refused,
                      an ops task that changed tracked files, or a usage limit with no
                      reset time. At Act it exits once the supervisor's turn left the wait
                      standing; below Act at once, though other tasks may still be running.
                      A manual task, a merge gate, a task waiting to be started or one with
                      nothing to run counts once nothing else can run. The run stays in the
                      daemon: nothing is answered, stopped or skipped
  --stop-on-limit     Exit 4 when nothing in the run can go on before a usage limit resets:
                      stop the run, keep what its tasks did, and print when the limit
                      resets, if the agent said. \`ordewell resume-run\` goes on from there.
                      Without it, the run waits for the reset
  --json              Print how the run ended as JSON, alone on stdout; the rest goes to stderr
${SESSION}
${WORKSPACE}
${PORT}
${HELP}

Exit status:
  0  every task completed or was skipped, or the run was stopped
  1  the command itself failed (no daemon, a lost connection, a refused start)
  2  a task failed or is blocked
  3  with --unattended: the run waits on a person
  4  with --stop-on-limit: the run stood still on a usage limit and was stopped`,
  status: () => `Usage: ordewell status [options]

List recent sessions, or show one in full.

Options:
  --session-id <id>   Show full detail for one session
  --json              Output as JSON
  --output <file>     Write the JSON to a file (implies --json)
${WORKSPACE}
${PORT}
${HELP}`,
  report: () => `Usage: ordewell report [--run <id>|latest] [--output <file>]

Print a Markdown summary of a finished run to share. Nothing is sent.

Options:
  --run <id>|latest   The run to summarise (default: latest); takes \`status\`'s short ids
  --output <file>     Write the Markdown to a file instead
${WORKSPACE}
${PORT}
${HELP}`,
  sessions: () => `Usage: ordewell sessions list
       ordewell sessions load <id>
       ordewell sessions delete <id> [--discard-unmerged]
       ordewell sessions restore [--list]
       ordewell sessions restore <file|id> [--from <copy>] [--dry-run] [--yes]
       ordewell sessions fingerprint <file|id> [--json]
       ordewell sessions take-over <file> --approved <fingerprint> [--parts <file>]

delete takes a full id at once; part of one is asked about first, and refused with no terminal.
restore puts back a stripped session's conversation from its copy.
take-over opens a session file from another machine, conversation and all, only if its
fingerprint is the one you approved; then \`ordewell run\` starts it.

Options:
  --json              Output the list as JSON
  --discard-unmerged  delete: give up work the session's run or its child plans hold that
                      your branch lacks
  --list              restore: list each session file as sealed, pre-sealing, foreign or
                      stripped (read-only; --json too)
  --from <copy>       restore: the .unsealed-* copy beside the file to use (default: the newest)
  --dry-run           restore: print what it would do, and change nothing
  --yes               restore: skip the prompt (needed with no terminal)
  --approved <fp>     take-over: the approved plan's fingerprint, from somewhere you trust
  --parts <file>      take-over: that plan's \`fingerprint --json\` output, to name what differs
${WORKSPACE}
${PORT}
${HELP}`,
  leftovers: () => `Usage: ordewell leftovers [--workspace /path] [--json]

List earlier runs holding unmerged work, and folders git can no longer read.
It changes nothing.

Options:
  --json              Output the daemon's response as JSON
${WORKSPACE}
${PORT}
${HELP}`,
  skills: () => `Usage: ordewell skills [--workspace /path] [--json]

List installed skills and shadowed workspace duplicates.

Options:
  --json              Output both as JSON
${WORKSPACE}
${HELP}`,
  'add-task': () => `Usage: ordewell add-task --title "text" [options]

Add a task to the current plan.

Options:
  --title "text"      Task title (required)
  --description "..." Task description (default: the title)
  --prompt "..."      AI instructions (AI tasks only; default: the description)
  --type ai|user      Task type (default: ai)
  --depends-on <ref>  Dependency: an order number or a task ID (repeatable)
  --json              Print the answer as JSON, with the new task's id
${SESSION}
${WORKSPACE}
${PORT}
${HELP}`,
  continue: () => `Usage: ordewell continue <id> <message> [--raise <tokens>]

Continue a finished task in its saved runner session, resume one paused on a
usage limit, or land the kept work git refused.

Options:
  --raise <tokens>    Give a delegated task that ended more budget
${SESSION}
${WORKSPACE}
${PORT}
${HELP}`,
  checkpoint: () => `Usage: ordewell checkpoint <id> approve|reject [reason]

Answer the checkpoint a task waits at. approve shows the question and asks first.

Options:
  --yes               approve: skip the question
  --raise <tokens>    approve, delegated task: give it more budget
  --answer <words>    approve, delegated task: answer its question
${SESSION}
${WORKSPACE}
${PORT}
${HELP}`,
  stop: () => STOP_HELP,
  'stop-server': () => STOP_HELP,
  web: () => `Usage: ordewell web [--port N] [--daemon]

Start the API server in the foreground.

Options:
  --port N            Listen on port N (default: 3742)
  --daemon            Run it in the background
${HELP}`,
  key: () => `Usage: ordewell key
       ordewell key set <provider>
       ordewell key set openai_compatible <base-url> [-]

Show which providers have a key, or store one, typed at a hidden prompt or piped
in. Custom (openai_compatible) takes its endpoint; - reads its key from stdin.

Options:
${PORT}
${HELP}`,
  runners: () => `Usage: ordewell runners [<id> on|off] [--session-id <id>]

Enable or disable runners for new sessions:
${runnerIdList()}

Options:
  --session-id <id>   Show or change that session's own list; the default for new
                      sessions follows it
${PORT}
${HELP}`,
  accounts: () => `Usage: ordewell accounts [list]
       ordewell accounts add <runner> <name> [--id <id>] [--home <folder>]
       ordewell accounts rename <runner:id> <name>
       ordewell accounts remove <runner:id>
       ordewell accounts login <runner:id>

Several sign-ins for one agent, each its own runner. For example:
  ordewell accounts add claude-code Work --home ~/.claude-work
  ordewell accounts login claude-code:work

Options:
${PORT}
${HELP}`,
  delegation: () => `Usage: ordewell delegation [on|off|no-limit|<tokens>] [--json]

Subplanners are on unless you turn them off. Set the limit for each: a count of
tokens, or millions with an M (200M, 7.5M). no-limit takes it away.

Options:
  --json              Output the setting as JSON; its limit is a count or "no-limit"
${PORT}
${HELP}`,
  parallel: () => `Usage: ordewell parallel [<n>]

How many tasks run at once in a run, a live one included. Each open run has its
own limit. Subplanners' tasks count; their planning and scripts that only wait
outside the checkout don't.

Options:
${PORT}
${HELP}`,
  traces: () => `${tracesUsage}

Show or change the local trace export destination for new runs.
Turning export off keeps the port and path.

Options:
  --port <port>    Receiver port on 127.0.0.1 (default 4318)
  --path <path>    Receiver path (default /v1/traces)
${HELP}`,
  // The `web_search:` provider names are search providers, named as an approval
  // names them, not runner ids.
  setup: () => `Usage: ordewell setup [--force] [--model <id>]

Write a starter .env configuration file.

Options:
  --force             Overwrite an existing .env
  --model <id>        Set the planner model in it
${HELP}

Environment variables in detail (\`ordewell --help\` lists them all):
  AI_PROVIDER                An API provider ("ordewell planner" lists them), or a coding agent,
                             which plans on its own subscription with no API key:
                             ${plannerIdList()}.
                             Unset: an installed coding agent, else a key's vendor
  ORCHESTRATOR_MODEL         Required for an API planner; there is no default. A coding agent
                             uses its own default when unset
  ORDEWELL_APPROVAL_MODE     auto (default): web reads run; otherwise Guarded asks and Full runs
                             only the allowlist. Or ask, allowlist or allow. File writes are
                             always refused
  ORDEWELL_APPROVAL_ALLOW    Comma-separated: "gh issue list", "gcloud * * list", "mcp:find-*",
                             "https://docs.example.com/*". A leading ! excludes.
                             "mcp__github__*" covers one MCP server's tools; where a full name
                             could be split in two places (another "__", or a "___"), write one
                             "_" inside the server's or tool's own name as "*".
                             "web_search:<provider>" covers one search provider: anthropic, openai,
                             opencode, duckduckgo, openrouter, google, brave or searxng;
                             !web_search:* turns every search off. To turn web reads off:
                             !web_search:*, !https://*, !http://*, or ORDEWELL_WEB_READ_BUDGET=0.
                             A planner script a ! entry names, or cannot check, asks first.
                             "mcp-server:<name>@<hash>" starts one exact MCP server a repository
                             declares; !mcp-server:* starts none
  ORDEWELL_WEB_SEARCH        duckduckgo (default), native (the planner provider's own search,
                             billed by it), brave or searxng; set those two with /key-set.
                             A workspace cannot set it
  ORDEWELL_EFFECT_ALLOW      Comma-separated rules, each matched against a whole command, flags
                             included: "git push origin feature/*". Every command of a script
                             must be covered; none is by default
  ORDEWELL_NOTIFY_COMMAND    A JSON array: '["program", "arg"]'. No shell; the escalation is in
                             ORDEWELL_ESCALATION_ID, _KIND, _TASK and _REASON. A workspace
                             cannot set it`,
};

/** \`ordewell <command> --help\`: that command's usage, or the global help when it has none of its own. */
export function printCommandHelp(command: string): void {
  if (Object.hasOwn(COMMAND_HELP, command)) console.log(COMMAND_HELP[command]!());
  else printHelp();
}

export function printHelp(): void {
  console.log(`
Ordewell: task orchestration for coding agents

\`ordewell <command> --help\` shows a command's options. Slash commands take the same names.

Quick start:
  ordewell demo                   Watch a scripted run in about a minute: no agent, sign-in, key or network
  ordewell                        Open the TUI: /planner picks a coding agent, /key-set an API provider and its key
  ordewell plan --goal "text"     Plan from the command line

  No API key? Plan with a coding agent you already pay for:
    AI_PROVIDER=<runner> ordewell plan --goal "text"
  Gemini CLI needs a paid Gemini API key, Vertex AI or a Gemini Code Assist
  Standard or Enterprise licence; Google stopped serving free, AI Pro and AI
  Ultra accounts on 2026-06-18.

Planning:
  ordewell tui                    The TUI, for scripts and aliases
  ordewell tui --ssh <host> [path]  The TUI on a folder of another machine
  ordewell plan --full            Print the last plan whole: every brief and script (--json: as JSON)
  ordewell plan --reply "text"    Answer the last session's planner, from a script or a later job
  ordewell run                    Run the last plan and stream its status
  ordewell stop                   Stop the last session's execution (--server: the server)
  ordewell resume-run [session]   After a restart: land owed work, continue cut-off tasks, start the rest, list what is left for you
  ordewell plans [session] [plan]  List every subplanner's plan, its state and what it waits for; one plan (1/2) shows its tasks
  ordewell status                 List recent sessions
  ordewell report                 Print a Markdown summary of a finished run to share; nothing is sent
  ordewell sessions list|load|delete            Manage sessions
  ordewell sessions take-over <file> --approved <fingerprint>
                                 Open a session from another machine if it is the approved plan
  ordewell sessions restore <file|id>           Put back a stripped session's conversation from its copy (no file: list how each will open)
  ordewell fork                   Continue in a copy of the conversation and its tasks
  ordewell compact                Summarize what the planner is sent (history and tasks are kept)
  ordewell compact retry          Retry compaction of a planner paused on its context, and carry its turn on
  ordewell rewind [<n>]           Fork from before message <n> (no <n>: list them)
  ordewell resend cancel          Keep a planner turn from going when its usage limit resets
  ordewell decisions [all]        Print the planner's standing decisions (all: closed ones too)
  ordewell merge [action]         Merge an isolated run (or: review, discard, cleanup); deprecated name: handoff
  ordewell leftovers [--json]     List earlier runs' unmerged work and folders git can no longer read

Tasks (<id> is an order number or a task ID; cancel, continue and checkpoint also take
a subplanner's task as "ordewell plans" prints it, 1/2:#3).
Where one asks first, --yes skips the question:
  ordewell add-task --title "..."  Add a task to the plan
  ordewell remove-task <id>       Remove a task from the plan
  ordewell complete <id>          Mark a task complete (asks first; alias: mark-complete)
  ordewell uncomplete <id>        Mark a completed task not done (asks first)
  ordewell revert <id>            Take a landed task's work back off the integration branch (lists what goes with it, asks first)
  ordewell skip <id> [--reason <text>]  Skip a task: nothing it did lands, dependents go ahead
  ordewell force-start <id>       Approve a task and start it now, or once its dependencies finish (asks past a merge gate)
  ordewell run-task <id>          Run only one task
  ordewell retry <id>             Re-run a failed task
  ordewell continue <id> <msg>    Continue a finished or paused task
  ordewell checkpoint <id> approve|reject [reason]  Answer a task's checkpoint (approve asks first)
  ordewell cancel <id>            Kill a running task (a delegated one in a subplanner's plan asks first)

Per-task assignment (omit the value to list the options):
  ordewell task-runner <id> [runner]   Set its runner (re-picks model, effort and mode)
  ordewell task-model <id> [model]     Set its model
  ordewell task-effort <id> [level]    Set its thinking effort ("default" to clear)
  ordewell task-mode <id> [mode]       Set its runner mode
  ordewell task-deps <id> [a,b|none]   Set which earlier tasks it waits for
  ordewell task-skills <id> [a,b|none] Set its skills (applies-to: task); none clears them
  ordewell task-ops <id> [on|off]      Make it an ops task (runs in your checkout once its dependencies are merged) or a change task

Planner of new sessions (an open one keeps its own; /planner in it changes that):
  ordewell planner [<provider>]   Choose who plans: an API provider or a coding agent (no API key)
  ordewell model [set <id>]       Show or set the planner model
  ordewell planner-effort [lvl]   Set a coding-agent planner's thinking effort

Runners, models and keys:
  ordewell key [set <p>]          Show which providers have a key, or store one
  ordewell runners [<id> on|off]  Enable or disable runners for new sessions
  ordewell allowlist set|clear|show       Limit which models the planner may give a runner's tasks
  ordewell accounts [list|add|rename|remove|login]  Several sign-ins for one agent, each its own runner
  ordewell refresh                Re-check runners and their models
  ordewell models [--set <id>]    List every provider's models (needs no server); --set is "ordewell model set"

Run settings (also in /settings, in the TUI and VS Code):
  ordewell auto [full|guarded]    Autonomy of new plans
  ordewell supervisor [off|watch|act]  Whether the planner watches or acts on your runs; also: supervisor retries <n>
  ordewell supervisor reads <n>   Reads it may make each wake-up; set only here or in settings.json
  ordewell automerge [on|off]     Merge at merge gates and at the end of a run
  ordewell trailer [on|off]       End Ordewell's commits with "Planned-with: Ordewell"; set only here or in settings.json
  ordewell autorun [on|off]       Start each plan the planner submits, without review
  ordewell connectors [on|off]    Let Claude Code tasks use your claude.ai connectors (default: off)
  ordewell delegation [on|off|no-limit|<tokens>]  Subplanners, and the limit for each
  ordewell parallel [<n>]         How many tasks run at once
  ordewell traces [on|off] [--port <port>] [--path <path>]  Show or change trace export

Other:
${containersOffered() ? "  ordewell containers [status|check|on|off|image <name>|login ...]  (experimental) Run tasks in containers; on needs a local Docker\n" : ''}  ordewell pair [list|remove <phone>|on|off]  Pair an iPhone with this computer; on and off turn remote access on or off
  ordewell web                    Start the API server (--daemon: in the background)
  ordewell setup [--force] [--model <id>]  Write a starter .env file (--force overwrites an existing one)
  ordewell skills                 List installed skills
  ordewell update [--dry-run]     Update Ordewell (--dry-run: only print the command)
  ordewell mcp                    Serve Ordewell to an MCP client over stdio
  ordewell --help, -h             Show this help
  ordewell --version              Print the version (alias: version, -v)

Global options:
${PORT}
${SESSION}
${WORKSPACE}

Environment (\`ordewell setup --help\` has the details):
  OPENROUTER_API_KEY         OpenRouter API key
  GEMINI_API_KEY             Google Gemini API key
  AI_PROVIDER                Who plans: an API provider or a coding agent (default: auto-detected)
  ORCHESTRATOR_MODEL         Planner model; required for an API planner
  ORDEWELL_PLANNER_EFFORT    Thinking effort for a coding-agent planner
  OPENROUTER_BASE_URL        Default: https://openrouter.ai/api/v1
  ORDEWELL_AUTONOMOUS_MODE   true: Full, false: Guarded; overrides "ordewell auto"
  ORDEWELL_APPROVAL_MODE     What the planner may run beyond read-only commands: auto (default), ask, allowlist or allow
  ORDEWELL_APPROVAL_ALLOW    Extra allowlist entries, such as "gh issue list"; a leading ! excludes
  ORDEWELL_APPROVAL_DEFAULTS false: drop the built-in read-only allowlist
  ORDEWELL_WEB_READ_BUDGET   Fetches and searches the planner may make per turn (default: 40; 0: none)
  ORDEWELL_WEB_SEARCH        Where an API planner's web searches go
  ORDEWELL_EFFECT_ALLOW      Script tasks the planner may run unasked
  ORDEWELL_NOTIFY_COMMAND    A command to run when something new waits on you
  ORDEWELL_PORT              Daemon port (default: 3742)
  ORDEWELL_DIRENV            false: agents skip the project's direnv .envrc
  ORDEWELL_RESEARCH_ENABLED  true (default) or false
  ORDEWELL_MAX_PARALLEL      Tasks at once (default: 5); set it with "ordewell parallel"
  ORDEWELL_TRACES            Send run traces to a local receiver (true or false)
  ORDEWELL_TRACES_PORT       Receiver port (default 4318)
  ORDEWELL_TRACES_PATH       Receiver path (default /v1/traces)
`);
}
