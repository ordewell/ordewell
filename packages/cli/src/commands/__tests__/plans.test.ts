import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import { ApiClient } from '../../apiClient';
import { stripAnsi } from '../../tui/ansi';

vi.mock('../../utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils')>()),
  readLastSession: () => ({ sessionId: 'session-1', goal: 'reports' }),
  expandSessionId: (id: string) => (id === '7' ? 'session-0000007' : id === 'abcd1234' ? 'session-abcd1234' : id),
}));

type Answer = { status?: number; body: unknown };
let close: (() => void) | undefined;
afterEach(() => { close?.(); close = undefined; });

/** A daemon answering `METHOD /path?query` (the workspace left out), and what it was asked. */
async function daemon(routes: Record<string, Answer>) {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    let sent = '';
    req.on('data', (chunk) => { sent += String(chunk); });
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://daemon');
      url.searchParams.delete('workspace');
      const line = `${req.method} ${url.pathname.replace('/api/sessions/session-1', '')}${decodeURIComponent(url.search)}`;
      hits.push(`${line}${sent ? ` ${sent}` : ''}`);
      const { status = 200, body } = routes[line] ?? { status: 404, body: { error: 'Not Found' } };
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  close = () => server.close();
  const address = server.address();
  return { hits, api: new ApiClient(typeof address === 'object' && address ? address.port : 0) };
}

async function capture(run: () => Promise<void>): Promise<{ out: string; err: string; code: number | null }> {
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((m: string) => { out.push(m); }),
    vi.spyOn(console, 'error').mockImplementation((m: string) => { err.push(m); }),
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never),
  ];
  let code: number | null = null;
  try {
    await run();
  } catch (e) {
    const match = /^exit:(\d+)$/.exec((e as Error).message);
    if (!match) throw e;
    code = Number(match[1]);
  }
  for (const spy of spies) spy.mockRestore();
  return { out: stripAnsi(out.join('\n')), err: stripAnsi(err.join('\n')), code };
}

const plan = (over: Record<string, unknown>) => ({
  sessionId: 'c1', node: 'root/1', parent: 'session-1', depth: 1, taskId: 'd', task: '#1', title: 'Parser', goal: 'Do it', state: 'parked', status: 'in_progress', below: 1,
  tasks: { completed: 2, running: 1, waiting: 0, pending: 5, failed: 1, skipped: 0 }, tokens: { spent: 1_200_000, budget: 4_000_000, left: 2_800_000 }, ...over,
});
const parser = plan({ waitsFor: '#3 to end' });
const nested = plan({ sessionId: 'c2', node: 'root/1/2', parent: 'c1', depth: 2, taskId: 'n', task: '1:#3', title: 'Nested', below: 0, waitsFor: 'an answer or a retry of #3', tasks: undefined, tokens: undefined });
const docs = plan({ sessionId: 'c3', node: 'root/2', taskId: 'e', task: '#2', title: 'Docs', state: 'ended', status: 'completed', below: 0, tasks: { completed: 4, running: 0, waiting: 0, pending: 0, failed: 0, skipped: 0 } });
const states = { working: 0, parked: 2, ended: 1 };
const child = (sessionId: string, parent: string, taskId: string, node: string, over = {}) => ({ sessionId, node, parent, taskId, title: taskId, depth: node.split('/').length - 1, state: 'parked', ...over });
const CHILDREN = { body: { children: [child('c1', 'session-1', 'd', 'root/1'), child('c2', 'c1', 'n', 'root/1/2', { leftToPerson: ['q'] }), child('c3', 'session-1', 'e', 'root/2', { state: 'ended' })] } };
const TREE = { body: { plans: [parser, docs], from: 1, total: 3, next: 3, states } };
const PAGE_2 = { body: { plans: [nested], from: 3, total: 3, states } };
const UNDER = { body: { at: nested, tasks: [{ id: 'q', ref: '1/2:#3', title: 'Pick a table', status: 'awaiting_user' }, { id: 'y', ref: '1/2:#2', title: 'Going', status: 'in_progress' }], moreTasks: 1, plans: [], from: 1, total: 0, states: { working: 0, parked: 0, ended: 0 } } };
const task = (id: string, order: number, title: string, over = {}) => ({ id, order, title, type: 'ai', status: 'in_progress', dependencies: [], subtasks: [], ...over });
const NESTED = { body: { child: child('c2', 'c1', 'n', 'root/1/2'), plan: null, run: { tasks: [task('x', 1, 'Done', { status: 'completed' }), task('y', 2, 'Going'), task('q', 3, 'Pick a table', { status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint: 'Which table?\nOld or new?' }), task('s', 4, 'Split', { type: 'delegated' })], runMerge: null, handoff: null, mergeResult: null, escalations: [] }, position: { stream: 's', seq: 0 } } };
const ROUTES = { 'GET /tree': TREE, 'GET /tree?from=3': PAGE_2, 'GET /tree?under=1/2': UNDER, 'GET /children': CHILDREN, 'GET /children/c2': NESTED };

const plans = async (args: string[], routes: Record<string, Answer> = ROUTES) => {
  const { handlePlans } = await import('../plans');
  const { hits, api } = await daemon(routes);
  return { ...(await capture(() => handlePlans(args, api))), hits };
};

describe('ordewell plans', () => {
  it('prints every plan of the tree, each under the one above it, with how it is doing', async () => {
    const { out } = await plans([]);

    expect(out).toBe([
      '3 plans: 2 parked, 1 ended.',
      '',
      '1  Parser (task #1): parked',
      '   2 of 9 done, 1 running, 1 failed · 1.2M tokens spent, 2.8M left',
      '   waits for #3 to end',
      '  1/2  Nested (task 1:#3): parked',
      '       waits for you: `ordewell plans 1/2` shows what',
      '2  Docs (task #2): done',
      '   4 of 4 done · 1.2M tokens spent',
    ].join('\n'));
  });

  it('prints one plan with its tasks by the reference the task commands take', async () => {
    const { out, hits } = await plans(['1/2']);

    expect(hits).toContain('GET /tree?under=1/2');
    expect(out).toBe([
      '1/2  Nested (task 1:#3): parked',
      '     waits for you:',
      '       `ordewell checkpoint 1/2:#3 approve|reject [reason]`',
      '',
      '  1/2:#3  ? Pick a table',
      '  1/2:#2  ⟳ Going',
      '  +1 more, those done left out first',
      '',
      'Act on a task: `ordewell cancel|continue|checkpoint 1/2:#<n>`.',
    ].join('\n'));
  });

  it('takes the session and the plan together, and names the session in what it prints', async () => {
    const { hits } = await plans(['abcd1234', '1/2']);
    expect(hits[0]).toMatch(/\/api\/sessions\/session-abcd1234\/tree\?under=1\/2/);
  });

  it('refuses a number that is both a plan and a session', async () => {
    const { err, code, hits } = await plans(['7']);
    expect(code).toBe(1);
    expect(err).toMatch(/"7" could be plan 7 of the last session or session-0000007/);
    expect(hits).toEqual([]);
  });

  it('says what is wrong in the daemon\'s own words, and an older daemon plainly', async () => {
    const unknown = await plans(['4'], { 'GET /tree?under=4': { status: 404, body: { error: '"4" names no plan below this one.', code: 'child_not_found' } } });
    expect(unknown).toMatchObject({ code: 1, err: expect.stringContaining('"4" names no plan below this one.') });

    const older = await plans([], {});
    expect(older).toMatchObject({ code: 1, err: expect.stringMatching(/older version that cannot list/) });
  });

  it('says so when nothing was delegated, and prints the tree as data', async () => {
    const none = { ...ROUTES, 'GET /tree': { body: { plans: [], from: 1, total: 0, states: { working: 0, parked: 0, ended: 0 } } } };
    expect((await plans([], none)).out).toMatch(/No subplanner has started/);
    expect(JSON.parse((await plans(['--json'])).out).plans.map((p: { node: string }) => p.node)).toEqual(['root/1', 'root/2', 'root/1/2']);
  });
});

const OK = { body: { message: 'Stopped task #2 "Going".' } };

describe('a task command below the root', () => {
  const run = async (name: 'handleCancel' | 'handleContinue' | 'handleCheckpoint' | 'handleRetry', args: string[], routes: Record<string, Answer> = {}, confirm = vi.fn(async () => false)) => {
    const control = await import('../task-control');
    const { hits, api } = await daemon({ ...ROUTES, ...routes });
    const done = await capture(() => (control[name] as (a: string[], b: ApiClient, c?: unknown) => Promise<void>)(args, api, confirm));
    return { ...done, sent: hits.filter((hit) => hit.startsWith('POST')), confirm };
  };

  it('cancel stops that plan\'s own task, and says which plan it touched', async () => {
    const { out, sent } = await run('handleCancel', ['1/2:#2'], { 'POST /children/c2/tasks/y/stop': OK });
    expect(sent).toEqual(['POST /children/c2/tasks/y/stop {}']);
    expect(out).toBe('In plan 1/2 "Nested": Stopped task #2 "Going".');
  });

  it('cancel on a delegated task there asks first, since plans on no screen stop too', async () => {
    const routes = { 'POST /children/c2/tasks/s/stop': OK, 'GET /children': { body: { children: [...CHILDREN.body.children, child('c9', 'c2', 's', 'root/1/2/1'), child('c10', 'c9', 'z', 'root/1/2/1/1')] } } };
    const asked = await run('handleCancel', ['1/2:#4'], routes);
    expect(asked.confirm).toHaveBeenCalledWith(expect.stringMatching(/1\/2:#4 "Split" is a plan of its own: its tasks and the plan below it stop with it/));
    expect(asked).toMatchObject({ code: 1, sent: [] });

    expect((await run('handleCancel', ['1/2:#4', '--yes'], routes)).sent).toEqual(['POST /children/c2/tasks/s/stop {}']);
  });

  it('continue sends it the words', async () => {
    const { out, sent } = await run('handleContinue', ['1/2:#2', 'use', 'the', 'old', 'one'], { 'POST /children/c2/tasks/y/message': { body: { message: 'Sent to task #2 "Going".' } } });
    expect(sent).toEqual(['POST /children/c2/tasks/y/message {"message":"use the old one"}']);
    expect(out).toBe('In plan 1/2 "Nested": Sent to task #2 "Going".');
  });

  it('checkpoint shows the question it would approve and asks first, so a newer one is not approved unseen', async () => {
    const said = { 'POST /children/c2/tasks/q/checkpoint/approve': { body: { message: 'Approved.' } } };
    const no = await run('handleCheckpoint', ['1/2:#3', 'approve'], said);
    expect(no.confirm).toHaveBeenCalledWith('1/2:#3 "Pick a table" asks: Which table? Old or new?\nApprove it?');
    expect(no).toMatchObject({ code: 1, sent: [], err: expect.stringMatching(/nothing was changed\. 1\/2:#3 asks: Which table\? Old or new\?[^]*--yes/) });

    const yes = await run('handleCheckpoint', ['1/2:#3', 'approve'], said, vi.fn(async () => true));
    expect(yes.sent).toEqual(['POST /children/c2/tasks/q/checkpoint/approve {"question":"Which table?\\nOld or new?"}']);
    expect(yes.out).toBe('In plan 1/2 "Nested": Approved. It asked: Which table? Old or new?');
  });

  it('checkpoint answers the question as it stands there', async () => {
    const said = { body: { message: 'Approved.' } };
    const approved = await run('handleCheckpoint', ['1/2:#3', 'approve', '--yes', '--answer', 'the old one'], { 'POST /children/c2/tasks/q/checkpoint/approve': said });
    expect(approved.sent).toEqual(['POST /children/c2/tasks/q/checkpoint/approve {"question":"Which table?\\nOld or new?","reason":"the old one"}']);

    const rejected = await run('handleCheckpoint', ['1/2:#3', 'reject', 'neither'], { 'POST /children/c2/tasks/q/checkpoint/reject': said });
    expect(rejected.sent).toEqual(['POST /children/c2/tasks/q/checkpoint/reject {"question":"Which table?\\nOld or new?","reason":"neither"}']);
  });

  it.each([
    ['handleCheckpoint', ['1/2:#2', 'approve'], /1\/2:#2 "Going" is not waiting at a checkpoint/],
    ['handleCheckpoint', ['1/2:#3', 'approve', '--raise', '5000'], /raise is the plan above's to give/],
    ['handleCancel', ['1/2:#9'], /Plan 1\/2 "Nested" has no task "#9"/],
    ['handleRetry', ['1/2:#3'], /can only be stopped .* messaged .* or answered/],
  ] as const)('%s %j is refused in plain words, and nothing is sent', async (name, args, words) => {
    const { code, err, sent } = await run(name, [...args]);
    expect(code).toBe(1);
    expect(err).toMatch(words);
    expect(sent).toEqual([]);
  });

  it('an unknown plan is refused as the daemon words it, and a daemon too old to stop says so', async () => {
    const unknown = await run('handleCancel', ['4:#1'], { 'GET /tree?under=4': { status: 404, body: { error: '"4" names no plan below this one.', code: 'child_not_found' } } });
    expect(unknown).toMatchObject({ code: 1, sent: [], err: expect.stringContaining('names no plan below') });
    expect((await run('handleCancel', ['1/2:#2'])).err).toMatch(/older version that cannot stop/);
  });
});
