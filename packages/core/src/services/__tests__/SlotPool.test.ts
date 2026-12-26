import { describe, it, expect, vi, afterEach } from 'vitest';
import { MAX_COMMANDS_AT_ONCE, MAX_TURNS_AT_ONCE, MAX_WAITS_AT_ONCE, SlotPool, TURN_WAIT_MS, type PoolNode } from '../SlotPool';

/**
 * The tree's one pool (ADR-0055 D18), driven as Sessions drive it: each node
 * asks through `refusal` and `take`, and hears back through its `PoolNode`.
 */

interface FakeNode extends PoolNode {
  tick: ReturnType<typeof vi.fn<PoolNode['tick']>>;
  openTurn: ReturnType<typeof vi.fn<PoolNode['openTurn']>>;
  limitFound: ReturnType<typeof vi.fn<PoolNode['limitFound']>>;
  asks: boolean;
}

function node(): FakeNode {
  const fake: FakeNode = {
    tick: vi.fn(async () => undefined),
    openTurn: vi.fn(),
    limitFound: vi.fn(),
    asked: () => fake.asks,
    asks: false,
  };
  return fake;
}

const task = (taskId: string) => ({ role: 'task', taskId }) as const;
const TURN = { role: 'planner' } as const;

function granted(result: ReturnType<SlotPool['take']>) {
  if ('refused' in result) throw new Error(`refused: ${result.refused}`);
  return result;
}

const flushed = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function tree(limit: number, children = 1) {
  const pool = new SlotPool(() => limit);
  const root = node();
  pool.join(root);
  const nodes = Array.from({ length: children }, () => {
    const child = node();
    pool.join(child);
    return child;
  });
  return { pool, root, nodes };
}

describe('a flat run: the Parallel limit, attempts alone (ADR-0030)', () => {
  const flat = (limit: number) => {
    const pool = new SlotPool(() => limit);
    const root = node();
    pool.join(root);
    return { pool, root };
  };

  it('refuses in the words a full session always used', () => {
    const { pool, root } = flat(1);
    granted(pool.take(root, task('a')));
    expect(pool.refusal(root, task('b'))).toBe('1 task is already running, the most this session runs at once. Wait for one to finish, or stop one first.');
    expect(pool.take(root, task('b'))).toEqual({ refused: '1 task is already running, the most this session runs at once. Wait for one to finish, or stop one first.' });
  });

  it('counts attempts past one in the plural', () => {
    const { pool, root } = flat(2);
    granted(pool.take(root, task('a')));
    granted(pool.take(root, task('b')));
    expect(pool.refusal(root, task('c'))).toBe('2 tasks are already running, the most this session runs at once. Wait for one to finish, or stop one first.');
  });

  it('counts no planner turn, and holds none back', () => {
    const { pool, root } = flat(1);
    const turn = granted(pool.take(root, TURN));
    expect(pool.refusal(root, task('a'))).toBeNull();
    granted(pool.take(root, task('a')));
    expect(pool.refusal(root, TURN)).toBeNull();
    turn.free();
  });

  it('ticks nobody: a flat run\'s own events already do', async () => {
    const { pool, root } = flat(1);
    const a = granted(pool.take(root, task('a')));
    expect(pool.take(root, task('b'))).toHaveProperty('refused');
    a.free();
    await flushed();
    expect(root.tick).not.toHaveBeenCalled();
  });

  it('reads the limit at each claim, as the setting changes', () => {
    let limit = 1;
    const pool = new SlotPool(() => limit);
    const root = node();
    pool.join(root);
    granted(pool.take(root, task('a')));
    expect(pool.refusal(root, task('b'))).not.toBeNull();
    limit = 2;
    expect(pool.refusal(root, task('b'))).toBeNull();
  });
});

describe('one pool across a tree (ADR-0055 D18)', () => {
  it('counts every attempt in the tree against the root\'s limit', () => {
    const { pool, root, nodes: [child] } = tree(2);
    granted(pool.take(root, task('a')));
    granted(pool.take(child, task('b')));
    expect(pool.refusal(child, task('c'))).toContain('the most this tree runs at once');
    expect(pool.refusal(root, task('d'))).toContain('the most this tree runs at once');
  });

  it('counts no planner turn, and holds none back for a task', () => {
    const { pool, root, nodes: [child] } = tree(1);
    expect(granted(pool.take(root, TURN)).holdsSlot).toBe(false);
    expect(granted(pool.take(child, TURN)).holdsSlot).toBe(false);
    granted(pool.take(child, task('a')));
    const { pool: full, root: parent, nodes: [other] } = tree(1);
    granted(full.take(parent, task('a')));
    expect(full.take(other, TURN)).not.toHaveProperty('refused');
  });

  it('gives a delegated task no slot, so a parent at its limit cannot deadlock on its children', () => {
    const { pool, root, nodes: [child] } = tree(1);
    const delegated = granted(pool.take(root, { role: 'child-plan', taskId: 'd' }));
    expect(delegated.holdsSlot).toBe(false);
    granted(pool.take(child, task('a')));
    // The limit is full, and a second node is still let in.
    expect(pool.take(root, { role: 'child-plan', taskId: 'e' })).not.toHaveProperty('refused');
    delegated.free();
  });

  it('takes no slot for a merge', () => {
    const { pool, root } = tree(1);
    granted(pool.take(root, task('a')));
    expect(granted(pool.take(root, { role: 'merge' })).holdsSlot).toBe(false);
  });

  it('takes no slot for a script that only waits outside the checkout, while a plain script still takes one', () => {
    const { pool, root } = tree(2);
    granted(pool.take(root, task('a')));
    expect(granted(pool.take(root, { role: 'wait', taskId: 'ci' })).holdsSlot).toBe(false);
    expect(granted(pool.take(root, { role: 'script', taskId: 'build' })).holdsSlot).toBe(true);
    // Full now, and a wait is still let in.
    expect(pool.refusal(root, task('b'))).toContain('2 tasks are already running');
    expect(pool.refusal(root, { role: 'wait', taskId: 'release' })).toBeNull();
  });

  it('bounds the scripts that only wait at 16 across the tree, and lets another in once one ends', () => {
    expect(MAX_WAITS_AT_ONCE).toBe(16);
    const { pool, root } = tree(1);
    const waits = Array.from({ length: 16 }, (_, i) => granted(pool.take(root, { role: 'wait', taskId: `w${i}` })));
    const refused = '16 scripts that only wait outside the checkout are already running, the most at once. Wait for one to finish, or stop one first.';
    expect(pool.refusal(root, { role: 'wait', taskId: 'late' })).toBe(refused);
    expect(pool.take(root, { role: 'wait', taskId: 'late' })).toEqual({ refused });
    expect(pool.refusal(root, task('a'))).toBeNull();

    waits[0].free();
    waits[0].free();
    granted(pool.take(root, { role: 'wait', taskId: 'late' }));
    expect(pool.refusal(root, { role: 'wait', taskId: 'later' })).toBe(refused);
  });

  it('ticks a Session refused a wait as one ends in another, though every slot is taken, and forgets one that has left', async () => {
    const { pool, root, nodes: [child, gone] } = tree(1, 2);
    const leave = pool.join(gone);
    granted(pool.take(root, task('a')));
    const waits = Array.from({ length: 16 }, (_, i) => granted(pool.take(child, { role: 'wait', taskId: `w${i}` })));
    expect(pool.take(root, { role: 'wait', taskId: 'late' })).toHaveProperty('refused');
    expect(pool.take(gone, { role: 'wait', taskId: 'gone' })).toHaveProperty('refused');
    leave();
    await flushed();
    root.tick.mockClear();

    waits[0].free();
    await flushed();

    expect(root.tick).toHaveBeenCalledTimes(1);
    expect(gone.tick).not.toHaveBeenCalled();
    waits[1].free();
    await flushed();
    expect(root.tick).toHaveBeenCalledTimes(1);
  });

  it('frees a slot once however often it is released', () => {
    const { pool, root, nodes: [child] } = tree(2);
    const a = granted(pool.take(root, task('a')));
    granted(pool.take(root, task('b')));
    a.free();
    a.free();
    granted(pool.take(child, task('c')));
    expect(pool.refusal(child, task('d'))).not.toBeNull();
  });

  describe('a Session the pool refused', () => {
    it('is ticked when a slot frees in another Session, oldest first, until no slot is free', async () => {
      const { pool, root, nodes: [a, b] } = tree(1, 2);
      const held = granted(pool.take(root, task('x')));
      expect(pool.take(a, task('a1'))).toHaveProperty('refused');
      expect(pool.take(b, task('b1'))).toHaveProperty('refused');
      a.tick.mockImplementation(async () => { granted(pool.take(a, task('a1'))); });

      held.free();
      await flushed();

      expect(a.tick).toHaveBeenCalledTimes(1);
      // The first took the slot: the next is not ticked for it.
      expect(b.tick).not.toHaveBeenCalled();
      expect(pool.refusal(b, task('b1'))).not.toBeNull();
    });

    it('goes on to the next when the oldest takes nothing, so one that no longer wants the slot strands nobody', async () => {
      const { pool, root, nodes: [a, b] } = tree(1, 2);
      const held = granted(pool.take(root, task('x')));
      pool.take(a, task('a1'));
      pool.take(b, task('b1'));
      held.free();
      await flushed();
      expect(a.tick).toHaveBeenCalledTimes(1);
      expect(b.tick).toHaveBeenCalledTimes(1);
    });

    it('keeps a Session once, however many of its tasks were refused', async () => {
      const { pool, root, nodes: [child] } = tree(1);
      const held = granted(pool.take(root, task('x')));
      pool.take(child, task('a'));
      pool.take(child, task('b'));
      held.free();
      await flushed();
      expect(child.tick).toHaveBeenCalledTimes(1);
    });

    it('offers the next as soon as a tick has taken its slot, not when its spawn has settled', async () => {
      const { pool, root, nodes: [a, b] } = tree(2, 2);
      const held = [granted(pool.take(root, task('x'))), granted(pool.take(root, task('y')))];
      pool.take(a, task('a1'));
      pool.take(b, task('b1'));
      // A runner that takes its time to attach holds its tick open past the claim.
      a.tick.mockImplementation(() => {
        granted(pool.take(a, task('a1')));
        return new Promise<void>(() => undefined);
      });

      held.forEach((h) => h.free());
      await flushed();

      expect(b.tick).toHaveBeenCalledTimes(1);
    });

    it('stops offering to a node that has left', async () => {
      const pool = new SlotPool(() => 1);
      const root = node();
      const child = node();
      const other = node();
      pool.join(root);
      const leave = pool.join(child);
      pool.join(other);
      const held = granted(pool.take(root, task('x')));
      pool.take(child, task('a'));
      leave();
      held.free();
      await flushed();
      expect(child.tick).not.toHaveBeenCalled();
    });
  });

  describe('the turns of subplanners at once: a bound on a runaway tree, apart from the slots', () => {
    afterEach(() => { vi.useRealTimers(); });

    /** A tree with every place for a turn taken, and `waiting` more nodes refused one, in order. */
    function crowded(waiting: number) {
      const { pool, root, nodes } = tree(1, MAX_TURNS_AT_ONCE + waiting);
      const running = nodes.slice(0, MAX_TURNS_AT_ONCE).map((one) => granted(pool.take(one, TURN)));
      const kept = nodes.slice(MAX_TURNS_AT_ONCE);
      const opened: FakeNode[] = [];
      const turns = new Map<FakeNode, ReturnType<typeof granted>>();
      for (const one of kept) {
        expect(pool.take(one, TURN)).toHaveProperty('refused');
        one.openTurn.mockImplementation(() => { turns.set(one, granted(pool.take(one, TURN))); opened.push(one); });
      }
      return { pool, root, running, kept, opened, turns };
    }

    it('is 8, and opens the oldest that waits as one ends', () => {
      expect(MAX_TURNS_AT_ONCE).toBe(8);
      const { running, kept: [a, b], opened } = crowded(2);
      running[0].free();
      running[0].free();
      expect(opened).toEqual([a]);
      running[1].free();
      expect(opened).toEqual([a, b]);
    });

    it('never holds the root\'s turn, nor counts it', () => {
      const { pool, root, running, kept: [a], opened } = crowded(1);
      const turn = granted(pool.take(root, TURN));
      turn.free();
      expect(opened).toEqual([]);
      granted(pool.take(root, TURN));
      running[0].free();
      expect(opened).toEqual([a]);
    });

    it('leaves every slot to the tasks, and a slot that frees opens no turn', async () => {
      const { pool, root, opened } = crowded(1);
      const held = granted(pool.take(root, task('a')));
      held.free();
      await flushed();
      expect(opened).toEqual([]);
    });

    it('offers the slots again as a turn ends, so a limit raised meanwhile reaches who was refused', async () => {
      let limit = 1;
      const pool = new SlotPool(() => limit);
      const [root, a, b] = [node(), node(), node()];
      for (const one of [root, a, b]) pool.join(one);
      const turn = granted(pool.take(a, TURN));
      granted(pool.take(root, task('long')));
      expect(pool.take(b, task('b1'))).toHaveProperty('refused');
      limit = 2;
      turn.free();
      await flushed();
      expect(b.tick).toHaveBeenCalledTimes(1);
    });

    it('opens a planner something below it asked ahead of those that waited longer', () => {
      const { running, kept: [a, b, c], opened } = crowded(3);
      c.asks = true;
      running[0].free();
      running[1].free();
      expect(opened).toEqual([c, a]);
      running[2].free();
      expect(opened).toEqual([c, a, b]);
    });

    it('goes on to the next when the one offered takes nothing, and forgets one that has left', () => {
      const { pool, running, kept: [a, b], opened } = crowded(2);
      const leave = pool.join(a);
      leave();
      running[0].free();
      expect(a.openTurn).not.toHaveBeenCalled();
      expect(opened).toEqual([b]);

      const second = crowded(2);
      second.kept[0].openTurn.mockImplementation(() => undefined);
      second.running[0].free();
      expect(second.opened).toEqual([second.kept[1]]);
    });

    it('lets one more in each time none has got in that way for the wait\'s length, so turns that never end hold nobody for ever', () => {
      vi.useFakeTimers({ now: 1_000_000 });
      const { kept: [a, b], opened } = crowded(2);
      vi.advanceTimersByTime(TURN_WAIT_MS - 1);
      expect(opened).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(opened).toEqual([a]);
      vi.advanceTimersByTime(TURN_WAIT_MS - 1);
      expect(opened).toEqual([a]);
      vi.advanceTimersByTime(1);
      expect(opened).toEqual([a, b]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('lets the oldest in then, so questions that keep coming do not hold an opening for ever', () => {
      vi.useFakeTimers({ now: 1_000_000 });
      const { kept: [a, b], opened } = crowded(2);
      b.asks = true;
      vi.advanceTimersByTime(TURN_WAIT_MS);
      expect(opened).toEqual([a]);
    });

    it('takes back what it let past the ceiling before it opens another', () => {
      vi.useFakeTimers({ now: 1_000_000 });
      const { running, kept: [a, b], opened, turns } = crowded(2);
      vi.advanceTimersByTime(TURN_WAIT_MS);
      expect(opened).toEqual([a]);
      running[0].free();
      expect(opened).toEqual([a]);
      turns.get(a)!.free();
      expect(opened).toEqual([a, b]);
    });
  });

  describe('the commands subplanners run themselves', () => {
    it('run 4 at once across the tree, the next as one ends, and one stopped while it waits never runs', async () => {
      expect(MAX_COMMANDS_AT_ONCE).toBe(4);
      const { pool } = tree(1);
      const ends: (() => void)[] = [];
      const started: number[] = [];
      const stop = new AbortController();
      const runs = Array.from({ length: 6 }, (_, i) => pool.command(i === 4 ? stop.signal : undefined, () => {
        started.push(i);
        return new Promise<string>((resolve) => { ends.push(() => resolve(`ran ${i}`)); });
      }, () => 'stopped'));
      await flushed();
      expect(started).toEqual([0, 1, 2, 3]);
      stop.abort();
      expect(await runs[4]).toBe('stopped');
      ends[0]();
      expect(await runs[0]).toBe('ran 0');
      await flushed();
      expect(started).toEqual([0, 1, 2, 3, 5]);
    });
  });

  describe('the time a tree is held (ADR-0056 M3)', () => {
  it('counts a limit from when it was found up to its reset, and only once where limits overlap', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const pool = new SlotPool(() => 3);
    const root = node();
    const child = node();
    pool.join(root);
    pool.join(child);
    expect(pool.heldSince(1_000_000)).toBe(0);

    pool.limitFound(child, 'codex', new Date(1_060_000));
    expect(pool.heldSince(1_000_000)).toBe(60_000);
    vi.setSystemTime(1_030_000);
    pool.limitFound(root, 'claude-code', new Date(1_090_000));
    expect(pool.heldSince(1_000_000)).toBe(90_000);

    vi.setSystemTime(2_000_000);
    pool.limitFound(child, 'codex', new Date(2_010_000));
    expect(pool.heldSince(1_000_000)).toBe(100_000);
    expect(pool.heldSince(2_005_000)).toBe(5_000);
    vi.useRealTimers();
  });

  it('holds nothing while no child shares the pool: a flat run has no clock', () => {
    const pool = new SlotPool(() => 3);
    const root = node();
    pool.join(root);
    pool.limitFound(root, 'codex', new Date(Date.now() + 60_000));
    expect(pool.heldSince(0)).toBe(0);
  });
});

describe('a usage limit found by one node', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('holds for the whole tree until it resets, then ticks every node', async () => {
      vi.useFakeTimers({ now: 1_000_000 });
      const { pool, root, nodes: [child] } = tree(3);
      const at = new Date(1_060_000);

      expect(pool.limitFound(child, 'codex', at)).toEqual(at);

      expect([...pool.limited()]).toEqual(['codex']);
      expect(root.limitFound).toHaveBeenCalledWith('codex', at);
      expect(child.limitFound).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);

      expect([...pool.limited()]).toEqual([]);
      expect(root.tick).toHaveBeenCalledTimes(1);
      expect(child.tick).toHaveBeenCalledTimes(1);
    });

    it('resets only once every limit a runner hit has reset', () => {
      vi.useFakeTimers({ now: 1_000_000 });
      const { pool, root, nodes: [child] } = tree(3);
      pool.limitFound(child, 'codex', new Date(1_120_000));
      expect(pool.limitFound(root, 'codex', new Date(1_060_000))).toEqual(new Date(1_120_000));
    });

    it('keys its waits by runner', () => {
      vi.useFakeTimers({ now: 1_000_000 });
      const { pool, root, nodes: [child] } = tree(3);
      pool.limitFound(child, 'codex', new Date(1_060_000));
      pool.limitFound(root, 'claude-code', new Date(1_060_000));
      expect([...pool.limited()].sort()).toEqual(['claude-code', 'codex']);
    });

    it('in a flat run stays the Session\'s own: no wait of the tree\'s is armed', () => {
      const pool = new SlotPool(() => 1);
      const root = node();
      pool.join(root);
      const at = new Date(Date.now() + 60_000);
      expect(pool.limitFound(root, 'codex', at)).toEqual(at);
      expect([...pool.limited()]).toEqual([]);
    });
  });
});
