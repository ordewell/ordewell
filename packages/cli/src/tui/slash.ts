import { ALL_PROVIDERS, PROVIDER_PRIORITY, SSH_OSES, findRunnerCommand, isPlannerBackend, taskRowActions, walkPlan, type RunnerCommand, type TaskType } from '@ordewell/core';
import { runnerIdList } from '../runnerNames';

export interface ParsedCommand {
  name: string;
  args: string[];
}

export type SlashCategory = 'planning' | 'tasks' | 'models' | 'skills' | 'session' | 'system';

export interface SlashCommand {
  name: string;
  usage: string;
  description: string;
  category: SlashCategory;
  /** Set on commands registered from a discovered skill, never on a built-in. */
  source?: 'skill';
  /**
   * Listed in help and the completion menu only while the named state holds.
   * It always runs when typed; this only decides whether it is offered.
   * `completions()` stays state-free: the call sites that hold the state
   * filter with {@link listedNow}.
   */
  listedWhen?: 'resend-pending' | 'delegated-tasks';
}

/** The state a command's `listedWhen` reads, taken from the TUI state at each call site. */
export interface ListingContext {
  /** The planner is paused on a usage limit with a turn waiting to be resent at the reset. */
  resendPending: boolean;
  /** The session has delegated tasks, so there are plans below it. */
  delegated?: boolean;
}

/** The listing context of a TUI state: a planner turn waits on its usage limit while `plannerResend` is set. */
export const listingContext = (state: ListedState): ListingContext => {
  const delegates = (tasks: ListedState['tasks']): boolean => (tasks ?? []).some((task) => task.type === 'delegated' || delegates(task.subtasks));
  return { resendPending: !!state.plannerResend, ...(state.child || state.childTree?.length || delegates(state.tasks) ? { delegated: true } : {}) };
};

interface ListedState {
  plannerResend: unknown;
  child?: unknown;
  childTree?: readonly unknown[];
  tasks?: readonly { type: string; subtasks?: ListedState['tasks'] }[];
}

export const listedNow = (command: SlashCommand, context: ListingContext): boolean =>
  command.listedWhen === undefined || (command.listedWhen === 'resend-pending' ? context.resendPending : !!context.delegated);

/**
 * The TUI's command surface. This is the feature-parity contract with the
 * VS Code extension (issue #24): anything the webview can do is reachable
 * from here, so the list doubles as the `/help` output and the completion menu.
 */
export const SLASH_COMMANDS: SlashCommand[] = [
  // Planning. There is deliberately no `/plan`: typing the goal *is* the way to
  // start planning, and an alias for it only shadowed `/planner` on completion.
  { name: 'run', usage: '/run', description: 'Run the plan: a drafted one starts, and a running one takes in the tasks that wait for approval', category: 'planning' },
  { name: 'decisions', usage: '/decisions [all]', description: "Read the planner's decision record: what it decided, your constraints, what it rejected and what is open (all: closed entries too)", category: 'planning' },
  { name: 'stop', usage: '/stop', description: 'Stop the planner or the running execution, whichever is active; in a subplanner, asks whether to stop its plan or the whole run', category: 'planning' },
  { name: 'resume-run', usage: '/resume-run', description: 'After a restart: land the work it owed, continue the tasks it cut off in their saved sessions, start the rest, and list what is left for you', category: 'planning' },
  { name: 'resend', usage: '/resend cancel', description: "Keep what waits on the planner's usage limit from being sent at the reset: it goes with your next message", category: 'planning', listedWhen: 'resend-pending' },
  { name: 'merge', usage: '/merge [review|discard|cleanup]', description: "Land an isolated run's branch: merge it into yours (asks first), or review it, discard it or clean it up", category: 'planning' },

  // Tasks
  { name: 'add-task', usage: '/add-task <title>', description: 'Add a task to the current plan', category: 'tasks' },
  { name: 'complete', usage: '/complete <id>', description: 'Mark a task complete (asks first)', category: 'tasks' },
  { name: 'revert', usage: '/revert <id>', description: 'Take a task\'s landed work back off the integration branch (asks first)', category: 'tasks' },
  { name: 'uncomplete', usage: '/uncomplete <id>', description: 'Mark a completed task not done (asks first)', category: 'tasks' },
  { name: 'skip', usage: '/skip <id>', description: 'Skip a task', category: 'tasks' },
  { name: 'retry', usage: '/retry <id>', description: 'Re-run a failed task', category: 'tasks' },
  { name: 'cancel', usage: '/cancel <id>', description: 'Kill a running task', category: 'tasks' },
  { name: 'force-start', usage: '/force-start <id>', description: 'Approve a task and start it now, or once its dependencies finish', category: 'tasks' },
  { name: 'continue', usage: '/continue <id> <message>', description: 'Continue a finished task in its saved runner session, with your message', category: 'tasks' },
  { name: 'open', usage: '/open <id>', description: "Open a started task's chat: its view, and the keys that answer its checkpoint or tool request", category: 'tasks' },
  { name: 'checkpoint', usage: '/checkpoint <id> approve|reject [reason]', description: 'Answer the checkpoint a task waits at: approve lets it go on, reject tells it why not', category: 'tasks' },
  { name: 'inbox', usage: '/inbox', description: 'List everything waiting on you, and answer it or open its task', category: 'tasks' },

  // Models & providers
  { name: 'planner', usage: '/planner [<provider>]', description: 'Pick the planner: harness, model and effort in one go', category: 'models' },
  { name: 'key-set', usage: '/key-set [<provider> [<key>]]', description: 'Set an API key for a provider, or for web search (brave, searxng)', category: 'models' },
  { name: 'allowlist', usage: '/allowlist [set <runner> <ids> | clear <runner>]', description: 'Limit which models the planner may assign to a runner\'s tasks', category: 'models' },
  { name: 'runners', usage: '/runners [<id> on|off]', description: `Enable or disable runners (${runnerIdList()}) in this session`, category: 'models' },
  { name: 'accounts', usage: '/accounts', description: 'More sign-ins for one coding agent: add, sign in, rename or remove an account', category: 'models' },
  { name: 'login', usage: '/login [<runner>]', description: 'Sign the active coding agent in, or the one named, in this terminal', category: 'models' },
  { name: 'settings', usage: '/settings', description: 'Run settings: autonomy, supervisor, merging, autorun, parallel tasks and subplanners', category: 'models' },
  { name: 'refresh', usage: '/refresh', description: 'Re-check runners and ask them for their models again', category: 'models' },

  // Sessions
  { name: 'sessions', usage: '/sessions', description: 'Pick a saved session to load', category: 'session' },
  { name: 'plans', usage: '/plans', description: 'List the plan of every subplanner, how each is doing and what it waits for, and open one', category: 'session', listedWhen: 'delegated-tasks' },
  { name: 'fork', usage: '/fork', description: 'Continue in a copy of this conversation and its tasks; the original stays as it is', category: 'session' },
  { name: 'compact', usage: '/compact [retry]', description: 'Condense what the planner is sent into a summary; the full conversation, the last two exchanges and all tasks are kept. retry: retry compaction of a planner paused on its context', category: 'session' },
  { name: 'rewind', usage: '/rewind [<message>]', description: 'Fork the conversation from just before one of your messages, after a confirmation (the original is kept)', category: 'session' },
  { name: 'new', usage: '/new', description: 'Start a new session', category: 'session' },
  { name: 'delete', usage: '/delete [id] [--discard-unmerged]', description: 'Delete a saved session', category: 'session' },

  // System
  { name: 'help', usage: '/help', description: 'Show available commands', category: 'system' },
  { name: 'mouse', usage: '/mouse [on|off]', description: "Wheel scrolling and drag-select, per-pane in the body and full-width in the composer (on), or the terminal's own selection (off)", category: 'system' },
  { name: 'remote', usage: '/remote [macos|linux|windows]', description: 'Control this session from another machine over SSH; while others are connected, list and disconnect them', category: 'system' },
  { name: 'update', usage: '/update', description: 'Update Ordewell as it was installed, then exit; restart it (not during a run)', category: 'system' },
  { name: 'feedback', usage: '/feedback', description: 'Tell us how it went: opens the feedback discussion on GitHub in your browser', category: 'system' },
  { name: 'star', usage: '/star', description: "Star on GitHub: opens Ordewell's repository in your browser", category: 'system' },
  { name: 'quit', usage: '/quit', description: 'Exit the TUI', category: 'system' },
];

/**
 * Familiar spellings the planner chat answers the same way as a built-in. Kept
 * as data rather than extra `SLASH_COMMANDS` rows so one canonical command owns
 * the behaviour: an alias is a name and a target, never a second
 * implementation, so the pair cannot drift and a further synonym is one line.
 * An alias also joins `BY_NAME` below, which is what `registerSkillCommands`
 * checks first — a skill may never silently shadow it. A plain synonym is
 * listed beside its target; a deprecated one is `hidden`: it still runs and
 * says what the name is now (`renamedNotice`), but no help or menu lists it.
 */
export interface CommandAlias {
  name: string;
  target: string;
  description: string;
  /** The alias is an old name kept for a release or two: using it works and says to use the target. */
  deprecated?: true;
  /**
   * Listed in no help and no menu: the old name is one a user should no longer
   * meet, though typing it still works and says what it is now. Every
   * deprecated alias is hidden; the one-line notice replaces the listing.
   */
  hidden?: true;
}

export const COMMAND_ALIASES: CommandAlias[] = [
  // Editors call reopening a saved session "resume"; here it must open the same
  // saved-session picker as /sessions, not restart a task or a runner.
  { name: 'resume', target: 'sessions', description: 'Alias for /sessions: open a saved session, not restart a task' },
  // Other coding agents change their model with /model; here that changes the planner (one task's model is the plan pane's `o`).
  { name: 'model', target: 'planner', description: 'Alias for /planner: pick the planner (harness, model and effort in one go)' },
  // The command that lands a run's work was /handoff until it took the verb the other surfaces use ("Merge all").
  { name: 'handoff', target: 'merge', description: 'Deprecated: use /merge', deprecated: true, hidden: true },
  // The key command was /key until it took the one word the other surfaces use; `/key set <provider>` still runs.
  { name: 'key', target: 'key-set', description: 'Deprecated: use /key-set', deprecated: true, hidden: true },
  // Starting a drafted plan has one verb, run: running it is what approves it (ADR-0035), and two commands read as two gates.
  { name: 'approve', target: 'run', description: 'Deprecated: use /run', deprecated: true, hidden: true },
];

/** What a deprecated spelling says when it is used; null for a current command or an alias that is a plain synonym. */
export function renamedNotice(name: string): string | null {
  const key = name.replace(/^\//, '').toLowerCase();
  const alias = COMMAND_ALIASES.find((a) => a.name === key && a.deprecated);
  if (!alias) return null;
  return alias.hidden ? `\`/${alias.name}\` is now \`/${alias.target}\`.` : `renamed: use /${alias.target}`;
}

/**
 * The built-in table with each alias placed right after the command it spells,
 * so `/help` and the completion menu group a synonym with its target. This is
 * what user-facing listings read; `SLASH_COMMANDS` stays the canonical,
 * one-entry-per-behaviour list the parity test checks.
 */
export function slashCommandTable(): SlashCommand[] {
  const table: SlashCommand[] = [];
  for (const command of SLASH_COMMANDS) {
    table.push(command);
    for (const alias of COMMAND_ALIASES) {
      if (alias.target !== command.name || alias.hidden) continue;
      table.push({ name: alias.name, usage: `/${alias.name}`, description: alias.description, category: command.category });
    }
  }
  return table;
}

const BY_NAME = new Map<string, SlashCommand>([
  ...slashCommandTable().map((c): [string, SlashCommand] => [c.name, c]),
  // A hidden alias still runs, and a skill still may not take its name.
  ...COMMAND_ALIASES.filter((a) => a.hidden).map((a): [string, SlashCommand] => [a.name, { name: a.name, usage: `/${a.name}`, description: a.description, category: SLASH_COMMANDS.find((c) => c.name === a.target)?.category ?? 'system' }]),
]);

/** The canonical command a name finally runs as: an alias resolves to its target, everything else is itself. */
export function canonicalCommandName(name: string): string {
  const key = name.replace(/^\//, '').toLowerCase();
  return COMMAND_ALIASES.find((a) => a.name === key)?.target ?? key;
}

export interface SkillCommandSource {
  name: string;
  description: string;
  appliesTo?: 'planner' | 'task';
  /** False hides the skill: only the model may invoke it. */
  userInvocable?: boolean;
}

/**
 * Skill-backed commands discovered at startup (SkillsService), kept separate
 * from `SLASH_COMMANDS` so the built-in list — and anything that renders it,
 * like the help sheet — stays untouched by what a workspace happens to have
 * under .ordewell/skills/.
 */
let skillCommands: SlashCommand[] = [];
let skillByName = new Map<string, SlashCommand>();

/** A name already taken by a built-in is dropped — the built-in always wins. */
export function registerSkillCommands(skills: SkillCommandSource[]): void {
  const map = new Map<string, SlashCommand>();
  for (const skill of skills) {
    if (BY_NAME.has(skill.name) || skill.userInvocable === false) continue;
    map.set(skill.name, {
      name: skill.name,
      usage: `/${skill.name}`,
      description: skill.appliesTo === 'task' ? `task skill · ${skill.description}` : skill.description,
      category: 'skills',
      source: 'skill',
    });
  }
  skillByName = map;
  skillCommands = [...map.values()];
}

/** `null` when the text is ordinary chat rather than a `/command`. */
export function parseSlash(text: string): ParsedCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const parts = trimmed.slice(1).split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  return { name: parts[0].toLowerCase(), args: parts.slice(1) };
}

export function findCommand(name: string): SlashCommand | undefined {
  const key = name.replace(/^\//, '').toLowerCase();
  return BY_NAME.get(key) ?? skillByName.get(key);
}

/**
 * Commands matching what the user has typed so far. Suggestions stop once a
 * space is typed — from there on the user is entering arguments, not a name.
 */
export function completions(text: string): SlashCommand[] {
  if (!text.startsWith('/')) return [];
  const typed = text.slice(1);
  if (/\s/.test(typed)) return [];
  const prefix = typed.toLowerCase();
  const matches = [...slashCommandTable(), ...skillCommands].filter((c) => c.name.startsWith(prefix));
  // A whole name leads, so Tab on "/resume" takes /resume, not /resume-run, whichever the table lists first.
  return [...matches.filter((c) => c.name === prefix), ...matches.filter((c) => c.name !== prefix)];
}

/** A `/word` token found anywhere in a prompt, whitespace- (or string-edge-) bounded. */
export interface SlashToken {
  /** Offset of this token's leading `/` in the buffer. */
  start: number;
  /** Offset immediately after the raw non-whitespace run following the `/`. */
  end: number;
  /** `name` lower-cased, with trailing `, . ! ? ; :` peeled off — what actually gets matched. */
  name: string;
  /** Offset immediately after `name`, i.e. before any trailing punctuation — where a highlight span should stop. */
  nameEnd: number;
}

const TRAILING_PUNCT = /[,.!?;:]+$/;

/**
 * Every `/word` token in `text`, bounded by whitespace or the string edges —
 * the same shape `resolveSkillInvocation` (core) resolves, so a token the TUI
 * offers to complete or highlights is exactly one core will load.
 */
export function slashTokens(text: string): SlashToken[] {
  const tokens: SlashToken[] = [];
  const re = /(^|\s)\/(\S*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const start = match.index + match[1].length;
    const raw = match[2];
    const punct = raw.match(TRAILING_PUNCT)?.[0] ?? '';
    const nameLen = raw.length - punct.length;
    tokens.push({
      start,
      end: start + 1 + raw.length,
      name: raw.slice(0, nameLen).toLowerCase(),
      nameEnd: start + 1 + nameLen,
    });
  }
  return tokens;
}

/** The token the caret is actively composing — immediately after it, nothing typed past it yet. */
export function activeToken(text: string, cursor: number): SlashToken | null {
  return slashTokens(text).find((t) => t.end === cursor) ?? null;
}

/**
 * Whether `name` names a *discovered* skill exactly, or is a live prefix of
 * one — never a built-in, since only a discovered skill is ever loaded by a
 * token in a message (see resolveSkillInvocation in core).
 */
export function skillMatchKind(name: string): 'exact' | 'prefix' | null {
  if (name.length === 0) return null;
  if (skillByName.has(name)) return 'exact';
  for (const key of skillByName.keys()) {
    if (key.startsWith(name)) return 'prefix';
  }
  return null;
}

/**
 * A task chat's `/name args`, for its runner (#66): the name as typed and
 * the rest of the message whole, since the runner parses its own arguments.
 * No command name has a `/` in it, so a message opening with a path is text.
 */
export function parseRunnerCommand(text: string): { name: string; args: string } | null {
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? { name: match[1], args: (match[2] ?? '').trim() } : null;
}

/** The runner's own command a task chat's `/name` names, by its name or another it answers to. */
export function runnerCommandFor(commands: readonly RunnerCommand[], name: string): RunnerCommand | undefined {
  return findRunnerCommand(commands, name) ?? findRunnerCommand(commands, name.toLowerCase());
}

/**
 * What a token completes to: in a task chat, the runner's commands alone,
 * and only at the start of the message, the one place a runner reads one
 * (#66); in the planner chat, Ordewell's.
 */
export function composerCompletions(token: SlashToken, runner: readonly RunnerCommand[] | null, context?: ListingContext): string[] {
  if (runner) return token.start === 0 ? runner.filter((c) => c.name.toLowerCase().startsWith(token.name)).map((c) => c.name) : [];
  return tokenCompletions(token).filter((c) => !context || listedNow(c, context)).map((c) => c.name);
}

/**
 * Commands matching a token being composed at `token.start`: the combined
 * built-in+skill list at the very start of the buffer (unchanged contract —
 * `completions` above), skills only anywhere else, since a mid-prompt token
 * only ever loads a discovered skill, never a built-in.
 */
export function tokenCompletions(token: SlashToken): SlashCommand[] {
  const pool = token.start === 0 ? [...slashCommandTable(), ...skillCommands] : skillCommands;
  return pool.filter((c) => c.name.startsWith(token.name));
}

/** A task as argument completion reads it: the plan tree's shape, and what says which commands suit it. */
export interface ArgTask {
  id: string;
  order: number;
  title: string;
  type: TaskType;
  status: string;
  awaitingReason?: string;
  subtasks?: readonly ArgTask[];
}

/** The state argument completion reads, taken from the TUI state at each call site. */
export interface ArgContext {
  runners: readonly { id: string; name: string }[];
  tasks: readonly ArgTask[];
}

/** The word being completed: replace `start` up to the caret with one of `values`. */
export interface ArgCompletion {
  start: number;
  values: string[];
}

/** The argument-completion context of a TUI state. */
export const argContext = (state: ArgContext): ArgContext => ({ runners: state.runners, tasks: state.tasks });

const FIXED_CHOICES: Record<string, readonly string[]> = {
  // handoff.ts owns the list (HANDOFF_ACTIONS); it cannot be imported here without a cycle, so a test pins the two together.
  merge: ['review', 'discard', 'cleanup'],
  mouse: ['on', 'off'],
  decisions: ['all'],
  compact: ['retry'],
  resend: ['cancel'],
  remote: SSH_OSES,
};

/** The tasks a command is for come first; the rest stay, because the daemon, not this list, decides what a command accepts. */
const TASK_FIRST: Record<string, (task: ArgTask) => boolean> = {
  retry: (t) => taskRowActions(t).includes('retry'),
  cancel: (t) => t.status === 'in_progress',
  skip: (t) => t.status === 'pending' || t.status === 'approved' || t.status === 'failed',
  complete: (t) => t.status !== 'completed' && t.status !== 'skipped',
  uncomplete: (t) => t.status === 'completed',
  revert: (t) => t.status === 'completed',
  'force-start': (t) => t.status === 'pending',
  continue: (t) => t.status === 'completed' || t.status === 'failed',
  open: (t) => t.status !== 'pending' && t.status !== 'approved',
  checkpoint: (t) => t.status === 'awaiting_user' && t.awaitingReason === 'checkpoint',
};

const startsWith = (value: string, fragment: string): boolean => value.toLowerCase().startsWith(fragment);

function runnerIds(runners: ArgContext['runners'], fragment: string): string[] {
  return runners.filter((r) => startsWith(r.id, fragment) || startsWith(r.name, fragment)).map((r) => r.id);
}

function taskRefs(command: string, tasks: readonly ArgTask[], typed: string): string[] {
  const fragment = typed.replace(/^#/, '');
  const suits = TASK_FIRST[command];
  const hits = [...walkPlan(tasks)].filter(({ task, label }) => startsWith(label, fragment) || startsWith(task.id, fragment) || startsWith(task.title, fragment));
  return [...hits.filter(({ task }) => suits(task)), ...hits.filter(({ task }) => !suits(task))].map(({ label }) => label);
}

function plannerBackends(runners: ArgContext['runners'], fragment: string): string[] {
  const ids = new Set<string>([...Object.keys(ALL_PROVIDERS), ...runners.map((r) => r.id).filter(isPlannerBackend)]);
  return [...ids].filter((id) => startsWith(id, fragment));
}

/**
 * What the word under the caret may complete to when it is an argument of a
 * built-in command, for the planner chat only: a task view's slash namespace
 * is its runner's (ADR runners/0018), so its callers do not ask. Pure and
 * cheap, since the renderer calls it on every frame.
 *
 * `/key-set`'s first word is the only one it ever completes: the next is a
 * secret key, which no suggestion, hint or stored state may touch.
 */
export function argCompletions(text: string, cursor: number, ctx: ArgContext): ArgCompletion | null {
  if (!text.startsWith('/') || (cursor < text.length && !/\s/.test(text[cursor]))) return null;
  const before = text.slice(0, cursor);
  const head = /^\/(\S+)(\s+)/.exec(before);
  if (!head) return null;
  const command = canonicalCommandName(head[1]);
  if (!findCommand(command)) return null;

  // A runner's name may be two words ("Claude Code"): /login reads all that follows as one.
  const wordStart = command === 'login' ? head[0].length : before.search(/\S*$/);
  const typed = before.slice(wordStart);
  const prior = before.slice(head[0].length, wordStart).split(/\s+/).filter(Boolean);
  const fragment = typed.toLowerCase();
  const first = prior.length === 0;

  let values: string[] = [];
  if (command === 'login') values = first ? runnerIds(ctx.runners, fragment) : [];
  else if (command === 'runners') values = first ? runnerIds(ctx.runners, fragment) : prior.length === 1 ? ['on', 'off'].filter((v) => v.startsWith(fragment)) : [];
  else if (command === 'allowlist') {
    if (first) values = ['set', 'clear'].filter((v) => v.startsWith(fragment));
    else if (prior.length === 1 && (prior[0] === 'set' || prior[0] === 'clear')) values = runnerIds(ctx.runners, fragment);
  } else if (command === 'key-set') values = first ? [...PROVIDER_PRIORITY, 'brave', 'searxng'].filter((v) => v.startsWith(fragment)) : [];
  else if (command === 'planner') values = first ? plannerBackends(ctx.runners, fragment) : [];
  else if (command in FIXED_CHOICES) values = first ? FIXED_CHOICES[command].filter((v) => v.startsWith(fragment)) : [];
  else if (command in TASK_FIRST) {
    if (first) values = taskRefs(command, ctx.tasks, typed);
    else if (command === 'checkpoint' && prior.length === 1) values = ['approve', 'reject'].filter((v) => v.startsWith(fragment));
  }
  return values.length > 0 ? { start: wordStart, values } : null;
}
