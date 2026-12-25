import { containersOffered } from '@ordewell/core';
import { plannerIdList, runnerIdList } from './runnerNames';
import { SCRIPTED } from './commands/demoView';

/**
 * Usage for the commands that have text of their own; every other command's
 * `--help` prints the global help, which lists it and its options.
 */
const COMMAND_HELP: Record<string, string> = {
  demo: `Usage: ordewell demo

${SCRIPTED} Watch a whole run in about a minute, with only
Node and git: a goal becomes a plan of six tasks, scripted stand-in runners
work in parallel in their own git worktrees, a check fails once and its fix
loop makes it pass, and the work lands on an integration branch and merges.

Ordewell's real plan engine, scheduler and worktrees run it, in a throwaway
repository that is deleted at the end. It needs an interactive terminal and
git 2.38 or newer. No coding agent, sign-in, API key or network is used, and
your repositories and settings are not touched. Ctrl-C stops it and cleans up.

To run for real: install a coding agent such as Claude Code or Codex, sign
in, then run \`ordewell\` in your project.

Exit status: 0 when the run passed, 1 when it could not run or did not pass,
130 when stopped with Ctrl-C.

Options:
  -h, --help  Show this help`,
  mcp: `Usage: ordewell mcp [--port N]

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
  pair: `Usage: ordewell pair
       ordewell pair list
       ordewell pair remove <phone>

(preview) Pair an iPhone with this computer, to follow and control its sessions
from the Ordewell app. It shows a code to scan, and the same code as text to
paste, waits until a phone takes it and says which one it was. The code works
once, for five minutes, and only while the command waits. A paired phone has
full control of this computer's sessions.

list shows the paired phones. remove takes a phone's id or name and locks it
out at once.

Phones reach this computer through a relay, which you run yourself:
https://github.com/ordewell/ordewell/blob/main/docs/phone.md

Options:
  --port N    Talk to the daemon on port N
  -h, --help  Show this help`,
  update: `Usage: ordewell update [--dry-run]

Update Ordewell the way it was installed: the installer for a standalone
binary, \`brew upgrade ordewell\` for Homebrew, \`npm install -g\` for an npm copy.
A copy no command can update in place (npx, a project's own install, a source
checkout) is told what would, and nothing runs.

Options:
  --dry-run   Print the command that would run; run nothing
  -h, --help  Show this help`,
};

/** \`ordewell <command> --help\`: that command's usage, or the global help when it has none of its own. */
export function printCommandHelp(command: string): void {
  const own = COMMAND_HELP[command];
  if (own) console.log(own);
  else printHelp();
}

// The `web_search:` provider names further down are search providers, named as
// an approval names them, not runner ids.
export function printHelp(): void {
  console.log(`
Ordewell: task orchestration for coding agents

Run "ordewell" with no arguments for the TUI. Where a command has a slash
command, both take the same name. The headless run-setting and planner-step
commands marked "(headless)" are set in /settings and /planner in the TUI and
VS Code.

Try it first:
  ordewell demo                   Watch a scripted run in about a minute: no agent, sign-in, key or network

Planning:
  ordewell                        Full-screen terminal UI (everything the VS Code extension does)
  ordewell tui                    Explicit TUI command for scripts and aliases
  ordewell tui --ssh <host> [path]  The TUI on a folder of another machine, over your ssh (path: from your home there)
  ordewell plan --goal "text"     Plan a goal conversationally
  ordewell run                    Execute the last generated plan (streams status)
  ordewell stop                   Stop execution of the last session (or --server)
  ordewell resume-run [session]   After a restart: land the work it owed, continue the tasks it cut off, start the rest, and list what is left for you
  ordewell plans [session] [plan]  List the plan of every subplanner, how each is doing and what it waits for; one plan (1/2) shows its tasks
  ordewell status                 List recent sessions (use --session-id for detail)
  ordewell report                 Print a Markdown summary of a finished run to share (see Report options; nothing is sent)
  ordewell sessions list|load|delete            Manage named sessions
  ordewell sessions restore <file|id>           Put back a stripped session's conversation from its copy (no file: list how each will open)
  ordewell fork                   Continue in a copy of the conversation and its tasks
  ordewell compact                Condense what the planner is sent into a summary (history and tasks are kept)
  ordewell compact retry          Retry compaction of a planner paused on its context, and carry its turn on
  ordewell rewind [<n>]           Fork the conversation from before message <n> (no <n>: list them)
  ordewell resend cancel          Keep a planner turn waiting on its usage limit from going at the reset
  ordewell decisions [all]        Print the planner's decision record: what stands, by kind (all: closed entries too)
  ordewell merge [action]         Merge an isolated run (or: review, discard, cleanup); handoff is the deprecated name
  ordewell leftovers [--json]     List earlier runs holding unmerged work and folders git can no longer read (read-only)

Tasks (<id> is an order number or a task ID; cancel, continue and checkpoint also take
a subplanner's task as "ordewell plans" prints it, 1/2:#3):
  ordewell add-task --title "..."  Add a task to the current plan
  ordewell remove-task <id>       Remove a task from the current plan
  ordewell complete <id>          Mark a task complete (alias: mark-complete; asks first, --yes skips the question)
  ordewell uncomplete <id>        Mark a completed task not done (asks first, --yes skips the question)
  ordewell revert <id>            Take a landed task's work back off the integration branch (lists what goes with it, asks first, --yes skips the question)
  ordewell skip <id> [--reason <text>]  Skip a task: nothing it did lands, dependents go ahead
  ordewell force-start <id>       Approve a task and start it now, or once its dependencies finish (asks past a merge gate)
  ordewell run-task <id>          Run only one task
  ordewell retry <id>             Re-run a failed task
  ordewell continue <id> <msg>    Continue a finished task in its saved runner session, resume one paused on a usage limit, or land the kept work git refused; --raise <tokens> gives a delegated task that ended more budget
  ordewell checkpoint <id> approve|reject [reason]  Answer the checkpoint a task waits at (a delegated task's approve takes --raise <tokens> and --answer <words>; below the root, approve shows the question and asks first, --yes skips that)
  ordewell cancel <id>            Kill a running task (a subplanner's delegated task asks first, --yes skips the question)

Per-task assignment (omit the value to list the options):
  ordewell task-runner <id> [runner]   Set a task's executor (re-picks its model, effort and mode)
  ordewell task-model <id> [model]     Set a task's executor model
  ordewell task-effort <id> [level]    Set a task's thinking effort ("default" to clear)
  ordewell task-mode <id> [mode]       Set a task's runner mode
  ordewell task-deps <id> [a,b|none]   Set which earlier tasks a task waits for
  ordewell task-skills <id> [a,b|none] Set the skills attached to a task (applies-to: task); none clears them
  ordewell task-ops <id> [on|off]      Make a task an ops task (runs in your checkout once its dependencies are merged) or a change task

Planner, models and runners:
  ordewell planner [<provider>]   Choose who plans in new sessions: an API provider or a coding agent (no API key);
                                  an open session keeps its own, which /planner in it changes
  ordewell model [set <id>]       (headless) Show or set the planner model new sessions start with; /planner covers it in the TUI and VS Code
  ordewell planner-effort [lvl]   (headless) Thinking effort new sessions' coding-agent planner starts with; /planner covers it
  ordewell key [set <p>]          Show which providers have a key, or store one, typed
                                  at a hidden prompt or piped in;
                                  Custom takes its endpoint: set openai_compatible <base-url> [-]
                                  (- reads its key from stdin)
  ordewell runners [<id> on|off]  Enable or disable runners (${runnerIdList()})
                                  for new sessions; --session-id <id> shows and changes that session's own list,
                                  and the default for new sessions follows it
  ordewell allowlist set|clear|show       Limit which models the planner may assign to a runner's tasks
  ordewell accounts [list|add|rename|remove|login]  Several sign-ins for one agent, each its own runner (add takes --id <id> and --home <folder>)
                                  (add claude-code Work [--home ~/.claude-work]; login claude-code:work)
  ordewell pair [list|remove <phone>]  (preview) Pair an iPhone with this computer, or list and remove phones
  ordewell auto [full|guarded]    (headless) Autonomy level for new plans, Full or Guarded; /settings covers it
  ordewell supervisor [off|watch|act]  (headless) Whether the planner watches or acts on your runs;
                                  /settings covers it; also: supervisor retries <n>
  ordewell supervisor reads <n>   (headless) Reads the supervisor may make each wake-up; set only here or in settings.json
  ordewell automerge [on|off]     (headless) Merge at merge gates and at the end of a run; /settings covers it
  ordewell trailer [on|off]       (headless) End Ordewell's commits with "Planned-with: Ordewell"; set only here or in settings.json
  ordewell autorun [on|off]       (headless) Start each plan the planner submits, without review; /settings covers it
  ordewell connectors [on|off]    (headless) Let Claude Code tasks use your claude.ai connectors (off by default); /settings covers it
  ordewell delegation [on|off|<tokens>]  (headless) Subplanners on or off, and a tree's token budget; /settings covers it
                                  <tokens> is a count, or millions with an M: 200M, 7.5M
  ordewell parallel [<n>]         (headless) How many tasks run at once in a run, a live one included; /settings covers it
                                  Subplanners' tasks and planning turns count; scripts that only wait
                                  outside the checkout don't. Each open run has its own limit
${containersOffered() ? "  ordewell containers [status|check|on|off|image <name>|login ...]  (experimental) Run tasks in containers; on needs a local Docker\n" : ''}  ordewell refresh                Re-check runners and ask them for their models again
  ordewell models [--set <id>]    List every provider's catalog (works without a server); --set hands over to ordewell model set

Other:
  ordewell web                    Start the API server (foreground; --daemon for background)
  ordewell setup [--force] [--model <id>]  Write a starter .env configuration file (--force overwrites an existing .env)
  ordewell skills                 List installed skills and shadowed workspace duplicates
  ordewell update [--dry-run]     Update Ordewell the way it was installed (--dry-run: print the command, run nothing)
  ordewell mcp                    Serve Ordewell's plan-and-read tools to an MCP client over stdio (key: ordewell-plans)
  ordewell --help               Show this help
  ordewell --version            Print the installed version (alias: version, -v)

TUI options:
  --workspace /path   Workspace directory (default: cwd)
  --port N            Target a daemon on port N

TUI planner chat keys (in the composer):
  ctrl-s              Send now: stop the running planner turn and send every queued prompt,
                      then this message, as one message next

TUI task view keys (enter on a task; /help in the TUI lists them all):
  ctrl-s              Send now: interrupt the running step and deliver every queued message
                      and the composer text at once, in the order typed
  esc                 Take back the newest queued message (into the composer when it is empty),
                      then clear the draft, then go back to the plan
  ctrl-n / ctrl-p     Pick a pending message; ctrl-r removes the picked one
  ctrl-x              Interrupt the running turn

Plan options:
  --goal "text"       Task description (required)
  --runner <id>       Runner to use (repeatable; default: all enabled runners)
  --workspace /path   Workspace directory (default: cwd)
  --no-chat           One-shot plan; skips the planner dialogue
  --yes               Grant the planner's own approval prompts (a command, fetch, search or MCP
                      tool it asks to use, a task start it asks for) without asking; it does not
                      start the plan: \`ordewell run\` does
  --verbose           Show each planning step as it happens

Run options:
  --session-id <id>   Execute a specific session (default: last session)
  --workspace /path   Workspace directory (default: cwd)
  --stash             Stash a dirty tree and continue in the task's worktree
  --without-isolation Run the plan in your checkout; tasks share it
  --unattended        Return, exit 3, when the run waits on a person (a checkpoint,
                      an input, an approval, a task on hold, a landing conflict, a
                      landing git refused, an ops task that changed tracked files,
                      a usage limit with no reset time) that nobody unattended
                      answers: at Act once the supervisor's turn on it left it
                      standing, below Act at once, though other tasks of the run
                      may still be running. A manual task, a merge gate,
                      a task waiting to be started or one with nothing to run
                      counts once nothing else can run. The run stays in the
                      daemon as it is: nothing is answered, stopped or skipped
  It returns once the run's end stands: with the supervisor at Act, after the
  closing turn it is woken to, following the run on if that turn continues it.
  Without --unattended, a wait on a person is waited out, however long.
  Exit status: 0 when every task completed or was skipped, 2 when a task failed
  or is blocked, 3 with --unattended when the run waits on a person, 1 when the
  command itself failed (no daemon, a lost connection, a refused start). A
  stopped run exits 0.

Status options:
  --session-id <id>   Show full detail for one session
  --json              Output as JSON
  --output <file>     Write the JSON to a file (implies --json)

Report options:
  --run <id>|latest   The run to summarise (default: latest); the short id \`status\` prints works
  --output <file>     Write the Markdown to a file instead of printing it

Sessions options:
  --workspace /path   Workspace to list sessions from (default: cwd)
  --json              Output the list as JSON
  --discard-unmerged  delete: give up work the session's run or its child plans hold that your branch lacks
  --list              restore: list each session file as sealed, pre-sealing, foreign or stripped (read-only; --json too)
  --from <copy>       restore: the .unsealed-* copy beside the file to restore from (default: the newest)
  --dry-run           restore: print what it would do, and change nothing
  --yes               restore: restore without a prompt (needed with no terminal)

Leftovers options:
  --workspace /path   Workspace to inspect (default: cwd)
  --json              Output the daemon's response as JSON

Skills options:
  --workspace /path   Workspace to read skills from (default: cwd)
  --json              Output resolved skills and shadowed duplicates as JSON

Task options (add-task):
  --title "text"      Task title (required)
  --description "..." Task description (default: the title)
  --prompt "..."      AI instructions (AI tasks only; default: the description)
  --type ai|user      Task type (default: ai)
  --depends-on <ref>  Dependency task: an order number or a task ID (repeatable)
  --json              Print the answer as JSON, with the new task's id

Stop options:
  --server            Stop the background server daemon
  --session-id <id>   Stop a specific execution

Web options:
  --port N            Listen on port N (default: 3742)
  --daemon            Run server in background

Global options:
  --port N            Target a daemon on port N (default: ORDEWELL_PORT, else 3742)
  --session-id <id>   Session to act on (default: last planned session)

Quick Start:
  Run "ordewell", then use /planner to choose a coding agent,
  or /key-set to choose an API provider and add its key.

  To plan from the command line after setup:
    ordewell plan --goal "Your task description"

  No API key? Plan with a coding agent you already pay for:
    AI_PROVIDER=<runner> ordewell plan --goal "Your task description"
  Gemini CLI needs a paid Gemini API key, Vertex AI or a Gemini Code Assist
  Standard or Enterprise licence; Google stopped serving free, AI Pro and AI
  Ultra accounts on 2026-06-18.

Environment:
  OPENROUTER_API_KEY         OpenRouter API key
  GEMINI_API_KEY             Google Gemini API key
  AI_PROVIDER                Provider ID (auto-detected: an installed coding agent, else a key's vendor); list with "ordewell planner"
                             ${plannerIdList()}: plan with that CLI,
                             no API key (uses its own subscription)
  ORDEWELL_PLANNER_EFFORT    Thinking effort for a coding-agent planner
  ORCHESTRATOR_MODEL         Planner model; no default. Required for an API planner, optional
                             for a coding-agent planner (unset: the agent's own default)
  OPENROUTER_BASE_URL        Default: https://openrouter.ai/api/v1
  ORDEWELL_AUTONOMOUS_MODE   true: Full, false: Guarded; overrides what "ordewell auto" saved
  ORDEWELL_APPROVAL_MODE     What the planner may run beyond read-only commands: auto (default:
                             web reads run; otherwise Guarded asks, Full runs only the allowlist),
                             ask, allowlist or allow. File writes are always refused
  ORDEWELL_APPROVAL_ALLOW    Extra allowlist entries, comma-separated: "gh issue list",
                             "gcloud * * list", "mcp:find-*", "https://docs.example.com/*";
                             "web_search:<provider>" covers one search provider (anthropic, openai,
                             opencode, duckduckgo, openrouter, google, brave or searxng); a leading
                             ! excludes, and !web_search:* turns every search off. To turn web reads
                             off: !web_search:*, !https://*, !http://*, or ORDEWELL_WEB_READ_BUDGET=0.
                             "mcp-server:<name>@<hash>" starts one exact MCP server a repository
                             declares; !mcp-server:* starts none
  ORDEWELL_APPROVAL_DEFAULTS false: drop the built-in read-only allowlist
  ORDEWELL_WEB_READ_BUDGET   Fetches and web searches the planner may make per turn
                             (default: 40; 0 turns web reads off)
  ORDEWELL_WEB_SEARCH        Where an API planner's web searches go: duckduckgo (default), native
                             (the planner provider's own search, billed by it), brave or searxng.
                             Set brave and searxng with /key-set. A workspace cannot set it
  ORDEWELL_EFFECT_ALLOW      Script tasks the planner may run unasked, comma-separated rules matched
                             against each whole command, flags included: "git push origin feature/*".
                             Every command must be covered; none is by default
  ORDEWELL_NOTIFY_COMMAND    A command to run when something new waits on you, as a JSON array:
                             '["program", "arg"]'. No shell; the escalation is in
                             ORDEWELL_ESCALATION_ID, _KIND, _TASK and _REASON. A workspace cannot set it
  ORDEWELL_PORT              Daemon port CLI commands target (default: 3742)
  ORDEWELL_DIRENV            false: agents skip the project's direnv .envrc
  ORDEWELL_RESEARCH_ENABLED  true (default) or false
  ORDEWELL_MAX_PARALLEL      Default: 5, set with "ordewell parallel"
`);
}
