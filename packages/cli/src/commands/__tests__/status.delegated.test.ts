import { describe, it, expect, vi, beforeEach } from 'vitest';
import http from 'http';
import { ApiClient } from '../../apiClient';
import { stripAnsi } from '../../tui/ansi';
import { PLAN_TASKS } from './fixtures.delegated';

let lastSession: { sessionId: string; goal: string } | null = null;

vi.mock('../../utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils')>()),
  readLastSession: () => lastSession,
}));

beforeEach(() => {
  lastSession = { sessionId: 'session-1', goal: 'reports' };
});

/** Answers each path with its payload; anything else is the daemon's 404. */
async function daemon(routes: Record<string, unknown>, hits: string[] = []): Promise<{ port: number; close: () => void }> {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://daemon').pathname;
    hits.push(path);
    const payload = routes[path];
    res.writeHead(payload ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload ?? { error: 'Session not found', code: 'session_not_found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  return { port: typeof address === 'object' && address ? address.port : 0, close: () => server.close() };
}

async function status(routes: Record<string, unknown>, args: string[] = [], hits: string[] = []): Promise<string> {
  const srv = await daemon(routes, hits);
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((m: string) => { logs.push(m); });
  try {
    const { handleStatus } = await import('../status');
    await handleStatus(['--session-id', 'session-1', ...args], new ApiClient(srv.port));
  } finally {
    spy.mockRestore();
    srv.close();
  }
  return stripAnsi(logs.join('\n'));
}

/** The rows and their details, which follow the header block's blank line. */
const rowsOf = (out: string): string => out.slice(out.indexOf('\n\n') + 2);

const META = { id: 'session-1', goal: 'reports', runners: ['claude-code'], taskCount: 2, status: 'approved', createdAt: '', updatedAt: '' };
const run = (tasks: unknown[], escalations: unknown[] = []) => ({ tasks, runMerge: null, handoff: null, mergeResult: null, escalations });

const [reports, review] = PLAN_TASKS;
const asking = { ...reports, status: 'awaiting_user', awaitingReason: 'checkpoint' };

function session(liveReports: Record<string, unknown>) {
  return {
    meta: META,
    plan: { phase: 'executing', executionLog: [], pendingTasks: [asking, review] },
    run: run([{ ...asking, ...liveReports }, review]),
  };
}

const delegation = { tasks: { completed: 1, running: 0, waiting: 1, pending: 1, failed: 0, skipped: 0 }, tokens: { budget: 2_000_000, left: 1_300_000 } };

const at = (order: number, id: string, title: string, over: Record<string, unknown> = {}) => ({ id, order, title, type: 'ai', status: 'pending', dependencies: [], subtasks: [], ...over });
const child = (sessionId: string, parent: string, taskId: string, depth: number) => ({ sessionId, parent, taskId, depth, node: `root/${depth}`, title: taskId, state: 'working' });

/** Below Part A: one task asking at a checkpoint, and a delegated task whose own child waits for an answer. */
const tree = {
  '/api/sessions/session-1/children': { children: [child('child-a', 'session-1', 'task-reports', 1), child('child-b', 'child-a', 'c-totals', 2)] },
  '/api/sessions/session-1/children/child-a': {
    child: child('child-a', 'session-1', 'task-reports', 1),
    plan: null,
    run: run([
      at(1, 'c-write', 'Write the parser', { status: 'completed' }),
      at(2, 'c-round', 'Check rounding', { status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint: 'Round half up or to even?' }),
      at(3, 'c-totals', 'Totals', { type: 'delegated', status: 'in_progress', delegation: { tasks: { completed: 0, running: 1, waiting: 1, pending: 0, failed: 0, skipped: 0 }, tokens: { budget: 500_000, left: 400_000 } } }),
    ]),
  },
  '/api/sessions/session-1/children/child-b': {
    child: child('child-b', 'child-a', 'c-totals', 2),
    plan: null,
    run: run(
      [at(1, 'g-sum', 'Sum the rows', { status: 'in_progress' }), at(2, 'g-header', 'Pick the header', { status: 'awaiting_user', awaitingReason: 'input' })],
      [{ id: 'e1', kind: 'input', task: { id: 'g-header', ref: '#2', title: 'Pick the header' }, reason: 'The runner asked which header to write.', options: [] }],
    ),
  },
};

describe('ordewell status on a delegated task', () => {
  it('shows what waits inside the child plan, and its own delegated tasks one level further in', async () => {
    const out = await status({ '/api/sessions/session-1': session({ status: 'in_progress', delegation }), ...tree });

    expect(rowsOf(out)).toContain([
      '      1 of 3 done, 1 waiting · 700k of 2M tokens used',
      '      2. ? [c-round] Check rounding',
      '          Checkpoint: Round half up or to even?',
      '          Its subplanner answers it. To answer it yourself: `ordewell checkpoint 1:#2 approve|reject [reason]`.',
      '      3. ⟳ [c-totals] [SUB] Totals',
      '          0 of 2 done, 1 running, 1 waiting · 100k of 500k tokens used',
      '          2. ? [g-header] Pick the header',
      '              Waiting for input: The runner asked which header to write.',
      '              Its subplanner answers it. To answer it yourself: `ordewell tui`, then press Enter on task 1 and then on task 3 and then on task 2.',
      '   2. ○ [k-review] Check the reports (Sonnet)',
    ].join('\n'));
    expect(out).not.toContain('Write the parser');
    expect(out).not.toContain('Sum the rows');
  });

  it('says which question a subplanner left to the person, and the command that answers it', async () => {
    lastSession = { sessionId: 'session-9', goal: 'other' };
    const view = tree['/api/sessions/session-1/children/child-a'];
    const out = await status({
      '/api/sessions/session-1': session({ status: 'in_progress', delegation }), ...tree,
      '/api/sessions/session-1/children/child-a': { ...view, child: { ...view.child, leftToPerson: ['c-round'] } },
    });

    expect(out).toContain('Its subplanner left it to you: `ordewell checkpoint 1:#2 approve|reject [reason] --session-id session-1` answers it.');
  });

  it('says how to answer a checkpoint or a question of an ordinary task', async () => {
    const tasks = [
      at(1, 't-one', 'Rename the export', { status: 'awaiting_user', awaitingReason: 'checkpoint' }),
      at(2, 't-two', 'Pick a name', { status: 'awaiting_user', awaitingReason: 'input' }),
    ];
    const out = await status({
      '/api/sessions/session-1': {
        meta: META,
        plan: { phase: 'executing', executionLog: [], pendingTasks: tasks },
        run: run(
          [{ ...tasks[0], checkpoint: 'Keep the old export name?' }, tasks[1]],
          [{ id: 'e1', kind: 'input', task: { id: 't-two', ref: '#2', title: 'Pick a name' }, reason: 'The runner asked for a name', options: [] }],
        ),
      },
    });

    expect(rowsOf(out)).toBe([
      '   1. ? [t-one] Rename the export',
      '      Checkpoint: Keep the old export name?',
      '      `ordewell checkpoint 1 approve|reject [reason]` answers it.',
      '   2. ? [t-two] Pick a name',
      '      Waiting for input: The runner asked for a name.',
      '      `ordewell tui`, then `/open 2`, answers it.',
    ].join('\n'));
  });

  describe('a task paused on a usage limit', () => {
    const paused = (over: Record<string, unknown> = {}) => at(2, 't-csv', 'Add CSV export', { status: 'awaiting_user', awaitingReason: 'usage-limit', runnerSessionId: 'native-1', ...over });
    const served = (task: unknown, live = true) => ({
      '/api/sessions/session-1': { meta: META, plan: { phase: 'executing', executionLog: [], pendingTasks: [task] }, ...(live ? { run: run([task]) } : {}) },
    });
    // Half an hour ahead, which may be tomorrow: the row's own words for a time are tested in core.
    const resumeAt = new Date(Date.now() + 30 * 60_000);

    it.each([['live', true], ['saved', false]])('says so, and when it goes on by itself (%s)', async (_name, live) => {
      const { resumeTime } = await import('@ordewell/core');
      expect(rowsOf(await status(served(paused({ resumeAt: resumeAt.toISOString() }), live)))).toBe([
        '   2. ? [t-csv] Add CSV export',
        `      Paused on a usage limit. Resumes at ${resumeTime(resumeAt)}.`,
      ].join('\n'));
    });

    it('says that it does not go on by itself, and what resumes it', async () => {
      expect(rowsOf(await status(served(paused())))).toBe([
        '   2. ? [t-csv] Add CSV export',
        '      Paused on a usage limit. It does not resume by itself: `ordewell continue 2 "<message>"` resumes it once the limit has reset.',
      ].join('\n'));
    });

    it('names retry where no session was saved to continue', async () => {
      expect(await status(served(paused({ runnerSessionId: undefined })))).toContain('`ordewell retry 2` starts it again once the limit has reset.');
    });

    it('says so of a task inside a child plan', async () => {
      const view = tree['/api/sessions/session-1/children/child-a'];
      const out = await status({ '/api/sessions/session-1': session({ status: 'in_progress', delegation }), ...tree, '/api/sessions/session-1/children/child-a': { ...view, run: run([paused()]) } });
      expect(out).toContain('2. ? [t-csv] Add CSV export\n          Paused on a usage limit.\n');
    });
  });

  it('says why any other task waits, where nothing asks a question', async () => {
    const task = at(1, 't-one', 'Rename the export', { status: 'awaiting_user', awaitingReason: 'conflict' });
    const out = await status({ '/api/sessions/session-1': { meta: META, plan: { phase: 'executing', executionLog: [], pendingTasks: [task] }, run: run([task]) } });
    expect(rowsOf(out)).toBe('   1. ? [t-one] Rename the export\n      Merge conflict.');
  });

  it('shows the whole of what a runner asks to do, control characters included', async () => {
    const works = at(1, 't-one', 'Rename the export', { status: 'in_progress' });
    const out = await status({ '/api/sessions/session-1': {
      meta: META,
      plan: { phase: 'executing', executionLog: [], pendingTasks: [works] },
      run: run([works], [{ id: 'e1', kind: 'approval', task: { id: 't-one', ref: '#1', title: 'Rename the export' }, reason: 'Its runner asks: Bash(a \x1b]0; b)', options: [] }]),
    } });

    expect(out).toContain('Waiting for approval: Its runner asks: Bash(a <U+001B>]0; b).');
  });

  it('sets the further lines of what a runner asks in under the first', async () => {
    const works = at(1, 't-one', 'Rename\x1b[8m the export', { status: 'in_progress' });
    const out = await status({ '/api/sessions/session-1': {
      meta: META,
      plan: { phase: 'executing', executionLog: [], pendingTasks: [works] },
      run: run([works], [{ id: 'e1', kind: 'input', task: { id: 't-one', ref: '#1', title: 'Rename the export' }, reason: 'It asks: Which?\nOld or new?', options: [] }]),
    } });

    expect(rowsOf(out)).toContain('      Waiting for input: It asks: Which?\n        Old or new?.\n');
    expect(out).toContain('Rename the export');
  });

  it('shows the whole question of a checkpoint, control characters included', async () => {
    const waits = at(1, 't-one', 'Rename the export', { status: 'awaiting_user', awaitingReason: 'checkpoint' });
    const out = await status({
      '/api/sessions/session-1': {
        meta: META,
        plan: { phase: 'executing', executionLog: [], pendingTasks: [waits] },
        run: run([{ ...waits, checkpoint: 'Keep it?\r\n\topen \x1b]0; tail \u202eabc' }]),
      },
    });

    expect(rowsOf(out)).toContain('      Checkpoint: Keep it?\n         open <U+001B>]0; tail <U+202E>abc\n');
  });

  it('says what each answer does at the token limit the person set, and offers no raise or words', async () => {
    const out = await status({ '/api/sessions/session-1': session({ delegation, checkpoint: 'It reached your limit.', atLimit: true }) });
    expect(out).toContain('The token limit you set: `ordewell checkpoint 1 approve` continues it with the same amount again, and `ordewell checkpoint 1 reject` stops it there.');
    expect(out).not.toContain('--raise');
  });

  it('names the session in the command when it is not the last one used here', async () => {
    lastSession = { sessionId: 'session-9', goal: 'other' };
    const out = await status({ '/api/sessions/session-1': session({ delegation, checkpoint: 'May I?' }) });

    expect(out).toContain('`ordewell checkpoint 1 approve|reject [reason] --session-id session-1` answers it');
  });

  it('still prints the rows of a session the daemon does not hold', async () => {
    const saved = { meta: META, plan: { phase: 'executing', executionLog: [], pendingTasks: [{ ...reports, status: 'pending' }, review] } };
    const out = await status({ '/api/sessions/session-1': saved });

    expect(rowsOf(out)).toBe([
      '   1. ○ [-reports] [SUB] Part A: reports (Sonnet)',
      '   2. ○ [k-review] Check the reports (Sonnet)',
    ].join('\n'));
  });

  it('shows nothing of an earlier attempt\'s child under a task retried and not started', async () => {
    const saved = { meta: META, plan: { phase: 'executing', executionLog: [], pendingTasks: [{ ...reports, status: 'pending' }, review] }, run: run([{ ...reports, status: 'pending' }, review]) };
    const out = await status({ ...tree, '/api/sessions/session-1': saved });

    expect(out).not.toContain('Totals');
  });

  it('leaves --json as the daemon serves it, reading no child plan for it', async () => {
    const hits: string[] = [];
    const served = session({ delegation });
    const out = await status({ '/api/sessions/session-1': served, ...tree }, ['--json'], hits);

    expect(JSON.parse(out)).toEqual(served);
    expect(hits).toEqual(['/api/sessions/session-1']);
  });

  it('shows the child\'s counts, what it used, its question and how to answer it', async () => {
    const out = await status({ '/api/sessions/session-1': session({ delegation, checkpoint: 'May I change package.json?\nThe CSV writer needs a new dependency.' }) });

    expect(rowsOf(out)).toContain([
      '   1. ? [-reports] [SUB] Part A: reports (Sonnet)',
      '      1 of 3 done, 1 waiting · 700k of 2M tokens used',
      '      Checkpoint: May I change package.json?',
      '        The CSV writer needs a new dependency.',
      '      `ordewell checkpoint 1 approve|reject [reason]` answers it (approve takes --answer <words> and --raise <tokens>).',
      '   2. ○ [k-review] Check the reports (Sonnet)',
    ].join('\n'));
  });
});
