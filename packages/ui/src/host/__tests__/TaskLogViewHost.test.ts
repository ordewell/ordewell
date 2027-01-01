import { describe, it, expect, vi } from 'vitest';
import { INTERRUPTED_REASON } from '@ordewell/core';
import type { AccountLimitSnapshot, ExecutionCommand, StreamStamp, TaskLogEvent } from '@ordewell/core';
import { TaskLogViewHost, type TaskLogSubject, type TaskLogViewPort } from '../TaskLogViewHost';
import { taskLogPage, taskLogTail } from '@ordewell/core/plan-utils';
import { applyConversationPatch, EMPTY_PATCHED_VIEW, patchedBlocks } from '../../shared/conversationPatch';
import type { HostToTaskLog } from '../../protocol';

const attemptOne: TaskLogEvent[] = [
  { type: 'turn_start', message: 'do it' },
  { type: 'text', text: 'working…' },
  { type: 'turn_end', reason: 'completed' },
];
const attemptTwo: TaskLogEvent[] = [
  { type: 'turn_start', message: 'again' },
  { type: 'text', text: 'second try' },
];

const running = (): TaskLogSubject => ({
  task: { order: 2, title: 'Parse JSON', type: 'ai', status: 'in_progress', assignedRunner: 'claude-code' },
  label: '2',
  idleSince: null,
  continuable: false,
  approvals: 0,
});

interface Fake {
  host: TaskLogViewHost;
  port: TaskLogViewPort & { execute: ReturnType<typeof vi.fn>; invokeTaskCommand: ReturnType<typeof vi.fn>; openFile: ReturnType<typeof vi.fn>; failed: ReturnType<typeof vi.fn> };
  seen: HostToTaskLog[];
  subject: { current: TaskLogSubject };
  logs: Record<number, TaskLogEvent[]>;
  limits: { current: readonly AccountLimitSnapshot[] };
}

/** A host over a fake port: an in-memory log read at once, as an in-process session reads it, unless `daemon` defers every read. */
function fake(over: Partial<TaskLogViewPort> = {}, logs: Record<number, TaskLogEvent[]> = { 1: attemptOne }): Fake {
  const subject = { current: running() };
  const limits = { current: [] as readonly AccountLimitSnapshot[] };
  const port = {
    subject: () => subject.current,
    accountLimits: () => limits.current,
    attempts: () => ({ attempts: Object.keys(logs).map(Number).sort((a, b) => a - b) }),
    readAttempt: (attempt: number) => ({ events: logs[attempt] ?? [] }),
    execute: vi.fn(async (_command: ExecutionCommand) => undefined),
    invokeTaskCommand: vi.fn(),
    openFile: vi.fn(),
    failed: vi.fn(),
    ...over,
  };
  const host = new TaskLogViewHost('t1', port);
  const seen: HostToTaskLog[] = [];
  host.subscribe((message) => seen.push(message));
  return { host, port: port as Fake['port'], seen, subject, logs, limits };
}

const last = (seen: readonly HostToTaskLog[], type: HostToTaskLog['type']) => seen.filter((m) => m.type === type).at(-1);
const textsOf = (message: HostToTaskLog | undefined): string[] =>
  message?.type === 'init' ? message.blocks.flatMap((b) => (b.type === 'message' && b.role === 'agent' ? [b.text] : [])) : [];

describe('TaskLogViewHost: the task log as either host draws it', () => {
  describe('a task on a runner account (ADR-0082)', () => {
    const onAccount = (): TaskLogSubject => ({ ...running(), task: { ...running().task!, assignedRunner: 'claude-code:work' } });

    it('says how the host lists it, which the view cannot learn on its own', () => {
      const f = fake({ subject: onAccount, runnerListedName: (id) => (id === 'claude-code:work' ? 'Claude Code · Work' : undefined) });

      f.host.post({ type: 'ready' });

      expect(last(f.seen, 'init')).toMatchObject({ status: { runner: 'claude-code:work', runnerListedName: 'Claude Code · Work' } });
    });
  });

  describe('at a checkpoint', () => {
    const asking = (): TaskLogSubject => ({ ...running(), task: { ...running().task!, status: 'awaiting_user', awaitingReason: 'checkpoint' }, asks: 'Which name?' });

    it('says what it asks, and gives the words of the box as the answer to that question', async () => {
      const f = fake({ subject: asking });
      f.host.post({ type: 'ready' });
      expect(last(f.seen, 'init')).toMatchObject({ status: { asks: 'Which name?' } });

      f.host.post({ type: 'sendTaskMessage', text: 'Maria', question: 'Which name?' });
      expect(f.port.execute.mock.calls).toEqual([[{ command: 'answer_checkpoint', task: 't1', answer: 'reject', reply: true, reason: 'Maria', question: 'Which name?' }]]);
    });

    it('gives the words back when the question is gone by then', async () => {
      const f = fake({ subject: asking });
      f.port.execute.mockRejectedValueOnce(new Error('It is not waiting at a checkpoint.'));
      f.host.post({ type: 'ready' });
      f.host.post({ type: 'sendTaskMessage', text: 'Maria', question: 'Which name?' });
      await vi.waitFor(() => expect(last(f.seen, 'showError')).toEqual({ type: 'showError', error: 'It is not waiting at a checkpoint.', draft: 'Maria' }));
    });
  });

  describe('ready', () => {
    it('draws the newest saved attempt, with the header and the attempt switcher', () => {
      const f = fake({}, { 1: attemptOne, 2: attemptTwo });

      f.host.post({ type: 'ready' });

      const init = last(f.seen, 'init');
      expect(init).toMatchObject({ type: 'init', status: { taskId: 't1', order: 2, orderLabel: '2', title: 'Parse JSON', runner: 'claude-code', attempts: [1, 2], attempt: 2 } });
      expect(textsOf(init)).toEqual(['second try']);
    });

    it('posts nothing before it, then draws the file, which already holds what streamed', () => {
      const f = fake();
      f.host.receive({ type: 'task_log', taskId: 't1', attempt: 1, events: [{ type: 'text', text: 'streamed' }] });
      f.host.receive({ type: 'status_update', tasks: [] });
      expect(f.seen).toEqual([]);

      f.host.post({ type: 'ready' });

      expect(f.seen.map((m) => m.type)).toEqual(['init']);
    });

    it('sends a view that comes back the whole log and its limits again, reading nothing more', () => {
      const claude = limit('claude-code');
      const readAttempt = vi.fn((attempt: number) => ({ events: attempt === 1 ? attemptOne : [] }));
      const f = fake({ readAttempt });
      f.limits.current = [claude];
      f.host.post({ type: 'ready' });
      f.seen.length = 0;

      f.host.post({ type: 'ready' });

      expect(f.seen.map((m) => m.type)).toEqual(['init', 'accountLimits']);
      expect(readAttempt).toHaveBeenCalledTimes(1);
    });

    it('shows a read that failed rather than drawing nothing', async () => {
      const f = fake({ attempts: () => Promise.reject(new Error('daemon gone')) });

      f.host.post({ type: 'ready' });

      await vi.waitFor(() => expect(last(f.seen, 'showError')).toEqual({ type: 'showError', error: 'daemon gone' }));
      expect(f.port.failed).toHaveBeenCalledWith('daemon gone');
    });

    it('reads a log that failed again when the session is followed again, and only then', async () => {
      const attempts = vi.fn(async () => ({ attempts: [1] })).mockRejectedValueOnce(new Error('daemon gone'));
      const f = fake({ attempts });
      f.host.post({ type: 'ready' });
      await vi.waitFor(() => expect(last(f.seen, 'showError')).toBeDefined());

      f.host.receive({ type: 'status_update', tasks: [] });
      expect(attempts).toHaveBeenCalledTimes(1);
      f.host.followedAgain();
      await vi.waitFor(() => expect(textsOf(last(f.seen, 'init'))).toEqual(['working…']));
      f.host.followedAgain();
      expect(attempts).toHaveBeenCalledTimes(2);
    });

    it('shows a read an in-process session threw', () => {
      const f = fake({ readAttempt: () => { throw new Error('log unreadable'); } });

      f.host.post({ type: 'ready' });

      expect(last(f.seen, 'showError')).toEqual({ type: 'showError', error: 'log unreadable' });
    });
  });

  describe('selectAttempt', () => {
    it('switches to an earlier attempt and keeps it on screen while a later one streams', () => {
      const f = fake({}, { 1: attemptOne, 2: attemptTwo });
      f.host.post({ type: 'ready' });

      f.host.post({ type: 'selectAttempt', attempt: 1 });
      f.host.receive({ type: 'task_log', taskId: 't1', attempt: 3, events: [{ type: 'turn_start', message: 'third' }] });

      expect(textsOf(last(f.seen, 'init'))).toEqual(['working…']);
      expect(last(f.seen, 'status')).toMatchObject({ status: { attempt: 1, attempts: [1, 2, 3] } });
    });

    it('ignores an attempt it does not have', () => {
      const f = fake();
      f.host.post({ type: 'ready' });
      f.seen.length = 0;

      f.host.post({ type: 'selectAttempt', attempt: 7 });

      expect(f.seen).toEqual([]);
    });

    it('draws nothing of a read another pick overtook', async () => {
      const reads = new Map<number, (read: { events: TaskLogEvent[] }) => void>();
      const f = fake({
        attempts: () => ({ attempts: [1, 2] }),
        readAttempt: (attempt) => new Promise((resolve) => reads.set(attempt, resolve)),
      });
      f.host.post({ type: 'ready' });
      f.host.post({ type: 'selectAttempt', attempt: 1 });

      reads.get(1)?.({ events: attemptOne });
      reads.get(2)?.({ events: attemptTwo });

      await vi.waitFor(() => expect(last(f.seen, 'init')).toBeDefined());
      await Promise.resolve();
      expect(f.seen.filter((m) => m.type === 'init').map(textsOf)).toEqual([['working…']]);
    });
  });

  describe('invokeTaskCommand', () => {
    it('runs the runner\'s command through the port', () => {
      const f = fake();

      f.host.post({ type: 'invokeTaskCommand', name: 'compact', args: 'retain tests' });

      expect(f.port.invokeTaskCommand).toHaveBeenCalledWith('compact', 'retain tests');
    });

    it.each([['keep the API', '/compact keep the API'], ['', '/compact']])('hands a refused command with the arguments "%s" back as "%s"', async (args, draft) => {
      const f = fake();
      f.port.invokeTaskCommand.mockRejectedValueOnce(new Error('not running'));

      f.host.post({ type: 'invokeTaskCommand', name: 'compact', args });

      await vi.waitFor(() => expect(last(f.seen, 'showError')).toEqual({ type: 'showError', error: 'not running', draft }));
    });

    it('shows a refusal, whether the port throws it or rejects with it', async () => {
      const f = fake();
      f.port.invokeTaskCommand.mockImplementationOnce(() => { throw new Error('no runner session'); });
      f.port.invokeTaskCommand.mockImplementationOnce(() => Promise.reject(new Error('not running')));

      f.host.post({ type: 'invokeTaskCommand', name: 'compact', args: '' });
      f.host.post({ type: 'invokeTaskCommand', name: 'compact', args: '' });

      await vi.waitFor(() => expect(f.seen.filter((m) => m.type === 'showError').map((m) => m.type === 'showError' && m.error)).toEqual(['no runner session', 'not running']));
    });
  });

  describe('the commands it sends the seam as the user (ADR-0029)', () => {
    it.each<[string, Parameters<TaskLogViewHost['post']>[0], ExecutionCommand]>([
      ['sendTaskMessage', { type: 'sendTaskMessage', text: 'use the lexer' }, { command: 'message_task', task: 't1', text: 'use the lexer' }],
      ['removeQueuedTaskMessage', { type: 'removeQueuedTaskMessage', id: 'q1' }, { command: 'remove_queued', task: 't1', id: 'q1' }],
      ['sendTaskMessageNow', { type: 'sendTaskMessageNow', text: 'stop and fix' }, { command: 'message_task', task: 't1', text: 'stop and fix', force: true }],
      ['sendQueuedTaskMessageNow', { type: 'sendQueuedTaskMessageNow', id: 'q1' }, { command: 'force_send_queued', task: 't1', id: 'q1' }],
      ['interruptTask', { type: 'interruptTask' }, { command: 'interrupt_task', task: 't1' }],
      ['cancelResume', { type: 'cancelResume' }, { command: 'cancel_resume', task: 't1' }],
      ['resumeNow', { type: 'resumeNow' }, { command: 'retry_task', task: 't1', from: 'session' }],
      ['continueTask', { type: 'continueTask', text: 'add a test' }, { command: 'retry_task', task: 't1', from: 'session', message: 'add a test' }],
      ['answerApproval allow', { type: 'answerApproval', id: 'a1', decision: { decision: 'allow' } }, { command: 'answer_approval', task: 't1', approval: 'a1', answer: 'allow' }],
      ['answerApproval deny with a note', { type: 'answerApproval', id: 'a1', decision: { decision: 'deny', note: 'not that file' } }, { command: 'answer_approval', task: 't1', approval: 'a1', answer: 'deny', note: 'not that file' }],
    ])('%s', (_name, message, command) => {
      const f = fake();

      f.host.post(message);

      expect(f.port.execute).toHaveBeenCalledWith(command);
    });

    it.each(['sendTaskMessage', 'sendTaskMessageNow', 'continueTask'] as const)('hands the words of a refused %s back to the box', async (type) => {
      const f = fake();
      f.port.execute.mockRejectedValueOnce(new Error('Task 2 is not running'));

      f.host.post({ type, text: 'use the lexer' });

      await vi.waitFor(() => expect(last(f.seen, 'showError')).toEqual({ type: 'showError', error: 'Task 2 is not running', draft: 'use the lexer' }));
    });

    it.each([['', 'use the lexer'], ['typed since', 'typed since']])('keeps refused words for a box not drawn that holds "%s" as "%s"', async (held, after) => {
      const f = fake();
      const failed = vi.fn();
      const host = new TaskLogViewHost('t1', { ...f.port, failed });
      let text = held;
      host.keepIn({ read: () => text, write: (next) => { text = next; } });
      f.port.execute.mockRejectedValueOnce(new Error('Task 2 is not running'));

      host.post({ type: 'continueTask', text: 'use the lexer' });

      await vi.waitFor(() => expect(failed).toHaveBeenCalled());
      expect(text).toBe(after);
    });

    it.each([['second', ''], ['second, but better', 'second, but better']])('takes the fill of a refused take-back out of a box not drawn that holds "%s"', async (held, after) => {
      const f = fake();
      const failed = vi.fn();
      const host = new TaskLogViewHost('t1', { ...f.port, failed });
      let text = held;
      host.keepIn({ read: () => text, write: (next) => { text = next; } });
      f.port.execute.mockRejectedValueOnce(new Error('already handed over'));

      host.post({ type: 'removeQueuedTaskMessage', id: 'q2', filled: 'second' });

      await vi.waitFor(() => expect(failed).toHaveBeenCalled());
      expect(text).toBe(after);
    });

    it('names the queued message whose take-back the runner beat (ADR-0018 V1)', async () => {
      const f = fake();
      f.port.execute.mockRejectedValueOnce(new Error('already handed over'));

      f.host.post({ type: 'removeQueuedTaskMessage', id: 'q1' });

      await vi.waitFor(() => expect(last(f.seen, 'showError')).toEqual({ type: 'showError', error: 'already handed over', takeBack: 'q1' }));
    });

    it.each(['continueTask', 'resumeNow'] as const)('%s follows the new attempt, even from an earlier one', (type) => {
      const f = fake({}, { 1: attemptOne, 2: attemptTwo });
      f.host.post({ type: 'ready' });
      f.host.post({ type: 'selectAttempt', attempt: 1 });
      f.logs[3] = [{ type: 'turn_start', message: 'continue' }, { type: 'text', text: 'third' }];

      f.host.post(type === 'continueTask' ? { type, text: 'continue' } : { type });
      f.host.receive({ type: 'task_log', taskId: 't1', attempt: 3, events: [{ type: 'turn_start', message: 'continue' }] });

      expect(last(f.seen, 'init')).toMatchObject({ status: { attempt: 3 } });
      expect(textsOf(last(f.seen, 'init'))).toEqual(['third']);
    });
  });

  describe('openFile', () => {
    it('opens the handoff\'s file where the host opens files', () => {
      const f = fake();

      f.host.post({ type: 'openFile', path: '.ordewell/sessions/s1/tasks/t1/1.patch' });

      expect(f.port.openFile).toHaveBeenCalledWith('.ordewell/sessions/s1/tasks/t1/1.patch');
    });
  });

  describe('a child runner\'s log (ADR-0056 M8)', () => {
    it('takes a person\'s message and nothing that forces, interrupts or continues', () => {
      const f = fake({ child: () => ({ id: 'c1', note: 'This task is not running, so it takes no message.' }) });
      f.host.post({ type: 'ready' });

      for (const message of [
        { type: 'sendTaskMessageNow', text: 'x' }, { type: 'sendQueuedTaskMessageNow', id: 'q1' }, { type: 'interruptTask' },
        { type: 'continueTask', text: 'x' }, { type: 'removeQueuedTaskMessage', id: 'q1' }, { type: 'cancelResume' }, { type: 'resumeNow' },
        { type: 'answerApproval', id: 'a1', decision: { decision: 'allow' } }, { type: 'invokeTaskCommand', name: 'compact', args: '' },
      ] as const) f.host.post(message);
      f.host.post({ type: 'sendTaskMessage', text: 'hello' });
      f.host.post({ type: 'openFile', path: 'a.patch' });

      expect(f.port.execute.mock.calls).toEqual([[{ command: 'message_task', task: 't1', text: 'hello' }]]);
      expect(f.port.invokeTaskCommand).not.toHaveBeenCalled();
      expect(f.port.openFile).toHaveBeenCalledWith('a.patch');
      expect(last(f.seen, 'init')).toMatchObject({ status: { child: { id: 'c1', note: 'This task is not running, so it takes no message.' } } });
    });
  });

  describe('following the task live', () => {
    it('folds its own batch in as a patch, and ignores another task\'s', () => {
      const f = fake();
      f.host.post({ type: 'ready' });
      f.seen.length = 0;

      f.host.receive({ type: 'task_log', taskId: 't2', attempt: 1, events: [{ type: 'text', text: 'not mine' }] });
      f.host.receive({ type: 'task_log', taskId: 't1', attempt: 1, events: [{ type: 'turn_start', message: 'more' }, { type: 'text', text: 'mine' }] });

      const patch = last(f.seen, 'patch');
      expect(patch?.type === 'patch' && patch.changed.flatMap((b) => (b.type === 'message' ? [b.text] : []))).toEqual(['more', 'mine']);
    });

    it('ignores a late batch from an older attempt while following the newest', () => {
      const f = fake({}, { 1: attemptOne, 2: attemptTwo });
      f.host.post({ type: 'ready' });
      f.seen.length = 0;

      f.host.receive({ type: 'task_log', taskId: 't1', attempt: 1, events: [{ type: 'text', text: 'late' }] });

      expect(f.seen).toEqual([]);
    });

    it('never draws twice a batch the daemon\'s read already held', async () => {
      const position: StreamStamp = { stream: 'd1', seq: 2 };
      let answer: ((read: { events: TaskLogEvent[]; position: StreamStamp }) => void) | undefined;
      const f = fake({
        attempts: async () => ({ attempts: [1], position }),
        readAttempt: () => new Promise((resolve) => { answer = resolve; }),
      });
      f.host.post({ type: 'ready' });
      await vi.waitFor(() => expect(answer).toBeDefined());
      f.host.receive({ type: 'task_log', taskId: 't1', attempt: 1, events: [{ type: 'text', text: 'held' }], stream: 'd1', seq: 2 });
      f.host.receive({ type: 'task_log', taskId: 't1', attempt: 1, events: [{ type: 'text', text: ' and new' }], stream: 'd1', seq: 3 });

      answer?.({ events: [{ type: 'turn_start', message: 'go' }, { type: 'text', text: 'held' }], position });

      await vi.waitFor(() => expect(textsOf(last(f.seen, 'init'))).toEqual(['held', ' and new']));
    });

    it('follows the first attempt when none was saved as the log opened', () => {
      const f = fake({}, {});
      f.host.post({ type: 'ready' });
      f.logs[1] = [{ type: 'turn_start', message: 'go' }, { type: 'text', text: 'first' }];

      f.host.receive({ type: 'task_log', taskId: 't1', attempt: 1, events: [{ type: 'turn_start', message: 'go' }] });

      expect(last(f.seen, 'init')).toMatchObject({ status: { attempt: 1, attempts: [1] } });
      expect(textsOf(last(f.seen, 'init'))).toEqual(['first']);
    });

    it('says the header again when the task moves, and nothing when it says the same', () => {
      const f = fake();
      f.host.post({ type: 'ready' });
      f.seen.length = 0;

      f.host.receive({ type: 'status_update', tasks: [] });
      f.subject.current = { ...running(), task: { ...running().task!, title: 'Parse JSON fast' }, approvals: 1 };
      f.host.receive({ type: 'task_updated', task: { id: 't1' } } as unknown as Parameters<TaskLogViewHost['receive']>[0]);
      f.host.receive({ type: 'planner_liveness' });

      expect(f.seen.map((m) => m.type)).toEqual(['status']);
      expect(last(f.seen, 'status')).toMatchObject({ status: { title: 'Parse JSON fast', header: { state: { kind: 'approval' } } } });
    });
  });

  describe('account limits', () => {
    it('sends only the assigned runner\'s, and again only when they change', () => {
      const claude = limit('claude-code');
      const f = fake();
      f.limits.current = [limit('codex'), claude];
      f.host.post({ type: 'ready' });

      f.host.pushAccountLimits();
      f.limits.current = [{ ...claude, label: 'Claude Max' }];
      f.host.pushAccountLimits();

      expect(f.seen.flatMap((m) => (m.type === 'accountLimits' ? [m.limits] : []))).toEqual([[claude], [{ ...claude, label: 'Claude Max' }]]);
    });

    it('follows the provider the latest attempt\'s own calls were served by', () => {
      const go: AccountLimitSnapshot = { ...limit('opencode'), provider: 'opencode-go' };
      const served = (model: string): TaskLogEvent => ({ type: 'usage', record: { source: 'opencode', model, inputTokens: 1 } });
      const f = fake({}, { 1: [{ type: 'turn_start', message: 'go' }, served('openrouter/x/y')] });
      f.subject.current = { ...running(), task: { ...running().task!, assignedRunner: 'opencode', assignedModel: { modelId: 'opencode-go/kimi' } } };
      f.limits.current = [go];
      f.host.post({ type: 'ready' });
      expect(last(f.seen, 'accountLimits')).toBeUndefined();

      f.host.receive({ type: 'task_log', taskId: 't1', attempt: 1, events: [served('opencode-go/glm-5')] });

      expect(last(f.seen, 'accountLimits')).toEqual({ type: 'accountLimits', limits: [go] });
    });
  });
});

function limit(harness: string): AccountLimitSnapshot {
  return { harness, label: harness, status: 'fresh', buckets: [{ id: harness, windows: [{ slot: 'primary', usedPercent: 10, durationMinutes: 300, resetsAt: null }] }], readAt: '2026-03-02T10:00:00.000Z' };
}

describe('a log that is read from its end', () => {
  const said = (i: number): TaskLogEvent => ({ type: 'text', runId: `r${i}`, text: `Said ${i}. ${'x'.repeat(900)}` }) as TaskLogEvent;
  const EVENTS = Array.from({ length: 150 }, (_, i) => said(i));
  /** A computer's log, whose answers wait until they are let through. */
  function paged({ knows = true } = {}) {
    const asked: ({ blocks: '1'; before?: string } | undefined)[] = [];
    const waiting: (() => void)[] = [];
    let fails = false;
    const host = new TaskLogViewHost('t1', {
      subject: () => ({ idleSince: null, continuable: false, approvals: 0 }), inPages: true,
      attempts: () => ({ attempts: [1] }),
      readAttempt: (_attempt, page) => {
        asked.push(page);
        const read = !knows ? { events: EVENTS } : page?.before === undefined ? { events: [], tail: taskLogTail(EVENTS, 48 * 1024) } : { events: [], page: taskLogPage(EVENTS, page.before, 48 * 1024) };
        if (page?.before === undefined) return read;
        return new Promise((resolve, reject) => { waiting.push(() => { if (fails) reject(new Error('It broke.')); else resolve(read); }); });
      },
      execute: async () => undefined, invokeTaskCommand: () => undefined, openFile: () => undefined,
    });
    const messages: HostToTaskLog[] = [];
    let view = EMPTY_PATCHED_VIEW;
    host.subscribe((message) => {
      messages.push(message);
      if (message.type === 'init') view = applyConversationPatch(EMPTY_PATCHED_VIEW, { type: 'conversationPatch', order: message.blocks.map(({ id }) => id), changed: message.blocks });
      if (message.type === 'patch') view = applyConversationPatch(view, { type: 'conversationPatch', order: message.order, changed: message.changed });
    });
    host.post({ type: 'ready' });
    return {
      host, asked,
      numbers: () => patchedBlocks(view).map((block) => Number(/^Said (\d+)/.exec(block.type === 'message' ? block.text : '')?.[1])),
      pass: async (how: 'comes' | 'fails' = 'comes') => { fails = how === 'fails'; for (const go of waiting.splice(0)) go(); await new Promise((resolve) => { setTimeout(resolve, 0); }); },
      errors: () => messages.filter(({ type }) => type === 'showError'),
    };
  }

  it('has its newest first and each page before it when that is asked for, up to its start', async () => {
    const { host, asked, numbers, pass } = paged();
    expect(numbers().at(-1)).toBe(149);
    expect(numbers().length).toBeLessThan(60);
    expect(host.status().earlier).toBe('more');
    host.post({ type: 'loadEarlier' });
    host.post({ type: 'loadEarlier' });
    expect(host.status().earlier).toBe('loading');
    host.receive({ type: 'task_log', taskId: 't1', attempt: 1, events: [said(150)] });
    await pass();
    expect(asked.filter((page) => page?.before !== undefined)).toHaveLength(1);
    while (host.status().earlier === 'more') { host.post({ type: 'loadEarlier' }); await pass(); }
    expect(numbers()).toEqual(Array.from({ length: 151 }, (_, i) => i));
    expect(host.status().earlier).toBe('start');
  });

  it('says that a page did not come where it would be, and reads it when asked again', async () => {
    const { host, numbers, pass, errors } = paged();
    const before = numbers();
    host.post({ type: 'loadEarlier' });
    await pass('fails');
    expect(host.status().earlier).toBe('failed');
    expect(errors()).toEqual([]);
    expect(numbers()).toEqual(before);
    host.followedAgain();
    expect(host.status().earlier).toBe('more');
    host.post({ type: 'loadEarlier' });
    await pass();
    expect(numbers().length).toBeGreaterThan(before.length);
  });

  it('is whole from a computer that has no pages', () => {
    const { host, numbers } = paged({ knows: false });
    expect(numbers()).toHaveLength(150);
    expect(host.status().earlier).toBeUndefined();
  });
});

describe('the header of a task a restart cut off (ADR-0081)', () => {
  it('reads Interrupted, from the verdict of the task the host holds', () => {
    const cut = (): TaskLogSubject => ({ ...running(), task: { ...running().task!, status: 'failed', verdict: { outcome: 'fail', reason: INTERRUPTED_REASON, checks: [], decidedAt: '2026-10-01T00:00:00Z' } } });
    expect(fake({ subject: cut }).host.status().header.state).toEqual({ kind: 'interrupted', label: 'Interrupted' });
  });
});
