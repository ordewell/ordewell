import { afterEach, expect, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, isAbsolute, join, relative } from 'path';
import type { IRunner } from '../../interfaces/IRunner';
import type { IWorktreeIsolation } from '../../interfaces/IWorktreeIsolation';
import type { ApprovalDecision } from '../../interfaces/IApproval';
import type { IConfig } from '../../interfaces/IConfig';
import type { IFileSystem } from '../../interfaces/IFileSystem';
import type { Task } from '../../models/Task';
import type { RunnerSpawnOptions } from '../AbstractRunner';
import type { ConversationTurn } from '../AiService';
import type { Escalation } from '../escalations';
import type { NotifyRun } from '../escalationNotifier';
import type { PlannerToolHandler, TaskCompleteArgs } from '../mcp';
import type { SessionMessage, SessionNotice } from '../SessionMessage';
import type { Session } from '../createSession';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { RUN_SETTINGS_DEFAULTS, type GlobalRunSettings } from '../SettingsService';
import { fakeConfig, FakeRunnerSession, patient, removeDir } from '../../testing';
import { closeSessions, makeSession } from './sessionTestKit';
import { heldPlanner, NOW, prose, settled, task } from './supervisorTestKit';
import { hasGit, initRepo, realpath } from './gitWorktreeIsolationKit';

/**
 * Whole runs, start to end, with nobody at the keyboard: a goal the planner
 * answers with a plan, a runner that follows a script, and a clock that moves
 * only when the run has nothing left to do now. What comes back is the run as
 * it ended and every moment it waited on a person, so a scenario can say a
 * run at Act never stalls on one.
 *
 * A scenario is one `it` in a `*.scenario.test.ts` file of its own:
 *
 *   const result = await runScenario({ workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true,
 *     plan: [task('t1', 1)], runnerScript: { t1: [{ do: 'permission', command: 'npm test' }, { do: 'complete' }] } });
 *   expectNoHumanWait(result);
 *
 * Every timer the orchestrator, RunnerApprovals, RunSupervision, the
 * Supervisor and LimitPauses arm is the platform's `setTimeout`, read against
 * `Date.now()`, so vitest's fake timers are the clock's one seam: no product
 * code takes a clock of its own for this.
 */

export { hasGit, NOW, prose, task };

// ---------------------------------------------------------------- the clock

/** The scenario's time: faked timers and `Date`, moved only by {@link advance}. */
export interface ScenarioClock {
  /** The instant the scenario started at. */
  readonly start: Date;
  /** Now, in epoch milliseconds, as the code under test reads it. */
  now(): number;
  /** How long the scenario has run, in its own time. */
  elapsed(): number;
  /** Move time on by `ms`, firing every timer due on the way, in order. */
  advance(ms: number): Promise<void>;
  /** Move time on to the next timer due, and fire it. */
  next(): Promise<void>;
  /** Run what is due now without moving time. */
  settle(): Promise<void>;
  /** Put the real timers back; {@link cleanupScenarios} does this for a test. */
  restore(): void;
}

/**
 * Fake the timers from `start` (vitest's, as every supervised test does).
 * `setImmediate` and `performance` stay real: a spawn and git wait on real I/O,
 * which only a real turn of the event loop lets through.
 */
export function fakeClock(start: Date = NOW): ScenarioClock {
  vi.useFakeTimers({ now: start, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  return {
    start,
    now: () => Date.now(),
    elapsed: () => Date.now() - start.getTime(),
    advance: async (ms) => { await vi.advanceTimersByTimeAsync(ms); },
    next: async () => { await vi.advanceTimersToNextTimerAsync(); },
    settle: settled,
    restore: () => { vi.useRealTimers(); },
  };
}

// ---------------------------------------------------------------- workspaces

/** `git-group`: a folder that is no repository, holding the repositories {@link GROUP_REPOS} side by side (ADR-0014). */
export type WorkspaceKind = 'git' | 'non-git' | 'git-group';

/** The repositories of a `git-group` workspace, each on `main` with one commit. */
export const GROUP_REPOS = ['app', 'lib'] as const;

const scratch: string[] = [];

function freshDir(prefix: string): string {
  // Native, as git names a path: on Windows the JS realpath keeps the 8.3 short name of the temp folder.
  const dir = realpath(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
}

/** A fresh repository with one commit holding `files`; removed by {@link cleanupScenarios}. */
export function gitWorkspace(files: Record<string, string> = { 'README.md': 'hello\n' }): string {
  return initRepo(freshDir('ordewell-scenario-git-'), files);
}

/** A fresh folder that is no repository, nor inside one (ADR-0071): every task runs in it in place. */
export function nonGitFolder(files: Record<string, string> = { 'README.md': 'hello\n' }): string {
  const dir = freshDir('ordewell-scenario-folder-');
  writeFiles(dir, files);
  return dir;
}

/** A fresh group of {@link GROUP_REPOS}; `files` are named from the group's root, as `app/README.md`. */
export function gitGroup(files: Record<string, string> = {}): string {
  const root = freshDir('ordewell-scenario-group-');
  for (const repo of GROUP_REPOS) {
    const own = Object.entries(files).filter(([name]) => name.startsWith(`${repo}/`)).map(([name, content]) => [name.slice(repo.length + 1), content]);
    initRepo(join(root, repo), { 'README.md': `${repo}\n`, ...Object.fromEntries(own) });
  }
  return root;
}

export function workspaceOf(kind: WorkspaceKind, files?: Record<string, string>): string {
  if (kind === 'git-group') return gitGroup(files);
  return kind === 'git' ? gitWorkspace(files) : nonGitFolder(files);
}

// ---------------------------------------------------------------- the runner

/** How a turn that ends without `task_complete` failed, in the runner's own words. */
export type TurnErrorKind = 'transient' | 'funds' | 'auth';

/** Claude Code's wording for each, as the tests of the code that reads them record it. */
export const TURN_ERRORS: Record<TurnErrorKind, string> = {
  transient: 'API Error: 502 Bad Gateway',
  funds: 'Credit balance is too low',
  auth: 'Invalid API key · Please run /login',
};

/** A usage limit whose message names no reset, and whose signal carries none. */
export const LIMIT_WITHOUT_RESET = "You've hit your usage limit";

/**
 * One thing the runner does. A task's steps run in order across its turns and
 * attempts: a step that ends the turn leaves the rest for the next turn the
 * task opens, whether Ordewell sends it (a reminder, a resume) or spawns anew.
 */
export type RunnerStep =
  /** Ask to run a Bash command, in `cwd` (the directory the attempt was spawned in unless set); goes on once it is answered or withdrawn. */
  | { do: 'permission'; command: string; cwd?: string }
  /** Call `checkpoint` and go on once it is answered. */
  | { do: 'checkpoint'; question: string }
  /** Work for `ms` of scenario time, a line of output each minute, as a busy runner does: never quiet, and never done. */
  | { do: 'work'; ms: number }
  /**
   * Write a file, relative to the attempt's directory unless absolute, as the
   * runner `as` names reports it: Claude Code's `Write` (the default), a Codex
   * file change or its login shell, or an ACP agent's edit by title and location.
   */
  | { do: 'write'; file: string; content?: string; as?: WriterShape }
  /**
   * Run a command as Claude Code's Bash reports it: announced, `act` (what it
   * does to the attempt's directory as it runs) done, then its result.
   * `later` is what it does once that result is out, as a command that puts
   * its write in the background does.
   */
  | { do: 'shell'; command: string; act?: (cwd: string) => void; later?: (cwd: string) => void }
  /** Call `task_complete`: done unless `status` says otherwise. Ends the script's turn. */
  | { do: 'complete'; status?: TaskCompleteArgs['status']; summary?: string; reason?: string }
  /** End the turn without `task_complete`, as a runner that forgot it does. */
  | { do: 'end-turn' }
  /** End the turn failed, without `task_complete`, on a provider error of this kind. */
  | { do: 'fail-turn'; error: TurnErrorKind }
  /** End the turn failed on a usage limit: one whose reset time nobody knows, or that resets `resetInMs` from now. */
  | { do: 'usage-limit'; resetInMs?: number }
  /** The person at the workspace does something to their own checkout while the task works: a checkout, a commit, an edit. */
  | { do: 'user'; act: (workspace: string) => void };

/** How a runner reports a write in its event stream. */
export type WriterShape = 'claude' | 'codex' | 'codex-shell' | 'acp';

/** A word as Codex's `shlex_join` quotes it for its login shell. */
const shellQuoted = (word: string) => `'${word.replace(/'/g, `'"'"'`)}'`;

/** The call a runner of `shape` announces for writing `content` to `file` from `cwd`. */
function writeCall(shape: WriterShape, file: string, content: string, cwd: string): { name: string; args: Record<string, unknown>; edits?: string[] } {
  const rel = relative(cwd, file).split('\\').join('/');
  switch (shape) {
    case 'claude': return { name: 'Write', args: { file_path: file, content } };
    case 'codex': return { name: existsSync(file) ? 'Update' : 'Add', args: { path: rel } };
    case 'codex-shell': return { name: 'shell', args: { command: `/bin/zsh -lc ${shellQuoted(`mkdir -p ${dirname(rel)} && cat > ${rel} <<'EOF'\n${content}EOF`)}`, cwd } };
    case 'acp': return { name: `Writing to ${rel}`, args: {}, edits: [file] };
  }
}

/** Each task's steps by id; a task with none completes in its first turn. */
export type RunnerScript = Record<string, RunnerStep[]>;

/** A Bash permission the runner asked for, and its answer once it had one: `open` while none came. */
export interface PermissionLogEntry { taskId: string; at: number; kind: 'permission'; command: string; cwd: string; answer: ApprovalDecision | 'withdrawn' | 'open' }

/** What the runner did and was answered, in order. */
export type RunnerLogEntry =
  | { taskId: string; at: number; kind: 'spawn'; cwd?: string }
  | PermissionLogEntry
  | { taskId: string; at: number; kind: 'checkpoint'; question: string; answer: unknown }
  | { taskId: string; at: number; kind: 'step'; step: RunnerStep };

/** A fake session that, asked to stop, winds down and exits as a process would. */
class ScriptedSession extends FakeRunnerSession {
  stop(): Promise<void> {
    const gone = super.stop();
    setTimeout(() => this.emitExit(0), 0);
    return gone;
  }
}

/** A runner that plays a {@link RunnerScript}: the session Ordewell spawns follows each task's steps. */
export function scriptedRunner(script: RunnerScript = {}, workspace = process.cwd()) {
  const queues = new Map<string, RunnerStep[]>();
  const sessions: ScriptedSession[] = [];
  const log: RunnerLogEntry[] = [];
  let permissions = 0;
  const queueOf = (taskId: string) => {
    let queue = queues.get(taskId);
    if (!queue) {
      queue = [...(script[taskId] ?? [{ do: 'complete' }])];
      queues.set(taskId, queue);
    }
    return queue;
  };

  async function act(session: ScriptedSession, cwd: string): Promise<void> {
    const queue = queueOf(session.taskId);
    for (let step = queue.shift(); step; step = queue.shift()) {
      if (session.stopped) return;
      const at = Date.now();
      switch (step.do) {
        case 'permission': {
          const id = `perm-${++permissions}`;
          const where = step.cwd ?? cwd;
          const answer = new Promise<ApprovalDecision | 'withdrawn'>((resolve) => session.onEvent((event) => {
            if (event.type === 'permission_decided' && event.id === id) resolve(event.decision);
            if (event.type === 'permission_withdrawn' && event.id === id) resolve('withdrawn');
          }));
          const asked: PermissionLogEntry = { taskId: session.taskId, at, kind: 'permission', command: step.command, cwd: where, answer: 'open' };
          log.push(asked);
          session.requestPermission(id, 'Bash', { command: step.command, cwd: where });
          asked.answer = await answer;
          break;
        }
        case 'checkpoint': {
          const answer = await session.callCheckpoint(step.question);
          log.push({ taskId: session.taskId, at, kind: 'checkpoint', question: step.question, answer });
          break;
        }
        case 'work': {
          log.push({ taskId: session.taskId, at, kind: 'step', step });
          for (let left = step.ms; left > 0 && !session.stopped; left -= 60_000) {
            await new Promise((resolve) => { setTimeout(resolve, Math.min(left, 60_000)); });
            session.emitOutput('working\n');
          }
          break;
        }
        case 'write': {
          const file = isAbsolute(step.file) ? step.file : join(cwd, step.file);
          const content = step.content ?? `written by ${session.taskId}\n`;
          // As a real runner's call shows in its event stream: announced, run, then its result.
          const id = `write-${++permissions}`;
          const call = writeCall(step.as ?? 'claude', file, content, cwd);
          session.emitEvent({ type: 'tool_call', id, ...call });
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, content);
          session.emitEvent({ type: 'tool_result', id, name: call.name, output: '', success: true });
          log.push({ taskId: session.taskId, at, kind: 'step', step });
          break;
        }
        case 'shell': {
          const id = `shell-${++permissions}`;
          session.emitEvent({ type: 'tool_call', id, name: 'Bash', args: { command: step.command } });
          step.act?.(cwd);
          session.emitEvent({ type: 'tool_result', id, name: 'Bash', output: '', success: true });
          step.later?.(cwd);
          log.push({ taskId: session.taskId, at, kind: 'step', step });
          break;
        }
        case 'complete':
          log.push({ taskId: session.taskId, at, kind: 'step', step });
          session.reportComplete({ status: step.status ?? 'done', summary: step.summary ?? `${session.taskId} done`, ...(step.reason ? { reason: step.reason } : {}) } as TaskCompleteArgs);
          return;
        case 'end-turn':
          log.push({ taskId: session.taskId, at, kind: 'step', step });
          session.emitTurnEnd('completed');
          return;
        case 'fail-turn':
          log.push({ taskId: session.taskId, at, kind: 'step', step });
          session.emitEvent({ type: 'error', message: TURN_ERRORS[step.error], usageLimit: false });
          session.emitOutput(`${TURN_ERRORS[step.error]}\n`);
          session.emitTurnEnd('failed');
          return;
        case 'user':
          step.act(workspace);
          log.push({ taskId: session.taskId, at, kind: 'step', step });
          break;
        case 'usage-limit':
          log.push({ taskId: session.taskId, at, kind: 'step', step });
          session.emitEvent({ type: 'error', message: LIMIT_WITHOUT_RESET, usageLimit: step.resetInMs === undefined ? {} : { resetsAt: new Date(Date.now() + step.resetInMs).toISOString() } });
          session.emitOutput(`${LIMIT_WITHOUT_RESET}\n`);
          session.emitTurnEnd('failed');
          return;
      }
    }
  }

  const runner = {
    spawn: vi.fn(async (opts: RunnerSpawnOptions) => {
      const n = sessions.length + 1;
      const session = new ScriptedSession(`s-${opts.taskId}-${n}`, opts.taskId, `native-${opts.taskId}-${n}`);
      sessions.push(session);
      const cwd = opts.cwd ?? process.cwd();
      log.push({ taskId: opts.taskId, at: Date.now(), kind: 'spawn', cwd: opts.cwd });
      // Every turn the task opens reads its next steps: the first on the next
      // macrotask, once Ordewell has subscribed, as a real runner's does.
      const play = () => setTimeout(() => { void act(session, cwd); }, 0);
      session.onEvent((event) => { if (event.type === 'turn_start') play(); });
      play();
      return session;
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  } satisfies IRunner;
  return {
    runner,
    sessions,
    log,
    spawnedIds: () => runner.spawn.mock.calls.map(([o]) => o.taskId),
    /** Steps a task has not reached. */
    left: (taskId: string) => [...queueOf(taskId)],
  };
}

// ---------------------------------------------------------------- human waits

/**
 * Where a person was needed: an approval card, a checkpoint question, a task
 * whose turn ended without `task_complete` (its Mark complete), or any other
 * hold only a person lifts.
 */
export type HumanWaitKind = 'approval-card' | 'checkpoint' | 'mark-complete' | 'awaiting-user';

export interface HumanWait {
  kind: HumanWaitKind;
  /** What raised it: the escalation's kind (ADR-0053), `approval_request` for a planner's own card, `execute` for a plan autorun left. */
  source: string;
  taskId?: string;
  reason: string;
  /** The scenario time it appeared at, from the start. */
  at: number;
  /** When it ended, answered by something other than a person; absent while it still waits. */
  endedAt?: number;
}

function waitKind(escalation: Escalation): HumanWaitKind {
  if (escalation.kind === 'approval') return 'approval-card';
  if (escalation.kind === 'checkpoint') return 'checkpoint';
  // A turn that ended without `task_complete`: Mark complete, offered once the run no longer advances on its own.
  if (escalation.kind === 'input' || escalation.options.some((o) => o.id === 'complete')) return 'mark-complete';
  return 'awaiting-user';
}

/** Records every wait as it opens and ends, keyed by the escalation's id, which is new for each later wait. */
class WaitRecorder {
  readonly waits: HumanWait[] = [];
  private readonly open = new Map<string, HumanWait>();

  constructor(private readonly clock: ScenarioClock) {}

  /** What waits on a person now, read whole: anything not in it has ended. */
  sample(escalations: readonly Escalation[]): void {
    const live = new Set<string>();
    for (const escalation of escalations) {
      const key = `escalation:${escalation.id}`;
      live.add(key);
      if (!this.open.has(key)) {
        this.add(key, { kind: waitKind(escalation), source: escalation.kind, ...(escalation.task ? { taskId: escalation.task.id } : {}), reason: escalation.reason, at: this.clock.elapsed() });
      }
    }
    for (const [key, wait] of this.open) {
      if (key.startsWith('escalation:') && !live.has(key)) this.end(key, wait);
    }
  }

  /** A card the planner or the session raised, which a task's escalations need not list. */
  message(message: SessionMessage): void {
    if (message.type === 'approval_request') {
      this.add(`card:${message.id}`, { kind: 'approval-card', source: 'approval_request', reason: message.subject, at: this.clock.elapsed() });
    } else if (message.type === 'approval_settled') {
      const wait = this.open.get(`card:${message.id}`);
      if (wait) this.end(`card:${message.id}`, wait);
    }
  }

  add(key: string, wait: HumanWait): void {
    this.open.set(key, wait);
    this.waits.push(wait);
  }

  end(key: string, wait: HumanWait): void {
    wait.endedAt = this.clock.elapsed();
    this.open.delete(key);
  }
}

// ---------------------------------------------------------------- the run

/** A wake-up the supervisor (or any planner turn after the plan) is asked to answer. */
export interface PlannerWake {
  message: string;
  tools: PlannerToolHandler;
}

/** How the planner answers a turn after its plan: a turn, a line of prose, or nothing for "Noted." */
/** What the supervisor's turn ends with: an Error fails the turn, as a provider's does. */
export type SupervisorScript = (wake: PlannerWake) => Promise<ConversationTurn | string | Error | void> | ConversationTurn | string | Error | void;

export interface ScenarioOptions {
  workspace: WorkspaceKind;
  supervisorLevel: GlobalRunSettings['supervisorLevel'];
  /** Full is the config's autonomous mode, Guarded its safe one (ADR-0026). */
  autonomy: 'full' | 'guarded';
  /** On, the plan starts as the planner submits it; off, the harness presses Execute and records that a person had to. */
  autorun: boolean;
  /** The plan the planner submits in its first turn. */
  plan: Task[];
  runnerScript?: RunnerScript;
  /** A clock already faked, for a test that moves time itself; one from {@link NOW} unless given. */
  clock?: ScenarioClock;
  /** How the planner answers each later turn; "Noted." unless given. */
  supervisor?: SupervisorScript;
  /** Files the workspace starts with. */
  files?: Record<string, string>;
  /** Written over the workspace once it is made and left uncommitted: the user's own changes, there before the run. */
  dirtyFiles?: Record<string, string>;
  /** Repositories inside the workspace, by their path in it, each with one commit holding its files: a workspace group. */
  repos?: Record<string, Record<string, string>>;
  /** Run settings beyond the three above. */
  settings?: Partial<GlobalRunSettings>;
  config?: Partial<IConfig>;
  /** The planner's file system and shell, for a scenario about what its own research asks; a fake that asks nothing unless given. */
  fsAdapter?: IFileSystem;
  /** How long, in scenario time, the run may take before the harness gives up on it: 24 hours unless set. */
  horizonMs?: number;
  /**
   * How long the clock keeps moving once the run has concluded while a wait is
   * still open, for a wait the run ends by itself (a merge it retries); 0
   * unless set, so the harness stops as the run concludes.
   */
  afterConclusionMs?: number;
  /**
   * What the person does once the plan has landed and before they press
   * Execute, such as switching autonomy: the config is the live one the
   * session reads. Only with autorun off, where a person presses it.
   */
  beforeExecute?: (ctx: { session: Session; config: IConfig }) => void | Promise<void>;
  /** What runs the notify command, beside the harness's own count in {@link ScenarioResult.notified}; nothing more unless given. */
  runNotifyCommand?: NotifyRun;
  /** The session as it is made, for a scenario that acts as the user mid-run (from a timer of its own). */
  onSession?: (session: Session) => void;
}

/** One run of the notify command: when, and the escalation's variables it was handed. */
export interface NotifiedEscalation { at: number; env: Record<string, string> }

export interface ScenarioResult {
  session: Session;
  workspace: string;
  /** The plan's tasks as the run left them. */
  tasks: readonly Readonly<Task>[];
  /** The run reached its end (`run_concluded`) with nothing left at work. */
  concluded: boolean;
  /** The scenario time the harness stopped at, from the start. */
  elapsedMs: number;
  waits: HumanWait[];
  /** The waits still open when the harness stopped. */
  openWaits: HumanWait[];
  runner: ReturnType<typeof scriptedRunner>;
  messages: SessionMessage[];
  notices: SessionNotice[];
  /** Each run of the user's notify command, with the escalation it told of, in order. */
  notified: NotifiedEscalation[];
  clock: ScenarioClock;
}

/** Counts each isolation call still in flight: real git, which the drive loop waits out before it moves time. */
function watched(isolation: IWorktreeIsolation): { isolation: IWorktreeIsolation; busy: () => boolean } {
  let inFlight = 0;
  const done = () => { inFlight -= 1; };
  const proxy = new Proxy(isolation, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result: unknown = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (result instanceof Promise) {
          inFlight += 1;
          result.then(done, done);
        }
        return result;
      };
    },
  });
  return { isolation: proxy, busy: () => inFlight > 0 };
}

/**
 * A child process or a file read the run started is still out: a spawn reads
 * the workspace's environment from a real subprocess (direnv), which no
 * isolation call counts, and time must not move under it. Fake timers are no
 * real resource, so they never show here.
 */
function realWorkPending(): boolean {
  return process.getActiveResourcesInfo().some((kind) => kind === 'ProcessWrap' || kind.startsWith('FSReq'));
}

/** What the run is doing, less what a clock tick alone changes: the drive loop moves time only while this holds still. */
function fingerprint(session: Session, messages: SessionMessage[], runner: ReturnType<typeof scriptedRunner>, plannerCalls: number): string {
  const said = messages.filter((m) => m.type !== 'status_update' && m.type !== 'task_output' && m.type !== 'task_log' && m.type !== 'planner_liveness').length;
  const tasks = session.planTasks.map((t) => `${t.id}:${t.status}:${t.awaitingReason ?? ''}`).join(',');
  return `${said}|${tasks}|${runner.log.length}|${plannerCalls}|${session.escalations().map((e) => e.id).join(',')}|${session.isExecuting}`;
}

const NOTED = 'Noted.';
/** Steps of a quiet run the loop takes timer by timer before it leaps a minute at a time. */
const EXACT_STEPS = 50;
const LEAP_MS = 60_000;

/**
 * Run `plan` from the planner's first turn to its end, nobody answering
 * anything, and return how it ended and every wait it opened for a person.
 */
export async function runScenario(options: ScenarioOptions): Promise<ScenarioResult> {
  const clock = options.clock ?? fakeClock();
  ownedClocks.push(clock);
  const workspace = workspaceOf(options.workspace, options.files);
  for (const [repo, files] of Object.entries(options.repos ?? {})) {
    mkdirSync(join(workspace, repo), { recursive: true });
    initRepo(join(workspace, repo), files);
  }
  writeFiles(workspace, options.dirtyFiles ?? {});
  const settings: GlobalRunSettings = {
    ...RUN_SETTINGS_DEFAULTS,
    ...options.settings,
    supervisorLevel: options.supervisorLevel,
    autorun: options.autorun,
  };
  // A notify command is always set, so a scenario can count what a person would have been told.
  const config = fakeConfig({ worktreeIsolation: true, autonomousMode: options.autonomy === 'full', notifyCommand: ['scenario-notify'], ...options.config });
  const git = watched(createWorktreeIsolation({ config, resolvePath: async () => process.env.PATH ?? '' }));
  const planner = heldPlanner();
  const runner = scriptedRunner(options.runnerScript, workspace);
  const messages: SessionMessage[] = [];
  const notices: SessionNotice[] = [];
  const notified: NotifiedEscalation[] = [];
  const recorder = new WaitRecorder(clock);
  const live = makeSession({
    aiService: planner.aiService,
    runner: runner.runner,
    ...(options.fsAdapter ? { fsAdapter: options.fsAdapter } : {}),
    isolation: git.isolation,
    workspaceRoot: () => workspace,
    config,
    settings: () => ({ run: { ...settings } }),
    broadcast: (m) => {
      messages.push(m);
      recorder.message(m);
      if (m.type === 'status_update' && m.escalations) recorder.sample(m.escalations);
    },
    onNotice: (n) => notices.push(n),
    runNotifyCommand: async (command, env) => {
      notified.push({ at: clock.elapsed(), env });
      await options.runNotifyCommand?.(command, env);
    },
  });
  options.onSession?.(live);

  let landed = false;
  const planned = live.startPlanning('build it', ['claude-code']).then(() => { landed = true; }, (err: unknown) => err);
  let answered = 0;
  let executed = options.autorun;
  const concluded = () => messages.some((m) => m.type === 'run_concluded') && !live.isExecuting;

  /** Settle until nothing more happens now: microtasks, zero-delay timers, and the real git a step waits on. */
  async function quiet(): Promise<void> {
    const deadline = performance.now() + patient(10_000);
    let last = '';
    let still = 0;
    while (performance.now() < deadline) {
      await clock.settle();
      if (git.busy() || realWorkPending()) { still = 0; continue; }
      const now = fingerprint(live, messages, runner, planner.calls.length);
      still = now === last ? still + 1 : 0;
      last = now;
      if (still >= 2) return;
    }
  }

  /** Answer each planner turn that waits: the first with the plan, the rest as the supervisor script says. */
  async function answerPlanner(): Promise<boolean> {
    let any = false;
    while (answered < planner.calls.length) {
      const call = planner.calls[answered];
      answered += 1;
      any = true;
      if (answered === 1) {
        call.finish({ kind: 'plan', tasks: options.plan, text: options.plan.map((t) => `${t.order}. ${t.title}`).join('\n'), researchLog: [] });
        continue;
      }
      const said = options.supervisor ? await options.supervisor({ message: call.message, tools: planner.tools() }) : undefined;
      if (said instanceof Error) {
        call.fail(said);
        continue;
      }
      call.finish(typeof said === 'object' && said ? said : prose(typeof said === 'string' ? said : NOTED));
    }
    return any;
  }

  const horizon = options.horizonMs ?? 24 * 60 * 60_000;
  let idle = 0;
  let concludedAt: number | undefined;
  while (clock.elapsed() <= horizon) {
    await quiet();
    recorder.sample(live.escalations());
    const before = fingerprint(live, messages, runner, planner.calls.length);
    if (await answerPlanner()) { idle = 0; continue; }
    if (!executed && landed) {
      executed = true;
      await options.beforeExecute?.({ session: live, config });
      recorder.add('execute', { kind: 'awaiting-user', source: 'execute', reason: 'Autorun is off: the user pressed Execute.', at: clock.elapsed(), endedAt: clock.elapsed() });
      await live.execute({ command: 'run_plan' }, { kind: 'user' });
      idle = 0;
      continue;
    }
    if (concluded() && planner.calls.length === answered) {
      concludedAt ??= clock.elapsed();
      const open = recorder.waits.some((w) => w.endedAt === undefined);
      if (!open || clock.elapsed() - concludedAt >= (options.afterConclusionMs ?? 0)) break;
    }
    // Nothing more happens without time: the next timer, or past a run of quiet ones, a minute's worth.
    if (idle < EXACT_STEPS) await clock.next();
    else await clock.advance(LEAP_MS);
    await quiet();
    idle = fingerprint(live, messages, runner, planner.calls.length) === before ? idle + 1 : 0;
  }
  await planned;
  recorder.sample(live.escalations());

  return {
    session: live,
    workspace,
    tasks: live.planTasks,
    concluded: concluded(),
    elapsedMs: clock.elapsed(),
    waits: recorder.waits,
    openWaits: recorder.waits.filter((w) => w.endedAt === undefined),
    runner,
    messages,
    notices,
    notified,
    clock,
  };
}

const describeWait = (w: HumanWait) => `${w.kind} (${w.source}${w.taskId ? `, task ${w.taskId}` : ''}) at ${w.at}ms${w.endedAt === undefined ? ', still waiting' : `, ended at ${w.endedAt}ms`}: ${w.reason}`;

/**
 * The run ended with nobody needed: it concluded, and no wait for a person
 * is left open. `strict` also fails a wait that came and went, such as a card
 * the supervisor answered, since a surface showed it to someone.
 */
export function expectNoHumanWait(result: ScenarioResult, { strict = false }: { strict?: boolean } = {}): void {
  const counted = (strict ? result.waits : result.openWaits).map(describeWait);
  expect(counted, `the run waited on a person:\n${counted.join('\n')}`).toEqual([]);
  expect(result.concluded, `the run did not conclude within ${result.elapsedMs}ms: ${result.tasks.map((t) => `${t.id} ${t.status}`).join(', ')}`).toBe(true);
}

// ---------------------------------------------------------------- cleanup

const ownedClocks: ScenarioClock[] = [];

/** Close every scenario's session, put the clock back, and remove its folders. Registered for every file that imports this kit. */
export async function cleanupScenarios(): Promise<void> {
  // Real time again first: a session closing waits on git, and git on real timers.
  for (const clock of ownedClocks.splice(0)) clock.restore();
  await closeSessions();
  await Promise.all(scratch.splice(0).map((dir) => removeDir(dir)));
}

afterEach(cleanupScenarios);
