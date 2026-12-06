import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'fs';
import { rm } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { format } from 'util';
import {
  applyTaskOps,
  BufferedTaskOutputSource,
  createTask,
  createWorktreeIsolation,
  PROVIDER_RUNNER_IDS,
  supportsTaskMode,
  TaskOrchestrator,
  type INotification,
  type IRunner,
  type Task,
} from '@ordewell/core';
import { fakeConfig, FakeRunnerSession, homeEnv, setEnv } from '@ordewell/core/testing';
import { ADDED, DEMO_GOAL, DEMO_REPO_FILES, PLANNED, STAND_INS, type DemoTask, type StandInKey } from './demoScript';
import { closing, eventLine, opening, painter, planLines, runForReal, SCRIPTED, standInLabel, type Painter, type PlanRow, type ResultRow } from './demoView';

/**
 * `ordewell demo` (ADR-0079): a scripted run anyone can watch, with only Node
 * and git. The plan engine, scheduler, loop and worktree isolation are core's
 * own `TaskOrchestrator`, in this process; only the runners are scripted.
 */

export interface DemoOut {
  isTTY?: boolean;
  write(text: string): unknown;
}

export interface DemoOptions {
  out?: DemoOut;
  err?: DemoOut;
  /** How long each scripted pause takes, as a share of its written length: 1 plays at the speed meant to be watched, 0 runs as fast as git allows. */
  pace?: number;
  /** Where the throwaway directory goes; the system's temp directory by default. */
  tmpRoot?: string;
  /** Aborted, the run stops, everything it made is removed, and it resolves 130. */
  signal?: AbortSignal;
  /** Colour on a terminal unless NO_COLOR is set. */
  colour?: boolean;
}

/** `git merge-tree --write-tree`, which worktree isolation lands with. */
const MINIMUM_GIT: readonly [number, number] = [2, 38];
const GIT_PAGE = '(https://git-scm.com/downloads) and run `ordewell demo` again.';
/** Far past a run at full pace: only a demo that stopped making progress reaches it. */
const GIVE_UP_MS = 5 * 60_000;

export async function handleDemo(_args: string[]): Promise<void> {
  const abort = new AbortController();
  const interrupted = () => abort.abort();
  process.once('SIGINT', interrupted);
  try {
    process.exitCode = await runDemo({ signal: abort.signal });
  } finally {
    process.off('SIGINT', interrupted);
  }
}

/** What `git --version` says is too old or missing, or null when the demo can run. */
export function gitProblem(version: string | null): string | null {
  if (version === null) return `ordewell demo needs git, and no git was found on PATH. Install git ${GIT_PAGE}`;
  const match = /(\d+)\.(\d+)/.exec(version);
  const [major, minor] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
  const [needMajor, needMinor] = MINIMUM_GIT;
  if (major > needMajor || (major === needMajor && minor >= needMinor)) return null;
  return `ordewell demo needs git ${needMajor}.${needMinor} or newer; this one is ${match ? `${major}.${minor}` : 'unrecognised'}. Update git ${GIT_PAGE}`;
}

function gitVersion(): string | null {
  const result = spawnSync('git', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return result.error || result.status !== 0 ? null : result.stdout.trim();
}

export async function runDemo(options: DemoOptions = {}): Promise<number> {
  const out = options.out ?? process.stdout;
  const err = options.err ?? process.stderr;
  if (!out.isTTY) {
    err.write(`ordewell demo plays a run to watch, and needs an interactive terminal: run it in your terminal itself, not piped or in CI. ${SCRIPTED}\n`);
    return 1;
  }
  const problem = gitProblem(gitVersion());
  if (problem) {
    err.write(`${problem}\n`);
    return 1;
  }
  const p = painter(options.colour ?? !process.env.NO_COLOR);
  const print = (lines: readonly string[]) => { out.write(`${lines.join('\n')}\n`); };
  print(opening(p, DEMO_GOAL));

  const root = realpathSync.native(mkdtempSync(join(options.tmpRoot ?? tmpdir(), 'ordewell-demo-')));
  const engineLog: string[] = [];
  let restore: () => void = () => undefined;
  let code: number;
  try {
    restore = isolateProcess(root, engineLog);
    code = await play({ root, p, print, pace: options.pace ?? 1, signal: options.signal });
  } catch (error) {
    code = options.signal?.aborted ? 130 : 1;
    if (code === 1) {
      err.write(`\nThe demo stopped: ${(error as Error)?.message ?? error}\n`);
      if (engineLog.length) err.write(`What the engine said last:\n${engineLog.slice(-15).map((line) => `  ${line}`).join('\n')}\n`);
    }
  } finally {
    restore();
  }
  let removed = 'The throwaway repository is deleted.';
  try {
    // Windows may hold a file a moment after the process that wrote it ends.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    removed = `The throwaway repository could not be deleted (${(error as Error)?.message ?? error}): remove ${root} by hand.`;
    code = code === 0 ? 1 : code;
  }
  print(['', code === 130 ? `Stopped. ${removed}` : removed, ...runForReal(p, process.platform)]);
  return code;
}

/**
 * The run touches nothing of the user's: a home of its own, no global or
 * system git config, and core's console chatter kept off the screen. Undone
 * when the demo ends, which matters only to a caller that goes on running.
 */
function isolateProcess(root: string, engineLog: string[]): () => void {
  const home = join(root, 'home');
  mkdirSync(home);
  const gitconfig = join(home, '.gitconfig');
  writeFileSync(gitconfig, '');
  const restoreEnv = setEnv({
    ...homeEnv(home),
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_OBJECT_DIRECTORY: undefined,
    GIT_COMMON_DIR: undefined,
  });
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const saved = methods.map((method) => [method, console[method]] as const);
  for (const method of methods) console[method] = (...args: unknown[]) => { engineLog.push(format(...args)); };
  return () => {
    for (const [method, fn] of saved) console[method] = fn;
    restoreEnv();
  };
}

interface Play {
  root: string;
  p: Painter;
  print: (lines: readonly string[]) => void;
  pace: number;
  signal?: AbortSignal;
}

async function play({ root, p, print, pace, signal }: Play): Promise<number> {
  const started = Date.now();
  const say = (text: string) => print([eventLine(p, Date.now() - started, text)]);
  const pause = (ms: number) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('stopped')); return; }
    const stop = () => { clearTimeout(timer); reject(new Error('stopped')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms * pace);
    signal?.addEventListener('abort', stop, { once: true });
  });

  const repo = join(root, 'repo');
  seedRepository(repo);

  // A task names a runner with a connector or the engine refuses to start it,
  // so each stand-in borrows a built-in runner's id; the scripted runner below
  // starts none of them, and no id is ever shown (ADR-0079).
  const keys = Object.keys(STAND_INS) as StandInKey[];
  const runnerIds: string[] = keys.map((_, i) => PROVIDER_RUNNER_IDS[i]);
  if (runnerIds.some((id) => !id || !supportsTaskMode(id))) throw new Error('no runner id to borrow for the scripted runners');
  const idOf = (key: StandInKey) => runnerIds[keys.indexOf(key)];
  const nameOfRunner = new Map<string, string>(keys.map((key, i) => [runnerIds[i], STAND_INS[key].name]));
  const unborrow = (text: string) => text.replace(/\(([^()]+)\)/g, (whole, id: string) => (nameOfRunner.has(id) ? `(${standInLabel(nameOfRunner.get(id)!)})` : whole));

  // The engine's own notices, but for the starts and ends the demo's lines already show. Once
  // stopped, none: what the engine says it keeps goes with the throwaway repository.
  const notice = (mark: string) => (message: string) => {
    if (signal?.aborted || /^Task ".*" (started|continued|completed)/.test(message) || /^All tasks completed/.test(message)) return;
    say(`${mark} ${unborrow(message)}`);
  };
  const scripts = new Map<string, DemoTask>(PLANNED.map((task) => [task.id, task]));
  const orchestrator = compose(repo, scriptedRunner(scripts, (taskId) => orchestrator.storeInstance.get(taskId), say, pause, p), {
    info: notice(p.dim('ordewell ›')),
    warn: notice(p.yellow('ordewell ›')),
    error: notice(p.red('ordewell ›')),
    confirm: async () => undefined,
  });

  say(`${p.teal('scripted planner ›')} reads package.json, README.md and src/`);
  await pause(2500);
  const planned = PLANNED.map((task, i) => createTask({
    id: task.id, order: i + 1, title: task.title, description: task.prompt, prompt: task.prompt,
    dependencies: task.dependencies, assignedRunner: idOf(task.standIn), ...(task.loop ? { loop: task.loop } : {}),
  }));
  say(`${p.teal('scripted planner ›')} proposes a plan of ${planned.length} tasks:`);
  print(planLines(p, planRows(planned, scripts)));
  await pause(6000);

  say(`${p.teal('you (scripted) ›')} edit the plan before it runs: add "${ADDED.title}" after #3 and #4`);
  const edit = applyTaskOps(planned, [{
    op: 'add',
    task: { title: ADDED.title, description: ADDED.prompt, prompt: ADDED.prompt, dependencies: ADDED.dependencies, assignedRunner: idOf(ADDED.standIn) },
  }], runnerIds);
  if (!edit.ok) throw new Error(`the scripted edit was refused: ${edit.errors.join('; ')}`);
  const added = edit.tasks.find((task) => task.title === ADDED.title);
  if (!added) throw new Error('the scripted edit added no task');
  scripts.set(added.id, ADDED);
  print(planLines(p, planRows(edit.tasks, scripts)));
  await pause(4000);

  say(`${p.teal('you (scripted) ›')} /run  ${p.dim('(three tasks start at once, each in its own git worktree)')}`);
  const done = settled(orchestrator, signal);
  // Awaited below; a stop before then must not surface as an unhandled rejection.
  done.catch(() => undefined);
  let integrationBranch = '';
  orchestrator.subscribe({
    onIsolationHandoff: (handoff) => { integrationBranch = handoff.repos[0]?.integrationBranch ?? integrationBranch; },
    onTaskSettled: ({ taskId }) => {
      const task = orchestrator.storeInstance.get(taskId);
      if (task) say(settledLine(p, task, repo));
    },
  });
  orchestrator.loadPlan(edit.tasks, runnerIds);
  await orchestrator.approveReview();
  await done;

  const integration = integrationBranch || integrationBranchIn(repo);
  say(`${p.teal('you (scripted) ›')} /merge  ${p.dim(`(Merge all: ${integration} into main)`)}`);
  const merged = await orchestrator.mergeRun();
  if (merged.outcome !== 'merged') throw new Error(`Merge all did not merge (${merged.outcome})`);
  await pause(1500);

  const rows: ResultRow[] = orchestrator.storeInstance.allTasks.map((task) => resultRow(task, scripts.get(task.id)));
  print(closing(p, {
    rows,
    integrationBranch: integration,
    mainLog: git(repo, 'log', '--no-merges', '--topo-order', '--format=%h %s', 'main').split('\n').filter(Boolean),
    elapsedMs: Date.now() - started,
  }));
  return rows.every((row) => row.passed) ? 0 : 1;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function seedRepository(repo: string): void {
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Ordewell demo');
  git(repo, 'config', 'user.email', 'demo@ordewell.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  for (const [file, content] of Object.entries(DEMO_REPO_FILES)) {
    const at = join(repo, ...file.split('/'));
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, content);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'Start tinyslug');
}

function compose(repo: string, runner: IRunner, notifications: INotification): TaskOrchestrator {
  // core's complete config for a run with no planner: no key or model is read.
  const config = fakeConfig({ worktreeIsolation: true, maxParallelSessions: 3 });
  return TaskOrchestrator.compose({
    config,
    notifications,
    runner,
    output: new BufferedTaskOutputSource(),
    isolation: createWorktreeIsolation({ config }),
    workspaceRoot: () => repo,
  });
}

/** Resolves once the run has nothing left to do; rejects when it waits on a person, stops, or stalls. */
function settled(orchestrator: TaskOrchestrator, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the run made no progress')), GIVE_UP_MS);
    const end = (error?: Error) => {
      clearTimeout(timer);
      unsubscribe();
      if (error) {
        orchestrator.stop();
        reject(error);
      } else resolve();
    };
    const unsubscribe = orchestrator.subscribe({
      onExecutionComplete: () => end(),
      onWaitingOnUser: () => end(new Error('the run is waiting on a person, which a scripted run never should')),
    });
    signal?.addEventListener('abort', () => end(new Error('stopped')), { once: true });
  });
}

function scriptedRunner(
  scripts: ReadonlyMap<string, DemoTask>,
  taskOf: (taskId: string) => Task | undefined,
  say: (text: string) => void,
  pause: (ms: number) => Promise<void>,
  p: Painter,
): IRunner {
  let sessions = 0;
  return {
    activeCount: 0,
    stop: async () => undefined,
    stopAll: () => undefined,
    spawn: async (opts) => {
      const script = scripts.get(opts.taskId);
      if (!script) throw new Error(`no script for task ${opts.taskId}`);
      sessions += 1;
      const session = new FakeRunnerSession(`demo-${sessions}`, opts.taskId, null);
      const name = STAND_INS[script.standIn].name;
      const task = taskOf(opts.taskId);
      const round = task?.loop ? ` round ${task.loopRound ?? 1} of ${task.loop.maxRounds}` : '';
      say(`${p.teal('▶')} #${task?.order ?? '?'} ${script.title}${round}  ${p.dim(`${standInLabel(name)} · worktree on ${git(opts.cwd, 'branch', '--show-current') || 'a detached HEAD'}`)}`);
      void (async () => {
        try {
          for (const step of script.script.steps(opts.cwd)) {
            say(`    ${p.dim(`${name} ›`)} ${step.say}`);
            await pause(step.pauseMs);
            step.act?.(opts.cwd);
          }
          const report = script.script.report(opts.cwd);
          say(`    ${p.dim(`${name} ›`)} task_complete: ${report.status}, "${report.status === 'done' ? report.summary : report.reason ?? report.summary}"`);
          session.reportComplete(report);
        } catch {
          // Stopped, and its worktree with it: the run is over.
        }
      })();
      return session;
    },
  };
}

function planRows(tasks: readonly Task[], scripts: ReadonlyMap<string, DemoTask>): PlanRow[] {
  const orderOf = (id: string) => tasks.find((task) => task.id === id)?.order ?? 0;
  return [...tasks].sort((a, b) => a.order - b.order).map((task) => {
    const script = scripts.get(task.id);
    const standIn = script ? STAND_INS[script.standIn].name : '?';
    return {
      order: task.order,
      title: task.title,
      standIn,
      after: task.dependencies.map(orderOf).filter((n) => n > 0),
      ...(task.loop ? { loop: { body: task.loop.body.map(orderOf), maxRounds: task.loop.maxRounds } } : {}),
    };
  });
}

function settledLine(p: Painter, task: Task, repo: string): string {
  const round = task.loop ? ` round ${task.loopRound ?? 1} of ${task.loop.maxRounds}` : '';
  const head = `#${task.order} ${task.title}`;
  if (task.status === 'completed') {
    const landed = landedOn(repo, task.handoff?.commit?.subject);
    return `${p.green('✓')} ${head}${round}${round ? ' passed' : ' done'}  ${p.dim(`verdict from its task_complete report${landed ? ` · landed on ${landed}` : ''}`)}`;
  }
  if (task.status === 'failed') {
    const reason = task.handoff?.findings?.[0]?.title ?? task.verdict?.reason ?? 'it reported failed';
    return `${p.red('✗')} ${head}${round} failed: ${reason}`;
  }
  return `${p.yellow('•')} ${head}: ${task.status}`;
}

function integrationBranchIn(repo: string): string {
  return git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ordewell/*/integration').split('\n')[0] ?? '';
}

/** The integration branch, when its history holds a commit of this subject: what the screen says landed, git shows. */
function landedOn(repo: string, subject: string | undefined): string {
  if (!subject) return '';
  try {
    const branch = integrationBranchIn(repo);
    return branch && git(repo, 'log', '--format=%s', branch).split('\n').includes(subject) ? branch : '';
  } catch {
    return '';
  }
}

function resultRow(task: Task, script: DemoTask | undefined): ResultRow {
  const passed = task.status === 'completed';
  const evidence = task.loop
    ? `${passed ? 'passed' : 'failed'} in round ${task.loopRound ?? 1} of ${task.loop.maxRounds}: the tests on its branch`
    : passed ? 'reported done' : `ended ${task.status}`;
  return { order: task.order, title: task.title, standIn: script ? STAND_INS[script.standIn].name : '?', passed, evidence };
}
