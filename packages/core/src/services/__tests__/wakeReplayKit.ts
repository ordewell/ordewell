import { vi } from 'vitest';
import type { SupervisorLevel } from '../../models/Execution';
import { createTask } from '../../models/Task';
import { FakeRunnerSession } from '../../testing';
import { blockingFailures } from '../blocking';
import { PlanStore } from '../PlanStore';
import { planStartWaits, type StartRuleInput } from '../readiness';
import { runningLongThreshold } from '../RunningLong';
import { Supervisor, type RunEventInput, type SupervisorHost } from '../Supervisor';
import { silenceDetail, VerdictEngine } from '../VerdictEngine';
import { planWakeFacts, type RunEventKind, type WakeBatch } from '../WakePolicy';

/**
 * Replays a run's task events against the real wake decision under fake timers
 * and reports what woke the planner. `VerdictEngine` raises the quiet and
 * running-long flags from the replayed starts and output, `planWakeFacts` reads
 * the replayed plan, and `Supervisor` with its `WakePolicy` decides when to
 * wake, so a change to any of them shows in the counts. A planner turn takes no
 * time here, and `run_held` and `failure_standing` are only what a scenario
 * feeds in itself.
 */

/** Where every replay starts: the dates in a run are relative to it. */
const START = new Date('2026-10-11T18:00:00Z');
const MINUTE = 60_000;

/** Events that only advise: nothing has ended and nothing is asked. */
export const ADVISORY_KINDS: ReadonlySet<RunEventKind> = new Set<RunEventKind>(['running_long', 'task_idle']);

export interface ReplayTask {
  id: string;
  /** A script task runs no model: it has no running-long clock. */
  script?: boolean;
  outsideCheckout?: boolean;
  timeoutMs?: number;
  dependencies?: string[];
}

export type ReplayStep =
  /** The attempt starts: its quiet timer and, for an AI task, its running-long clock. A second one for a task is a retry. */
  | { atMin: number; do: 'start'; task: string }
  | { atMin: number; do: 'output'; task: string }
  /** A tool call in flight for `forMin`, or that never returns without one. */
  | { atMin: number; do: 'tool'; task: string; forMin?: number; command?: string; timeoutMs?: number; /** Its call failed with this. */ fails?: string }
  /** The main model's context as a call reports it. */
  | { atMin: number; do: 'context'; task: string; tokens: number; window: number }
  /** The runner compacted its own context. */
  | { atMin: number; do: 'compaction'; task: string; toTokens?: number }
  /** The model stopped, and waits for a command it left in the background, which returns `forMin` later. */
  | { atMin: number; do: 'background'; task: string; forMin?: number }
  /** Ordewell stops and starts again, and the run goes on. */
  | { atMin: number; do: 'restart' }
  /** A runner's permission request, answered `forMin` later. */
  | { atMin: number; do: 'approval'; task: string; forMin: number }
  /** The task waits on a person, for input or at a checkpoint, and goes on `forMin` later. */
  | { atMin: number; do: 'ask'; task: string; forMin: number; detail?: string }
  | { atMin: number; do: 'pass'; task: string }
  | { atMin: number; do: 'fail'; task: string; reason: string }
  /** The attempt ended done, and its work conflicts: the task waits until a later start. */
  | { atMin: number; do: 'conflict'; task: string }
  /** Any event the run tells the supervisor of itself: a merge gate, a run held or finished. */
  | { atMin: number; do: 'event'; event: RunEventInput };

export interface ReplayScenario {
  tasks: ReplayTask[];
  steps: ReplayStep[];
}

export interface ReplayOptions {
  level?: SupervisorLevel;
  /** The planner's prompt cache lifetime; the policy's default when unset. */
  cacheTtlMs?: number;
  /** How long the planner's provider said it keeps its prompt; not said when unset. */
  seenTtlMs?: number;
}

export interface Wake {
  /** Minutes from the start of the run, to two decimals. */
  atMin: number;
  /** What it woke for or was held for, in arrival order. */
  kinds: RunEventKind[];
  /** Passes that rode along. */
  passed: number;
  /** Every one of `kinds` is in {@link ADVISORY_KINDS}. */
  advisoryOnly: boolean;
  /** The size of the run updates the planner was handed. */
  chars: number;
  /** Those updates, as the planner reads them. */
  text: string;
}

export interface Replay {
  wakes: Wake[];
  /** How often the Act rate guard paused the supervisor. */
  pauses: number;
}

export interface ReplayCounts {
  wakes: number;
  advisoryOnly: number;
  /** Events of each kind across all wakes. */
  byKind: Partial<Record<RunEventKind, number>>;
}

export function replayCounts({ wakes }: Replay): ReplayCounts {
  const byKind: ReplayCounts['byKind'] = {};
  for (const kind of wakes.flatMap((w) => w.kinds)) byKind[kind] = (byKind[kind] ?? 0) + 1;
  return { wakes: wakes.length, advisoryOnly: wakes.filter((w) => w.advisoryOnly).length, byKind };
}

/** A step repeated every `everyMin` from `fromMin` until `toMin`. */
export function every(fromMin: number, toMin: number, everyMin: number, step: (atMin: number) => ReplayStep): ReplayStep[] {
  const steps: ReplayStep[] = [];
  for (let at = fromMin; at < toMin; at += everyMin) steps.push(step(at));
  return steps;
}

interface Action {
  atMs: number;
  run: () => void;
}

/** Runs the scenario on fake timers, which it installs and removes itself, and until ten minutes past its last step. */
export async function replayWakes(scenario: ReplayScenario, options: ReplayOptions = {}): Promise<Replay> {
  vi.useFakeTimers({ now: START, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  try {
    return await replay(scenario, options);
  } finally {
    vi.useRealTimers();
  }
}

async function replay(scenario: ReplayScenario, { level = 'watch', cacheTtlMs, seenTtlMs }: ReplayOptions): Promise<Replay> {
  const store = new PlanStore();
  store.load(scenario.tasks.map((t, i) => createTask({
    id: t.id,
    order: i + 1,
    title: `Task ${t.id}`,
    dependencies: t.dependencies ?? [],
    assignedRunner: 'claude-code',
    ...(t.script
      ? { type: 'script' as const, commands: [['sleep', '1']], ...(t.outsideCheckout ? { outsideCheckout: true as const } : {}), ...(t.timeoutMs ? { timeoutMs: t.timeoutMs } : {}) }
      : { prompt: `do ${t.id}` }),
  })), ['claude-code']);

  const startRule: StartRuleInput = {
    store,
    onHold: new Set<string>(),
    approved: () => true,
    runs: { openTaskState: () => undefined, awaitsMerge: () => false },
    merging: false,
    startsHeld: false,
    completing: new Set<string>(),
    queued: new Set<string>(),
  };

  const wakes: Wake[] = [];
  let pauses = 0;
  // The planner last asked for a reply as it wrote the plan, which is when the run starts.
  let requestAt = Date.now();
  const describe = (id: string) => `#${store.get(id)?.order ?? '?'} "${store.get(id)?.title ?? id}"`;

  const host: SupervisorHost = {
    run: () => ({ level }),
    deliver: (digest) => {
      requestAt = Date.now();
      const wake = wakes.at(-1);
      if (wake) {
        wake.chars += digest.length;
        wake.text += digest;
      }
      return Promise.resolve();
    },
    pump: () => {},
    saveState: () => {},
    stoppedByUser: () => false,
    digestReader: () => ({
      describe,
      blockedBy: (id) => [...blockingFailures(store.planTasks)].flatMap(([task, failures]) => (failures.includes(id) ? [task] : [])),
    }),
    wakeFacts: () => ({ ...planWakeFacts(store.planTasks, planStartWaits(startRule), true), ttlMs: cacheTtlMs, seenTtlMs, requestAt }),
    readBudget: () => 5,
    retryLimit: () => 2,
    restartPlanner: () => {},
    abandonTurn: () => {},
    goUnsupervised: () => {},
    wakeUpEnded: () => {},
    inputsWait: () => false,
    paused: () => { pauses += 1; },
    resumed: () => {},
    retryDue: () => {},
    notice: () => {},
  };
  // The batch is what a wake is made of, and only `deliver` is handed it.
  const recorded = (): Supervisor => {
    const made = new Supervisor(host);
    const inner = made as unknown as { deliver(batch: WakeBatch): void };
    const deliver = inner.deliver.bind(made);
    inner.deliver = (batch) => record(batch, deliver);
    return made;
  };
  const record = (batch: WakeBatch, deliver: (batch: WakeBatch) => void): void => {
    const kinds = batch.attention.map((e) => e.kind);
    wakes.push({
      atMin: Math.round((Date.now() - START.getTime()) / MINUTE * 100) / 100,
      kinds,
      passed: batch.sinceLast.filter((e) => e.kind === 'task_passed').length,
      advisoryOnly: kinds.every((kind) => ADVISORY_KINDS.has(kind)),
      chars: 0,
      text: '',
    });
    deliver(batch);
  };
  let supervisor = recorded();

  const sessions = new Map<string, FakeRunnerSession>();
  const attempts = new Map<string, number>();
  const engine = new VerdictEngine({ runningLongThreshold: (id) => runningLongThreshold(store.planTasks, id) });
  engine.onIdleChange((taskId, idleSince, longSilenceMs, waiting) => {
    if (idleSince) supervisor.observe({ kind: 'task_idle', taskId, detail: silenceDetail(idleSince, longSilenceMs), ...(waiting ? { working: true as const } : {}) });
    else if (supervisor.quietOver(taskId)) engine.silenceUntold(taskId);
  });
  engine.onRunningLong((taskId, facts) => {
    supervisor.observe({ kind: 'running_long', taskId, runningLong: { ...facts, attempt: attempts.get(taskId) ?? 1 } });
  });

  const session = (id: string): FakeRunnerSession => {
    const live = sessions.get(id);
    if (!live) throw new Error(`task ${id} has no attempt at work`);
    return live;
  };
  const task = (id: string) => {
    const found = store.get(id);
    if (!found) throw new Error(`no task ${id}`);
    return found;
  };
  const end = (id: string): number => {
    const attempt = attempts.get(id) ?? 1;
    const runningMs = engine.runningMs(id);
    engine.clear(task(id));
    store.endAttemptUsage(id, attempt, new Date().toISOString(), undefined, undefined, runningMs);
    sessions.delete(id);
    return attempt;
  };

  let callId = 0;
  const actions: Action[] = [];
  const act = (atMin: number, run: () => void) => actions.push({ atMs: atMin * MINUTE, run });
  for (const step of scenario.steps) {
    switch (step.do) {
      case 'start':
        act(step.atMin, () => {
          const attempt = (attempts.get(step.task) ?? 0) + 1;
          attempts.set(step.task, attempt);
          store.markInProgress(step.task);
          store.startAttemptUsage(step.task, attempt, 'claude-code', new Date().toISOString());
          const live = new FakeRunnerSession(`s-${step.task}-${attempt}`, step.task);
          sessions.set(step.task, live);
          engine.watch(task(step.task), live);
        });
        break;
      case 'output':
        act(step.atMin, () => session(step.task).emitOutput('.\n'));
        break;
      case 'tool': {
        const id = `call-${++callId}`;
        act(step.atMin, () => session(step.task).emitEvent({ type: 'tool_call', id, name: 'Bash', args: { command: step.command ?? 'gh pr checks 12 --watch', ...(step.timeoutMs ? { timeout: step.timeoutMs } : {}) } }));
        if (step.forMin === undefined) break;
        act(step.atMin + step.forMin, () => {
          session(step.task).emitEvent({ type: 'tool_result', id, name: 'Bash', output: step.fails ?? '', success: step.fails === undefined });
          session(step.task).emitOutput('.\n');
        });
        break;
      }
      case 'context':
        act(step.atMin, () => session(step.task).emitEvent({ type: 'usage', record: { source: 'claude-code', model: 'opus', contextTokens: step.tokens, contextWindow: step.window } }));
        break;
      case 'compaction':
        act(step.atMin, () => session(step.task).emitEvent({ type: 'compaction', trigger: 'auto', ...(step.toTokens !== undefined ? { postTokens: step.toTokens } : {}) }));
        break;
      case 'background':
        act(step.atMin, () => session(step.task).emitEvent({ type: 'background_wait', waiting: true }));
        if (step.forMin !== undefined) {
          act(step.atMin + step.forMin, () => {
            session(step.task).emitEvent({ type: 'background_wait', waiting: false });
            session(step.task).emitOutput('.\n');
          });
        }
        break;
      case 'restart':
        act(step.atMin, () => {
          const saved = JSON.parse(JSON.stringify(supervisor.snapshot()));
          supervisor.reset();
          supervisor = recorded();
          supervisor.restore(saved);
          supervisor.runStarted(true);
        });
        break;
      case 'approval': {
        const id = `request-${++callId}`;
        act(step.atMin, () => {
          session(step.task).emitEvent({ type: 'permission_request', id, name: 'Bash', detail: 'npm publish' });
          supervisor.observe({ kind: 'waiting_approval', taskId: step.task, detail: 'npm publish' });
        });
        act(step.atMin + step.forMin, () => session(step.task).emitEvent({ type: 'permission_decided', id, decision: { decision: 'allow' } }));
        break;
      }
      case 'ask':
        act(step.atMin, () => {
          engine.pauseIdle(step.task);
          store.markAwaitingUser(step.task, 'input');
          supervisor.observe({ kind: 'waiting_input', taskId: step.task, detail: step.detail });
        });
        act(step.atMin + step.forMin, () => {
          store.markInProgress(step.task);
          session(step.task).emitEvent({ type: 'turn_start', text: 'go on' });
        });
        break;
      case 'pass':
        act(step.atMin, () => {
          end(step.task);
          store.markCompleted(step.task);
          supervisor.observe({ kind: 'task_passed', taskId: step.task });
        });
        break;
      case 'fail':
        act(step.atMin, () => {
          store.setAttemptOutcome(step.task, end(step.task), 'failed');
          store.markFailed(step.task);
          supervisor.observe({ kind: 'task_failed', taskId: step.task, detail: step.reason });
        });
        break;
      case 'conflict':
        act(step.atMin, () => {
          end(step.task);
          store.markAwaitingUser(step.task, 'conflict');
          supervisor.observe({ kind: 'landing_conflict', taskId: step.task });
        });
        break;
      case 'event':
        act(step.atMin, () => { supervisor.observe(step.event); });
        break;
    }
  }
  // Stable, so steps at one time keep the order they were written in.
  actions.sort((a, b) => a.atMs - b.atMs);

  supervisor.runStarted();
  let elapsed = 0;
  for (const { atMs, run } of actions) {
    await vi.advanceTimersByTimeAsync(atMs - elapsed);
    elapsed = atMs;
    run();
  }
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  engine.reset();
  supervisor.reset();
  return { wakes, pauses };
}
