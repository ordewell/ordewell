import { describe, expect, it } from 'vitest';
import { createTask, RUN_SETTINGS_DEFAULTS, type ChildPlanEntry, type CommandOutcome, type IsolationMergeBlock, type SurfacePlan, type Task, type TaskLogEvent } from '@ordewell/core';
import type { HostToWebview, SettingsChange, WebviewToHost } from '../../protocol';
import { messageOf } from '../daemonTransport';
import { WebviewHandler, type RunBlock, type TakenBack, type WebviewSession } from '../WebviewHandler';

const DONE: CommandOutcome = { ok: true, message: 'Done.' };
const NOT_WAITING = 'The task is not waiting at a checkpoint: it was answered already, withdrawn, or has no runner left to hear it.';

const BLOCK: RunBlock = { autonomous: true, run: { ...RUN_SETTINGS_DEFAULTS }, maxParallel: 3, delegationOffered: true };
const TRANSCRIPT = { tasks: [], runners: [], status: 'draft', generatedAt: '', lastUpdated: '' } as SurfacePlan;

/** A session that answers what the test says, behind the port both hosts supply. */
function harness(answers: { waits?: boolean; outcome?: CommandOutcome | Error; logs?: Record<number, TaskLogEvent[]>; tasks?: Task[]; edits?: (revision?: string) => { revision?: string }; reviewing?: boolean; back?: TakenBack; on?: boolean; block?: Partial<RunBlock>; unreadable?: boolean; plans?: ChildPlanEntry[]; onAsk?: () => void } = {}) {
  const calls: unknown[][] = [];
  const posts: HostToWebview[] = [];
  const refusals: string[] = [];
  /** What the host said outside a card, in its own place for a refusal. */
  const refused: string[] = [];
  const window = { shows: 's1', runnerOn: false, plansDrawn: 0, says: undefined as string | undefined };
  const asked: string[] = [];
  const picked: string[] = [];
  const drawn: unknown[] = [];
  const failed: string[][] = [];
  const answer = async (...call: unknown[]): Promise<CommandOutcome> => {
    calls.push(call);
    const outcome = answers.outcome ?? DONE;
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  const edit = (name: string, of: string) => async (...given: unknown[]) => {
    const revision = given.at(-1) as string | undefined;
    await answer(name, of, ...given);
    return answers.edits?.(revision) ?? {};
  };
  const session = (id = window.shows): WebviewSession => ({
    id,
    cardEdit: edit('cardEdit', id),
    addTask: edit('addTask', id),
    removeTask: edit('removeTask', id),
    awaitsCheckpoint: () => ('waits' in answers ? answers.waits : true),
    execute: (command) => answer('execute', command),
    answerEscalation: (...given) => answer('answerEscalation', ...given),
    decideApproval: (...given) => answer('decideApproval', ...given),
    invokeTaskCommand: async (...given) => { await answer('invokeTaskCommand', ...given); },
    reviewRunDiff: async () => { await answer('reviewRunDiff', id); return 'diff --git a/x b/x'; },
    discardRun: async () => { await answer('discardRun', id); },
    cleanupRun: async () => { await answer('cleanupRun', id); },
    resolveConflict: async (taskId) => { await answer('resolveConflict', id, taskId); },
    removeAttachments: async () => { await answer('removeAttachments', id); return TRANSCRIPT; },
    stopPlanner: async () => { await answer('stopPlanner', id); return answers.back ?? { texts: [] }; },
    taskLogAttempts: async () => Object.keys(answers.logs ?? {}).map(Number),
    taskLog: async (_taskId, attempt) => answers.logs![attempt]!,
  });
  const handler = new WebviewHandler(
    {
      get session() { return session(); },
      post: (message) => posts.push(message),
      refused: (message) => refusals.push(message),
      planMoved: () => { window.plansDrawn += 1; },
      runnerPicked: (runner) => picked.push(runner),
      redraw: (saved) => drawn.push(saved),
      setPlanner: async (provider) => { await answer('setPlanner', provider); },
      setPlannerModel: async (change) => { await answer('setPlannerModel', change); },
      setRunnerEnabled: async (runnerId, enabled) => { await answer('setRunnerEnabled', runnerId, enabled); return answers.on ?? enabled; },
      runnerOn: () => window.runnerOn,
      runnersSettled: () => { calls.push(['runnersSettled']); },
      runBlock: async (sessionId) => { calls.push(['runBlock', sessionId]); return { ...BLOCK, ...answers.block }; },
      saveRunBlock: async (change, sessionId) => { await answer('saveRunBlock', change, sessionId); return { ...BLOCK, maxParallel: 9 }; },
      showRunBlock: (block) => drawn.push(block),
      children: {
        refresh: async () => {}, open: async () => {}, close: () => {}, openTaskLog: async () => {},
        message: async (...given) => { await answer('child.message', ...given); return 'queued'; },
        answer: async (given) => { await answer('child.answer', given); },
        plans: async () => answers.plans ?? [],
        tree: async (given) => { await answer('child.tree', given); return { plans: [], from: given.from, total: 0, states: { working: 0, parked: 0, ended: 0 } }; },
        stop: async (...given) => { await answer('child.stop', ...given); return 'Stopped #2 "Write the CSV".'; },
        show: async (childId) => {
          if (answers.unreadable) throw new Error('The plan cannot be read.');
          drawn.push(childId);
        },
      },
      failed: (what, error) => failed.push([what, messageOf(error)]),
      reviewDiff: async (read) => { drawn.push(await read()); },
      mergeInReview: async () => { if (answers.reviewing) calls.push(['mergeInReview']); return answers.reviewing === true; },
    },
    {
      tasks: () => answers.tasks ?? [],
      ask: async (request) => { asked.push(request.message); answers.onAsk?.(); return window.says as never; },
      refuse: (error) => refused.push(messageOf(error)),
    },
    { stop: () => { calls.push(['stopped on screen']); }, giveBack: (...given) => { calls.push(['giveBack', ...given]); } },
    { mergeAll: async () => { await answer('mergeAll'); return true; } },
  );
  return { handler, calls, posts, refusals, refused, window, asked, picked, drawn, failed };
}

type Checkpoint = Extract<WebviewToHost, { type: 'answerCheckpoint' }>;
type Escalation = Extract<WebviewToHost, { type: 'answerEscalation' }>;
const checkpoint = (fields: Partial<Checkpoint> = {}): Checkpoint => ({ type: 'answerCheckpoint', answerId: 'a1', taskId: 't1', approved: true, ...fields });
const escalation = (fields: Partial<Escalation> = {}): Escalation => ({ type: 'answerEscalation', requestId: 'r1', id: 'failed:t1:2', option: 'retry', ...fields });

describe('WebviewHandler: a checkpoint answer', () => {
  it.each<[string, Partial<Checkpoint>, object]>([
    ['an approval', {}, { answer: 'approve' }],
    ['an approval with words and a raise', { reason: 'Round half up.', raiseTokens: 700_000 }, { answer: 'approve', reason: 'Round half up.', raiseTokens: 700_000 }],
    ['a rejection with its reason', { approved: false, reason: 'wrong approach' }, { answer: 'reject', reason: 'wrong approach' }],
    ['the person\'s own words, as neither', { approved: false, reply: true, reason: 'Maria', question: 'Who?' }, { answer: 'reject', reply: true, reason: 'Maria', question: 'Who?' }],
    ['the question the person was shown', { question: 'Drop it?' }, { answer: 'approve', question: 'Drop it?' }],
    ['a rejection with no words', { approved: false, reason: '' }, { answer: 'reject' }],
  ])('sends %s as one command, and says it landed', async (_what, fields, sent) => {
    const h = harness();
    await h.handler.answerCheckpoint(checkpoint(fields));
    expect(h.calls).toEqual([['execute', { command: 'answer_checkpoint', task: 't1', ...sent }]]);
    expect(h.posts).toEqual([{ type: 'checkpointResult', answerId: 'a1' }]);
    expect(h.refusals).toEqual([]);
  });

  it('refuses a checkpoint nobody waits at in the daemon\'s words, and sends nothing', async () => {
    const h = harness({ waits: false });
    await h.handler.answerCheckpoint(checkpoint());
    expect(h.calls).toEqual([]);
    expect(h.posts).toEqual([{ type: 'checkpointResult', answerId: 'a1', error: NOT_WAITING }]);
    expect(h.refusals).toEqual([NOT_WAITING]);
  });

  it('sends the answer where only the session\'s host can say whether anyone waits', async () => {
    const h = harness({ waits: undefined });
    await h.handler.answerCheckpoint(checkpoint());
    expect(h.calls).toHaveLength(1);
  });

  it.each<[string, CommandOutcome | Error]>([
    ['the session refuses it', { ok: false, outcome: 'refused', message: 'The budget is spent.' }],
    ['the call fails', new Error('The budget is spent.')],
  ])('names the answer and why when %s', async (_what, outcome) => {
    const h = harness({ outcome });
    await h.handler.answerCheckpoint(checkpoint());
    expect(h.posts).toEqual([{ type: 'checkpointResult', answerId: 'a1', error: 'The budget is spent.' }]);
    expect(h.refusals).toEqual(['The budget is spent.']);
  });
});

describe('WebviewHandler: an escalation answer', () => {
  it('sends the option with its note and the user\'s yes, and says it landed', async () => {
    const h = harness();
    await h.handler.answerEscalation(escalation({ option: 'complete', note: 'by hand', confirmed: true }));
    expect(h.calls).toEqual([['answerEscalation', 'failed:t1:2', 'complete', 'by hand', true]]);
    expect(h.posts).toEqual([{ type: 'escalationAnswered', requestId: 'r1', id: 'failed:t1:2', ok: true }]);
  });

  it.each<[string, CommandOutcome | Error]>([
    ['the session refuses it', { ok: false, outcome: 'refused', message: 'That is no longer waiting on you.' }],
    ['the call fails', new Error('That is no longer waiting on you.')],
  ])('gives the inbox alone the reason when %s', async (_what, outcome) => {
    const h = harness({ outcome });
    await h.handler.answerEscalation(escalation());
    expect(h.posts).toEqual([{ type: 'escalationAnswered', requestId: 'r1', id: 'failed:t1:2', ok: false, message: 'That is no longer waiting on you.' }]);
    expect(h.refusals).toEqual([]);
  });

  const BLOCKED: IsolationMergeBlock[] = [{ repo: '.', reason: 'uncommitted-changes', files: ['src/login.tsx'] }];
  it('names what in the user\'s checkout held a Merge all it stopped', async () => {
    const h = harness({ outcome: { ok: false, outcome: 'refused', message: 'Merge all stopped.', payload: { kind: 'merge', result: { outcome: 'blocked', blocked: BLOCKED } } } });
    await h.handler.answerEscalation(escalation({ option: 'merge' }));
    expect(h.posts).toEqual([{ type: 'escalationAnswered', requestId: 'r1', id: 'failed:t1:2', ok: false, message: 'Merge all stopped.', heldBy: BLOCKED }]);
  });

  it('asks a Merge all as every other is asked, unless its card has asked already', async () => {
    const chat = harness();
    await chat.handler.answerEscalation(escalation({ id: 'merge-all:r1:abc', option: 'merge-all' }));
    expect(chat.calls).toEqual([['mergeAll']]);
    expect(chat.posts).toEqual([{ type: 'escalationAnswered', requestId: 'r1', id: 'merge-all:r1:abc', ok: true }]);
    const review = harness({ reviewing: true });
    await review.handler.answerEscalation(escalation({ id: 'merge-all:r1:abc', option: 'merge-all' }));
    expect(review.calls).toEqual([['mergeInReview']]);
    const confirmed = harness();
    await confirmed.handler.answerEscalation(escalation({ id: 'merge-all:r1:abc', option: 'merge-all', confirmed: true }));
    expect(confirmed.calls).toEqual([['answerEscalation', 'merge-all:r1:abc', 'merge-all', undefined, true]]);
  });

  it('names no hold for a Merge all git stopped', async () => {
    const h = harness({ outcome: { ok: false, outcome: 'refused', message: 'It conflicts.', payload: { kind: 'merge', result: { outcome: 'conflict', files: ['a.ts'], branch: 'b' } } } });
    await h.handler.answerEscalation(escalation({ option: 'merge' }));
    expect(h.posts).toEqual([{ type: 'escalationAnswered', requestId: 'r1', id: 'failed:t1:2', ok: false, message: 'It conflicts.' }]);
  });
});

/** Every way a control can come to nothing: the session's refusal, and a call that brought no answer. */
const COMES_TO_NOTHING: Array<[string, CommandOutcome | Error]> = [
  ['the session refuses it', { ok: false, outcome: 'refused', message: 'The task is not running.' }],
  ['the call fails', new Error('The task is not running.')],
];

describe('WebviewHandler: an approval', () => {
  it('goes to the session as the yes or no it is, and is told of by the session alone', async () => {
    const h = harness();
    await h.handler.resolveApproval({ type: 'resolveApproval', id: 'ap-1', granted: true });
    await h.handler.resolveApproval({ type: 'resolveApproval', id: 'ap-1', granted: false });
    expect(h.calls).toEqual([['decideApproval', 'ap-1', true], ['decideApproval', 'ap-1', false]]);
    expect([h.posts, h.refused]).toEqual([[], []]);
  });

  it.each(COMES_TO_NOTHING)('says why when %s', async (_what, outcome) => {
    const h = harness({ outcome });
    await h.handler.resolveApproval({ type: 'resolveApproval', id: 'ap-1', granted: true });
    expect(h.refused).toEqual(['The task is not running.']);
  });
});

describe('WebviewHandler: talking to a task', () => {
  it.each([
    [{ type: 'sendTaskMessage', text: 'use zod' }, { command: 'message_task', task: 't1', text: 'use zod' }],
    [{ type: 'sendTaskMessageNow', text: 'stop' }, { command: 'message_task', task: 't1', text: 'stop', force: true }],
    [{ type: 'removeQueuedTaskMessage', id: 'm1' }, { command: 'remove_queued', task: 't1', id: 'm1' }],
    [{ type: 'sendQueuedTaskMessageNow', id: 'm1' }, { command: 'force_send_queued', task: 't1', id: 'm1' }],
    [{ type: 'interruptTask' }, { command: 'interrupt_task', task: 't1' }],
  ] as const)('sends %o as one command at the seam', async (message, command) => {
    const h = harness();
    await h.handler.taskMessage({ ...message, taskId: 't1' });
    expect(h.calls).toEqual([['execute', command]]);
    expect(h.refused).toEqual([]);
  });

  it('runs one of the runner\'s own commands', async () => {
    const h = harness();
    await h.handler.invokeTaskCommand({ type: 'invokeTaskCommand', taskId: 't1', name: 'compact', args: 'all' });
    expect(h.calls).toEqual([['invokeTaskCommand', 't1', 'compact', 'all']]);
  });

  it.each(COMES_TO_NOTHING)('says why a message went nowhere when %s', async (_what, outcome) => {
    const h = harness({ outcome });
    await h.handler.taskMessage({ type: 'sendTaskMessage', taskId: 't1', text: 'use zod' });
    expect(h.posts).toEqual([{ type: 'wordsBack', box: 'message', taskId: 't1', text: 'use zod', refused: 'The task is not running.' }]);
    // Never where the planner's own errors are said.
    expect(h.refused).toEqual([]);
    expect(h.refusals).toEqual(['The task is not running.']);
  });

  it('says why a runner\'s command was not run', async () => {
    const h = harness({ outcome: new Error('The runner has no such command.') });
    await h.handler.invokeTaskCommand({ type: 'invokeTaskCommand', taskId: 't1', name: 'compact', args: '' });
    expect(h.refused).toEqual([]);
    expect(h.posts).toEqual([expect.objectContaining({ box: 'message', refused: 'The runner has no such command.' })]);
  });
});

describe('WebviewHandler: words that did not get through', () => {
  const back = (h: ReturnType<typeof harness>) => h.posts.filter((m) => m.type === 'wordsBack');
  const prompt = { kind: 'prompt', prompt: 'Parse YAML too.' } as const;
  const draft = { title: 'Docs', prompt: 'Write them.', dependencies: [] };

  it.each(COMES_TO_NOTHING)('go back to the task box they came from when %s', async (_what, outcome) => {
    const h = harness({ outcome });
    await h.handler.taskMessage({ type: 'sendTaskMessage', taskId: 't1', text: 'use zod' });
    await h.handler.taskMessage({ type: 'sendTaskMessageNow', taskId: 't2', text: 'stop' });
    expect(back(h)).toEqual([
      { type: 'wordsBack', box: 'message', taskId: 't1', text: 'use zod', refused: 'The task is not running.' },
      { type: 'wordsBack', box: 'message', taskId: 't2', text: 'stop', refused: 'The task is not running.' },
    ]);
  });

  it('go back as typed when the runner did not take its command', async () => {
    const h = harness({ outcome: new Error('The runner has no such command.') });
    await h.handler.invokeTaskCommand({ type: 'invokeTaskCommand', taskId: 't1', name: 'compact', args: 'all' });
    await h.handler.invokeTaskCommand({ type: 'invokeTaskCommand', taskId: 't1', name: 'compact', args: '' });
    expect(back(h).map((m) => m.box === 'message' && m.text)).toEqual(['/compact all', '/compact']);
  });

  it.each(COMES_TO_NOTHING)('go back to the prompt or the new task form when %s', async (_what, outcome) => {
    const h = harness({ outcome: outcome instanceof Error ? outcome : new Error(outcome.message) });
    await h.handler.editTask({ type: 'editTask', taskId: 't1', edit: prompt });
    await h.handler.addTask({ type: 'addTask', draft });
    expect(back(h)).toEqual([
      { type: 'wordsBack', box: 'prompt', taskId: 't1', text: 'Parse YAML too.' },
      { type: 'wordsBack', box: 'newTask', draft },
    ]);
  });

  it('are not said for what landed, or for what was never typed', async () => {
    const landed = harness();
    await landed.handler.taskMessage({ type: 'sendTaskMessage', taskId: 't1', text: 'use zod' });
    await landed.handler.invokeTaskCommand({ type: 'invokeTaskCommand', taskId: 't1', name: 'compact', args: '' });
    await landed.handler.editTask({ type: 'editTask', taskId: 't1', edit: prompt });
    await landed.handler.addTask({ type: 'addTask', draft });
    const refused = harness({ outcome: new Error('Not running.') });
    await refused.handler.taskMessage({ type: 'interruptTask', taskId: 't1' });
    await refused.handler.editTask({ type: 'editTask', taskId: 't1', edit: { kind: 'runner', runner: 'codex' } });
    expect([...back(landed), ...back(refused)]).toEqual([]);
  });

  it('are not handed to the box of another session the window has gone to', async () => {
    const h: ReturnType<typeof harness> = harness({
      get outcome() { h.window.shows = 's2'; return new Error('Not running.'); },
    });
    await h.handler.taskMessage({ type: 'sendTaskMessage', taskId: 't1', text: 'use zod' });
    expect(back(h)).toEqual([]);
  });
});

describe('WebviewHandler: the commands a task\'s runner offers', () => {
  const loaded = (name: string): TaskLogEvent => ({ type: 'runner_loaded', commands: [{ name, description: '', kind: 'command' }], mcpServers: [] }) as unknown as TaskLogEvent;
  const offered = (h: ReturnType<typeof harness>) => h.posts.flatMap((m) => (m.type === 'taskCommands' ? [m.commands.map((c) => c.name)] : []));

  it('are what the latest attempt loaded last', async () => {
    const h = harness({ logs: { 1: [loaded('old')], 2: [loaded('plan'), loaded('review')] } });
    await h.handler.taskCommands('t1');
    expect(offered(h)).toEqual([['review']]);
  });

  it.each<[string, Record<number, TaskLogEvent[]>]>([['no attempt', {}], ['an attempt that loaded none', { 1: [] }]])('are none for %s', async (_what, logs) => {
    const h = harness({ logs });
    await h.handler.taskCommands('t1');
    expect(offered(h)).toEqual([[]]);
  });

  it('are none, and no error, where the log cannot be read', async () => {
    const h = harness({ logs: { 1: undefined as unknown as TaskLogEvent[] } });
    await h.handler.taskCommands('t1');
    expect(offered(h)).toEqual([[]]);
    expect(h.refused).toEqual([]);
  });

  it('are not drawn in a session the window moved to meanwhile', async () => {
    const h = harness({ logs: { 1: [loaded('review')] } });
    const asked = h.handler.taskCommands('t1');
    h.window.shows = 's2';
    await asked;
    expect(offered(h)).toEqual([]);
  });
});

describe('WebviewHandler: plan edits', () => {
  const PLAN = [
    createTask({ id: 't1', order: 1, title: 'Parse' }),
    createTask({ id: 't2', order: 2, title: 'Stream', dependencies: ['t1'] }),
  ];
  const prompt = { kind: 'prompt', prompt: 'Do it differently' } as const;

  it('sends a card\'s edit whole, with the plan it was made on, and draws the plan the session holds', async () => {
    const h = harness();
    await h.handler.editTask({ type: 'editTask', taskId: 't1', edit: prompt, revision: 'r1' });
    expect(h.calls).toEqual([['cardEdit', 's1', 't1', prompt, 'r1']]);
    expect(h.window.plansDrawn).toBe(1);
    expect(h.picked).toEqual([]);
  });

  it('tells the host of the runner a card moves its task to', async () => {
    const h = harness();
    await h.handler.editTask({ type: 'editTask', taskId: 't1', edit: { kind: 'runner', runner: 'codex' } });
    expect(h.picked).toEqual(['codex']);
  });

  it('makes an edit sent before the last was answered on the plan that one left', async () => {
    const h = harness({ edits: (revision) => ({ revision: `${revision}+` }) });
    await Promise.all([
      h.handler.editTask({ type: 'editTask', taskId: 't1', edit: prompt, revision: 'r1' }),
      h.handler.addTask({ type: 'addTask', draft: { title: 'Docs', dependencies: [] }, revision: 'r1' }),
    ]);
    expect(h.calls.map((call) => call.at(-1))).toEqual(['r1', 'r1+']);
  });

  it('says why an edit was refused, and draws the plan as it stands', async () => {
    const h = harness({ outcome: new Error('The plan changed since.') });
    await h.handler.editTask({ type: 'editTask', taskId: 't1', edit: prompt });
    await h.handler.addTask({ type: 'addTask', draft: { title: 'Docs', dependencies: [] } });
    expect(h.refused).toEqual(['The plan changed since.', 'The plan changed since.']);
    expect(h.window.plansDrawn).toBe(2);
  });

  it('adds what the form filled in and nothing else, its title standing in for a prompt left blank', async () => {
    const h = harness();
    const smuggled = { title: ' Docs ', dependencies: ['t2'], id: 'hijack', status: 'completed' };
    await h.handler.addTask({ type: 'addTask', draft: smuggled });
    await h.handler.addTask({ type: 'addTask', draft: { title: 'Docs', prompt: 'write it', assignedRunner: 'codex', assignedModel: { modelId: 'm', modelLabel: 'M' }, taskMode: 'agent', dependencies: [] } });
    expect(h.calls.map((call) => call[2])).toEqual([
      { title: 'Docs', description: 'Docs', prompt: 'Docs', type: 'ai', dependencies: ['t2'] },
      { title: 'Docs', description: 'Docs', prompt: 'write it', type: 'ai', dependencies: [], assignedRunner: 'codex', assignedModel: { modelId: 'm', modelLabel: 'M' }, taskMode: 'agent' },
    ]);
  });

  it('adds no nameless task', async () => {
    const h = harness();
    await h.handler.addTask({ type: 'addTask', draft: { title: '   ', dependencies: [] } });
    expect(h.calls).toEqual([]);
  });

  it('removes a task only on a yes to the question that names what depends on it', async () => {
    const h = harness({ tasks: PLAN });
    await h.handler.removeTask({ type: 'removeTask', taskId: 't1' });
    expect(h.asked[0]).toContain('#2 Stream');
    expect(h.calls).toEqual([]);

    h.window.says = 'remove';
    await h.handler.removeTask({ type: 'removeTask', taskId: 't1' });
    expect(h.calls).toEqual([['removeTask', 's1', 't1', undefined]]);
    expect(h.window.plansDrawn).toBe(1);
  });

  it('removes it from the session it was asked of, wherever the window is by the time of the yes', async () => {
    const h = harness({ tasks: PLAN });
    h.window.says = 'remove';
    const removing = h.handler.removeTask({ type: 'removeTask', taskId: 't1' });
    h.window.shows = 's2';
    await removing;
    expect(h.calls).toEqual([['removeTask', 's1', 't1', undefined]]);
  });

  it('refuses to remove a loop\'s check in core\'s words, without asking', async () => {
    const h = harness({ tasks: [createTask({ id: 'c', order: 1, title: 'Review', loop: { body: ['f'], maxRounds: 3 } }), createTask({ id: 'f', order: 2, title: 'Fix', dependencies: ['c'] })] });
    h.window.says = 'remove';
    await h.handler.removeTask({ type: 'removeTask', taskId: 'c' });
    expect(h.refused).toEqual([expect.stringContaining('"Review" is a loop\'s check: remove its body tasks first')]);
    expect([h.asked, h.calls]).toEqual([[], []]);
  });
});

describe('WebviewHandler: the run\'s isolated work', () => {
  const act = (h: ReturnType<typeof harness>, action: Extract<WebviewToHost, { type: 'isolationAction' }>['action'], taskId?: string) =>
    h.handler.isolationAction({ type: 'isolationAction', action, ...(taskId ? { taskId } : {}) });

  it('hands the host the diff to show, and draws no plan again for a read', async () => {
    const h = harness();
    await act(h, 'reviewDiff');
    expect(h.drawn).toEqual(['diff --git a/x b/x']);
    expect(h.window.plansDrawn).toBe(0);
  });

  it('merges through the chat\'s questions, or through the host\'s own view where it has one open', async () => {
    const chat = harness();
    await act(chat, 'merge');
    expect(chat.calls).toEqual([['mergeAll']]);

    const review = harness({ reviewing: true });
    await act(review, 'merge');
    expect(review.calls).toEqual([['mergeInReview']]);
    expect(review.window.plansDrawn).toBe(1);
  });

  it('discards the run only on a yes, and the run it was asked of', async () => {
    const h = harness();
    await act(h, 'discard');
    expect(h.asked).toEqual([expect.stringContaining('Discard the whole run?')]);
    expect(h.calls).toEqual([]);

    h.window.says = 'discard';
    const discarding = act(h, 'discard');
    h.window.shows = 's2';
    await discarding;
    expect(h.calls).toEqual([['discardRun', 's1']]);
  });

  it('cleans up, and adds the task that resolves a conflict, with no question', async () => {
    const h = harness();
    await act(h, 'cleanup');
    await act(h, 'resolveConflict', 't1');
    await act(h, 'resolveConflict');
    expect(h.calls).toEqual([['cleanupRun', 's1'], ['resolveConflict', 's1', 't1']]);
    expect(h.asked).toEqual([]);
  });

  it.each(['reviewDiff', 'merge', 'cleanup', 'resolveConflict'] as const)('says in the chat why %s failed', async (action) => {
    const h = harness({ outcome: new Error('The run is still running: stop it first') });
    await act(h, action, 't1');
    expect(h.posts).toEqual([{ type: 'showError', error: 'Isolation action failed: The run is still running: stop it first' }]);
  });
});

describe('WebviewHandler: attachments', () => {
  it('removes them only on a yes, and draws the chat from the transcript that names them', async () => {
    const h = harness();
    await h.handler.removeAttachments();
    expect([h.calls, h.drawn]).toEqual([[], []]);

    h.window.says = 'remove';
    await h.handler.removeAttachments();
    expect(h.calls).toEqual([['removeAttachments', 's1']]);
    expect(h.drawn).toEqual([TRANSCRIPT]);
  });

  it('draws nothing over a session the window moved to meanwhile', async () => {
    const h = harness();
    h.window.says = 'remove';
    const removing = h.handler.removeAttachments();
    h.window.shows = 's2';
    await removing;
    expect(h.calls).toEqual([['removeAttachments', 's1']]);
    expect(h.drawn).toEqual([]);
  });
});

describe('WebviewHandler: Stop', () => {
  it('ends the turn on screen at once, then the planner\'s, giving back what waited behind it as one message', async () => {
    const h = harness({ back: { texts: ['use sqlite', 'add a cache'], attachments: [] } });
    await h.handler.stopPlanning();
    expect(h.calls).toEqual([['stopped on screen'], ['stopPlanner', 's1'], ['giveBack', 'use sqlite\nadd a cache', []]]);
  });

  it('gives nothing back where nothing waited, nor into another session\'s composer', async () => {
    const none = harness();
    await none.handler.stopPlanning();
    expect(none.calls).toEqual([['stopped on screen'], ['stopPlanner', 's1']]);

    const moved = harness({ back: { texts: ['use sqlite'] } });
    const stopping = moved.handler.stopPlanning();
    moved.window.shows = 's2';
    await stopping;
    expect(moved.calls).toEqual([['stopped on screen'], ['stopPlanner', 's1']]);
  });
});

describe('WebviewHandler: who plans', () => {
  it('answers a switch once it is made, and one that was refused all the same', async () => {
    const h = harness();
    await h.handler.setPlanner({ type: 'setPlanner', provider: 'codex', requestId: 'p1' });
    expect(h.calls).toEqual([['setPlanner', 'codex']]);
    expect(h.posts).toEqual([{ type: 'plannerChoiceSaved', requestId: 'p1' }]);

    const refused = harness({ outcome: new Error('Codex is signed out.') });
    await expect(refused.handler.setPlanner({ type: 'setPlanner', provider: 'codex', requestId: 'p1' })).rejects.toThrow('Codex is signed out.');
    expect(refused.posts).toEqual([{ type: 'plannerChoiceSaved', requestId: 'p1' }]);
  });

  it('saves a model with the planner it was listed for, and its default effort where none was picked', async () => {
    const h = harness();
    await h.handler.setPlannerModel({ type: 'setPlannerModel', modelId: 'gpt-5', effort: 'high', provider: 'openai' });
    await h.handler.setPlannerModel({ type: 'setPlannerModel', modelId: 'gpt-5' });
    expect(h.calls).toEqual([['setPlannerModel', { provider: 'openai', model: 'gpt-5', effort: 'high' }], ['setPlannerModel', { model: 'gpt-5', effort: '' }]]);
  });
});

describe('WebviewHandler: a Runners pill', () => {
  const click = { type: 'setRunnerEnabled', runnerId: 'codex', enabled: true, requestId: 'q1' } as const;
  const answered = (enabled: boolean) => [{ type: 'runnerChoiceSaved', requestId: 'q1', runnerId: 'codex', enabled }];

  it('is answered with what the session holds after the save, then the lists are drawn', async () => {
    const h = harness({ on: false });
    await h.handler.setRunnerEnabled(click);
    expect(h.posts).toEqual(answered(false));
    expect(h.calls).toEqual([['setRunnerEnabled', 'codex', true], ['runnersSettled']]);
  });

  it('goes back to what is held when the switch is refused, saying why', async () => {
    const h = harness({ outcome: new Error('Codex is signed out.') });
    await h.handler.setRunnerEnabled(click);
    expect(h.posts).toEqual(answered(false));
    expect(h.failed).toEqual([['setRunnerEnabled', 'Codex is signed out.']]);
    expect(h.calls.at(-1)).toEqual(['runnersSettled']);
  });

  it.each([['saved', undefined], ['refused', new Error('Codex is signed out.')]] as const)('settles on what the session moved to shows when it was %s for the one left', async (_what, outcome) => {
    const h = harness({ outcome });
    h.window.runnerOn = false;
    const switching = h.handler.setRunnerEnabled(click);
    h.window.shows = 's2';
    await switching;
    expect(h.posts).toEqual(answered(false));
    expect(h.failed).toEqual([]);
    expect(h.calls).toEqual([['setRunnerEnabled', 'codex', true]]);
  });
});

describe('WebviewHandler: the Run block', () => {
  const change = (h: ReturnType<typeof harness>, fields: SettingsChange) => h.handler.changeSettings({ type: 'changeSettings', change: fields });
  const saves = (h: ReturnType<typeof harness>) => h.calls.filter(([name]) => name === 'saveRunBlock').map(([, saved]) => saved);

  it('saves a change that risks nothing with no question, and shows what is held then', async () => {
    const h = harness();
    await change(h, { autonomous: false, maxParallel: 9, run: { wakeUpReadBudget: 20 } });
    expect(h.calls).toEqual([['runBlock', 's1'], ['saveRunBlock', { autonomous: false, maxParallel: 9, run: { wakeUpReadBudget: 20 } }, 's1']]);
    expect(h.asked).toEqual([]);
    expect(h.drawn).toEqual([expect.objectContaining({ maxParallel: 9 })]);
  });

  it('saves nothing of a change whose risk was declined, and shows the values held', async () => {
    const h = harness();
    await change(h, { autonomous: false, run: { autorun: true } });
    expect(h.asked).toEqual(['Start plans without review?']);
    expect(saves(h)).toEqual([]);
    expect(h.drawn).toEqual([BLOCK]);

    h.window.says = 'accept';
    await change(h, { run: { autorun: true } });
    expect(saves(h)).toEqual([{ run: { autorun: true } }]);
  });

  it('asks about Subplanners only as their budget turns them on, and never saves the kept one', async () => {
    const h = harness({ block: { run: { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 0 } } });
    h.window.says = 'accept';
    await change(h, { run: { delegationTokens: 5, delegationBudget: 1 } });
    expect(h.asked).toEqual(['Turn Subplanners on?']);
    expect(saves(h)).toEqual([{ run: { delegationTokens: 5 } }]);

    const on = harness({ block: { run: { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 4 } } });
    await change(on, { run: { delegationTokens: 5 } });
    expect(on.asked).toEqual([]);
  });

  it.each([false, undefined])('drops a Subplanners budget where they are not offered (%s), and saves the rest', async (delegationOffered) => {
    const h = harness({ block: { delegationOffered } });
    await change(h, { run: { delegationTokens: 5, delegationUnlimited: true, supervisorLevel: 'off' } });
    expect(h.asked).toEqual([]);
    expect(saves(h)).toEqual([{ run: { supervisorLevel: 'off' } }]);
  });

  it('is saved to the session it was changed in, and draws nothing over the one moved to', async () => {
    const h = harness();
    h.window.says = 'accept';
    const changing = change(h, { run: { autorun: true } });
    h.window.shows = 's2';
    await changing;
    expect(h.calls.at(-1)).toEqual(['saveRunBlock', { run: { autorun: true } }, 's1']);
    expect(h.drawn).toEqual([]);
  });
});

describe('WebviewHandler: a child plan', () => {
  const words = { type: 'messageChild', childId: 'k1', text: 'Add a test.' } as const;
  const approval = { type: 'answerChildCheckpoint', answerId: 'c1', childId: 'k1', taskId: 'n', question: 'Drop it?', answer: 'approve' } as const;

  it('is told what a person says, which is answered with whether it woke, and drawn again', async () => {
    const h = harness();
    await h.handler.messageChild(words);
    expect(h.calls).toEqual([['child.message', 'k1', 'Add a test.']]);
    expect(h.posts).toEqual([{ type: 'childMessageResult', childId: 'k1', status: 'queued' }]);
    expect(h.drawn).toEqual(['k1']);
  });

  it('is sent no empty words', async () => {
    const h = harness();
    await h.handler.messageChild({ ...words, text: '  ' });
    expect(h.calls).toEqual([]);
    expect(h.posts).toEqual([{ type: 'childMessageResult', childId: 'k1', error: 'The child plan is no longer open.' }]);
  });

  it('is answered on its own task, and drawn again, so the question waiting now is the one shown', async () => {
    const h = harness();
    await h.handler.answerChildCheckpoint(approval);
    expect(h.calls).toEqual([['child.answer', approval]]);
    expect(h.posts).toEqual([{ type: 'checkpointResult', answerId: 'c1' }]);
    expect(h.drawn).toEqual(['k1']);
  });

  it('gives back a refusal in its own words, and is drawn again: the question refused may have moved on', async () => {
    const h = harness({ outcome: new Error('That question has moved on.') });
    await h.handler.messageChild(words);
    await h.handler.answerChildCheckpoint(approval);
    expect(h.posts).toEqual([
      { type: 'childMessageResult', childId: 'k1', error: 'That question has moved on.' },
      { type: 'checkpointResult', answerId: 'c1', error: 'That question has moved on.' },
    ]);
    expect(h.drawn).toEqual(['k1', 'k1']);
  });

  it('has one word on what landed or was refused, when it cannot be drawn after', async () => {
    const landed = harness({ unreadable: true });
    await landed.handler.answerChildCheckpoint(approval);
    expect(landed.posts).toEqual([{ type: 'checkpointResult', answerId: 'c1' }, { type: 'childNotice', childId: 'k1', message: 'The plan cannot be read.' }]);

    const refused = harness({ unreadable: true, outcome: new Error('Tree unavailable') });
    await refused.handler.messageChild(words);
    expect(refused.posts).toEqual([{ type: 'childMessageResult', childId: 'k1', error: 'Tree unavailable' }]);
  });
});

describe('WebviewHandler: the whole tree', () => {
  it('answers a page to the one that asked, and why there is none', async () => {
    const h = harness();
    await h.handler.readTree({ type: 'readTree', requestId: 'r1', under: 'root/1', from: 31 });
    expect(h.calls).toEqual([['child.tree', { under: 'root/1', from: 31 }]]);
    expect(h.posts).toEqual([{ type: 'treePage', requestId: 'r1', view: { plans: [], from: 31, total: 0, states: { working: 0, parked: 0, ended: 0 } } }]);
    const refused = harness({ outcome: new Error('Tree unavailable') });
    await refused.handler.readTree({ type: 'readTree', requestId: 'r2', from: 1 });
    expect(refused.posts).toEqual([{ type: 'treePage', requestId: 'r2', error: 'Tree unavailable' }]);
  });
});

describe('WebviewHandler: a stop below the root', () => {
  const plan = (sessionId: string, parent: string, taskId: string, title: string, over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({ sessionId, parent, taskId, title, node: 'root/1', depth: 2, state: 'working', ...over });
  const TREE = [
    plan('k1', 's1', 'd', 'Reports', { depth: 1 }),
    plan('k2', 'k1', 'csv', 'CSV writer', { state: 'parked' }),
    plan('k3', 'k2', 'q', 'Quoting', { depth: 3 }),
    plan('k4', 'k2', 'old', 'An earlier try', { depth: 3, state: 'ended' }),
  ];

  it('stops one task of the plan that holds it at once, and says what it stopped', async () => {
    const h = harness({ plans: TREE });
    await h.handler.stopChildTask({ type: 'stopChildTask', childId: 'k1', taskId: 'plain' });
    expect(h.asked).toEqual([]);
    expect(h.calls).toEqual([['child.stop', 'k1', 'plain']]);
    expect(h.posts).toEqual([{ type: 'childNotice', childId: 'k1', taskId: 'plain', message: 'Stopped #2 "Write the CSV".' }]);
    expect(h.drawn).toEqual(['k1']);
  });

  it('asks before it stops a delegated task, naming its plan and how many live ones go with it', async () => {
    const h = harness({ plans: TREE });
    await h.handler.stopChildTask({ type: 'stopChildTask', childId: 'k1', taskId: 'csv' });
    expect(h.asked).toEqual(['Stop the plan "CSV writer"?']);
    expect(h.calls).toEqual([]);
    expect(h.posts).toEqual([]);
    h.window.says = 'stop';
    await h.handler.stopChildTask({ type: 'stopChildTask', childId: 'k1', taskId: 'csv' });
    expect(h.calls).toEqual([['child.stop', 'k1', 'csv']]);
    expect(h.posts).toEqual([{ type: 'childNotice', childId: 'k1', taskId: 'csv', message: 'Stopped #2 "Write the CSV". The plan below it stops too.' }]);
  });

  it('stops a whole plan through the task that holds it, in the plan above', async () => {
    const h = harness({ plans: TREE });
    h.window.says = 'stop';
    await h.handler.stopChildPlan({ type: 'stopChildPlan', childId: 'k2' });
    expect(h.calls).toEqual([['child.stop', 'k1', 'csv']]);
  });

  it('stops a first-level plan as the root\'s own task', async () => {
    const h = harness({ plans: TREE });
    h.window.says = 'stop';
    await h.handler.stopChildPlan({ type: 'stopChildPlan', childId: 'k1' });
    expect(h.asked).toEqual(['Stop the plan "Reports"?']);
    expect(h.calls).toEqual([['execute', { command: 'stop_task', task: 'd' }]]);
    expect(h.posts).toEqual([{ type: 'childNotice', childId: 'k1', message: 'Done. The 2 plans below it stop too.' }]);
  });

  it('says why a stop did not happen, and that an ended plan has nothing to stop', async () => {
    const refused = harness({ plans: TREE, outcome: new Error('It has finished already.') });
    await refused.handler.stopChildTask({ type: 'stopChildTask', childId: 'k1', taskId: 'plain' });
    expect(refused.posts).toEqual([{ type: 'childNotice', childId: 'k1', taskId: 'plain', message: 'Not stopped: It has finished already.' }]);
    const ended = harness({ plans: TREE });
    await ended.handler.stopChildPlan({ type: 'stopChildPlan', childId: 'k4' });
    expect(ended.asked).toEqual([]);
    expect(ended.calls).toEqual([]);
    expect(ended.posts).toEqual([{ type: 'childNotice', childId: 'k4', message: 'Not stopped: This child plan has ended, so it only reads.' }]);
  });

  describe('while the question is up', () => {
    /** Answers yes, once `meanwhile` has happened. */
    const asking = (meanwhile: (h: ReturnType<typeof harness>, plans: ChildPlanEntry[]) => void) => {
      const plans = [...TREE];
      const h: ReturnType<typeof harness> = harness({ plans, onAsk: () => { h.window.says = 'stop'; meanwhile(h, plans); } });
      return h;
    };

    it('stops nothing in another session the window went to', async () => {
      const h = asking((now) => { now.window.shows = 's2'; });
      await h.handler.stopChildPlan({ type: 'stopChildPlan', childId: 'k1' });
      expect(h.asked).toHaveLength(1);
      expect(h.calls).toEqual([]);
      expect(h.posts).toEqual([]);
    });

    it.each<[string, (plans: ChildPlanEntry[]) => void, string]>([
      ['ended', (plans) => { plans[1] = { ...plans[1]!, state: 'ended' }; }, 'Not stopped: "CSV writer" ended while you were asked, so there was nothing left to stop.'],
      ['ended and a fresh retry took its task', (plans) => { plans[1] = { ...plans[1]!, state: 'ended' }; plans.push(plan('k5', 'k1', 'csv', 'CSV writer')); }, 'Not stopped: "CSV writer" was started again while you were asked. The new attempt goes on: stop it if you mean that one.'],
    ])('stops no later attempt where the plan %s', async (_how, change, message) => {
      const h = asking((_now, plans) => change(plans));
      await h.handler.stopChildPlan({ type: 'stopChildPlan', childId: 'k2' });
      expect(h.calls).toEqual([]);
      expect(h.posts).toEqual([{ type: 'childNotice', childId: 'k2', message }]);
    });
  });
});
