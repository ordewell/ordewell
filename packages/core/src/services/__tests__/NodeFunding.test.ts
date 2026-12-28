import { describe, expect, it, vi } from 'vitest';
import { createTask, type Task } from '../../models/Task';
import { ROOT_NODE } from '../../models/TreeEvent';
import type { TokenLimit } from '../../models/TokenLimit';
import type { UsageRecord } from '../../models/Usage';
import { FakeEventStore, flushMicrotasks } from '../../testing';
import { rootMandate, type Mandate } from '../Mandate';
import { ChildFunding, RootFunding, type ChildFundingHost, type NodeFunding, type RootFundingHost } from '../NodeFunding';
import { SESSION_RESERVE_TOKENS as R, TreeLedger, type NodeBudget } from '../TreeLedger';

/**
 * A node's funding on a real ledger and log, with its Session faked as the
 * narrow host it reads: the seats a run would hold, its mandate and its plan.
 */

const delegating = (tokens: TokenLimit): Mandate => rootMandate({ level: 'act', autorun: true, autonomous: true, delegationTokens: tokens ?? 1, delegationUnlimited: tokens === null, runners: ['claude-code'], models: {} });
const used = (tokens: number): UsageRecord => ({ source: 'claude-code', inputTokens: tokens });
const delegated = (id: string, over: Partial<Task> = {}): Task => createTask({ id, order: 1, title: `Task ${id}`, prompt: `do ${id}`, type: 'delegated', ...over });

/** A run's worktree seats, as `IsolationRunController` keeps them: a task named here has one. */
function seats(...taskIds: string[]) {
  const held = new Map<string, string | undefined>(taskIds.map((id) => [id, undefined]));
  const seat = (taskId: string) => {
    if (!held.has(taskId)) throw new Error(`No seat for ${taskId}.`);
  };
  return {
    held,
    requireChildSeat: vi.fn(seat),
    childSession: (taskId: string) => held.get(taskId),
    hostChild: (taskId: string, mint: () => string) => {
      seat(taskId);
      const named = held.get(taskId) ?? mint();
      held.set(taskId, named);
      return named;
    },
  };
}

function root(limit: TokenLimit, over: Partial<RootFundingHost> = {}) {
  let tokens: TokenLimit = limit;
  const store = new FakeEventStore();
  const run = seats('a', 'b');
  const warnings: string[] = [];
  const host: RootFundingHost = {
    mandate: () => delegating(tokens),
    level: 0,
    seats: () => run,
    planHas: (taskId) => run.held.has(taskId),
    sessionId: () => 'root-session',
    openLog: vi.fn(() => store),
    limit: () => tokens,
    warn: (message) => { warnings.push(message); },
    childrenStopped: () => Promise.resolve(),
    ...over,
  };
  return { funds: new RootFunding(host), host, store, run, warnings, setLimit: (next: TokenLimit) => { tokens = next; } };
}

/** A child whose Session holds `mandate`, as its parent's carve saved it: a raise moves only the ledger. */
function child(budget: NodeBudget | undefined, mandate: Mandate = delegating(0), over: Partial<ChildFundingHost> = {}) {
  const run = seats('a1', 'a2');
  const host: ChildFundingHost = {
    mandate: () => mandate,
    level: 1,
    seats: () => run,
    planHas: (taskId) => run.held.has(taskId),
    budget,
    stopped: vi.fn(),
    workStopped: vi.fn(),
    pause: vi.fn(),
    room: vi.fn(),
    raised: vi.fn(),
    ...over,
  };
  return { funds: new ChildFunding(host), host, run };
}

async function carved(funds: NodeFunding, taskId: string, tokens: number): Promise<NodeBudget> {
  const given = await funds.carve(taskId, { tokens });
  if (!given.ok) throw new Error(JSON.stringify(given.refusal));
  return given.budget;
}

describe('a root\'s funding (ADR-0056 M5)', () => {
  it('opens no log for a flat run, and reads as holding nothing', () => {
    const { funds, host } = root(10 * R);
    expect(funds.tree).toBeNull();
    expect(funds.path).toBe(ROOT_NODE);
    expect(host.openLog).not.toHaveBeenCalled();
  });

  it('refuses a carve that can never pass before it opens the log', async () => {
    const { funds, host, run } = root(10 * R);
    const refused = await funds.carve('a', { runners: ['codex'] });
    expect(refused).toEqual({ ok: false, refusal: { level: 0, field: 'limits.runners', asked: 'codex', there: 'claude-code' } });
    expect(host.openLog).not.toHaveBeenCalled();
    expect(run.requireChildSeat).not.toHaveBeenCalled();
  });

  it('gives each child the whole of the limit, and names it on the task\'s seat only once it took', async () => {
    const { funds, run } = root(10 * R);
    const a = await carved(funds, 'a', 7 * R);
    expect(a.path).toBe('root/1');
    expect(run.held.get('a')).toBe(a.sessionId);
    expect((await carved(funds, 'b', 7 * R)).path).toBe('root/2');

    const refused = await funds.carve('a', { runners: ['codex'] });
    expect(refused.ok).toBe(false);
    expect(run.held.get('a')).toBe(a.sessionId);
  });

  it('carves a task with no seat nothing', async () => {
    const { funds } = root(10 * R);
    await expect(funds.carve('nowhere', { tokens: R })).rejects.toThrow('No seat for nowhere.');
    expect(funds.tree).toBeNull();
  });

  it('reads the user\'s limit afresh, for one at work too', async () => {
    const { funds, run, setLimit } = root(5 * R);
    const task = delegated('a');
    await funds.carveFor(task);
    expect(funds.rowUsed(task)).toEqual({ tokens: 0, limit: 5 * R });
    setLimit(8 * R);
    expect(funds.rowUsed(task)).toEqual({ tokens: 0, limit: 8 * R });
    setLimit(null);
    expect(funds.rowUsed(task)).toBeUndefined();
    funds.tree!.nodeOf(run.held.get('a')!)!.spent(used(R), { taskId: 'a', attempt: 1 });
    expect(funds.rowUsed(task)).toEqual({ tokens: R });
  });

  it('carves a delegated task what it has left of its budget and every raise, closing what it left open', async () => {
    const { funds, run } = root(10 * R);
    const task = delegated('a', { budget: { tokens: 4 * R } });
    const first = await funds.carveFor(task);
    if (!first.ok) throw new Error('refused');
    first.budget.spent(used(R), { taskId: 'a', attempt: 1 });
    expect(await funds.raise(task, R)).toBeNull();

    // A Continue's child is the next one: the task's last is closed before the carve.
    run.held.set('a', undefined);
    const second = await funds.carveFor(task);
    expect(second.ok && second.budget.path).toBe('root/2');
    expect(funds.childSpend(task)).toEqual({ spent: R, limit: 5 * R, estimated: false });
    expect(second.ok && second.mandate.limits.tokens).toBe(4 * R);
  });

  it('refuses a delegated task\'s child once its tokens or its time are spent', async () => {
    const { funds, run } = root(10 * R);
    const task = delegated('a', { budget: { tokens: R } });
    const first = await funds.carveFor(task);
    if (!first.ok) throw new Error('refused');
    first.budget.spent(used(R), { taskId: 'a', attempt: 1 });
    run.held.set('a', undefined);
    await expect(funds.carveFor(task)).rejects.toThrow(`Task "Task a" has spent its token budget, so no child can start on it.`);

    const timed = delegated('b', { budget: { tokens: R, wallClockMs: 1000 }, attemptUsage: [{ attempt: 1, runner: 'claude-code', startedAt: '2026-10-11T17:00:00Z', wallTimeMs: 1000, totals: {} }] });
    await expect(funds.carveFor(timed)).rejects.toThrow('Task "Task b" has spent its time of 1000 ms, so no child can start on it.');
  });

  it('carves a delegated task the time it has left', async () => {
    const { funds } = root(10 * R);
    const task = delegated('a', { budget: { tokens: R, wallClockMs: 1000 }, attemptUsage: [{ attempt: 1, runner: 'claude-code', startedAt: '2026-10-11T17:00:00Z', wallTimeMs: 400, totals: {} }] });
    const given = await funds.carveFor(task);
    expect(given.ok && given.mandate.limits.wallClockMs).toBe(600);
  });

  it('raises the budget its planner wrote for a task, and says why not when it cannot', async () => {
    const { funds } = root(5 * R);
    const task = delegated('a', { budget: { tokens: 3 * R } });
    await funds.carveFor(task);
    expect(await funds.raise(delegated('b', { budget: { tokens: R } }), R)).toBe('That task has no child to raise.');
    expect(await funds.raise(task, R)).toBeNull();
    expect(funds.childSpend(task)?.limit).toBe(4 * R);
  });

  it('takes the person\'s own raise of a task with no budget as an answer to their limit, and a planner\'s as none', async () => {
    const { funds } = root(5 * R);
    const task = delegated('a');
    const given = await funds.carveFor(task);
    if (!given.ok) throw new Error('refused');
    given.budget.spent({ ...used(5 * R), aggregate: true }, { taskId: 'x', attempt: 1 });
    expect(given.budget.paused()).toBe(true);
    expect(await funds.raise(task, R)).toContain('which only they can lift');
    expect(given.budget.paused()).toBe(true);
    expect(await funds.raise(task, R, true)).toBeNull();
    expect(given.budget.paused()).toBe(false);
    expect(funds.rowUsed(task)).toEqual({ tokens: 5 * R, limit: 6 * R });
  });

  it('opens a main subplanner with no budget under the person\'s limit alone', async () => {
    const { funds } = root(10 * R);
    const given = await funds.carveFor(delegated('a'));
    expect(given.ok && given.mandate.limits.tokens).toBe(10 * R);
    expect(funds.childSpend(delegated('a'))).toBeUndefined();
  });

  it('counts no wait at the person\'s limit against a task\'s time', async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const { funds, run } = root(10 * R);
      const took = (wallTimeMs: number) => delegated('a', { budget: { wallClockMs: 1000 }, attemptUsage: [{ attempt: 1, runner: 'claude-code', startedAt: '2026-10-11T17:00:00Z', wallTimeMs, totals: {} }] });
      const given = await funds.carveFor(took(0));
      if (!given.ok) throw new Error('refused');
      given.budget.spent(used(10 * R), { taskId: 'x', attempt: 1 });
      vi.setSystemTime(5000);
      await funds.answerLimit('a', { go: true });
      run.held.set('a', undefined);
      const next = await funds.carveFor(took(5400));
      expect(next.ok && next.mandate.limits.wallClockMs).toBe(600);
    } finally {
      vi.useRealTimers();
    }
  });

  it('charges the plan above what a child spent when it closes', async () => {
    const { funds } = root(10 * R);
    const a = await carved(funds, 'a', 5 * R);
    a.spent(used(1000), { taskId: 'a', attempt: 1 });
    await funds.closeChild(a.sessionId);
    await funds.closeChild('no-such-child');
    expect(funds.tree?.nodeOf(a.sessionId)).toBeUndefined();
    expect(funds.tree?.subtreeSpent(ROOT_NODE)).toBe(1000);
  });

  it('shows a delegated row\'s tokens: as stated before the log is read, then what the ledger says', async () => {
    const { funds, run } = root(10 * R);
    expect(funds.rowUsed(delegated('a'))).toEqual({ tokens: 0, limit: 10 * R });
    const task = delegated('a', { budget: { tokens: 2 * R } });
    expect(funds.rowUsed(task)).toEqual({ tokens: 0, limit: 2 * R });
    expect(funds.rowUsed({ ...task, attempted: true })).toBeUndefined();

    const given = await funds.carveFor(task);
    if (!given.ok) throw new Error('refused');
    given.budget.spent(used(R), { taskId: 'a', attempt: 1 });
    await funds.raise(task, R);
    expect(funds.rowUsed(task)).toEqual({ tokens: R, limit: 3 * R });

    // Its child gone, what the task spent is read from every child it had.
    run.held.set('a', undefined);
    expect(funds.rowUsed(task)).toEqual({ tokens: R, limit: 3 * R });
    given.budget.spent(used(5 * R), { taskId: 'a', attempt: 1 });
    expect(funds.rowUsed(task)).toEqual({ tokens: 6 * R, limit: 3 * R });
  });

  it('lets its tree go with its session, writing what its children still spend first, and reopens it from the log', async () => {
    let stopChildren = () => {};
    const childrenStopped = vi.fn(() => new Promise<void>((resolve) => { stopChildren = resolve; }));
    const { funds, store } = root(10 * R, { childrenStopped });
    const a = await carved(funds, 'a', 2 * R);
    const tree = await funds.ledger();
    const shutdown = vi.spyOn(tree, 'shutdown');

    funds.letGo();
    expect(funds.tree).toBeNull();
    expect(childrenStopped).toHaveBeenCalledOnce();
    const reopening = funds.ledger();
    await flushMicrotasks();
    expect(shutdown).not.toHaveBeenCalled();
    stopChildren();

    const reopened = await reopening;
    expect(shutdown).toHaveBeenCalledOnce();
    expect(reopened).not.toBe(tree);
    expect(reopened.nodeOf(a.sessionId)?.path).toBe('root/1');
    expect(store.events.filter((event) => event.kind === 'node_opened' && event.node === ROOT_NODE)).toHaveLength(1);
  });

  it('opens the log afresh for a new session, and once for asks that overlap', async () => {
    let sessionId = 'first';
    const logs = new Map<string, FakeEventStore>();
    const openLog = vi.fn((id: string) => logs.get(id) ?? logs.set(id, new FakeEventStore()).get(id)!);
    const { funds } = root(10 * R, { sessionId: () => sessionId, openLog });
    const [one, two] = await Promise.all([funds.ledger(), funds.ledger()]);
    expect(one).toBe(two);
    sessionId = 'second';
    expect(await funds.ledger()).not.toBe(one);
    expect(openLog.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
  });

  it('opens again after an opening failed', async () => {
    const store = new FakeEventStore();
    let fails = true;
    const openLog = vi.fn(() => {
      if (fails) throw new Error('disk gone');
      return store;
    });
    const { funds } = root(10 * R, { openLog });
    await expect(funds.ledger()).rejects.toThrow('disk gone');
    fails = false;
    await expect(funds.ledger()).resolves.toBeInstanceOf(TreeLedger);
  });

  it('warns when the log refuses a write', async () => {
    const { funds, store, warnings } = root(10 * R);
    await funds.ledger();
    store.failing = new Error('disk full');
    await carved(funds, 'a', R);
    await funds.tree?.flushed().catch(() => undefined);
    await flushMicrotasks();
    expect(warnings).toEqual(['The tree\'s event log could not be written, so a restart would not know of its latest spending: disk full']);
  });

  it('is charged nothing, so a root\'s own turn and stop ask nothing of the ledger', async () => {
    // Through the interface, as its Session calls it: the root's no-ops take no arguments.
    const funds: NodeFunding = root(R).funds;
    await funds.ledger();
    funds.stop('why');
    funds.outOfRoom();
    funds.closeOwn();
    expect([funds.turnRefusal(), funds.admitTurn(), funds.stoppedFor(), funds.workStopped(), funds.paused()]).toEqual([null, null, null, null, false]);
    expect(funds.tree?.subtreeSpent(ROOT_NODE)).toBe(0);
  });
});

describe('a child\'s funding (ADR-0056 M5)', () => {
  async function seated(limit: number, tokens?: number) {
    const parent = root(limit);
    const task = delegated('a', tokens !== undefined ? { budget: { tokens } } : {});
    const given = await parent.funds.carveFor(task);
    if (!given.ok) throw new Error(JSON.stringify(given.refusal));
    return { parent, task, budget: given.budget, ...child(given.budget, given.mandate) };
  }

  it('reads its parent\'s tree, which it never lets go of', async () => {
    const { parent, budget, funds } = await seated(10 * R, 4 * R);
    expect(funds.path).toBe(budget.path);
    expect(funds.tree).toBe(parent.funds.tree);
    await expect(funds.ledger()).resolves.toBe(parent.funds.tree);
    funds.letGo();
    expect(funds.tree).toBe(parent.funds.tree);
  });

  it('gives a grandchild no more than it has itself, whatever budget it writes for it', async () => {
    const { budget, funds } = await seated(10 * R, 3 * R);
    const given = await funds.carve('a1', { tokens: 8 * R });
    if (!given.ok) throw new Error('refused');
    expect(given.mandate.limits.tokens).toBe(3 * R);
    expect(given.budget.path).toBe('root/1/1');
    budget.spent({ ...used(2 * R), aggregate: true }, { taskId: 'x', attempt: 1 });
    expect(given.budget.refusal()).toContain('Level 1 is out of budget');
  });

  it('tells its Session as the person\'s limit pauses it and lets it go on, and as others\' room is free', async () => {
    const { parent, budget, funds, host } = await seated(4 * R);
    const other = await funds.carve('a1', {});
    if (!other.ok) throw new Error('refused');
    const holds = [other.budget.hold(), other.budget.hold(), other.budget.hold()];
    funds.outOfRoom();
    holds.forEach((hold) => hold.release());
    await flushMicrotasks();
    expect(host.room).toHaveBeenCalledOnce();
    budget.spent(used(4 * R), { taskId: 'x', attempt: 1 });
    await flushMicrotasks();
    expect(funds.paused()).toBe(true);
    await parent.funds.answerLimit('a', { go: true });
    await flushMicrotasks();
    expect(vi.mocked(host.pause).mock.calls).toEqual([[true], [false]]);
    expect(funds.paused()).toBe(false);
  });

  it('tells its Session when its budget stops it and when a raise takes', async () => {
    const { parent, task, budget, funds, host } = await seated(10 * R, 2 * R);
    funds.stop('Out.');
    await flushMicrotasks();
    expect(host.stopped).toHaveBeenCalledWith('Out.');
    expect(funds.stoppedFor()).toBe('Out.');
    expect(budget.stoppedFor()).toBe('Out.');
    await parent.funds.raise(task, R);
    expect(host.raised).toHaveBeenCalledOnce();
    expect(funds.stoppedFor()).toBeNull();
  });

  it('asks its budget whether its turn may start, and reaches a cap that has no room for it as one is to', async () => {
    const { parent, budget, funds } = await seated(4 * R);
    const below = await funds.carve('a1', {});
    if (!below.ok) throw new Error('refused');
    const under = child(below.budget, below.mandate).funds;
    expect(under.admitTurn()).toBeNull();
    budget.spent({ ...used(2 * R + 1), aggregate: true }, { taskId: 'x', attempt: 1 });
    expect([under.turnRefusal(), parent.funds.paused(), under.paused()]).toEqual([null, false, false]);
    expect(under.admitTurn()).toBeNull();
    expect(under.paused()).toBe(true);
  });

  it('ends in its parent\'s tree when it closes itself', async () => {
    const { parent, budget, funds } = await seated(10 * R, 4 * R);
    budget.spent(used(R), { taskId: 'x', attempt: 1 });
    funds.closeOwn();
    expect(parent.funds.tree?.nodeOf(budget.sessionId)).toBeUndefined();
  });

  it('holds nothing when it was seated before any carve', async () => {
    const { funds } = child(undefined);
    expect(funds.path).toBe(ROOT_NODE);
    expect(funds.tree).toBeNull();
    await expect(funds.ledger()).rejects.toThrow('This child holds no budget, so it has no tree to read.');
    funds.stop('why');
    funds.outOfRoom();
    funds.closeOwn();
    expect([funds.turnRefusal(), funds.stoppedFor(), funds.workStopped(), funds.paused()]).toEqual([null, null, null, false]);
    expect(funds.rowUsed(delegated('a1', { budget: { tokens: R } }))).toEqual({ tokens: 0, limit: R });
  });
});
