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
/** So many tasks that come to the plan while somebody looks get a card; the rest is one counted piece. */
export const MOST_NEW = 12;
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

export function layoutGraph(shape: PlanShape, arrangement: Arrangement, { whole }: LayoutOptions): GraphLayout {
  const folded = arrangement.over;
  const open = shape.order.filter((id) => !folded.has(id));
  const rankOf = rankIn(shape, arrangement);
  const byRank = (ids: Iterable<string>): string[] => [...ids].sort((a, b) => rankOf(a) - rankOf(b));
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
  if (hidden.size > 0) drafts.push({ key: 'later', items: [{ id: 'later:', kind: 'later', ids: byRank([...hidden].flatMap(({ ids }) => ids)), column: 0, lane: 0 }], links: [], stretches: [] });

  // The columns: each at one place for every row, so what is now stands under what is now.
  const stages = whole ? Math.max(0, ...shape.stage.values()) : 0;
  const used = new Set(drafts.flatMap(({ items }) => items.filter(({ kind }) => kind === 'card').map(({ column }) => column)));
  const count = Math.max(stages, 1, ...drafts.flatMap(({ items }) => items.map(({ column }) => column + 1)));
  const lead = !whole && drafts.some(({ items }) => items.some(({ column }) => column < 0));
  const columns = columnsOf(count, lead, whole, used);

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
        x: xIn(column, item.kind),
        y: topOf(item.column) + lane * STEP + (only ? 0 : (CARD_HEIGHT - height) / 2),
      };
    }).sort((a, b) => a.column - b.column || a.lane - b.lane);
    if (!whole) top += (only ? PIECE_HEIGHT : lanes.length * STEP - LANE_GAP) + ROW_GAP;
    return { key, items: boxed, links: drawn };
  });
  const bottom = Math.max(...rows.flatMap(({ items }) => items.map(({ y, height }) => y + height)), whole ? HEAD_HEIGHT : PAD);
  return finish(rows, columns, whole ? byRank(folded) : null, shape, bottom);
}

function columnsOf(count: number, lead: boolean, whole: boolean, used: ReadonlySet<number>): RouteColumn[] {
  const columns: RouteColumn[] = [{ left: PAD, right: lead ? PAD + PIECE_WIDTH : PAD, ids: [] }];
  for (let i = 0; i < count; i += 1) {
    const left = columns[i]!.right + (i > 0 || lead ? GAP : 0);
    columns.push({ left, right: left + (whole ? (used.has(i) ? LATER_WIDTH : EMPTY_STAGE_WIDTH) : i === 0 ? NOW_WIDTH : LATER_WIDTH), ids: [] });
  }
  return columns;
}

/** A piece before a card stands against the gap to it; one after stands at its column's start, as a card does. */
const xIn = (column: RouteColumn, kind: LayoutItem['kind']): number => (kind === 'done' || kind === 'after' ? column.right - PIECE_WIDTH : column.left);

/** The picture from its rows: what stands in each column, and for the whole plan what is `over` in each stage. */
function finish(rows: LayoutRow[], columns: RouteColumn[], over: readonly string[] | null, shape: PlanShape, bottom: number): GraphLayout {
  const inColumn = columns.map((): string[] => []);
  for (const { items } of rows) for (const { id, column } of items) inColumn[column + 1]!.push(id);
  const done = columns.slice(1).map((): string[] => []);
  for (const id of over ?? []) if (shape.stage.has(id)) done[shape.stage.get(id)! - 1]!.push(id);
  return {
    rows,
    stages: over ? columns.slice(1).map(({ left, right }, i) => ({ stage: i + 1, left, width: right - left, done: done[i]! })) : [],
    columns: columns.map((column, i) => ({ ...column, ids: inColumn[i]! })),
    width: columns.at(-1)!.right + PAD,
    height: bottom + PAD,
    cards: rows.flatMap(({ items }) => items.filter(({ kind }) => kind === 'card').map(({ id }) => id)),
  };
}

/**
 * The picture after the plan or its run went on, while somebody may be
 * looking: what `before` drew stays where it is, and only what it has no place
 * for is added. That is each task the plan is new to, and each of `news`:
 * what a count holds and a person must see all the same, a task that was over
 * and runs again or one from further on that began. A new card goes on in the
 * line of a task it waits for where that is free, and under everything else
 * where it is not. A line follows its task's dependencies as they are now.
 */
export function growLayout(before: GraphLayout, shape: PlanShape, arrangement: Arrangement, { whole, news }: LayoutOptions & { news: ReadonlySet<string> }): GraphLayout {
  const inPlan = (id: string): boolean => shape.stage.has(id);
  const known = new Set([...before.rows.flatMap(({ items }) => items.flatMap(({ ids }) => ids)), ...before.stages.flatMap(({ done }) => done)]);
  const standing = new Set(before.cards.filter(inPlan));
  const isOver = (id: string): boolean => arrangement.over.has(id) && !news.has(id) && !standing.has(id);
  const open = shape.order.filter((id) => !isOver(id));
  const { links } = chainsOf(shape, arrangement, open);

  // What stands, without what left the plan or its count.
  const rows = before.rows.map((row): LayoutRow => ({
    ...row, links: [...row.links],
    items: row.items.flatMap((item): LayoutItem[] => {
      if (item.kind === 'card') return standing.has(item.id) ? [item] : [];
      const targets = row.links.filter(({ source }) => source === item.id).map(({ target }) => target).filter(inPlan);
      const added = item.kind === 'later' ? [] : [...new Set(targets.flatMap((id) => [...reach(id, shape.dependsOn)]))].filter((id) => !known.has(id) && (item.kind === 'done') === isOver(id));
      const ids = [...item.ids.filter((id) => inPlan(id) && (item.kind === 'after' || (item.kind === 'done' ? isOver(id) : !isOver(id) && !news.has(id)))), ...added];
      return ids.length > 0 && (item.kind === 'later' || targets.length > 0) ? [{ ...item, ids }] : [];
    }),
  }));
  /** Each task's item: its card, or the count further on that holds it. */
  const holder = new Map(rows.flatMap(({ items }) => items.filter(({ kind }) => kind === 'card' || kind === 'later').flatMap((item) => item.ids.map((id) => [id, item] as const))));

  let bottom = Math.max(before.height - PAD, ...rows.flatMap(({ items }) => items.map(({ y, height }) => y + height)));
  const lead = before.columns[0]!.right > before.columns[0]!.left;
  const all = rows.flatMap(({ items }) => items);
  const below = (): number => (all.length > 0 ? bottom + ROW_GAP : whole ? HEAD_HEIGHT : PAD);
  /** Whether a card can stand there and read as the next one of `from`'s line. */
  const isFree = (column: number, y: number, from: LayoutItem): boolean => !all.some((item) => item !== from
    && item.column >= from.column && item.column <= column + 1
    && y < item.y + item.height + LANE_GAP && item.y < y + CARD_HEIGHT + LANE_GAP);
  const put = (row: LayoutRow, item: Omit<LayoutItem, 'x' | 'width' | 'height'>): LayoutItem => {
    const card = item.kind === 'card';
    const placed = { ...item, x: 0, width: card ? LATER_WIDTH : PIECE_WIDTH, height: card ? CARD_HEIGHT : PIECE_HEIGHT };
    row.items.push(placed);
    all.push(placed);
    bottom = Math.max(bottom, placed.y + placed.height);
    return placed;
  };

  let room = MOST_NEW - before.cards.filter((id) => !arrangement.rank.has(id)).length;
  const more: string[] = [];
  for (const id of open) {
    if (holder.has(id)) continue;
    if (!whole && !news.has(id) && (room -= 1) < 0) { more.push(id); continue; }
    const from = links.get(id)!.flatMap((dep) => holder.get(dep) ?? []).sort((a, b) => b.column - a.column);
    const column = whole ? shape.stage.get(id)! - 1 : from.length > 0 ? from[0]!.column + 1 : 0;
    const beside = from.find((item) => item.kind === 'card' && item.column < column && isFree(column, item.y, item));
    const row = beside ? rows.find(({ items }) => items.includes(beside))! : { key: `new:${id}`, items: [], links: [] };
    if (!beside) rows.push(row);
    const card = put(row, { id, kind: 'card', ids: [id], column, lane: beside?.lane ?? 0, y: beside?.y ?? below() });
    holder.set(id, card);
    // What it goes on from that no line shows, where the picture has a column for that.
    const waits = shape.dependsOn.get(id)!.filter((dep) => !isOver(dep));
    if (from.length > 0 || (whole ? waits.length === 0 : !lead)) continue;
    const ids = [...reach(id, shape.dependsOn)].filter((dep) => isOver(dep) === (waits.length === 0));
    if (ids.length === 0) continue;
    const kind = waits.length > 0 ? 'after' : 'done';
    const piece = put(row, { id: `${kind}:${id}`, kind, ids, column: column - 1, lane: 0, y: card.y + (CARD_HEIGHT - PIECE_HEIGHT) / 2 });
    row.links.push({ id: `${piece.id}->${id}`, source: piece.id, target: id });
  }
  if (more.length > 0) {
    const at = all.find(({ id }) => id === 'later:new');
    if (at) at.ids = [...at.ids, ...more];
    else {
      const row: LayoutRow = { key: 'later:new', items: [], links: [] };
      rows.push(row);
      put(row, { id: 'later:new', kind: 'later', ids: more, column: 0, lane: 0, y: below() });
    }
  }

  // The columns there were keep their widths, but for a stage that had no card and has one now.
  const used = new Set(all.filter(({ kind }) => kind === 'card').map(({ column }) => column));
  before.columns.slice(1).forEach(({ left, right }, i) => { if (right - left > EMPTY_STAGE_WIDTH) used.add(i); });
  const columns = columnsOf(Math.max(before.columns.length - 1, whole ? Math.max(0, ...shape.stage.values()) : 0, ...all.map(({ column }) => column + 1)), lead, whole, used);
  const isDrawn = new Map(all.map((item) => [item.id, item]));
  const grown = rows.filter(({ items }) => items.length > 0).map((row): LayoutRow => {
    const items = row.items.map((item): LayoutItem => {
      const column = columns[item.column + 1]!;
      return { ...item, x: xIn(column, item.kind), width: item.kind === 'card' ? column.right - column.left : PIECE_WIDTH };
    }).sort((a, b) => a.column - b.column || a.y - b.y);
    const counted = row.links.filter(({ source, target }) => isDrawn.has(source) && isDrawn.has(target) && (isDrawn.get(source)!.kind !== 'card' || isDrawn.get(target)!.kind !== 'card'));
    const lines = new Map(counted.map((link) => [link.id, link]));
    for (const { id, kind, column } of items) {
      if (kind !== 'card') continue;
      for (const dep of links.get(id) ?? []) {
        const source = holder.get(dep);
        if (source && source.column < column) lines.set(`${source.id}->${id}`, { id: `${source.id}->${id}`, source: source.id, target: id });
      }
    }
    return { ...row, items, links: [...lines.values()] };
  });
  const rankOf = rankIn(shape, arrangement);
  const over = whole ? shape.order.filter(isOver).sort((a, b) => rankOf(a) - rankOf(b)) : null;
  return finish(grown, columns, over, shape, bottom);
}

/** The picture to draw: `before` gone on with where any of its cards still stands, else one drawn from the start. */
export function nextLayout(before: GraphLayout | null, shape: PlanShape, arrangement: Arrangement, options: LayoutOptions & { news: ReadonlySet<string> }): GraphLayout {
  if (before?.cards.some((id) => shape.stage.has(id))) return growLayout(before, shape, arrangement, options);
  const fresh = layoutGraph(shape, arrangement, options);
  const drawn = new Set(fresh.cards);
  return [...options.news].some((id) => shape.stage.has(id) && !drawn.has(id)) ? growLayout(fresh, shape, arrangement, options) : fresh;
}

/** A piece as the run stands now: tasks one waits for that are over since are not counted, and once all are it is what the row went on from. */
export function pieceNow<T extends Pick<LayoutItem, 'kind' | 'ids'>>(item: T, over: ReadonlySet<string>): T {
  if (item.kind !== 'after') return item;
  const left = item.ids.filter((id) => !over.has(id));
  return left.length > 0 ? { ...item, ids: left } : { ...item, kind: 'done' };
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
 * person's to say; ↑ and ↓ through its column, the stages' counts included, and
 * on into the next one, which reaches every item; Home and End to the two ends
 * of its lane.
 */
export function navigate(layout: GraphLayout, from: string, key: NavKey): Move {
  const all = [
    ...layout.rows.flatMap(({ items }) => items.map(({ id, x, y, height, column }) => ({ id, x, y: y + height / 2, column }))),
    ...layout.stages.filter(({ done }) => done.length > 0).map(({ stage, left }) => ({ id: stageId(stage), x: left, y: HEAD_HEIGHT / 2, column: stage - 1 })),
  ];
  const at = all.find(({ id }) => id === from);
  if (!at) return null;
  const go = (id: string | undefined): Move => (id === undefined || id === from ? null : { kind: 'go', id });
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    // Down a column and on at the top of the next, so nothing is out of reach, whatever lines there are.
    const column = [...all].sort((a, b) => a.column - b.column || a.y - b.y);
    return go(column[column.indexOf(at) + (key === 'ArrowDown' ? 1 : -1)]?.id);
  }
  const links = layout.rows.flatMap((row) => row.links);
  const lane = all.filter(({ y }) => Math.abs(y - at.y) < 1).sort((a, b) => a.x - b.x);
  if (key === 'Home' || key === 'End') return go(lane.at(key === 'Home' ? 0 : -1)?.id);
  const back = key === 'ArrowLeft';
  if (layout.stages.some(({ stage }) => stageId(stage) === from)) return go(lane[lane.indexOf(at) + (back ? -1 : 1)]?.id);
  const ids = back ? links.filter(({ target }) => target === from).map(({ source }) => source) : links.filter(({ source }) => source === from).map(({ target }) => target);
  if (ids.length > 1) return { kind: 'choose', ids };
  return go(ids[0]);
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
