import { describe, expect, it } from 'vitest';
import type { RunTask, SurfaceTask } from '@ordewell/core';
import { planList } from '@ordewell/core/plan-utils';
import { routeEdges } from '../edgeRoutes';
import { arrange, CALM_MS, CARD_HEIGHT, isCalm, layoutGraph, MOST_NEW, MOST_WAITING_ROWS, navigate, nextLayout, pieceLabel, pieceNow, type Arrangement, type GraphLayout } from '../graphLayout';
import { runTask, shapeOf } from './fixtures';
import { largePlan, middlePlan, smallPlan, type MadeUpPlan } from './plans';

/** 160 tasks to go, each of which waits for up to three of the thirty before it, wherever they stand: what no plan looks like, for the lines. */
function tangledPlan(): Pick<MadeUpPlan, 'tasks' | 'escalations'> {
  let seed = 7;
  const next = (below: number): number => { seed = (seed * 48271) % 2147483647; return seed % below; };
  return { escalations: [], tasks: Array.from({ length: 160 }, (_, i) => runTask({ id: `t${i}`, order: i + 1, dependencies: [...new Set(Array.from({ length: i ? next(4) : 0 }, () => `t${Math.max(0, i - 1 - next(30))}`))] })) };
}

const listOf = ({ tasks, escalations }: Pick<MadeUpPlan, 'tasks' | 'escalations'>) => planList({ tasks: tasks as unknown as SurfaceTask[], run: { tasks, escalations, handoff: null, runMerge: null }, plans: [] });
const drawn = (plan: Pick<MadeUpPlan, 'tasks' | 'escalations'>, whole = false): GraphLayout => layoutGraph(shapeOf(plan.tasks), arrange(listOf(plan)), { whole });
const plain = (tasks: RunTask[]): Pick<MadeUpPlan, 'tasks' | 'escalations'> => ({ tasks, escalations: [] });
const refs = (layout: GraphLayout): string[][] => layout.rows.map(({ items }) => [...items].sort((a, b) => a.x - b.x || a.y - b.y).map((item) => (item.kind === 'card' ? item.id : pieceLabel(item))));
const places = (layout: GraphLayout): Record<string, string> => Object.fromEntries(layout.rows.flatMap((row) => row.items.map((item) => [item.id, `${item.x},${item.y}`])));
const open = (id: string, order: number, after: string[] = [], over: Partial<RunTask> = {}): RunTask => runTask({ id, order, dependencies: after, ...over });

describe('what the graph shows of a plan of 750 tasks', () => {
  const plan = largePlan();
  const layout = drawn(plan);

  it('draws only what is not over, a chain to a row, what needs the person first, then what runs, then what waits', () => {
    expect(plan.tasks).toHaveLength(750);
    expect(refs(layout)).toEqual([
      ['3 done', 't734', 't739', 't740'],
      ['1 done', 't733', 't745'],
      ['2 done', 't730', 't746', 't747'],
      ['3 done', 't731', 't729'],
      ['4 done', 't732', 't741', 't742', 't743', 't744'],
      ['1 done', 't735', 't736', 't738'],
      ['1 done', 't748', 't749'],
      ['after 20', 't750'],
    ]);
    expect(layout.cards).toHaveLength(21);
  });

  it('puts what happens now in the first column of cards, so that is what it opens at', () => {
    const live = arrange(listOf(plan)).live;
    const cards = layout.rows.flatMap(({ items }) => items.filter(({ kind }) => kind === 'card'));
    expect(cards.filter(({ id }) => live.has(id)).every(({ column }) => column === 0)).toBe(true);
    expect(cards[0]!.id).toBe('t734');
  });

  it('counts for each chain what it went on from, at any distance', () => {
    const piece = layout.rows[4]!.items.find(({ kind }) => kind === 'done')!;
    expect([...piece.ids].sort()).toEqual(['t690', 't701', 't702', 't706']);
  });

  it('gives the task that waits for all the others a row of its own, with a count in place of twenty lines', () => {
    const last = layout.rows.at(-1)!;
    expect(last.items.find(({ kind }) => kind === 'after')!.ids).toHaveLength(20);
    expect(last.links).toHaveLength(1);
  });

  it('keeps a loop in its chain without a line back', () => {
    const row = layout.rows.find(({ items }) => items.some(({ id }) => id === 't736'))!;
    expect(row.links.map(({ id }) => id)).toEqual(['t735->t736', 't736->t738', 'done:t738->t735']);
    expect(row.items.find(({ kind }) => kind === 'done')!.ids).toEqual(['t737']);
  });
});

describe('the whole plan', () => {
  it.each([['20', smallPlan], ['150', middlePlan], ['750', largePlan]] as const)('has every one of %s tasks once, as a card or in its stage\'s count', (_, make) => {
    const plan = make();
    const layout = drawn(plan, true);
    const shape = shapeOf(plan.tasks);
    const all = [...layout.cards, ...layout.stages.flatMap(({ done }) => done)];
    expect(all).toHaveLength(plan.tasks.length);
    expect(new Set(all).size).toBe(plan.tasks.length);
    for (const { stage, done } of layout.stages) expect(done.every((id) => shape.stage.get(id) === stage)).toBe(true);
    for (const { items } of layout.rows) for (const item of items) if (item.kind === 'card') expect(item.column + 1).toBe(shape.stage.get(item.id));
  });
});

describe('the whole plan leaves no tall gaps', () => {
  /** The most empty room between two cards of each column, in cards. */
  const gaps = (layout: GraphLayout): number[] => layout.columns.slice(1).map((_, i) => {
    const column = layout.rows.flatMap(({ items }) => items).filter((item) => item.column === i).sort((a, b) => a.y - b.y);
    return Math.max(0, ...column.slice(1).map((item, at) => (item.y - column[at]!.y - column[at]!.height) / CARD_HEIGHT));
  });

  it('where the work branches late, the next row lies close under the one before', () => {
    const layout = drawn(middlePlan(), true);
    // The rows branch at the sixth stage and at the ninth; before, two cards' room and more stood empty from the second on.
    expect(gaps(layout).slice(0, 5).filter((gap) => gap > 0.3)).toEqual([]);
    // Further on a row may stay straight past the end of another, for its last card.
    expect(gaps(layout).filter((gap) => gap > 2.5).length).toBeLessThanOrEqual(1);
  });

  it('a line stays straight where nothing is in its way', () => {
    const layout = drawn(plain([open('a', 1), open('b', 2, ['a']), open('c', 3, ['b']), open('x', 4), open('y', 5, ['x']), open('z', 6, ['y'])]), true);
    for (const { items } of layout.rows) expect(new Set(items.map(({ y }) => y)).size).toBe(1);
  });
});

describe('a picture as large as the work and not as the plan', () => {
  it('draws the nearest tasks of a long chain and counts the rest', () => {
    const layout = drawn(plain(Array.from({ length: 30 }, (_, i) => open(`t${i}`, i + 1, i ? [`t${i - 1}`] : []))));
    expect(refs(layout)).toEqual([['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', '22 later']]);
  });

  it('draws the first rows that only wait and counts the rest, never one that runs', () => {
    const tasks = Array.from({ length: 40 }, (_, i) => open(`t${i}`, i + 1, [], i % 4 === 0 ? { status: 'in_progress', attempted: true } : {}));
    const layout = drawn(plain(tasks));
    expect(layout.rows).toHaveLength(10 + MOST_WAITING_ROWS + 1);
    expect(pieceLabel(layout.rows.at(-1)!.items[0]!)).toBe('24 later');
  });

  it('gives a branch the lane that is free under it', () => {
    const layout = drawn(plain([open('a', 1), open('b', 2, ['a']), open('c', 3, ['b']), open('x', 4, ['a']), open('d', 5, ['c']), open('y', 6, ['c'])]));
    const lane = Object.fromEntries(layout.rows[0]!.items.map((item) => [item.id, item.lane]));
    expect(lane).toEqual({ a: 0, b: 0, c: 0, d: 0, x: 1, y: 1 });
  });

  it('leaves out a line that others already lead along', () => {
    const layout = drawn(plain([open('a', 1), open('b', 2, ['a']), open('c', 3, ['a', 'b'])]));
    expect(layout.rows[0]!.links.map(({ id }) => id)).toEqual(['a->b', 'b->c']);
  });
});

describe('while somebody looks', () => {
  const plan = largePlan();
  const shape = shapeOf(plan.tasks);
  const held = arrange(listOf(plan));
  const before = layoutGraph(shape, held, { whole: false });
  const later = plan.tasks.map((t) => (t.id === 't732' ? { ...t, status: 'completed' as const } : t.id === 't741' ? { ...t, status: 'in_progress' as const, attempted: true as const } : t));

  it('moves no card when one finishes and the next starts', () => {
    expect(shapeOf(later).key).toBe(shape.key);
    expect(layoutGraph(shapeOf(later), held, { whole: false })).toEqual(before);
  });

  it('folds the finished one and moves its chain up once it puts itself in order', () => {
    const settled = layoutGraph(shape, arrange(listOf({ tasks: later, escalations: plan.escalations })), { whole: false });
    expect(refs(settled).find((row) => row.includes('t741'))).toEqual(['5 done', 't741', 't742', 't743', 't744']);
    expect(settled.cards).not.toContain('t732');
  });

  it('adds a task that runs again at the end, where it moves nothing', () => {
    const again = nextLayout(before, shape, held, { whole: false, news: new Set(['t727']) });
    expect(places(again)).toMatchObject(places(before));
    expect(again.rows.at(-1)!.items.map(({ id }) => id)).toEqual(['done:t727', 't727']);
    expect(again.rows[0]!.items.find(({ kind }) => kind === 'done')!.ids).not.toContain('t727');
  });

  it('adds a new task after all the rows there are', () => {
    const grown = [...plan.tasks, open('new', 751)];
    const layout = nextLayout(before, shapeOf(grown), held, { whole: false, news: new Set() });
    expect(places(layout)).toMatchObject(places(before));
    expect(layout.rows.at(-1)!.items.map(({ id }) => id)).toEqual(['new']);
  });

  it('goes on in the row of the task a new one waits for, and moves nothing where its branch would have come first', () => {
    const next = { whole: false, news: new Set<string>() };
    const small = plain([open('a', 1), open('b', 2, ['a']), open('c', 3, ['a']), open('x', 4)]);
    const list = arrange(listOf(small));
    const drew = layoutGraph(shapeOf(small.tasks), list, { whole: false });
    // Longest first, c's branch would now take the first lane: it did so before, and b jumped.
    const layout = nextLayout(drew, shapeOf([...small.tasks, open('d', 5, ['c']), open('e', 6, ['d'])]), list, next);
    expect(places(layout)).toMatchObject(places(drew));
    const y = Object.fromEntries(layout.rows.flatMap(({ items }) => items.map((item) => [item.id, item.y])));
    expect([y.d, y.e]).toEqual([y.c, y.c]);
    expect(layout.rows[0]!.links.map(({ id }) => id)).toEqual(expect.arrayContaining(['c->d', 'd->e']));
  });

  it('counts what many new tasks are past the first, and draws a plan that has none of its cards left from the start', () => {
    const many = Array.from({ length: 40 }, (_, i) => open(`n${i}`, 800 + i));
    const layout = nextLayout(before, shapeOf([...plan.tasks, ...many]), held, { whole: false, news: new Set() });
    expect(places(layout)).toMatchObject(places(before));
    expect(pieceLabel(layout.rows.at(-1)!.items[0]!)).toBe(`${40 - MOST_NEW} later`);
    expect(refs(nextLayout(before, shapeOf(many.slice(0, 2)), held, { whole: false, news: new Set() }))).toEqual([['n0'], ['n1']]);
  });

  it('counts of what one waits for only what is not over yet', () => {
    const after = before.rows.at(-1)!.items.find(({ kind }) => kind === 'after')!;
    expect(pieceLabel(pieceNow(after, new Set([after.ids[0]!, 't1'])))).toBe('after 19');
    expect(pieceLabel(pieceNow(after, new Set(after.ids)))).toBe('20 done');
  });

  it('is calm at once when hidden, else a minute after the last touch and the last change', () => {
    const at = { now: 10 * CALM_MS, touched: 0, changed: 0, behind: 0, hidden: false };
    expect(isCalm(at)).toBe(true);
    expect(isCalm({ ...at, touched: at.now - CALM_MS + 1 })).toBe(false);
    expect(isCalm({ ...at, changed: at.now - CALM_MS + 1, behind: at.now - CALM_MS + 1 })).toBe(false);
    expect(isCalm({ ...at, touched: at.now, changed: at.now, hidden: true })).toBe(true);
  });
});

describe('the lines and the keys', () => {
  /** The straight pieces of a path, its rounded corners taken as the points they join. */
  const segments = (d: string): [number, number, number, number][] => {
    const points = [...d.matchAll(/([MLQ])([^MLQ]+)/g)].flatMap(([, , numbers]) => {
      const n = numbers!.trim().split(/\s+/).map(Number);
      return Array.from({ length: n.length / 2 }, (_, i) => [n[2 * i]!, n[2 * i + 1]!] as const);
    });
    return points.slice(1).map((p, i) => [points[i]![0], points[i]![1], p[0], p[1]]);
  };

  it.each([smallPlan, middlePlan, largePlan, tangledPlan].flatMap((make) => [false, true].map((whole) => [make.name, whole, make] as const)))('%s, whole %s: no line crosses a card and no two cards overlap', (_, whole, make) => {
    const layout = drawn(make(), whole);
    const boxes = layout.rows.flatMap(({ items }) => items);
    boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => expect(a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height, `${a.id} ${b.id}`).toBe(false)));
    const links = layout.rows.flatMap((row) => row.links);
    const paths = routeEdges(new Map(boxes.map((item) => [item.id, item])), layout.columns, links);
    expect([...paths.keys()].sort()).toEqual(links.map(({ id }) => id).sort());
    for (const [id, d] of paths) {
      for (const [x1, y1, x2, y2] of segments(d)) {
        for (const box of boxes) {
          const crosses = Math.min(x1, x2) < box.x + box.width - 1 && Math.max(x1, x2) > box.x + 1
            && Math.min(y1, y2) < box.y + box.height - 1 && Math.max(y1, y2) > box.y + 1;
          expect(crosses, `${id} over ${box.id}`).toBe(false);
        }
      }
    }
    for (const row of layout.rows) expect(row.links.every(({ source, target }) => row.items.some(({ id }) => id === source) && row.items.some(({ id }) => id === target))).toBe(true);
  });

  it('leads along the lines, up and down its column, and to a lane\'s two ends', () => {
    const layout = drawn(largePlan());
    const go = (from: string, key: Parameters<typeof navigate>[2]): unknown => navigate(layout, from, key);
    expect(go('t739', 'ArrowDown')).toEqual({ kind: 'go', id: 't745' });
    // Past a column's end the next one follows, so no card is out of reach.
    expect(go('t734', 'ArrowUp')).toEqual({ kind: 'go', id: 'after:t750' });
    expect(go('t750', 'ArrowDown')).toEqual({ kind: 'go', id: 't739' });
    expect(go('done:t740', 'ArrowUp')).toBeNull();
    expect(go('t749', 'ArrowRight')).toBeNull();
    expect(go('t734', 'ArrowRight')).toEqual({ kind: 'go', id: 't739' });
    expect(go('t734', 'ArrowLeft')).toEqual({ kind: 'go', id: 'done:t740' });
    expect(go('t742', 'End')).toEqual({ kind: 'go', id: 't744' });
    expect(go('t742', 'Home')).toEqual({ kind: 'go', id: 'done:t744' });
  });

  it('asks which line to follow where several go on', () => {
    const layout = drawn(plain([open('a', 1), open('b', 2, ['a']), open('c', 3, ['a'])]));
    expect(navigate(layout, 'a', 'ArrowRight')).toEqual({ kind: 'choose', ids: ['b', 'c'] });
  });

  it('reaches the count of each stage from the cards under it, and goes from count to count', () => {
    const layout = drawn(middlePlan(), true);
    const under = navigate(layout, 'stage:2', 'ArrowDown');
    expect(navigate(layout, under?.kind === 'go' ? under.id : '', 'ArrowUp')).toEqual({ kind: 'go', id: 'stage:2' });
    expect(navigate(layout, 'stage:2', 'ArrowLeft')).toEqual({ kind: 'go', id: 'stage:1' });
    expect(navigate(layout, 'stage:2', 'ArrowDown')).toMatchObject({ kind: 'go' });
  });

  it('has nothing to draw where everything is over', () => {
    const all: Arrangement = { over: new Set(['a']), live: new Set(), rank: new Map([['a', 0]]) };
    expect(layoutGraph(shapeOf([open('a', 1)]), all, { whole: false }).rows).toEqual([]);
  });
});
