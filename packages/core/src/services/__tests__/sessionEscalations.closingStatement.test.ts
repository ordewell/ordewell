import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flattenTasks } from '../../models/Task';
import type { SupervisorLevel } from '../../models/Execution';
import type { HandoffDigest } from '../../models/Handoff';
import { EMPTY_RUN, reduceRun } from '../runView';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { SCRIPT_ANSWER_WAIT_MS } from '../ExecutionCommands';
import { ctx, NOW, prose, settled, supervised, task, until, type Env } from './supervisorTestKit';

/*
 * Seen while recording a demo: with the supervisor Off a plan ran to its end,
 * the planner answered the last run update with a plain statement, and every
 * surface said "1 Needs you". At Off the only updates are the reports the
 * planner is owed, so none of them reads as the end of the run: what tells a
 * closing statement is the plan, never the reply's words.
 */

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

const STATUS_WINDOW_MS = 1000;
const listed = (env: Env) => env.session.escalations().map((e) => e.kind);
const streamed = (env: Env) => (env.messages.reduce((view, m) => reduceRun(view, m), EMPTY_RUN).escalations ?? []).map((e) => e.kind);

const scriptOf = (env: Env) => flattenTasks(env.session.planTasks).find((t) => t.type === 'script')!;

/** A run at `level` of one task beside a script the planner started in the user's turn, whose end it is owed. */
async function withScript(level: SupervisorLevel): Promise<Env> {
  const env = await supervised([task('t1', 1)], { settings: { supervisorLevel: level, autorun: true } });
  void env.session.continueConversation('check it too').catch(() => {});
  await until(() => env.planner.calls.length === 1);
  const reply = env.planner.tools().runScript!({ title: 'Check', commands: [['npm', 'test']] }, ctx);
  await until(() => env.scripts.spawnedIds().length === 1);
  await vi.advanceTimersByTimeAsync(SCRIPT_ANSWER_WAIT_MS);
  await reply;
  env.planner.calls[0].finish(prose('Checking; I will tell you how it went.'));
  await settled();
  return env;
}

async function scriptEnds(env: Env, outcome: 'passed' | 'failed'): Promise<void> {
  const session = env.scripts.of(scriptOf(env).id);
  session.reportScriptExit(outcome === 'passed' ? { outcome: 'passed' } : { outcome: 'failed', command: 'npm test', status: { code: 1, signal: null }, errorTail: '' });
  session.emitExit(outcome === 'passed' ? 0 : 1);
  await until(() => scriptOf(env).status === (outcome === 'passed' ? 'completed' : 'failed'));
}

async function taskEnds(env: Env, findings: Array<{ severity: 'blocker' | 'minor'; title: string }> = []): Promise<void> {
  env.run.of('t1').reportComplete({ status: 'done', summary: 'Built it.', findings });
  await until(() => flattenTasks(env.session.planTasks).find((t) => t.id === 't1')!.status === 'completed');
}

/** The planner is woken once more and answers with `text`. */
async function answers(env: Env, text: string): Promise<void> {
  await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
  await until(() => env.planner.calls.length === 2);
  expect(env.planner.calls[1].message).toContain('Run update:');
  env.planner.calls[1].finish(prose(text));
  await until(() => !env.session.isPlannerBusy);
  await settled();
  await vi.advanceTimersByTimeAsync(STATUS_WINDOW_MS);
}

describe('a planner statement that closes a run in which everything passed', () => {
  it.each(['off', 'watch'] as const)('leaves nothing waiting on the user at %s', async (level) => {
    const env = await withScript(level);
    await taskEnds(env);
    await scriptEnds(env, 'passed');
    await answers(env, 'Both tasks passed. The login flow is in place.');

    expect(listed(env)).toEqual([]);
    expect(streamed(env)).toEqual([]);
  });

  it('leaves nothing waiting when it was said mid-run and the rest passed after it', async () => {
    const env = await withScript('off');
    await scriptEnds(env, 'passed');
    await answers(env, 'The check passed; the build is still running.');
    await taskEnds(env);
    await settled();
    await vi.advanceTimersByTimeAsync(STATUS_WINDOW_MS);

    expect(listed(env)).toEqual([]);
    expect(streamed(env)).toEqual([]);
  });
});

describe('a planner reply that may ask something', () => {
  it('waits on the user when a task failed, in any language and with no question mark', async () => {
    const env = await withScript('off');
    await taskEnds(env);
    await scriptEnds(env, 'failed');
    await answers(env, '確認が失敗しました。どう進めるか教えてください。');

    expect(listed(env)).toContain('planner');
    expect(streamed(env)).toContain('planner');
  });

  it('waits on the user when a passed task handed over a blocker', async () => {
    const env = await withScript('off');
    await taskEnds(env, [{ severity: 'blocker', title: 'The cache key omits the tenant' }]);
    await scriptEnds(env, 'passed');
    await answers(env, 'Everything passed, but task 1 found a blocker. Shall I add a fix?');

    expect(listed(env)).toEqual(['planner']);
  });

  it('waits on the user when a delegated task left something open', async () => {
    const env = await withScript('off');
    await taskEnds(env);
    const open = { counts: { done: 1, failed: 0, blocked: 0, skipped: 0, commits: 0 }, open: [{}] } as unknown as HandoffDigest['subtree'];
    env.session.planTasks.find((t) => t.id === 't1')!.handoff!.subtree = open;
    await scriptEnds(env, 'passed');
    await answers(env, 'Done, but the child plan left one thing open. Shall I take it on?');

    expect(listed(env)).toEqual(['planner']);
  });
});
