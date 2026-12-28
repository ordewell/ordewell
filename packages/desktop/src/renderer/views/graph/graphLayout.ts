import type { PlanList } from '@ordewell/core';
import type { PlanShape } from './graphModel';
import type { Box, RouteColumn } from './edgeRoutes';

/**
 * Where the graph puts each task (design W5). Every chain of tasks that wait
 * for each other is a row of its own, what is over is a counted piece and not
 * a card, and what comes long after is one too, so the picture is as large as
 * the work at hand and never as the plan.
 *
 * Pure, and a function of the plan's shape and an {@link Arrangement} alone. A
 * status change is in neither, so it never moves a card.
 */

/** How the plan stood when the graph last put itself in order: kept while somebody may be looking. */
export interface Arrangement {
  /** What was over then, and is folded. */
  over: ReadonlySet<string>;
  /** What needed the person or ran. */
  live: ReadonlySet<string>;
  /** Each task's place in the List, which is also the order of the rows (`planList`; no ranking of the graph's own). */
  rank: ReadonlyMap<string, number>;
}

export function arrange(list: Pick<PlanList<{ id: string }>, 'groups'>): Arrangement {
  const over = new Set<string>();
  const live = new Set<string>();
  const rank = new Map<string, number>();
  for (const { id: group, rows } of list.groups) {
    for (const { task } of rows) {
      rank.set(task.id, rank.size);
      if (group === 'done') over.add(task.id);
      else if (group !== 'next') live.add(task.id);
    }
  }
  return { over, live, rank };
}

export type PieceKind = 'done' | 'later' | 'after';

/** A card, or a counted piece that stands for several tasks. Its box is in the canvas's own pixels. */
export interface LayoutItem extends Box {
  id: string;
  kind: 'card' | PieceKind;
  /** The tasks a piece stands for; a card's own. */
  ids: readonly string[];
  column: number;
  lane: number;
}

export interface LayoutLink { id: string; source: string; target: string }

export interface LayoutRow {
  key: string;
  /** In the order a person reads them: from left to right, then down. */
  items: LayoutItem[];
  links: LayoutLink[];
}

/** A column of the whole plan, and what is over in it. */
export interface StageHead { stage: number; left: number; width: number; done: readonly string[] }

export interface GraphLayout {
  rows: LayoutRow[];
  /** The whole plan's columns; none in the picture of what matters now, whose first column is simply now. */
  stages: StageHead[];
  /** Every column's sides and what stands in it, for the lines. The first is the counted pieces'. */
  columns: RouteColumn[];
  width: number;
  height: number;
  /** The tasks drawn as cards, in the order a person reads them. */
  cards: string[];
}

export interface LayoutOptions {
  /** The whole plan by stage, instead of what matters now. */
  whole: boolean;
  /** Tasks inside a piece that a person must see all the same: one that was over and runs again. Each gets a row at the end, where it moves nothing. */
  surfaced?: readonly string[];
}

export const CARD_HEIGHT = 72;
const NOW_WIDTH = 232;
const LATER_WIDTH = 176;
const PIECE_WIDTH = 64;
const PIECE_HEIGHT = 28;
const EMPTY_STAGE_WIDTH = 84;
const GAP = 28;
const LANE_GAP = 12;
const ROW_GAP = 20;
const PAD = 16;
const STEP = CARD_HEIGHT + LANE_GAP;
/** What the stages' heads take of the top. */
export const HEAD_HEIGHT = 60;

/** A chain draws about this many cards: its nearest ones, and the rest as one counted piece. */
export const MOST_IN_CHAIN = 8;
/** So many rows that only wait are drawn; the rest is one counted piece. */
export const MOST_WAITING_ROWS = 6;
/** A task that waits for more separate chains than this belongs to none of them, and has a row of its own. */
const MOST_JOINED = 3;

/** Every task before (or after) one, at any distance. */
export function reach(from: string, edges: ReadonlyMap<string, readonly string[]>): Set<string> {
  const found = new Set<string>();
  for (const queue = [...edges.get(from) ?? []]; queue.length > 0;) {
    const id = queue.pop()!;
    if (found.has(id)) continue;
    found.add(id);
    queue.push(...edges.get(id) ?? []);
  }
  return found;
}

interface Chain { ids: string[]; rank: number; live: boolean; gate: boolean }

/** The open tasks as chains, and for each task the ones it waits for that no other one already leads through. */
function chainsOf(shape: PlanShape, arrangement: Arrangement, open: readonly string[]): { chains: Chain[]; links: Map<string, string[]> } {
  const isOpen = new Set(open);
  const before = new Map<string, Set<string>>();
  const links = new Map<string, string[]>();
  const root = new Map(open.map((id) => [id, id]));
  const find = (id: string): string => {
    let at = id;
    while (root.get(at) !== at) at = root.get(at)!;
    root.set(id, at);
    return at;
  };
  const gates = new Set<string>();
  for (const id of open) {
    const deps = shape.dependsOn.get(id)!.filter((dep) => isOpen.has(dep));
    const all = new Set(deps);
    for (const dep of deps) for (const far of before.get(dep)!) all.add(far);
    before.set(id, all);
    const nearest = deps.length < 2 ? deps : deps.filter((dep) => !deps.some((other) => other !== dep && before.get(other)!.has(dep)));
    const joined = new Set(nearest.map(find));
    if (joined.size > (shape.afterAll.has(id) ? 1 : MOST_JOINED)) { gates.add(id); links.set(id, []); continue; }
    links.set(id, nearest);
    for (const other of joined) root.set(other, find(id));
  }
  for (const [body, check] of shape.loopOf) if (isOpen.has(body) && isOpen.has(check)) root.set(find(body), find(check));

  const rankOf = rankIn(shape, arrangement);
  const chains = new Map<string, Chain>();
  for (const id of open) {
    const key = find(id);
    const chain = chains.get(key) ?? { ids: [], rank: Infinity, live: false, gate: false };
    chain.ids.push(id);
    chain.rank = Math.min(chain.rank, rankOf(id));
    chain.live ||= arrangement.live.has(id);
    chain.gate ||= gates.has(id);
    chains.set(key, chain);
  }
  return { chains: [...chains.values()].sort((a, b) => a.rank - b.rank), links };
}

/** A task the arrangement has not seen comes after all it has, so a plan that grows moves nothing. */
function rankIn(shape: PlanShape, { rank }: Arrangement): (id: string) => number {
  const late = new Map(shape.order.map((id, i) => [id, rank.size + i]));
  return (id) => rank.get(id) ?? late.get(id)!;
}

/** A stretch of a lane that a way takes, the columns it only passes included. */
interface Stretch { lane: number; from: number; to: number }

/**
 * Each task's lane in its chain. A task goes on in the lane of one it waits
 * for where that is free, the longest way first, so the main line is straight.
 * The ways that start the chain come first, in the List's order; a branch
 * takes the first lane under its start that is free where it runs.
 */
function lanesOf(ids: readonly string[], columnOf: ReadonlyMap<string, number>, links: ReadonlyMap<string, readonly string[]>, rankOf: (id: string) => number): { laneOf: Map<string, number>; stretches: Stretch[] } {
  const mine = new Set(ids);
  const inside = new Map(ids.map((id) => [id, links.get(id)!.filter((dep) => mine.has(dep))]));
  const ahead = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const id of [...ids].reverse()) for (const dep of inside.get(id)!) ahead.set(dep, Math.max(ahead.get(dep)!, ahead.get(id)! + 1));
  const column = (id: string): number => columnOf.get(id)!;
  const ways: string[][] = [];
  for (const id of [...ids].sort((a, b) => column(a) - column(b) || ahead.get(b)! - ahead.get(a)! || rankOf(a) - rankOf(b))) {
    const free = ways.find((way) => inside.get(id)!.includes(way.at(-1)!));
    if (free) free.push(id); else ways.push([id]);
  }
  const starts = (way: readonly string[]): boolean => inside.get(way[0]!)!.length === 0;
  ways.sort((a, b) => Number(starts(b)) - Number(starts(a)) || (starts(a) ? rankOf(a[0]!) - rankOf(b[0]!) : column(a[0]!) - column(b[0]!)));
  const laneOf = new Map<string, number>();
  const taken: Stretch[][] = [];
  for (const way of ways) {
    const [from, to] = [column(way[0]!), column(way.at(-1)!)];
    let lane = starts(way) ? taken.length : Math.min(...inside.get(way[0]!)!.map((dep) => laneOf.get(dep)!));
    // A free column on each side, so two ways in one lane never read as one.
    while (taken[lane]?.some((other) => from <= other.to + 1 && other.from <= to + 1)) lane += 1;
    (taken[lane] ??= []).push({ lane, from, to });
    for (const id of way) laneOf.set(id, lane);
  }
  return { laneOf, stretches: taken.flat() };
}

/**
 * What a step of a whole chain up or down weighs, against one lane left empty
 * for one column. A step of a lane or two is followed at a glance and pays for
 * itself soon; a chain that leaps over others is lost, so it has to save much.
 */
const stepCost = (lanes: number): number => 2.5 + 0.75 * lanes ** 2;

/**
 * How far down each column of a chain stands in the whole plan. A chain that
 * branches late is tall only there, so the next one lies close under it and
 * goes down where the branches begin: straight lines where they cost nothing,
 * and no room left empty over many columns. `free` is where each column is
 * free from, and is moved on past this chain.
 */
function fit(stretches: readonly Stretch[], free: number[]): (column: number) => number {
  const first = Math.min(...stretches.map(({ from }) => from));
  const last = Math.max(...stretches.map(({ to }) => to));
  const least: number[] = [];
  for (let at = first; at <= last; at += 1) {
    const lanes = stretches.filter(({ from, to }) => from <= at && at <= to).map(({ lane }) => lane);
    least.push(lanes.length > 0 ? free[at]! - Math.min(...lanes) * STEP : -Infinity);
  }
  // The cheapest way through the columns, each at one of the heights some column needs.
  const heights = [...new Set(least.filter(Number.isFinite))].sort((a, b) => a - b);
  let cost = heights.map(() => 0);
  const cameFrom: number[][] = [];
  for (const need of least) {
    const step = heights.map((height, i) => {
      let best = i;
      let price = cost[i]!;
      heights.forEach((other, j) => {
        const by = i === j ? price : cost[j]! + stepCost(Math.abs(height - other) / STEP);
        if (by < price) { best = j; price = by; }
      });
      return { best, price };
    });
    cameFrom.push(step.map(({ best }) => best));
    cost = heights.map((height, i) => (height < need ? Infinity : step[i]!.price + (Number.isFinite(need) ? (height - need) / STEP : 0)));
  }
  let at = cost.indexOf(Math.min(...cost));
  const tops: number[] = [];
  for (let i = least.length - 1; i >= 0; i -= 1) { tops[i] = heights[at]!; at = cameFrom[i]![at]!; }
  const topOf = (column: number): number => tops[column - first]!;
  for (const { lane, from, to } of stretches) for (let c = from; c <= to; c += 1) free[c] = Math.max(free[c]!, topOf(c) + lane * STEP + CARD_HEIGHT + ROW_GAP);
  return topOf;
}

export function layoutGraph(shape: PlanShape, arrangement: Arrangement, { whole, surfaced = [] }: LayoutOptions): GraphLayout {
  const folded = arrangement.over;
  const open = shape.order.filter((id) => !folded.has(id));
  const rankOf = rankIn(shape, arrangement);
  const again = new Set(surfaced);
  const byRank = (ids: Iterable<string>): string[] => [...ids].filter((id) => !again.has(id)).sort((a, b) => rankOf(a) - rankOf(b));
  const { chains, links } = chainsOf(shape, arrangement, open);

  // Rows that only wait, past the first few, are one piece: they are not news.
  const waiting = whole ? [] : chains.filter(({ live }) => !live);
  const hidden = new Set(waiting.length > MOST_WAITING_ROWS + 1 ? waiting.slice(MOST_WAITING_ROWS) : []);
  const shown = chains.filter((chain) => !hidden.has(chain));

  interface Draft { key: string; items: Omit<LayoutItem, keyof Box>[]; links: LayoutLink[]; stretches: Stretch[] }
  const drafts = shown.map(({ ids, gate }): Draft => {
    const mine = new Set(ids);
    const columnOf = new Map<string, number>();
    for (const id of ids) columnOf.set(id, whole ? shape.stage.get(id)! - 1 : Math.max(-1, ...links.get(id)!.filter((dep) => mine.has(dep)).map((dep) => columnOf.get(dep)!)) + 1);
    let last = Infinity;
    if (!whole && ids.length > MOST_IN_CHAIN) {
      const upTo = (column: number): number => ids.filter((id) => columnOf.get(id)! <= column).length;
      last = 0;
      while (upTo(last + 1) <= MOST_IN_CHAIN) last += 1;
    }
    const near = ids.filter((id) => columnOf.get(id)! <= last);
    const far = ids.filter((id) => columnOf.get(id)! > last);
    const { laneOf, stretches } = lanesOf(near, columnOf, links, rankOf);
    const items: Draft['items'] = near.map((id) => ({ id, kind: 'card', ids: [id], column: columnOf.get(id)!, lane: laneOf.get(id)! }));
    const drawn = near.flatMap((id) => links.get(id)!.filter((dep) => laneOf.has(dep)).map((dep) => ({ id: `${dep}->${id}`, source: dep, target: id })));
    const key = ids.at(-1)!;
    if (far.length > 0) {
      const from = [...new Set(far.flatMap((id) => links.get(id)!.filter((dep) => laneOf.has(dep))))];
      const later = `later:${key}`;
      items.push({ id: later, kind: 'later', ids: byRank(far), column: last + 1, lane: Math.min(...from.map((id) => laneOf.get(id)!)) });
      drawn.push(...from.map((id) => ({ id: `${id}->${later}`, source: id, target: later })));
    }
    // What the chain went on from: a gate says how much it still waits for, any other how much of it is over.
    const heads = near.filter((id) => links.get(id)!.length === 0);
    if (gate || !whole) {
      const isOpen = new Set(open);
      const waitsFor = new Set(near.filter((id) => links.get(id)!.length === 0).flatMap((id) => [...reach(id, shape.dependsOn)].filter((dep) => isOpen.has(dep) && !mine.has(dep))));
      const past = new Set(ids.flatMap((id) => shape.dependsOn.get(id)!.filter((dep) => folded.has(dep))));
      for (const [body, check] of shape.loopOf) if (mine.has(check) && folded.has(body)) past.add(body);
      for (const id of [...past]) for (const far of reach(id, shape.dependsOn)) if (folded.has(far)) past.add(far);
      const kind = gate ? 'after' : 'done';
      const of = gate ? waitsFor : past;
      if (of.size > 0) {
        const piece = `${kind}:${key}`;
        const to = heads.filter((id) => (gate ? shape.dependsOn.get(id)!.some((dep) => waitsFor.has(dep)) : shape.dependsOn.get(id)!.some((dep) => folded.has(dep))));
        const at = to.length > 0 ? to : heads;
        items.push({ id: piece, kind, ids: byRank(of), column: Math.min(...at.map((id) => columnOf.get(id)!)) - 1, lane: Math.min(...at.map((id) => laneOf.get(id)!)) });
        drawn.push(...at.map((id) => ({ id: `${piece}->${id}`, source: piece, target: id })));
      }
    }
    for (const { kind, column, lane } of items) if (kind !== 'card') stretches.push({ lane, from: column, to: column });
    return { key, items, links: drawn, stretches };
  });
  for (const id of surfaced) drafts.push({ key: `again:${id}`, items: [{ id, kind: 'card', ids: [id], column: whole ? shape.stage.get(id)! - 1 : 0, lane: 0 }], links: [], stretches: [{ lane: 0, from: whole ? shape.stage.get(id)! - 1 : 0, to: whole ? shape.stage.get(id)! - 1 : 0 }] });
  if (hidden.size > 0) drafts.push({ key: 'later', items: [{ id: 'later:', kind: 'later', ids: byRank([...hidden].flatMap(({ ids }) => ids)), column: 0, lane: 0 }], links: [], stretches: [] });

  // The columns: each at one place for every row, so what is now stands under what is now.
  const stages = whole ? Math.max(0, ...shape.stage.values()) : 0;
  const used = new Set(drafts.flatMap(({ items }) => items.filter(({ kind }) => kind === 'card').map(({ column }) => column)));
  const count = Math.max(stages, 1, ...drafts.flatMap(({ items }) => items.map(({ column }) => column + 1)));
  const lead = !whole && drafts.some(({ items }) => items.some(({ column }) => column < 0));
  const columns: RouteColumn[] = [{ left: PAD, right: lead ? PAD + PIECE_WIDTH : PAD, ids: [] }];
  for (let i = 0; i < count; i += 1) {
    const left = columns[i]!.right + (i > 0 || lead ? GAP : 0);
    columns.push({ left, right: left + (whole ? (used.has(i) ? LATER_WIDTH : EMPTY_STAGE_WIDTH) : i === 0 ? NOW_WIDTH : LATER_WIDTH), ids: [] });
  }

  let top = PAD;
  // A piece may stand left of the first stage, in the column the lines count as the first.
  const free = Array.from({ length: count + 1 }, () => HEAD_HEIGHT);
  const rows = drafts.map(({ key, items, links: drawn, stretches }): LayoutRow => {
    // A lane whose cards all went into a counted piece is closed up.
    const lanes = [...new Set(items.map(({ lane }) => lane))].sort((a, b) => a - b);
    const only = key === 'later';
    const start = top;
    const topOf = whole ? fit(stretches, free) : () => start;
    const boxed = items.map((item): LayoutItem => {
      const lane = lanes.indexOf(item.lane);
      const column = columns[item.column + 1]!;
      const card = item.kind === 'card';
      const width = card ? column.right - column.left : PIECE_WIDTH;
      const height = card ? CARD_HEIGHT : PIECE_HEIGHT;
      return {
        ...item, lane, width, height,
        // A piece before a card stands against the gap to it; one after stands at its column's start.
        x: item.kind === 'done' || item.kind === 'after' ? column.right - width : column.left,
        y: topOf(item.column) + lane * STEP + (only ? 0 : (CARD_HEIGHT - height) / 2),
      };
    }).sort((a, b) => a.column - b.column || a.lane - b.lane);
    if (!whole) top += (only ? PIECE_HEIGHT : lanes.length * STEP - LANE_GAP) + ROW_GAP;
    return { key, items: boxed, links: drawn };
  });
  const bottom = Math.max(...rows.flatMap(({ items }) => items.map(({ y, height }) => y + height)), whole ? HEAD_HEIGHT : PAD);
  const placed = rows.flatMap(({ items }) => items);
  columns.forEach((column, i) => { column.ids = placed.filter((item) => item.column + 1 === i).map(({ id }) => id); });

  const heads: StageHead[] = whole ? columns.slice(1).map(({ left, right }, i) => ({ stage: i + 1, left, width: right - left, done: [] })) : [];
  if (whole) {
    const done = heads.map((): string[] => []);
    for (const id of byRank(folded)) if (shape.stage.has(id)) done[shape.stage.get(id)! - 1]!.push(id);
    heads.forEach((head, i) => { head.done = done[i]!; });
  }
  const cards = rows.flatMap(({ items }) => items.filter(({ kind }) => kind === 'card').map(({ id }) => id));
  return { rows, stages: heads, columns, width: columns.at(-1)!.right + PAD, height: bottom + PAD, cards };
}

/** What a piece says: its count and one word. */
export function pieceLabel({ kind, ids }: Pick<LayoutItem, 'kind' | 'ids'>): string {
  return kind === 'after' ? `after ${ids.length}` : `${ids.length} ${kind}`;
}

/** What a piece stands for, for whom its one word is not enough. */
export function pieceMeaning({ kind }: Pick<LayoutItem, 'kind'>): string {
  return kind === 'done' ? 'Finished tasks this row went on from' : kind === 'after' ? 'Tasks the next one waits for' : 'Tasks that come later';
}

export type NavKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End';

export const NAV_KEYS: ReadonlySet<string> = new Set<NavKey>(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

/** Where a key leads: one item, a choice between several, or nowhere. */
export type Move = { kind: 'go'; id: string } | { kind: 'choose'; ids: string[] } | null;

export const stageId = (stage: number): string => `stage:${stage}`;

/**
 * Where a key moves from an item (design W5, Keys): ← and → along the lines,
 * offering a choice when there are several, since which one to follow is the
 * person's to say; ↑ and ↓ to the nearest item over or under it, the stages'
 * counts included; Home and End to the two ends of its lane.
 */
export function navigate(layout: GraphLayout, from: string, key: NavKey): Move {
  const all = [
    ...layout.rows.flatMap(({ items }) => items.map(({ id, x, y, height }) => ({ id, x, y: y + height / 2 }))),
    ...layout.stages.filter(({ done }) => done.length > 0).map(({ stage, left }) => ({ id: stageId(stage), x: left, y: HEAD_HEIGHT / 2 })),
  ];
  const at = all.find(({ id }) => id === from);
  if (!at) return null;
  const go = (id: string | undefined): Move => (id === undefined || id === from ? null : { kind: 'go', id });
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const down = key === 'ArrowDown' ? 1 : -1;
    // A step down is worth more than one aside: the next lane there is, and the nearest item in it.
    const far = (to: { x: number; y: number }): number => (to.y - at.y) * down + Math.abs(to.x - at.x) / 2;
    return go(all.filter(({ y }) => (y - at.y) * down > 1).sort((a, b) => far(a) - far(b))[0]?.id);
  }
  const links = layout.rows.flatMap((row) => row.links);
  const lane = all.filter(({ y }) => Math.abs(y - at.y) < 1).sort((a, b) => a.x - b.x);
  if (key === 'Home' || key === 'End') return go(lane.at(key === 'Home' ? 0 : -1)?.id);
  const back = key === 'ArrowLeft';
  if (layout.stages.some(({ stage }) => stageId(stage) === from)) return go(lane[lane.indexOf(at) + (back ? -1 : 1)]?.id);
  const ids = back ? links.filter(({ target }) => target === from).map(({ source }) => source) : links.filter(({ source }) => source === from).map(({ target }) => target);
  return ids.length > 1 ? { kind: 'choose', ids } : go(ids[0]);
}

/** How long nobody has touched the window before the graph puts itself in order. */
export const CALM_MS = 60_000;

/** How long a plan that never rests may hold it up from there. */
export const MOST_WAIT_MS = 120_000;

/**
 * Whether the graph may fold what is over and put its rows in order again.
 * At once when nobody can see it; otherwise only after a minute without a
 * move of the pointer, a key or a scroll anywhere in the window, and a minute
 * after the last task moved on. A hand on the mouse is the one sign there is
 * that somebody is about to click a card. In a run where a task moves on every
 * few seconds that second minute never comes, so what the graph is `behind`
 * since waits no more than {@link MOST_WAIT_MS} once the window is left alone.
 */
export function isCalm({ now, touched, changed, behind, hidden }: { now: number; touched: number; changed: number; behind: number; hidden: boolean }): boolean {
  if (hidden) return true;
  const alone = touched + CALM_MS;
  return now >= alone && (now - changed >= CALM_MS || now - Math.max(alone, behind) >= MOST_WAIT_MS);
}
