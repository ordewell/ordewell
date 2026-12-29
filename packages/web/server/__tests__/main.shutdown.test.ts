import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { afterAll, beforeAll, describe, it, vi, type TestContext } from 'vitest';
import {
  createTask, LEASE_STALE_MS, resumeOwed, saveSession,
  type LegacyPlanState, type ResumeRunResponse, type SessionHeld, type SurfacePlan, type Task,
} from '@ordewell/core';
import { patient, removeDir, unusedPort } from '@ordewell/core/testing';
import { daemonBuild, daemonBuildFailure } from './daemonBuild';

/*
 * A daemon that is shut down with a run at work, as quitting or updating the
 * desktop app and `ordewell stop --server` do, then started again (ADR-0081).
 * The daemon, its routes, the run, git and the script are real; what a vendor
 * would answer is scripted by the preload below, which also notes each start.
 */

let built = '';

// Its own copy of the bundle: `main.startup.test.ts` rebuilds the package's while this runs.
beforeAll(() => {
  built = mkdtempSync(join(tmpdir(), 'ordewell-shutdown-build-'));
  const build = daemonBuild();
  try {
    execFileSync(build.file, [...build.args, '--out-dir', built], { cwd: build.cwd, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  } catch (error) {
    throw daemonBuildFailure(error);
  }
}, patient(60_000));
afterAll(() => removeDir(built));

type OnTestFinished = TestContext['onTestFinished'];

const SESSION = 'session-shutdown';

/** What the daemon under test runs in place of a coding agent and a subplanner; each start is one line of `starts`. */
function preload(file: string, starts: string): void {
  writeFileSync(file, [
    `const core = require(${JSON.stringify(require.resolve('@ordewell/core'))});`,
    `const { FakeRunnerSession } = require(${JSON.stringify(require.resolve('@ordewell/core/testing'))});`,
    `const { appendFileSync } = require('fs');`,
    'core.RunnerInstallation.prototype.plannerUsability = async () => ({ usable: true });',
    'core.RunnerInstallation.prototype.filterInstalled = async (runners) => runners;',
    'let count = 0;',
    'core.StructuredRunner.prototype.spawn = async function (opts) {',
    `  appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ task: opts.taskId, resumes: opts.resumeSessionId ?? null }) + '\\n');`,
    '  const session = new FakeRunnerSession(`fake-${process.pid}-${++count}`, opts.taskId, `native-${opts.taskId}`);',
    '  setTimeout(() => {',
    "    if (opts.taskId === 'names' && !opts.resumeSessionId) {",
    "      const args = ['config', 'user.name', 'Ordewell Agent'];",
    "      session.emitEvent({ type: 'tool_call', id: 'c1', name: 'Bash', args: { command: 'git config user.name \\'Ordewell Agent\\'' } });",
    "      require('child_process').execFileSync('git', args, { cwd: opts.cwd });",
    '    }',
    "    session.emitEvent({ type: 'assistant_text_delta', runId: 'r1', text: 'Working on it' });",
    "    if (opts.taskId.startsWith('asks')) void session.callCheckpoint('Which region?').catch(() => undefined);",
    '  }, 20);',
    '  return session;',
    '};',
    'core.StructuredRunner.prototype.stop = async () => undefined;',
    'core.StructuredRunner.prototype.stopAll = () => undefined;',
    // A subplanner plans one task, and is not heard from again.
    'for (const Service of [core.OpenAiService, core.CliAgentAiService]) {',
    '  Service.prototype.plannerToolsAttached = () => true;',
    '  Service.prototype.startConversation = async (req) => {',
    // Reopened after a restart, it has its plan already.
    "    if ((req.initialMessage ?? '').includes('Ordewell restarted')) return { kind: 'message', text: 'Going on.', researchLog: [] };",
    "    const reply = await req.plannerTools.handler.submitPlan({ tasks: [{ id: 'nested', order: 1, title: 'Nested', description: 'n', type: 'ai', prompt: 'write it', sliceType: 'AFK', autonomy: 'AFK', dependencies: [] }] }, { signal: new AbortController().signal });",
    `    if (reply.isError) appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ task: 'refused: ' + reply.text, resumes: null }) + '\\n');`,
    "    return { kind: 'message', text: 'Planned.', researchLog: [] };",
    '  };',
    "  Service.prototype.continueConversation = async () => ({ kind: 'message', text: 'Going on.', researchLog: [] });",
    '}',
  ].join('\n'));
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });

function repo(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-shutdown-')));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'T');
  git(root, 'config', 'user.email', 't@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, '.gitignore'), '.ordewell/\nran.txt\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial');
  return root;
}

const WAIT = { timeout: patient(20_000), interval: 50 };

/** Whether the system says a process has this pid, asked here and not of the product's own probe, which is under test. */
function pidAnswers(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** One workspace, and the daemons that run over it one after the other. */
function machine(onTestFinished: OnTestFinished) {
  const workspace = repo();
  const scratch = mkdtempSync(join(tmpdir(), 'ordewell-shutdown-daemon-'));
  const starts = join(scratch, 'starts.jsonl');
  const probes = join(scratch, 'probes.cjs');
  writeFileSync(starts, '');
  preload(probes, starts);
  const settings = join(scratch, 'settings.json');
  writeFileSync(settings, JSON.stringify({ supervisorLevel: 'off', autonomousMode: true, delegationTokens: 5_000_000, delegationConfirmed: true, enabledRunners: ['claude-code'] }));
  // Last in, first out: each daemon goes before its folders.
  onTestFinished(async () => { await removeDir(workspace); await removeDir(scratch); });

  const started = () => readFileSync(starts, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { task: string; resumes: string | null });

  async function daemon() {
    const port = await unusedPort();
    const pidFile = join(scratch, `daemon-${port}.pid`);
    const webRoot = resolve(__dirname, '../..');
    const child: ChildProcess = spawn(process.execPath, ['--require', probes, join(built, 'main.js'), '--port', String(port), '--pid-file', pidFile, '--desktop-app'], {
      cwd: scratch,
      env: {
        ...process.env,
        // The bundle sits outside the package, so what it leaves external is named here.
        NODE_PATH: [join(webRoot, 'node_modules'), resolve(webRoot, '../../node_modules')].join(delimiter),
        ORDEWELL_SETTINGS_PATH: settings, ORDEWELL_MAX_PARALLEL: '12', ORDEWELL_DIRENV: '0', AI_PROVIDER: 'claude-code',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const closed = new Promise<void>((done) => child.once('close', () => done()));
    onTestFinished(async () => { child.kill('SIGKILL'); await closed; });
    await vi.waitFor(() => { if (!existsSync(pidFile)) throw new Error(`the daemon is not listening: ${stderr}`); }, WAIT);
    const token = readFileSync(join(homedir(), '.ordewell', `server-${port}.token`), 'utf8').trim();
    const call = async <T>(method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> => {
      const res = await fetch(`http://127.0.0.1:${port}/api/${route}${route.includes('?') ? '&' : '?'}workspace=${encodeURIComponent(workspace)}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      if (!res.ok) {
        const held = text.includes('"session_held"') ? (JSON.parse(text) as { sessionHeld: SessionHeld }).sessionHeld : undefined;
        throw Object.assign(new Error(`${method} ${route}: ${res.status} ${text}\n${stderr}`), { held });
      }
      return JSON.parse(text) as T;
    };
    /** The session as this daemon holds it, taken up from disk by the first call. */
    const load = async () => (await call<{ plan: SurfacePlan }>('POST', `sessions/${SESSION}/load`)).plan.tasks as Task[];
    return {
      pid: child.pid!,
      call,
      load,
      /**
       * {@link load}, where the daemon that held the session was killed. Its pid
       * may have been handed on, as Windows soon does, and while it answers the
       * lease stands until its heartbeat is stale (ADR-0049 L3): that alone is
       * waited out. A refusal for a pid that is gone, or for a runner left
       * behind, is the fault this test is here to find.
       */
      loadAfterKill: async (killed: number) => {
        const stale = Date.now() + LEASE_STALE_MS + patient(5_000);
        for (let gone = 0; ;) {
          try {
            return await load();
          } catch (error) {
            const { held } = error as { held?: SessionHeld };
            if (held?.holder.pid !== killed || held.orphanedRunners || Date.now() > stale) throw error;
            if (pidAnswers(killed)) await new Promise((tick) => setTimeout(tick, 500));
            // Asked once more at once: whoever had the pid may have ended since the refusal.
            else if (++gone === 2) throw error;
          }
        }
      },
      /** As the desktop app and `ordewell stop --server` end it: the daemon's own shutdown. */
      shutDown: async () => { await call('POST', 'server/shutdown'); await closed; },
      /** As a shutdown the operating system, or an impatient parent, kills part-way. */
      shutDownCutShort: async () => {
        void call('POST', 'server/shutdown').catch(() => undefined);
        await new Promise((tick) => setTimeout(tick, 5));
        child.kill('SIGKILL');
        await closed;
      },
      /** As a crash or a power cut ends it. */
      kill: async () => { child.kill('SIGKILL'); await closed; },
    };
  }
  return { workspace, started, daemon };
}

const task = (id: string, order: number, over: Partial<Task> = {}): Task =>
  ({ ...createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, assignedRunner: 'claude-code', taskMode: 'acceptEdits' }), ...over });

/** A script that says it ran, then outlasts the test; it ends by itself, should a kill of the daemon ever leave it behind. */
const LONG_SCRIPT = "require('fs').appendFileSync('ran.txt', 'ran\\n'); setTimeout(() => {}, 120000)";

/** One task of every kind a shutdown can find. */
const everyKind = (): Task[] => [
  task('ai', 1),
  task('script', 2, { type: 'script', prompt: undefined, taskMode: undefined, commands: [[process.execPath, '-e', LONG_SCRIPT]] }),
  task('ops', 3, { ops: true }),
  task('stopped', 4),
  task('asks', 5),
  task('asks-ops', 6, { ops: true }),
  createTask({ id: 'delegated', order: 7, title: 'Task delegated', type: 'delegated', goal: 'Write a', budget: { tokens: 2_000_000 }, protectedPaths: ['.gitignore'], assignedRunner: 'claude-code' }),
  task('waits', 8, { dependencies: ['ai'] }),
];

const statuses = (tasks: readonly Task[]) => Object.fromEntries(tasks.map((t) => [t.id, t.awaitingReason ? `${t.status}/${t.awaitingReason}` : t.status]));

describe.concurrent('a git name a task\'s agent set, when the daemon goes under it', () => {
  it.for(['shutDown', 'kill'] as const)('%s: the person\'s own is back, at the latest as the next daemon opens the session', { timeout: patient(90_000) }, async (end, { expect, onTestFinished }) => {
    const { workspace, daemon } = machine(onTestFinished);
    const name = () => git(workspace, 'config', '--local', 'user.name').toString().trim();
    const now = new Date().toISOString();
    saveSession({ tasks: [task('names', 1)], generatedAt: now, lastUpdated: now, status: 'approved', runners: ['claude-code'] } as LegacyPlanState, 'the goal', workspace, SESSION);
    const first = await daemon();
    await first.load();
    await first.call('POST', `plans/${SESSION}/execute`);
    await vi.waitFor(() => expect(name()).toBe('Ordewell Agent'), WAIT);

    await first[end]();

    if (end === 'kill') {
      expect(name()).toBe('Ordewell Agent');
      await (await daemon()).loadAfterKill(first.pid);
    }
    await vi.waitFor(() => expect(name()).toBe('T'), WAIT);
  });
});

describe.concurrent('a run at work when its daemon goes', () => {
  // However it goes, the next daemon finds the same run: a quit is no better known than a crash, and no worse.
  it.for(['shutDown', 'kill', 'shutDownCutShort'] as const)('%s: reads as cut, and Resume run goes on with it, running no script and no ops task again', { timeout: patient(90_000) }, async (end, { expect, onTestFinished }) => {
    const { workspace, started, daemon } = machine(onTestFinished);
    const now = new Date().toISOString();
    const plan = { tasks: everyKind(), generatedAt: now, lastUpdated: now, status: 'approved', runners: ['claude-code'] } as LegacyPlanState;
    saveSession(plan, 'the goal', workspace, SESSION);
    const scriptRuns = () => readFileSync(join(workspace, 'ran.txt'), 'utf8');
    const first = await daemon();
    await first.load();
    await first.call('POST', `plans/${SESSION}/execute`);
    await vi.waitFor(() => {
      expect(started().map((s) => s.task).sort()).toEqual(['ai', 'asks', 'asks-ops', 'nested', 'ops', 'stopped']);
      expect(scriptRuns()).toBe('ran\n');
    }, WAIT);
    await vi.waitFor(async () => expect(statuses(await first.load())).toMatchObject({ asks: 'awaiting_user/checkpoint', 'asks-ops': 'awaiting_user/checkpoint' }), WAIT);
    await first.call('POST', `plans/${SESSION}/execute-command`, { command: 'stop_task', task: 'stopped' });
    // What a kill may lose: the last second's saves. A shutdown makes them itself.
    if (end !== 'shutDown') await new Promise((tick) => setTimeout(tick, 1500));
    await first[end]();

    const second = await daemon();
    // A shutdown let the session go; a kill, even one part-way through a shutdown, may not have.
    const restored = await (end === 'shutDown' ? second.load() : second.loadAfterKill(first.pid));

    expect(statuses(restored)).toEqual({
      ai: 'failed', script: 'failed', ops: 'failed', delegated: 'failed',
      stopped: 'pending', asks: 'awaiting_user/checkpoint', 'asks-ops': 'awaiting_user/checkpoint', waits: 'approved',
    });
    // The rule the TUI, the CLI and VS Code offer Resume run by.
    expect(resumeOwed(restored)).toBe(true);
    // Opening it starts nothing.
    expect(started()).toHaveLength(6);

    const { result } = await second.call<ResumeRunResponse>('POST', `plans/${SESSION}/resume-run`);

    expect(result.continued.map((t) => t.id)).toEqual(['ai', 'delegated']);
    expect(result.started.map((t) => t.id)).toEqual(['waits']);
    expect(Object.fromEntries(result.left.map((t) => [t.id, t.kind]))).toEqual({ script: 'script', ops: 'ops', 'asks-ops': 'ops', asks: 'waiting', stopped: 'stopped' });
    // The nested plan's own cut task runs again, in the child it was in.
    await vi.waitFor(() => expect(started().slice(6).map((s) => s.task)).toEqual(expect.arrayContaining(['ai', 'nested'])), WAIT);
    await new Promise((tick) => setTimeout(tick, 500));
    expect(started().slice(6).map((s) => s.task).sort()).toEqual(['ai', 'nested']);
    expect(started().slice(6)).toContainEqual({ task: 'ai', resumes: 'native-ai' });
    expect(scriptRuns()).toBe('ran\n');
  });
});
