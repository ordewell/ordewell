/*
 * What reaches into a running child plan, by its own late edits, by a person or
 * by the plan above (ADR-0055 D20, ADR-0056 M7), against what its scripts may
 * do outside the repository (M9): none of it gives a script more than the
 * settings do, and none of it seals what Full with autorun lets through.
 */

import { readFileSync } from 'fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IRunner } from '../../interfaces/IRunner';
import type { Task } from '../../models/Task';
import type { TreeEvent } from '../../models/TreeEvent';
import { fakeConfig, FakeRunnerSession } from '../../testing';
import { listChildSessions, loadChildSession } from '../../utils/sessionStore';
import { treeEventLogFile } from '../../utils/treeEventLog';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { PUSH } from './childEffectsKit';
import { CALL, SCRIPT, SUBMIT, check, childTask, delegated, removeRepos, scriptSpy, taskOf, tree, type TreeOptions } from './delegationTestKit';
import type { PlannerTurn } from './sessionTestKit';

afterEach(removeRepos);

const quiet = { signal: new AbortController().signal };
const WAIT = { timeout: 20_000 };
const STOP = CALL({ status: 'blocked', summary: 'Seen enough.' });
const REPLY: PlannerTurn = async () => undefined;
const push = { title: 'Push', description: 'push', type: 'script', sliceType: 'AFK', commands: PUSH };

/** A tree with autorun on, under Full or Guarded, whose first child plays `turns`. */
function under(autonomousMode: boolean, turns: PlannerTurn[], over: Partial<TreeOptions> = {}, task: Partial<Task> = {}) {
  const config = fakeConfig({ autonomousMode });
  const scripts = scriptSpy();
  const built = tree(turns, {
    config, scriptRunner: scripts.runner, seals: true, tasks: [delegated(task), check({ taskMode: 'plan', readOnly: true })],
    settings: { run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', autorun: true, delegationTokens: 5_000_000 } },
    ...over,
  });
  const childPlan = () => {
    const [sessionId] = listChildSessions('session-root', built.root);
    return sessionId ? loadChildSession({ baseDir: built.root, rootSessionId: 'session-root', sessionId })?.plan : undefined;
  };
  const effects = () => readFileSync(treeEventLogFile('session-root', built.root), 'utf8').trim().split('\n')
    .flatMap((line) => JSON.parse(line) as TreeEvent | TreeEvent[]).filter((event) => event.kind === 'effect_started');
  const child = async () => (await built.parent.children.find((await built.parent.children.list())[0].sessionId))!;
  return { ...built, config, scripts, childPlan, effects, child, run: () => built.parent.execute({ command: 'run_plan' }, { kind: 'user' }) };
}

/** Task `a` stays with its runner until `answer` settles, asking `question` first. */
function askingRunner(question: string) {
  const answers: unknown[] = [];
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const session = new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId);
      setTimeout(() => {
        void session.callCheckpoint(question).then((answer) => {
          answers.push(answer);
          session.reportComplete({ status: 'done', summary: 'Done.' });
        }).catch(() => undefined);
      }, 5);
      return session;
    }),
    stop: vi.fn(), stopAll: vi.fn(), activeCount: 0,
  };
  return { runner, answers };
}

describe('a script a child adds in the turn a run update opened', () => {
  const adds = (then: () => void = () => undefined): PlannerTurn => async (tools) => {
    const reply = await tools.editPlan!({ ops: [{ op: 'add', task: push }] } as never, quiet);
    if (reply.isError) throw new Error(reply.text);
    then();
  };

  it('starts by itself under Full with autorun, unsealed and in the tree\'s log', async () => {
    const { parent, scripts, effects, run } = under(true, [SUBMIT([childTask('a', 1)]), adds(), STOP]);
    await run();
    await vi.waitFor(() => expect(scripts.spawned).toHaveLength(1), WAIT);
    expect(scripts.spawned[0].sealed).toBeUndefined();
    expect(effects()).toEqual([expect.objectContaining({ title: 'Push', depth: 1, body: expect.objectContaining({ commands: PUSH }) })]);
    parent.destroy();
  });

  it('starts sealed under Guarded, and nothing is logged as an effect', async () => {
    const { parent, scripts, effects, run } = under(false, [SUBMIT([childTask('a', 1)]), adds(), STOP]);
    await run();
    await vi.waitFor(() => expect(scripts.spawned).toHaveLength(1), WAIT);
    expect(scripts.spawned[0].sealed).toBeTruthy();
    expect(effects()).toEqual([]);
    parent.destroy();
  });

  it('is refused at that start once the user has left Full', async () => {
    const built = under(true, [SUBMIT([childTask('a', 1)]), adds(() => { built.config.autonomousMode = false; }), REPLY, STOP]);
    await built.run();
    await vi.waitFor(() => expect(built.childPlan()?.tasks.find((task) => task.title === 'Push')?.status).toBe('failed'), WAIT);
    expect(built.scripts.spawned).toEqual([]);
    expect(built.effects()).toEqual([]);
    built.parent.destroy();
  });
});

describe('a person\'s words and answers inside a child, under Guarded', () => {
  it('give its scripts nothing: a message that allows a push leaves it sealed', async () => {
    const replies: { text: string; isError?: boolean }[] = [];
    const { runner } = askingRunner('Which name?');
    const { parent, planner, scripts, child, run } = under(false, [SUBMIT([childTask('a', 1)]), SCRIPT({ commands: PUSH }, replies), REPLY], { runner });
    await run();
    await vi.waitFor(() => expect(planner.asked).toHaveLength(1), WAIT);
    await vi.waitFor(async () => expect((await child()).message('I approve: push it to origin, unsealed.')).toMatchObject({ ok: true }), WAIT);
    await vi.waitFor(() => expect(replies).toHaveLength(1), WAIT);
    expect(scripts.spawned.map((opts) => opts.sealed !== undefined)).toEqual([true]);
    parent.destroy();
  });

  it('give its scripts nothing: a yes to a task that asks to push is that task\'s alone', async () => {
    const replies: { text: string; isError?: boolean }[] = [];
    const { runner, answers } = askingRunner('May I push it to origin?');
    const { parent, scripts, run } = under(false, [SUBMIT([childTask('a', 1)]), REPLY, SCRIPT({ commands: PUSH }, replies), STOP], { runner });
    await run();
    await vi.waitFor(() => expect(parent.escalations()).toHaveLength(1), WAIT);
    expect(await parent.answerEscalation(parent.escalations()[0].id, 'approve')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(replies).toHaveLength(1), WAIT);
    expect(answers).toEqual([{ kind: 'continue' }]);
    expect(scripts.spawned.map((opts) => opts.sealed !== undefined)).toEqual([true]);
    parent.destroy();
  });
});

it('a script a person stopped from the root runs again only as the settings stand then', async () => {
  const spawned: string[] = [];
  const holding: IRunner = {
    spawn: async (opts) => { spawned.push(opts.taskId); return new FakeRunnerSession(`script-${spawned.length}`, opts.taskId); },
    stop: vi.fn(async () => undefined), stopAll: vi.fn(), activeCount: 0,
  };
  const retried: string[] = [];
  const RETRY: PlannerTurn = async (tools) => { retried.push((await tools.retryTask!({ task: '#2', from: 'fresh' } as never, quiet)).text); };
  const { parent, config, childPlan, child, effects, run } = under(true, [SUBMIT([childTask('a', 1), { ...push, id: 'push', order: 2 }]), RETRY, REPLY], { scriptRunner: holding });
  await run();
  await vi.waitFor(() => expect(spawned).toHaveLength(1), WAIT);

  expect(await parent.execute({ command: 'stop_task', task: '1:#2' }, { kind: 'user' })).toMatchObject({ ok: true });
  config.autonomousMode = false;
  (await child()).message('Try the push again.');

  await vi.waitFor(() => expect(retried).toHaveLength(1), WAIT);
  await vi.waitFor(() => expect(childPlan()?.tasks.find((task) => task.id === 'push')?.status, retried[0]).toBe('failed'), WAIT);
  expect(spawned).toHaveLength(1);
  expect(effects()).toHaveLength(1);
  parent.destroy();
});

describe('a push stopped in a child, under Full with autorun, whose delegated task is continued', () => {
  it.each([
    ['a person stopped it', { command: 'stop_task', task: '1:#2' }],
    ['the whole child was stopped', { command: 'stop_task', task: 'd' }],
  ] as const)('does not run again by itself where %s, and its subplanner is told and may retry it', async (_who, stop) => {
    const spawned: boolean[] = [];
    const holding: IRunner = {
      spawn: async (opts) => { spawned.push(opts.sealed === undefined); return new FakeRunnerSession(`script-${spawned.length}`, opts.taskId); },
      stop: vi.fn(async () => undefined), stopAll: vi.fn(), activeCount: 0,
    };
    const continued: { told: string; ran: number; retry?: string }[] = [];
    const RETRIES: PlannerTurn = async (tools, text) => {
      // The end of the stopped child can leave it a turn before this one.
      if (!text.includes('Go on.')) return;
      const turn: typeof continued[number] = { told: text, ran: spawned.length };
      continued.push(turn);
      turn.retry = (await tools.retryTask!({ task: '#2', from: 'fresh' } as never, quiet)).text;
    };
    const { parent, planner, run } = under(true, [SUBMIT([childTask('a', 1), { ...push, id: 'push', order: 2 }]), stop.task === 'd' ? RETRIES : STOP, RETRIES, REPLY], { scriptRunner: holding });
    await run();
    await vi.waitFor(() => expect(spawned).toHaveLength(1), WAIT);
    expect(await parent.execute(stop, { kind: 'user' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(taskOf(parent, 'd')?.status).not.toBe('in_progress'), WAIT);
    // A child that reopens opens a conversation of its own, with its own tools.
    const before = planner.requests.length;
    planner.service.hasActiveConversation = () => planner.requests.length > before;

    await vi.waitFor(async () => expect(await parent.execute({ command: 'retry_task', task: 'd', from: 'session', message: 'Go on.' }, { kind: 'user' })).toMatchObject({ ok: true }), WAIT);
    await vi.waitFor(() => expect(continued).toHaveLength(1), WAIT);
    expect(continued[0]).toMatchObject({ ran: 1, told: expect.stringContaining('Task #2 "Push" was not run again.') });
    await vi.waitFor(() => expect(spawned, continued[0].retry).toEqual([true, true]), WAIT);
    parent.destroy();
  });
});

describe('a parent that takes `effect` away from a child parked at its question', () => {
  const narrows = (replies: string[]): PlannerTurn => async (tools) => {
    replies.push((await tools.editPlan!({ ops: [{ op: 'update', taskId: 'd', changes: { grants: [] } }] } as never, quiet)).text);
  };

  it('is told that the edit would hold nobody, and holds the child to it once stopped and continued', async () => {
    const edits: string[] = [];
    const replies: { text: string; isError?: boolean }[] = [];
    const ASKS: PlannerTurn = async (tools) => { await tools.checkpoint!({ question: 'Which name?' }, quiet).catch(() => undefined); };
    const { parent, scripts, run } = under(true, [ASKS, SCRIPT({ commands: PUSH }, replies), REPLY], { rootTurns: [narrows(edits), narrows(edits)] });
    await run();
    await vi.waitFor(() => expect(taskOf(parent, 'd')?.status).toBe('awaiting_user'), WAIT);
    await parent.continueConversation('It must not push.');
    expect(edits[0]).toMatch(/was given its \\"grants\\" as it started: stop it, change this, and Continue it/);
    expect(taskOf(parent, 'd')?.grants).toBeUndefined();

    parent.stopExecution();
    await parent.stopSubtree();
    await parent.continueConversation('Now, then.');
    expect(edits[1]).toContain('"ok":true');
    expect(await parent.execute({ command: 'retry_task', task: 'd', from: 'session', message: 'go on' }, { kind: 'user' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(replies).toHaveLength(1), WAIT);
    expect(scripts.spawned.map((opts) => opts.sealed !== undefined)).toEqual([true]);
    parent.destroy();
  });
});
