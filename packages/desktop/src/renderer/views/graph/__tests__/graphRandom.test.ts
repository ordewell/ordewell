import { describe, expect, it } from 'vitest';
import type { RunTask, SurfaceTask } from '@ordewell/core';
import { planList } from '@ordewell/core/plan-utils';
import { routeEdges } from '../edgeRoutes';
import { arrange, navigate, nextLayout, stageId, type Arrangement, type GraphLayout, type LayoutItem, type NavKey } from '../graphLayout';
import { planShape, type PlanShape } from '../graphModel';
import { runTask } from './fixtures';

/** Plans nobody thought of, and what may happen to them while somebody looks at their graph. */
type Random = (below: number) => number;
const randomOf = (seed: number): Random => (below) => { seed = (seed * 48271) % 2147483647; return seed % below; };

const STATUSES = ['pending', 'pending', 'completed', 'in_progress', 'failed', 'skipped'] as const;
const someDeps = (next: Random, before: readonly RunTask[]): string[] => (next(14) === 0 ? ['*'] : before.length === 0 ? [] : [...new Set(Array.from({ length: next(4) }, () => before[next(before.length)]!.id))]);

function randomPlan(next: Random): RunTask[] {
  const tasks: RunTask[] = [];
  for (let i = 0, size = 1 + next(45); i < size; i += 1) tasks.push(runTask({ id: `t${i}`, order: i + 1, status: STATUSES[next(STATUSES.length)]!, dependencies: someDeps(next, tasks) }));
  return tasks;
}

/** One change: a few tasks move on, one is added, taken out, or waits for something else. */
function change(next: Random, tasks: readonly RunTask[], at: number): RunTask[] {
  const one = next(Math.max(1, tasks.length));
  switch (next(5)) {
    case 0: return [...tasks, ...Array.from({ length: 1 + next(next(6) === 0 ? 30 : 3) }, (_, i) => runTask({ id: `n${at}-${i}`, order: 1000 + at * 40 + i, status: next(5) === 0 ? 'completed' : 'pending', dependencies: someDeps(next, tasks) }))];
    case 1: return tasks.filter((_, i) => i !== one).map((task) => ({ ...task, dependencies: task.dependencies.filter((dep) => dep !== tasks[one]?.id) }));
    case 2: return tasks.map((task, i) => (i === one ? { ...task, dependencies: someDeps(next, tasks.slice(0, i)) } : task));
    default: return tasks.map((task) => (next(4) === 0 ? { ...task, status: STATUSES[next(STATUSES.length)]! } : task));
  }
}

const standingOf = (tasks: readonly RunTask[]): Arrangement => arrange(planList({ tasks: tasks as unknown as SurfaceTask[], run: { tasks: [...tasks], escalations: [], handoff: null, runMerge: null }, plans: [] }));
const itemsOf = (layout: GraphLayout): LayoutItem[] => layout.rows.flatMap(({ items }) => items);

function checkPicture(layout: GraphLayout, shape: PlanShape, now: Arrangement, whole: boolean, where: string): void {
  const items = itemsOf(layout);
  const held = items.flatMap(({ kind, ids }) => (kind === 'card' || kind === 'later' ? ids : []));
  expect(new Set(held).size, `${where}: a task twice`).toBe(held.length);
  for (const id of shape.order) {
    if (!now.over.has(id)) expect(held, `${where}: ${id} is not over and nowhere`).toContain(id);
    if (now.live.has(id)) expect(layout.cards, `${where}: ${id} is live and has no card`).toContain(id);
  }
  for (const { kind, ids } of items) {
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(shape.stage.has(id), `${where}: ${id} left the plan`).toBe(true);
    if (kind === 'done') expect(ids.filter((id) => !now.over.has(id)), `${where}: counted as done`).toEqual([]);
    if (kind === 'later') expect(ids.filter((id) => now.over.has(id) || now.live.has(id)), `${where}: counted as later`).toEqual([]);
  }
  if (whole) expect([...layout.cards, ...layout.stages.flatMap(({ done }) => done)].sort(), where).toEqual([...shape.order].sort());

  items.forEach((a, i) => { for (const b of items.slice(i + 1)) if (a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height) throw new Error(`${where}: ${a.id} lies on ${b.id}`); });
  for (const { x, y, width, height } of items) expect(x + width <= layout.width && y + height <= layout.height, where).toBe(true);
  const links = layout.rows.flatMap((row) => row.links);
  const paths = routeEdges(new Map(items.map((item) => [item.id, item])), layout.columns, links);
  expect(paths.size, `${where}: a line is missing or there twice`).toBe(links.length);
  for (const [id, d] of paths) {
    const points = [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map(([, x, y]) => [Number(x), Number(y)] as const);
    points.slice(1).forEach(([x2, y2], i) => {
      const [x1, y1] = points[i]!;
      for (const box of items) if (Math.min(x1, x2) < box.x + box.width - 1 && Math.max(x1, x2) > box.x + 1 && Math.min(y1, y2) < box.y + box.height - 1 && Math.max(y1, y2) > box.y + 1) throw new Error(`${where}: ${id} crosses ${box.id}`);
    });
  }
}

const KEYS: readonly NavKey[] = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
function reached(layout: GraphLayout): Set<string> {
  const found = new Set(layout.cards.slice(0, 1));
  for (const id of found) for (const key of KEYS) { const to = navigate(layout, id, key); for (const next of to?.kind === 'go' ? [to.id] : to?.ids ?? []) found.add(next); }
  return found;
}

describe.each([['now', false], ['the whole plan', true]] as const)('random plans, %s', (_, whole) => {
  it.each([1, 2, 3, 4])('part %i: shows every task and tells each as it is, crosses no card, moves none for any change, and keeps all in the arrows\' reach', (part) => {
    for (let run = 0; run < 12; run += 1) {
      const next = randomOf(part * 100_003 + run * 7919 + 1);
      let tasks = randomPlan(next);
      const held = standingOf(tasks);
      let layout: GraphLayout | null = null;
      for (let step = 0; step < 12; step += 1) {
        const where = `part ${part}, plan ${run}, change ${step}`;
        const read = planShape(tasks);
        // A change may close a loop, which the graph says it cannot draw: the plan goes on without it.
        if (!read.ok) break;
        const now = standingOf(tasks);
        const before: GraphLayout | null = layout;
        const cards = new Set(before?.cards);
        const arrangement = { ...held, over: new Set([...held.over, ...[...now.over].filter((id) => !cards.has(id))]) };
        const news = new Set(read.shape.order.filter((id) => !cards.has(id) && (now.live.has(id) || (arrangement.over.has(id) && !now.over.has(id)))));
        layout = nextLayout(before, read.shape, arrangement, { whole, news });
        checkPicture(layout, read.shape, now, whole, where);
        const at = new Map(itemsOf(layout).map((item) => [item.id, item]));
        for (const item of before ? itemsOf(before) : []) {
          const stays = at.get(item.id);
          if (item.kind === 'card' && read.shape.stage.has(item.id) && [...cards].some((id) => read.shape.stage.has(id))) expect(stays, `${where}: ${item.id} is gone`).toBeDefined();
          if (stays) expect([stays.column, stays.y, whole || stays.x], `${where}: ${item.id} moved`).toEqual([item.column, item.y, whole || item.x]);
        }
        const all = [...at.keys(), ...layout.stages.filter(({ done }) => done.length > 0).map(({ stage }) => stageId(stage))];
        const found = reached(layout);
        if (layout.cards.length > 0) expect(all.filter((id) => !found.has(id)), `${where}: out of the arrows' reach`).toEqual([]);
        tasks = change(next, tasks, step);
      }
    }
  });
});
