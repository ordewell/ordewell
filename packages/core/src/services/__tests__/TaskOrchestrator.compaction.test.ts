import { describe, it, expect, vi } from 'vitest';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { createTask, type Task } from '../../models/Task';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { FakeEventStore, fakeConfig, FakeRunnerSession } from '../../testing';
import { ROOT_NODE } from '../../models/TreeEvent';
import { NodeBoard } from '../Board';
import { rootMandate } from '../Mandate';
import { TreeLedger } from '../TreeLedger';
import { fakeNotification } from './sessionTestKit';
import type { IRunner, IRunnerSession } from '../../interfaces/IRunner';
import type { RunnerSpawnOptions } from '../AbstractRunner';

function setup(board?: NodeBoard) {
  const sessions: FakeRunnerSession[] = [];
  const runner = {
    spawn: vi.fn(async (o: RunnerSpawnOptions): Promise<IRunnerSession> => {
      const session = new FakeRunnerSession(`s${sessions.length + 1}`, o.taskId, `native-${o.taskId}`);
      sessions.push(session);
      return session;
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  } satisfies IRunner;
  const orchestrator = TaskOrchestrator.compose({
    config: fakeConfig({ worktreeIsolation: false }),
    notifications: fakeNotification(),
    runner,
    output: new BufferedTaskOutputSource(),
    registry: new RunnerRegistry(),
    workspaceRoot: () => '/repo',
    ...(board ? { board: async () => board } : {}),
    workspaceEnv: async () => ({ env: {}, blockedEnvrc: null, refused: [], trackedEnvFile: null }),
  });
  return { orchestrator, sessions, runner, task: (id: string) => orchestrator.storeInstance.get(id)! };
}

const plan = (overrides: Partial<Task> = {}): Task => ({
  ...createTask({ id: 't1', order: 1, title: 'Parse JSON', prompt: 'Parse objects and arrays.\nEvery test passes.' }),
  ...overrides,
});

const sentByOrdewell = (session: FakeRunnerSession) => session.queued().filter((m) => m.from === 'ordewell');

describe('a runner that compacts its own context is told to finish its brief', () => {
  it('queues one message with the task and its commit-and-complete line behind the running turn', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');

    h.sessions[0].emitEvent({ type: 'compaction', trigger: 'auto', preTokens: 180_000, postTokens: 9_000 });

    const sent = sentByOrdewell(h.sessions[0]);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('Parse JSON');
    expect(sent[0].text).toContain('Parse objects and arrays.\nEvery test passes.');
    expect(sent[0].text).toMatch(/If what the brief asks is done, commit and call `task_complete` now/);
    expect(sent[0].text).toMatch(/Work beyond it belongs to other tasks/);
  });

  it('holds the reminder for the next message after a compaction the user asked for, opening no turn', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');

    h.sessions[0].emitEvent({ type: 'compaction', trigger: 'manual' });

    expect(sentByOrdewell(h.sessions[0])).toEqual([]);
    expect(h.sessions[0].reminders).toEqual([{ text: expect.stringContaining('Every test passes.'), hold: true }]);
  });

  it('sends nothing more to a runner its own hook reminded', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');

    h.sessions[0].emitEvent({ type: 'compaction', trigger: 'auto', reminded: true });

    expect(h.sessions[0].reminders).toEqual([]);
  });

  it('tells a loop\'s check that open problems are `failed`, never to complete once the brief is done', async () => {
    const h = setup();
    const fix = createTask({ id: 'fix', order: 2, title: 'Fix it', prompt: 'Fix what the review found.' });
    h.orchestrator.loadPlan([plan({ title: 'Review the parser', prompt: 'Review it.', loop: { body: ['fix'], maxRounds: 3 } } as Partial<Task>), fix]);
    await h.orchestrator.forceStartTask('t1');

    h.sessions[0].emitEvent({ type: 'compaction', trigger: 'auto' });

    const [{ text }] = sentByOrdewell(h.sessions[0]);
    expect(text).toContain('`failed` when you confirm any problem, `done` only when you confirm none');
    expect(text).not.toMatch(/is done, (commit and )?call `task_complete` now/);
  });

  it('repeats what it was told since, the retry\'s note and the rules its runner\'s instructions do not hold', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan({ retryNote: { by: 'planner', text: 'Do not touch the lexer.' } } as Partial<Task>)]);
    await h.orchestrator.forceStartTask('t1');
    const session = h.sessions[0];
    session.emitEvent({ type: 'turn_start', text: h.runner.spawn.mock.calls[0][0].prompt });
    session.emitEvent({ type: 'message_delivered', messageId: 'm1', text: 'Leave numbers for later.' });
    session.emitEvent({ type: 'message_delivered', messageId: 'm2', text: 'A line of Ordewell\'s own.', from: 'ordewell' });

    session.emitEvent({ type: 'compaction', trigger: 'auto' });
    session.holdsRules = true;
    session.emitEvent({ type: 'compaction', trigger: 'auto' });

    h.runner.spawn.mock.calls[0][0].onCheckpointAnswer?.('no, use Postgres');
    session.emitEvent({ type: 'compaction', trigger: 'auto' });
    expect(session.reminders.pop()?.text).toContain('- no, use Postgres');
    const [bare, held] = session.reminders.map((r) => r.text);
    for (const text of [bare, held]) {
      expect(text).toContain('Do not touch the lexer.');
      expect(text).toContain('Leave numbers for later.');
      expect(text).toContain('Messages you were sent since, oldest first; a later one outranks what is above\n\n- Leave numbers for later.\n\n');
      expect(text).not.toContain('Ordewell\'s own');
    }
    expect(bare).toContain('Nobody is watching this task as it runs');
    expect(held).not.toContain('Nobody is watching this task as it runs');
  });

  it('repeats why requests were denied, newest first, each reason once', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');
    h.orchestrator.noteDenial('t1', 'Bash: rm -rf a*', 'Delete nothing through a pattern.');
    h.orchestrator.noteDenial('t1', 'Write: /shared/x', 'Never write to the shared install.');
    h.orchestrator.noteDenial('t1', 'Bash: rm -rf b*', 'Delete nothing through a pattern.');

    const text = h.runner.spawn.mock.calls[0][0].afterCompaction?.() ?? '';

    expect(text).toContain('- Refused `Bash: rm -rf b*`: Delete nothing through a pattern.\n- Refused `Write: /shared/x`: Never write to the shared install.');
    expect(text).not.toContain('rm -rf a*');
  });

  it('limits how many denials it repeats and how long each is', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');
    for (let i = 1; i <= 7; i++) h.orchestrator.noteDenial('t1', `Bash: ${'c'.repeat(500)}`, `rule ${i} ${'x'.repeat(2000)}`);

    const text = h.runner.spawn.mock.calls[0][0].afterCompaction?.() ?? '';

    expect(text.match(/- Refused /g)).toHaveLength(5);
    expect(text).toContain('rule 7 ');
    expect(text).not.toContain('rule 2 ');
    expect(text).toContain('(2 older ones are not repeated here.)');
    expect(text).not.toContain('x'.repeat(600));
    expect(text).not.toContain('c'.repeat(200));
  });

  it('says a later message, a denial\'s reason and where the words from above are read once each, in a child plan', async () => {
    const ledger = await TreeLedger.open(new FakeEventStore(), { sessionId: 'root-session', limit: () => 1_000 }, { sessionReserve: 10 });
    const mandate = rootMandate({ level: 'act', autorun: true, autonomous: true, delegationTokens: 1_000, runners: ['claude-code'], models: {} });
    const carved = ledger.carve(ROOT_NODE, mandate, { level: 0, tokens: 300 }, { sessionId: 'child', taskId: 'd' });
    if (!carved.ok) throw new Error(JSON.stringify(carved.refusal));
    const boardOf = (node: string) => new NodeBoard({ log: ledger, node, git: { branch: () => undefined, blob: async () => undefined } });
    boardOf(ROOT_NODE).holdUserWords([{ id: 'C1', kind: 'constraint', text: 'Never touch the billing API.', at: 0, timestamp: '2026-11-01T00:00:00.000Z' }]);
    const h = setup(boardOf(carved.budget.path));
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');
    const { prompt, afterCompaction, readTask } = h.runner.spawn.mock.calls[0][0];
    h.sessions[0].emitEvent({ type: 'turn_start', text: prompt });
    h.sessions[0].emitEvent({ type: 'message_delivered', messageId: 'm1', text: 'Leave numbers for later.' });
    h.orchestrator.noteDenial('t1', 'Bash: rm -rf a*', 'Delete nothing through a pattern.');
    const times = (text: string, words: string) => text.split(words).length - 1;

    expect(times(prompt, 'Never touch the billing API.')).toBe(1);
    for (const text of [afterCompaction?.() ?? '', (await readTask!({ task: 'brief' })).text]) {
      for (const said of ['Every test passes.', 'Leave numbers for later.', 'Delete nothing through a pattern.', '- the board\'s pins: `read` with task "board"']) expect(times(text, said)).toBe(1);
    }
    expect((await readTask!({ task: 'board' })).text).toContain('Never touch the billing API.');
  });

  it('takes no rule from a denial on the session alone, as one for want of an answer in time is', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');
    h.sessions[0].emitEvent({ type: 'permission_decided', id: 'p1', decision: { decision: 'deny', note: 'no decision in time, retry in a simpler form' } });

    expect(h.runner.spawn.mock.calls[0][0].afterCompaction?.()).not.toContain('no decision in time');
  });

  it('says nothing to a runner that compacts after its task_complete, before the verdict', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');

    h.sessions[0].emitEvent({ type: 'completion_received', status: 'done' });

    expect(h.runner.spawn.mock.calls[0][0].afterCompaction?.()).toBeNull();
  });

  it('hands the spawn its standing rules, the first message without them, and what to say as it compacts', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');

    const spawned = h.runner.spawn.mock.calls[0][0];
    expect(spawned.standing?.rules).toContain('Nobody is watching this task as it runs');
    expect(spawned.standing?.prompt).toBe('Parse objects and arrays.\nEvery test passes.');
    expect(spawned.prompt).toBe(`${spawned.standing?.rules}\n\n${spawned.standing?.prompt}`);
    expect(spawned.afterCompaction?.()).toContain('Every test passes.');
    h.sessions[0].reportComplete({ status: 'done', summary: '' });
    await vi.waitFor(() => expect(h.task('t1').status).toBe('completed'));
    expect(spawned.afterCompaction?.()).toBeNull();
  });

  it('sends none to an attempt that has ended', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');
    h.sessions[0].reportComplete({ status: 'done', summary: '' });
    await vi.waitFor(() => expect(h.task('t1').status).toBe('completed'));

    h.sessions[0].emitEvent({ type: 'compaction', trigger: 'auto' });

    expect(sentByOrdewell(h.sessions[0])).toEqual([]);
    expect(h.sessions[0].delivered.filter((_, i) => h.sessions[0].fromOrdewell.includes(h.sessions[0].delivered[i]))).toEqual([]);
  });

  it('sends none to an attempt waiting for input, and its status stays', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');
    h.sessions[0].waitForInput();
    expect(h.task('t1')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'input' });
    const before = h.sessions[0].fromOrdewell.length;

    h.sessions[0].emitEvent({ type: 'compaction', trigger: 'auto' });

    expect(sentByOrdewell(h.sessions[0])).toEqual([]);
    expect(h.sessions[0].fromOrdewell).toHaveLength(before);
    expect(h.task('t1')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'input' });
  });

  it('sends none to an attempt waiting at a checkpoint', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');
    void h.sessions[0].callCheckpoint('May I?');
    await vi.waitFor(() => expect(h.task('t1')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'checkpoint' }));

    h.sessions[0].emitEvent({ type: 'compaction', trigger: 'auto' });

    expect(sentByOrdewell(h.sessions[0])).toEqual([]);
    expect(h.task('t1')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'checkpoint' });
  });
});

describe('the compaction message holds no completion back (ADR-0023 D6)', () => {
  it('a runner that compacts and calls task_complete in the same turn passes', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');

    h.sessions[0].emitEvent({ type: 'compaction', trigger: 'auto' });
    expect(sentByOrdewell(h.sessions[0])).toHaveLength(1);
    h.sessions[0].reportComplete({ status: 'done', summary: 'did it' });
    h.sessions[0].emitTurnEnd('completed');

    await vi.waitFor(() => expect(h.task('t1').status).toBe('completed'));
  });

  it('a message the person queued beside it still holds the completion, and voids it once delivered', async () => {
    const h = setup();
    h.orchestrator.loadPlan([plan()]);
    await h.orchestrator.forceStartTask('t1');

    h.sessions[0].emitEvent({ type: 'compaction', trigger: 'auto' });
    h.orchestrator.sendTaskMessage('t1', 'also handle numbers');
    h.sessions[0].reportComplete({ status: 'done', summary: 'did it' });
    h.sessions[0].emitTurnEnd('completed');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(h.task('t1').status).toBe('in_progress');
  });
});
