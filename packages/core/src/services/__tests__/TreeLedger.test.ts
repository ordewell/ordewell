import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { UsageRecord } from '../../models/Usage';
import type { TokenLimit } from '../../models/TokenLimit';
import { ROOT_NODE, type NodePath, type TreeEvent } from '../../models/TreeEvent';
import { FakeEventStore, flushMicrotasks } from '../../testing';
import { jsonlEventStore } from '../../utils/treeEventLog';
import { rootMandate, type MandateRequest } from '../Mandate';
import { foldTree, TreeLedger, WAITS_AT_THE_LIMIT, type NodeBudget } from '../TreeLedger';
import type { EventStore } from '../eventStore';

/** One session's allowance in these tests; every number below is worked from it by hand. */
const R = 10;

const mandate = rootMandate({ level: 'act', autorun: true, autonomous: true, delegationTokens: 1, delegationUnlimited: true, runners: ['claude-code'], models: {} });

/** A tree whose person set `limit` for each main subplanner; null is no limit. */
const open = (limit: TokenLimit | (() => TokenLimit), store: EventStore = new FakeEventStore(), sessionReserve = R) =>
  TreeLedger.open(store, { sessionId: 'root-session', limit: typeof limit === 'function' ? limit : () => limit }, { sessionReserve });

let opened = 0;
/** `tokens`: the budget its planner wrote, if any. */
function carve(ledger: TreeLedger, parent: NodePath, tokens?: number, on: { sessionId?: string; taskId?: string } = {}) {
  opened += 1;
  const request: MandateRequest = { level: parent.split('/').length - 1, ...(tokens !== undefined ? { tokens } : {}) };
  return ledger.carve(parent, mandate, request, { sessionId: on.sessionId ?? `child-${opened}`, taskId: on.taskId ?? `task-${opened}` });
}

function child(ledger: TreeLedger, parent: NodePath, tokens?: number, on: { sessionId?: string; taskId?: string } = {}): NodeBudget {
  const carved = carve(ledger, parent, tokens, on);
  if (!carved.ok) throw new Error(JSON.stringify(carved.refusal));
  return carved.budget;
}

const used = (tokens: number, over: Partial<UsageRecord> = {}): UsageRecord => ({ source: 'claude-code', inputTokens: tokens, ...over });
/** Several calls in one record, none of which can size a session's reserve. */
const sum = (tokens: number) => used(tokens, { aggregate: true });
const T = { taskId: 't', attempt: 1 };

/** A turn of `total` tokens as calls of half a session's reserve, so it leaves the reserve at its floor of R: a turn is many calls. */
function turnOf(budget: NodeBudget, total: number): void {
  for (let left = total; left > 0; left -= R / 2) budget.turnSpent(used(Math.min(R / 2, left)));
}

describe('the person\'s limit, for each main subplanner (ADR-0056 M5)', () => {
  it('is whole for each at work, and what one spent takes nothing from another', async () => {
    const ledger = await open(100);
    const first = child(ledger, ROOT_NODE);
    const second = child(ledger, ROOT_NODE);
    first.spent(sum(75), T);
    // 100 less 75 spent and 10 kept for the report leaves 15: one session fits, and a second does not.
    expect(first.refusal()).toBeNull();
    first.hold();
    expect(first.refusal()).toBe('The user\'s token limit for one subplanner has no room for another task beside what is running and what is kept for the report.');
    for (let i = 0; i < 9; i += 1) {
      expect(second.refusal()).toBeNull();
      second.hold();
    }
    expect(second.refusal()).not.toBeNull();
  });

  it('counts a finished one for nothing', async () => {
    const ledger = await open(100);
    for (let i = 0; i < 5; i += 1) {
      const budget = child(ledger, ROOT_NODE);
      budget.spent(used(80), T);
      ledger.close(budget.path);
    }
    const next = child(ledger, ROOT_NODE);
    for (let i = 0; i < 9; i += 1) {
      expect(next.refusal()).toBeNull();
      next.hold();
    }
    expect(next.refusal()).not.toBeNull();
  });

  it('covers everything below: what one three levels down spends counts, and pauses them all, asked once', async () => {
    const store = new FakeEventStore();
    const ledger = await open(100, store);
    const main = child(ledger, ROOT_NODE);
    const below = child(ledger, main.path);
    const deepest = child(ledger, below.path);
    const other = child(ledger, ROOT_NODE);
    const told = [main, below, deepest, other].map((budget) => {
      const heard = vi.fn();
      budget.onPause(heard);
      return heard;
    });
    main.spent(used(40), T);
    deepest.spent(used(60), T);
    below.spent(used(5), T);
    await flushMicrotasks();
    expect(told.map((heard) => heard.mock.calls)).toEqual([[[true]], [[true]], [[true]], []]);
    expect([main, below, deepest].map((budget) => budget.refusal())).toEqual([WAITS_AT_THE_LIMIT, WAITS_AT_THE_LIMIT, WAITS_AT_THE_LIMIT]);
    expect([other.paused(), other.refusal()]).toEqual([false, null]);
    await ledger.flushed();
    expect(store.events.filter((event) => event.kind === 'limit_reached').map((event) => event.node)).toEqual([main.path]);
  });

  it('holds at a start and at a turn that has no room, not only at a call', async () => {
    const ledger = await open(100);
    const atStart = child(ledger, ROOT_NODE);
    atStart.spent(sum(85), T);
    expect(atStart.paused()).toBe(false);
    atStart.outOfRoom();
    expect(atStart.paused()).toBe(true);

    const main = child(ledger, ROOT_NODE);
    const below = child(ledger, main.path);
    main.spent(sum(80), T);
    // 20 are left, 10 of them for the main one's report: a turn below fits, and its own always does before a task's.
    below.turnAsked();
    expect(main.paused()).toBe(false);
    main.spent(sum(5), T);
    main.turnAsked();
    expect(main.paused()).toBe(false);
    expect(below.turnRefusal()).toBeNull();
    below.turnAsked();
    expect(main.paused()).toBe(true);
  });

  it('is none where the person chose none: nothing spent reaches it, however much', async () => {
    const ledger = await open(null);
    const budget = child(ledger, ROOT_NODE);
    budget.hold();
    budget.spent(used(10_000_000_000), T);
    budget.turnAsked();
    expect([budget.refusal(), budget.turnRefusal(), budget.paused(), budget.workStopped()]).toEqual([null, null, false, null]);
    expect(ledger.reading(ROOT_NODE, `task-${opened}`, undefined)).toBeUndefined();
  });

  it('is read as it stands: one the person lifts goes on by itself where the new limit has room', async () => {
    let limit: TokenLimit = 100;
    const ledger = await open(() => limit);
    const budget = child(ledger, ROOT_NODE);
    budget.spent(sum(100), T);
    expect(budget.paused()).toBe(true);
    limit = 110;
    ledger.limitChanged();
    expect(budget.paused()).toBe(true);
    limit = 130;
    ledger.limitChanged();
    expect(budget.paused()).toBe(false);
    limit = 90;
    budget.spent(used(1), T);
    expect(budget.paused()).toBe(true);
    limit = null;
    ledger.limitChanged();
    expect(budget.paused()).toBe(false);
  });
});

describe('the person\'s answer (ADR-0056 M5)', () => {
  /** A main subplanner whose task spent `spent` of 100, and waits. */
  async function waiting(spent = 100) {
    const store = new FakeEventStore();
    const ledger = await open(100, store);
    const budget = child(ledger, ROOT_NODE, undefined, { sessionId: 'main', taskId: 'big' });
    budget.onPause(() => undefined);
    budget.spent(used(spent), T);
    expect(budget.paused()).toBe(true);
    return { store, ledger, budget };
  }

  it('gives the same amount again on Continue, whatever ran past it, as often as they like', async () => {
    const { ledger, budget } = await waiting(130);
    expect(ledger.answerLimit('big', { go: true })).toBeNull();
    expect(budget.paused()).toBe(false);
    // The whole 100 again, from the 130 it stands at.
    expect(ledger.reading(ROOT_NODE, 'big', undefined)).toEqual({ spent: 130, limit: 230 });
    budget.spent(used(100), T);
    expect(budget.paused()).toBe(true);
    expect(ledger.answerLimit('big', { go: true })).toBeNull();
    expect(ledger.reading(ROOT_NODE, 'big', undefined)).toEqual({ spent: 230, limit: 330 });
  });

  it('gives the amount they typed in an older client', async () => {
    const { ledger } = await waiting();
    ledger.answerLimit('big', { go: true, tokens: 40 });
    expect(ledger.reading(ROOT_NODE, 'big', undefined)).toEqual({ spent: 100, limit: 140 });
  });

  it('gives once for one question, though a crash has it answered again', async () => {
    const { ledger } = await waiting();
    ledger.answerLimit('big', { go: true });
    ledger.answerLimit('big', { go: true });
    expect(ledger.reading(ROOT_NODE, 'big', undefined)).toEqual({ spent: 100, limit: 200 });
  });

  it('leaves its planner one turn on Stop here, and no task under it another call', async () => {
    const { ledger, budget } = await waiting();
    const stopped = vi.fn();
    budget.onWorkStop(stopped);
    ledger.answerLimit('big', { go: false });
    await flushMicrotasks();
    expect(stopped.mock.calls).toEqual([[expect.objectContaining({ person: true })]]);
    expect(budget.paused()).toBe(false);
    expect(budget.refusal()).toBe('The person this run is for stopped it at the token limit they set for one subplanner.');
    expect(budget.turnRefusal()).toBeNull();
    // A turn's worth past the limit pays for the report, and nothing past that.
    turnOf(budget, 10);
    expect(budget.stoppedFor()).toBe('Level 1 is out of budget: what was kept for its report is spent too.');
    expect(budget.turnRefusal()).not.toBeNull();
  });

  it('holds after a restart, with the question still open or already answered', async () => {
    const { store, ledger, budget } = await waiting();
    await ledger.flushed();
    const reopened = await open(100, store);
    expect(reopened.node(budget.path).paused()).toBe(true);
    reopened.answerLimit('big', { go: true });
    await reopened.flushed();
    const again = await open(100, store);
    expect(again.node(budget.path).paused()).toBe(false);
    expect(again.reading(ROOT_NODE, 'big', undefined)).toEqual({ spent: 100, limit: 200 });
  });

  it('stays the task\'s: the child its Continue opens has what the person gave, less what the task spent', async () => {
    const { ledger, budget } = await waiting();
    ledger.answerLimit('big', { go: true });
    ledger.close(budget.path);
    const next = child(ledger, ROOT_NODE, undefined, { sessionId: 'main', taskId: 'big' });
    next.spent(used(75), T);
    next.hold();
    expect(next.paused()).toBe(false);
    next.spent(used(20), T);
    expect(next.paused()).toBe(true);
  });

  it('is no raise a planner can make, nor one of a budget it wrote', async () => {
    const ledger = await open(100);
    const main = child(ledger, ROOT_NODE, 500);
    const below = child(ledger, main.path);
    main.spent(used(100), T);
    expect(main.paused()).toBe(true);
    expect(ledger.raise(main.path, 1000)).toBeNull();
    expect(main.paused()).toBe(true);
    expect(ledger.raise(below.path, 1000)).toContain('only they can lift');
    expect(below.paused()).toBe(true);
  });

  it('gives what they raise it by each time, an answer given before or not', async () => {
    const { ledger } = await waiting();
    ledger.answerLimit('big', { go: true });
    expect(ledger.giveMore('big', 50)).toBeNull();
    expect(ledger.giveMore('big', 50)).toBeNull();
    expect(ledger.reading(ROOT_NODE, 'big', undefined)).toEqual({ spent: 100, limit: 300 });
    expect(ledger.giveMore('big', 0)).toBe('A raise is a whole number of tokens, 1 or more.');
    expect(ledger.giveMore('other', 50)).toContain('no subplanner');
  });

  it('asks nothing again after Stop here, though a plan further down still has a turn waiting', async () => {
    const { ledger, budget } = await waiting();
    const below = child(ledger, budget.path, undefined, { taskId: 'inner' });
    ledger.answerLimit('big', { go: false });
    await flushMicrotasks();
    expect(below.turnRefusal()).toBe('The person this run is for stopped it at the token limit they set for one subplanner.');
    below.turnAsked();
    expect(budget.paused()).toBe(false);
  });

  it('is Stop here though its planner\'s own budget had stopped its tasks before: no raise brings those back', async () => {
    const ledger = await open(100);
    const main = child(ledger, ROOT_NODE, 60, { taskId: 'big' });
    main.onPause(() => undefined);
    const told = vi.fn();
    main.onWorkStop(told);
    main.spent(used(50), T);
    expect(main.workStopped()).toMatchObject({ person: false });
    const beside = child(ledger, main.path);
    ledger.raise(main.path, 500);
    beside.spent(used(50), T);
    expect(main.paused()).toBe(true);
    ledger.answerLimit('big', { go: false });
    await flushMicrotasks();
    expect(told).toHaveBeenLastCalledWith(expect.objectContaining({ person: true }));
    expect(ledger.raise(main.path, 500)).toContain('stopped it at the token limit');
  });

  it('takes back a Stop here whose report never opened', async () => {
    const { store, ledger } = await waiting();
    await ledger.flushed();
    const reopened = await open(100, store);
    reopened.answerLimit('big', { go: false });
    reopened.answerLimit('big', { go: true });
    reopened.closeChildren(ROOT_NODE, () => true);
    const next = child(reopened, ROOT_NODE, undefined, { sessionId: 'main', taskId: 'big' });
    expect([next.workStopped(), next.refusal()]).toEqual([null, null]);
  });

  it('is on no clock: the wait counts for every plan under it, and is kept for the attempts after', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const { ledger, budget } = await waiting();
      const below = child(ledger, budget.path, undefined, { taskId: 'inner' });
      vi.setSystemTime(1_060_000);
      expect(ledger.pausedSince(budget.path, 0)).toBe(60_000);
      expect(ledger.pausedSince(below.path, 1_050_000)).toBe(10_000);
      ledger.answerLimit('big', { go: true });
      vi.setSystemTime(1_090_000);
      expect(ledger.pausedSince(budget.path, 0)).toBe(60_000);
      expect(ledger.waitedOn(ROOT_NODE, 'big')).toBe(60_000);
      expect(ledger.waitedOn(budget.path, 'inner')).toBe(60_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a budget a planner wrote (ADR-0056 M5)', () => {
  it('caps that child and what is below it, and holds nothing back from the plans beside it', async () => {
    const ledger = await open(100);
    const main = child(ledger, ROOT_NODE);
    const small = child(ledger, main.path, 30);
    const large = child(ledger, main.path, 90);
    expect([small.path, large.path]).toEqual(['root/1/1', 'root/1/2']);
    small.hold();
    small.hold();
    expect(small.refusal()).toBe('The token budget of level 2 has no room for another task beside what is running and what is kept for the report.');
    expect(large.refusal()).toBeNull();
    expect(main.refusal()).toBeNull();
  });

  it('never gives more than what is above it has', async () => {
    const ledger = await open(100);
    const main = child(ledger, ROOT_NODE);
    const generous = child(ledger, main.path, 10_000);
    main.spent(used(85), T);
    expect(generous.refusal()).toContain('The user\'s token limit');
    expect(ledger.reading(ROOT_NODE, `task-${opened}`, 10_000)).toEqual({ spent: 0, limit: 100 });
  });

  it('ends in its own report as it is reached, with the person asked nothing', async () => {
    const ledger = await open(100);
    const main = child(ledger, ROOT_NODE);
    const small = child(ledger, main.path, 30);
    const [work, all] = [vi.fn(), vi.fn()];
    small.onWorkStop(work);
    small.onStop(all);
    small.hold();
    small.spent(used(20), T);
    await flushMicrotasks();
    expect(work.mock.calls).toEqual([[expect.objectContaining({ person: false, why: 'Level 2 is out of budget for its tasks: what is left of its token budget is kept for its report.' })]]);
    expect(all).not.toHaveBeenCalled();
    expect([small.turnRefusal(), small.refusal()]).toEqual([null, expect.stringContaining('kept for its report')]);
    expect([main.paused(), main.refusal()]).toEqual([false, null]);
  });

  it('refuses a second start for a session already at work', async () => {
    const ledger = await open(100);
    child(ledger, ROOT_NODE, 10, { sessionId: 'same', taskId: 't' });
    expect(carve(ledger, ROOT_NODE, 10, { sessionId: 'same', taskId: 't' })).toEqual({
      ok: false, refusal: { level: 0, field: 'limits.tokens', asked: 'a second start', there: 'a child already at work on it' },
    });
  });

  describe('raised', () => {
    it('goes on at once with nobody asked, and says it again once it has reached that too', async () => {
      const ledger = await open(1000);
      const budget = child(ledger, ROOT_NODE, 25);
      const [out, raised] = [vi.fn(), vi.fn()];
      budget.onWorkStop(out);
      budget.onRaised(raised);
      budget.hold();
      budget.spent(used(25), T);
      expect(budget.workStopped()).not.toBeNull();
      expect(ledger.raise(budget.path, 100)).toBeNull();
      expect(raised).toHaveBeenCalledOnce();
      expect(budget.workStopped()).toBeNull();
      budget.spent(used(100), T);
      await flushMicrotasks();
      expect(out).toHaveBeenCalledTimes(2);
    });

    it('is the task\'s, so it outlives the child it went to (M10)', async () => {
      const ledger = await open(1000);
      const budget = child(ledger, ROOT_NODE, 40, { taskId: 'x' });
      ledger.raise(budget.path, 25);
      ledger.close(budget.path);
      expect([ledger.raisedOn(ROOT_NODE, 'x'), ledger.raisedOn(ROOT_NODE, 'another')]).toEqual([25, 0]);
      expect(ledger.grant(ROOT_NODE, 'x', 5, 40)).toBeNull();
      expect(ledger.raisedOn(ROOT_NODE, 'x')).toBe(30);
    });

    it('is refused for what cannot take one, and writes nothing', async () => {
      const store = new FakeEventStore();
      const ledger = await open(100, store);
      const budget = child(ledger, ROOT_NODE, 40);
      const shared = child(ledger, budget.path);
      expect(ledger.raise(ROOT_NODE, 5)).toBe('Only the user sets the limit of a subplanner.');
      expect(ledger.raise(budget.path, 0)).toBe('A raise is a whole number of tokens, 1 or more.');
      expect(ledger.raise(budget.path, 1.5)).toBe('A raise is a whole number of tokens, 1 or more.');
      expect(ledger.raise(shared.path, 5)).toContain('no token budget of its own');
      ledger.close(budget.path);
      expect(ledger.raise(budget.path, 5)).toBe('That child has closed, so nothing can raise its budget.');
      await ledger.flushed();
      expect(store.events.map((event) => event.kind)).not.toContain('budget_raised');
    });

    it('cannot bring back one the person stopped at their limit', async () => {
      const ledger = await open(100);
      const budget = child(ledger, ROOT_NODE, 100, { taskId: 'x' });
      budget.onPause(() => undefined);
      // The person's limit is met first: the budget is raised past it.
      ledger.raise(budget.path, 400);
      budget.spent(used(100), T);
      ledger.answerLimit('x', { go: false });
      expect(ledger.raise(budget.path, 400)).toBe('The person this run is for stopped it at the token limit they set for one subplanner.');
      expect(budget.refusal()).not.toBeNull();
    });
  });
});

describe('a claim (ADR-0056 M5)', () => {
  it('holds one session\'s reserve while it runs, and frees it as it ends, once', async () => {
    const ledger = await open(100);
    const budget = child(ledger, ROOT_NODE, 35);
    const hold = budget.hold();
    budget.hold();
    expect(budget.refusal()).not.toBeNull();
    hold.release();
    hold.release();
    expect(budget.refusal()).toBeNull();
    budget.hold();
    expect(budget.refusal()).not.toBeNull();
  });

  it('is not logged, and nothing is live after a restart', async () => {
    const store = new FakeEventStore();
    const ledger = await open(100, store);
    const budget = child(ledger, ROOT_NODE, 25);
    budget.hold();
    await ledger.flushed();
    expect(store.events.map((event) => event.kind)).toEqual(['node_opened', 'node_opened']);
    expect((await open(100, store)).node(budget.path).refusal()).toBeNull();
  });

  it('waits where only what others have in flight is in its way, and is offered again as that ends', async () => {
    const ledger = await open(100);
    const main = child(ledger, ROOT_NODE);
    const other = child(ledger, main.path);
    const holds = Array.from({ length: 9 }, () => other.hold());
    const room = vi.fn();
    main.onRoom(room);
    expect([main.refusal() !== null, main.waitsForRoom()]).toEqual([true, true]);
    main.outOfRoom();
    expect(main.paused()).toBe(false);
    holds[0].release();
    await flushMicrotasks();
    expect(room).toHaveBeenCalledOnce();
    expect(main.refusal()).toBeNull();
  });
});

describe('spending (ADR-0056 M5)', () => {
  it('counts input and output, cache reads inside the input and not twice', async () => {
    const ledger = await open(1000);
    const budget = child(ledger, ROOT_NODE);
    budget.spent(used(100, { cachedInputTokens: 80, outputTokens: 20 }), T);
    expect(ledger.subtreeSpent(budget.path)).toBe(120);
  });

  it('counts a subagent\'s calls and a breakdown\'s, and what reports no tokens as nothing', async () => {
    const store = new FakeEventStore();
    const ledger = await open(1000, store);
    const budget = child(ledger, ROOT_NODE);
    budget.spent(used(5, { subagentId: 'sub-1' }), T);
    budget.spent(used(7, { aggregate: true }), T);
    budget.spent({ source: 'claude-code', compacted: true, contextTokens: 900 }, T);
    budget.spent({ source: 'claude-code', sessionBilling: { type: 'subscription' } }, T);
    expect(ledger.subtreeSpent(budget.path)).toBe(12);
    await ledger.flushed();
    expect(store.events.filter((event) => event.kind === 'tokens_spent')).toHaveLength(2);
  });

  it('adds what earlier openings of a task spent to what the task has cost, and nothing of a sibling', async () => {
    const ledger = await open(1000);
    const first = child(ledger, ROOT_NODE, 100, { taskId: 'x' });
    first.turnSpent(used(30));
    ledger.close(first.path);
    child(ledger, ROOT_NODE, 100).turnSpent(used(40));
    const again = child(ledger, ROOT_NODE, 100, { taskId: 'x' });
    again.turnSpent(used(5));
    child(ledger, again.path, 20).turnSpent(used(2));
    expect(ledger.taskSpent(again.path)).toBe(37);
    expect(ledger.spentByTask(ROOT_NODE, 'x')).toBe(37);
  });

  it('reads every opening of a parent whose Continue is a new node for the same session, and again from the log (ADR-0055 D17)', async () => {
    const store = new FakeEventStore();
    const ledger = await open(1000, store);
    const first = child(ledger, ROOT_NODE, 800, { sessionId: 'subplanner', taskId: 'sub' });
    const below = child(ledger, first.path, 400, { sessionId: 'grandchild', taskId: 'x' });
    below.spent(used(100), T);
    ledger.raise(below.path, 50);
    ledger.close(first.path);
    const second = child(ledger, ROOT_NODE, 700, { sessionId: 'subplanner', taskId: 'sub' });
    expect([ledger.spentOn(second.path, 'x'), ledger.raisedOn(second.path, 'x')]).toEqual([100, 50]);
    await ledger.flushed();
    const reopened = await open(1000, store);
    expect([reopened.spentOn(second.path, 'x'), reopened.raisedOn(second.path, 'x')]).toEqual([100, 50]);
  });

  it('charges what arrives after a node closed to the nearest node still open, and sizes nothing by it', async () => {
    const ledger = await open(100);
    const main = child(ledger, ROOT_NODE);
    const kid = child(ledger, main.path);
    ledger.close(kid.path);
    kid.spent(used(20), T);
    expect([ledger.subtreeSpent(main.path), ledger.subtreeSpent(kid.path)]).toEqual([20, 0]);
    // 100 less 20 spent, 10 kept and 60 held for six sessions leaves room for a seventh: a call of 20 would have made each 40.
    for (let i = 0; i < 6; i += 1) main.hold();
    expect(main.refusal()).toBeNull();
  });

  describe('stopping before the limit, since a call\'s usage arrives with the next already sent', () => {
    /** A real run's numbers: a 750,000 budget, a planning turn, then a runner's calls as they came. */
    async function realRun(calls: readonly number[], budgeted: boolean) {
      const ledger = await open(budgeted ? 800_000 : 750_000, new FakeEventStore(), 200_000);
      const budget = child(ledger, ROOT_NODE, budgeted ? 750_000 : undefined);
      const over = () => budget.workStopped() !== null || budget.paused();
      budget.turnSpent(used(63_393));
      budget.hold();
      for (const [i, call] of calls.entries()) {
        budget.spent(used(call), T);
        if (!over()) continue;
        // The one already on its way.
        budget.spent(used(calls[i + 1]), T);
        break;
      }
      return { spent: ledger.subtreeSpent(budget.path), over: over() };
    }

    it.each([['a planner\'s budget', true], ['the person\'s limit', false]])('stops while what it holds still pays for the call on its way, so no task reaches what its report is kept: %s', async (_name, budgeted) => {
      const { spent, over } = await realRun([22_996, 67_824, 90_124, 110_200, 113_809, 117_674, 118_000, 118_500, 119_000], budgeted);
      expect(over).toBe(true);
      expect(spent).toBeLessThanOrEqual(750_000 - 200_000);
    });

    it('holds at small calls, stopping no sooner than two of them from what its report is kept', async () => {
      const { spent } = await realRun(Array.from({ length: 30 }, () => 30_000), true);
      expect(spent).toBe(63_393 + 16 * 30_000);
    });

    it('stops before its limit at calls past the 200,000 floor: a p90 call is 281,000 tokens', async () => {
      // 2,000,000, 63,393 for the turn, then calls of 280,000. Each call's next is
      // already sent, so its tasks must stop with two calls' room left beside the
      // 400,000 its report is kept: after the fourth, 416,607 remain, less than 560,000.
      const ledger = await open(2_100_000, new FakeEventStore(), 200_000);
      const budget = child(ledger, ROOT_NODE, 2_000_000);
      budget.turnSpent(used(63_393));
      budget.hold();
      let calls = 0;
      while (!budget.workStopped() && calls < 20) {
        budget.spent(used(280_000), T);
        calls += 1;
      }
      expect(calls).toBe(4);
    });

    it('counts what everything live under one cap has on its way, whichever node it is at', async () => {
      const ledger = await open(100);
      const main = child(ledger, ROOT_NODE);
      const kids = [child(ledger, main.path), child(ledger, main.path)];
      for (const kid of kids) kid.hold();
      kids[0].spent(used(5), T);
      kids[1].spent(used(5), T);
      expect(main.paused()).toBe(false);
      // 100 less 70 spent and 10 kept leaves 20, and two sessions of 5 a call have 20 on their way.
      main.turnSpent(used(60, { aggregate: true }));
      kids[0].spent(used(0), T);
      expect(main.paused()).toBe(true);
    });

    it('asks nothing of what a runner reports winding down, with no session live: no call follows it', async () => {
      const ledger = await open(100);
      const budget = child(ledger, ROOT_NODE, 35);
      budget.spent(used(20), T);
      expect(budget.workStopped()).toBeNull();
    });
  });

  it('leaves the last turn all it was kept, on the least budget a child takes', async () => {
    const ledger = await open(4_000_000, new FakeEventStore(), 200_000);
    const budget = child(ledger, ROOT_NODE, 3_000_000);
    budget.turnSpent(used(281_000));
    const work = budget.hold();
    while (!budget.workStopped()) budget.spent(used(200_000), T);
    work.release();
    // Reading what finished, then the report: at a p90 call each, both must be paid for.
    budget.turnSpent(used(281_000));
    expect(budget.stoppedFor()).toBeNull();
    budget.turnSpent(used(281_000));
    expect(budget.stoppedFor()).toBeNull();
  });

  it('pays for the last turn though an agent\'s total passed the budget', async () => {
    const ledger = await open(200);
    const budget = child(ledger, ROOT_NODE, 100);
    for (let i = 0; i < 9; i += 1) budget.hold();
    budget.spent(used(105, { aggregate: true }), T);
    expect(budget.workStopped()).not.toBeNull();
    expect(budget.turnRefusal()).toBeNull();
  });
});

describe('what no agent reported (ADR-0056 M5)', () => {
  const guess = (tokens: number): UsageRecord => ({ source: 'cline', estimate: { tokens, context: Math.abs(tokens) } });

  it('is charged as any spend is, and stays told apart from it up the tree and after a restart', async () => {
    const store = new FakeEventStore();
    const ledger = await open(1000, store);
    const budget = child(ledger, ROOT_NODE);
    budget.spent(used(30), T);
    budget.spent(guess(50), T);
    expect([ledger.taskSpent(budget.path), ledger.taskSpent(budget.path, 'estimated')]).toEqual([80, 50]);
    ledger.close(budget.path);
    await ledger.flushed();
    const again = await open(1000, store);
    expect([again.subtreeSpent(ROOT_NODE), again.subtreeSpent(ROOT_NODE, 'estimated')]).toEqual([80, 50]);
  });

  it('goes again once the agent reported after all, leaving the report alone, and reads so from the log', async () => {
    const store = new FakeEventStore();
    const ledger = await open(1000, store);
    const budget = child(ledger, ROOT_NODE);
    budget.turnSpent(guess(50));
    budget.turnSpent(guess(-50));
    budget.turnSpent(used(30));
    await ledger.flushed();
    for (const one of [ledger, await open(1000, store)]) {
      expect([one.taskSpent(budget.path), one.taskSpent(budget.path, 'estimated')]).toEqual([30, 0]);
    }
  });

  it('ends the stop, or the wait for the person, that only its estimate had called for', async () => {
    const ledger = await open(200);
    const budgeted = child(ledger, ROOT_NODE, 190);
    const shared = child(ledger, ROOT_NODE);
    for (const budget of [budgeted, shared]) {
      budget.hold();
      budget.spent(guess(190), T);
    }
    expect([budgeted.workStopped() !== null, shared.paused()]).toEqual([true, true]);
    for (const budget of [budgeted, shared]) budget.spent(guess(-150), T);
    expect([budgeted.workStopped(), shared.paused()]).toEqual([null, false]);
  });

  it('is taken back from a child that has closed too, never past what was estimated', async () => {
    const ledger = await open(1000);
    const budget = child(ledger, ROOT_NODE);
    budget.spent(guess(190), T);
    ledger.close(budget.path);
    budget.spent(guess(-150), T);
    budget.spent(guess(-150), T);
    expect([ledger.taskSpent(budget.path), ledger.subtreeSpent(ROOT_NODE)]).toEqual([0, 0]);
  });
});

describe('a child closing (ADR-0056 M5)', () => {
  it('charges its parent what it spent, once, and closes what is still open under it first, in one batch', async () => {
    const store = new FakeEventStore();
    const ledger = await open(100, store);
    const main = child(ledger, ROOT_NODE);
    const kid = child(ledger, main.path);
    kid.spent(used(10), T);
    await ledger.flushed();
    const before = store.events.length;
    ledger.close(main.path);
    ledger.close(main.path);
    await ledger.flushed();
    expect(store.events.slice(before).map((event) => [event.kind, event.node])).toEqual([['node_closed', kid.path], ['node_closed', main.path]]);
    expect([ledger.subtreeSpent(ROOT_NODE), ledger.subtreeSpent(main.path)]).toEqual([10, 10]);
  });

  it('is found by its session only while it is open, and a late release changes nothing', async () => {
    const ledger = await open(100);
    const budget = child(ledger, ROOT_NODE, undefined, { sessionId: 's' });
    const hold = budget.hold();
    expect(ledger.nodeOf('s')?.path).toBe(budget.path);
    ledger.close(budget.path);
    hold.release();
    expect(ledger.nodeOf('s')).toBeUndefined();
  });
});

describe('a session\'s reserve, sized by the calls its node has seen (ADR-0056 M5)', () => {
  it('is twice its largest call once that passes the floor, asked of a start and held by each at work', async () => {
    const ledger = await open(100);
    const budget = child(ledger, ROOT_NODE, 60);
    budget.spent(used(8), T);
    budget.spent(used(3), T);
    // 60 less 11 spent and 10 kept is 39: two sessions of 16, and 7 over.
    budget.hold();
    expect(budget.refusal()).toBeNull();
    budget.hold();
    expect(budget.refusal()).not.toBeNull();
  });

  it('is no more than five floors, however large a call', async () => {
    const ledger = await open(1000);
    const budget = child(ledger, ROOT_NODE, 210);
    budget.spent(used(90), T);
    // 210 less 90 spent and 10 kept is 110: two sessions of 50.
    budget.hold();
    expect(budget.refusal()).toBeNull();
    budget.hold();
    expect(budget.refusal()).not.toBeNull();
  });

  it('is sized by no record that sums several calls', async () => {
    const ledger = await open(100);
    const budget = child(ledger, ROOT_NODE, 60);
    budget.spent(used(20, { aggregate: true }), T);
    budget.hold();
    budget.hold();
    expect(budget.refusal()).toBeNull();
  });

  it('is a turn\'s by the subplanner\'s own calls alone: a task\'s large call must not refuse the turn that reports it', async () => {
    const ledger = await open(200);
    const budget = child(ledger, ROOT_NODE, 100);
    budget.spent(used(20), T);
    budget.spent(used(50), T);
    // 30 left: two calls of a task's size would not fit, and a turn's floor does.
    expect(budget.refusal()).not.toBeNull();
    expect(budget.turnRefusal()).toBeNull();
    // One below it whose own calls of 9 make its turn 18 finds no room beside the 10 kept above it.
    const below = child(ledger, budget.path);
    below.turnSpent(used(9));
    expect(below.turnRefusal()).toBe('The token budget of level 1 has no room for another turn.');
  });

  it('reads the same from the log after a restart', async () => {
    const store = new FakeEventStore();
    const ledger = await open(100, store);
    const budget = child(ledger, ROOT_NODE, 60);
    budget.spent(used(8), T);
    await ledger.flushed();
    const reopened = (await open(100, store)).node(budget.path);
    // 60 less 8 and 10 is 42: two of 16 and no third, where the floor would hold four.
    reopened.hold();
    expect(reopened.refusal()).toBeNull();
    reopened.hold();
    expect(reopened.refusal()).not.toBeNull();
  });
});

describe('a failed append', () => {
  it('loses nothing: the facts wait, in order, and land with the next, and the failure is said once', async () => {
    const store = new FakeEventStore();
    const failed = vi.fn();
    const ledger = await TreeLedger.open(store, { sessionId: 'root-session', limit: () => 100 }, { sessionReserve: R, failed });
    await ledger.flushed();
    const budget = child(ledger, ROOT_NODE, 40);
    store.failing = new Error('disk full');
    await ledger.flushed();
    budget.spent(used(5), { taskId: 't', attempt: 1 });
    await ledger.flushed();
    expect(failed).toHaveBeenCalledTimes(1);
    store.failing = null;
    budget.spent(used(6), { taskId: 't', attempt: 1 });
    await ledger.flushed();
    expect(foldTree(store.events).get(budget.path)?.spent).toBe(11);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('tries once more as it closes', async () => {
    const store = new FakeEventStore();
    const ledger = await open(100, store);
    await ledger.flushed();
    store.failing = new Error('disk full');
    const budget = child(ledger, ROOT_NODE, 40);
    await ledger.flushed();
    store.failing = null;
    await ledger.shutdown();
    expect(foldTree(store.events).get(budget.path)?.limit).toBe(40);
  });
});

describe('a restart (ADR-0058 S3)', () => {
  const read = (ledger: TreeLedger, nodes: readonly NodePath[]) => nodes.map((node) => [node, ledger.subtreeSpent(node), ledger.has(node) && ledger.node(node).refusal(), ledger.nodeOf(ledger.sessionOf(node))?.path]);

  /** A tree worked over: carves, spends, a raise, a close. */
  async function worked(ledger: TreeLedger): Promise<NodePath[]> {
    const a = child(ledger, ROOT_NODE, 300);
    const b = child(ledger, ROOT_NODE);
    const c = child(ledger, a.path, 80);
    a.spent(used(40, { outputTokens: 5 }), T);
    c.spent(used(70), T);
    ledger.raise(c.path, 60);
    a.turnSpent(used(25));
    b.spent(used(30), T);
    ledger.close(b.path);
    await ledger.flushed();
    return [ROOT_NODE, a.path, b.path, c.path];
  }

  it('gives the same answers from the log alone, and numbers the next child after those it rebuilt', async () => {
    const store = new FakeEventStore();
    const ledger = await open(1000, store);
    const nodes = await worked(ledger);
    const reopened = await open(1000, store);
    expect(read(reopened, nodes)).toEqual(read(ledger, nodes));
    expect(child(reopened, ROOT_NODE).path).toBe('root/3');
  });

  it('gives what the log holds after a torn write, and carries on from it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-ledger-'));
    try {
      const file = path.join(dir, 'tree.jsonl');
      const store = jsonlEventStore(file);
      const ledger = await open(1000, store);
      const nodes = await worked(ledger);
      const before = read(ledger, nodes);

      // The crash: a spend whose line reached the disk only in part. Its session never heard it land.
      const line = fs.readFileSync(file, 'utf-8').trimEnd().split('\n').at(-1)!;
      await store.close();
      fs.appendFileSync(file, line.slice(0, Math.floor(line.length / 2)));

      const reopened = await open(1000, jsonlEventStore(file));
      expect(read(reopened, nodes)).toEqual(before);
      reopened.node('root/1').spent(used(9), { taskId: 't', attempt: 2 });
      await reopened.shutdown();
      expect((await open(1000, jsonlEventStore(file))).subtreeSpent('root/1')).toBe(reopened.subtreeSpent('root/1'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('opens with one event, and only when the log has no root', async () => {
    const store = new FakeEventStore();
    await (await open(100, store)).flushed();
    await (await open(100, store)).flushed();
    expect(store.events.map((event) => event.kind)).toEqual(['node_opened']);
  });

  it('reads a log written when one budget covered the whole tree: each child at work goes on under its own, and the person\'s whole limit', async () => {
    const at = '2026-12-01T00:00:00.000Z';
    const store = new FakeEventStore();
    const old: TreeEvent[] = [
      { kind: 'node_opened', node: 'root', sessionId: 'root-session', limit: 100, at },
      { kind: 'node_opened', node: 'root/1', sessionId: 'done', taskId: 'a', limit: 70, at },
      { kind: 'tokens_spent', node: 'root/1', tokens: 65, taskId: 't', attempt: 1, at },
      { kind: 'node_closed', node: 'root/1', at },
      { kind: 'node_opened', node: 'root/2', sessionId: 'busy', taskId: 'b', limit: 35, at },
      { kind: 'budget_taken', node: 'root/2', tokens: 5, at },
      { kind: 'reserve_kept', node: 'root/2', tokens: 10, at },
      { kind: 'limit_set', node: 'root', limit: 90, at },
    ] as unknown as TreeEvent[];
    await store.append(old);
    const ledger = await open(100, store);
    const busy = ledger.nodeOf('busy')!;
    busy.hold();
    expect(busy.refusal()).toBeNull();
    // Its planner's budget still holds, and what the tree spent before does not.
    busy.hold();
    expect(busy.refusal()).toContain('The token budget of level 1');
    const fresh = child(ledger, ROOT_NODE);
    for (let i = 0; i < 9; i += 1) {
      expect(fresh.refusal()).toBeNull();
      fresh.hold();
    }
  });
});

/** A small deterministic generator (mulberry32), so a failure is a seed anyone can run again. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (below: number) => Math.floor(next() * below), pick: <T>(from: readonly T[]) => from[Math.floor(next() * from.length)] };
}

describe('over generated histories', () => {
  it('claims made in one step across a tree cannot together spend past any cap over them', async () => {
    let refusals = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const r = random(seed);
      const limit = 60 + r.int(200);
      const ledger = await open(limit);
      const budgets: { budget: NodeBudget; cap: number }[] = [];
      for (let i = 0; i < 2 + r.int(3); i++) budgets.push({ budget: child(ledger, ROOT_NODE), cap: limit });
      const mains = budgets.map(({ budget }) => budget.path);
      for (let i = 0; i < 2 + r.int(6); i++) {
        const cap = 20 + r.int(300);
        budgets.push({ budget: child(ledger, r.pick(budgets).budget.path, cap), cap });
      }
      // Every claim of the round lands before any session reports, as a tick's do; each then spends up to its allowance.
      for (let round = 0; round < 6; round++) {
        const holds: { budget: NodeBudget; release: () => void }[] = [];
        for (const { budget } of budgets) {
          for (let claims = r.int(6); claims > 0; claims--) {
            if (budget.refusal()) { refusals += 1; continue; }
            holds.push({ budget, release: budget.hold().release });
          }
        }
        for (const { budget, release } of holds) {
          budget.spent(used(1 + r.int(R), { aggregate: true }), T);
          release();
        }
      }
      for (const { budget, cap } of budgets) expect(ledger.subtreeSpent(budget.path), `seed ${seed}, ${budget.path}`).toBeLessThanOrEqual(cap);
      for (const main of mains) expect(ledger.subtreeSpent(main), `seed ${seed}, ${main}`).toBeLessThanOrEqual(limit);
    }
    // A property nothing reached proves nothing.
    expect(refusals).toBeGreaterThan(100);
  });
});

/** How often `act` walked a map of at least `size` entries: a whole tree, in the tests below. */
function walksOf(size: number, act: () => void): number {
  const walks = vi.spyOn(Map.prototype, 'values');
  try {
    act();
    return walks.mock.contexts.filter((map) => (map as Map<unknown, unknown>).size >= size).length;
  } finally {
    walks.mockRestore();
  }
}

describe('a tree that has opened far more children than are open (ADR-0058 S3)', () => {
  const OVER_ITS_LIFE = 50;

  async function longRunning() {
    const ledger = await open(100_000);
    for (let i = 0; i < OVER_ITS_LIFE; i++) ledger.close(child(ledger, ROOT_NODE, 20).path);
    return ledger;
  }

  it('pays a usage record without walking every child it ever opened', async () => {
    const ledger = await longRunning();
    const busy = child(ledger, ROOT_NODE);
    busy.hold();
    expect(walksOf(OVER_ITS_LIFE, () => busy.spent(used(1), T))).toBe(0);
    expect(ledger.subtreeSpent(busy.path)).toBe(1);
  });

  it('finds a session, a task and a board, and carves and closes a child, without walking them either', async () => {
    const ledger = await longRunning();
    const budget = child(ledger, ROOT_NODE);
    const taskId = `task-${opened}`;
    const walks = walksOf(OVER_ITS_LIFE, () => {
      expect(ledger.nodeOf(budget.sessionId)?.path).toBe(budget.path);
      expect(ledger.spentOn(ROOT_NODE, taskId)).toBe(0);
      expect(ledger.board(budget.path)).toEqual([]);
      ledger.close(child(ledger, ROOT_NODE, 20).path);
    });
    expect(walks).toBe(0);
  });
});
