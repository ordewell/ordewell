import { Component, useEffect, useRef, useState, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import type { PlanGroupId } from '@ordewell/core';

/** How long after the last touch a list keeps its order: what a person is about to press stays where they saw it. */
const HOLD_MS = 1_200;

const EDITS = 'input, textarea, select, [contenteditable="true"]';

interface Group<R> { id: PlanGroupId; rows: readonly R[] }
type Layout = readonly { id: PlanGroupId; ids: readonly string[] }[];

const ROWS = '[data-task-id], [data-child-task]';
const rowId = ({ dataset }: HTMLElement): string | undefined => dataset.taskId ?? dataset.childTask;

/** `next` with one row where it stood in `was`. */
function pinned(next: Layout, was: Layout, row: string | undefined): Layout {
  const home = was.find(({ ids }) => row !== undefined && ids.includes(row));
  // It may have left the plan while it was written in.
  if (row === undefined || !home || !next.some(({ ids }) => ids.includes(row))) return next;
  return next.map(({ id, ids }) => {
    const rest = ids.filter((one) => one !== row);
    const at = home.ids.indexOf(row);
    return { id, ids: id === home.id ? [...rest.slice(0, at), row, ...rest.slice(at)] : rest };
  });
}

/**
 * The groups with each row where it stood while the person's pointer, finger,
 * wheel or keys are on the list. While they write in a row only that row is
 * held, for as long as they do: anything else may have come to need them. The
 * rows themselves are always the newest; only their places wait. `now` is what
 * the person changed themselves, which is never held back.
 */
export function useHeldGroups<R extends { task: { id: string } }>(root: RefObject<HTMLElement>, groups: readonly Group<R>[], now: string): readonly Group<R>[] {
  const next: Layout = groups.map(({ id, rows }) => ({ id, ids: rows.map(({ task }) => task.id) }));
  const key = JSON.stringify(next);
  const held = useRef({ layout: next, now });
  const until = useRef(0);
  const down = useRef(false);
  const [, look] = useState(0);

  useEffect(() => {
    const list = root.current;
    if (!list) return undefined;
    const touch = (): void => { until.current = Date.now() + HOLD_MS; };
    const typed = (event: KeyboardEvent): void => { if (!(event.target instanceof Element && event.target.matches(EDITS))) touch(); };
    const press = (): void => { down.current = true; touch(); };
    const lift = (): void => { if (down.current) { down.current = false; touch(); } };
    const leave = (event: PointerEvent): void => { if (event.pointerType === 'mouse' && !down.current) until.current = 0; };
    const scrolled = (event: Event): void => { if (event.target instanceof Node && event.target.contains(list)) touch(); };
    const on = { passive: true } as const;
    list.addEventListener('pointermove', touch, on);
    list.addEventListener('pointerdown', press, on);
    list.addEventListener('pointerleave', leave, on);
    list.addEventListener('keydown', typed, on);
    window.addEventListener('pointerup', lift, on);
    window.addEventListener('pointercancel', lift, on);
    document.addEventListener('scroll', scrolled, { capture: true, passive: true });
    return () => {
      list.removeEventListener('pointermove', touch);
      list.removeEventListener('pointerdown', press);
      list.removeEventListener('pointerleave', leave);
      list.removeEventListener('keydown', typed);
      window.removeEventListener('pointerup', lift);
      window.removeEventListener('pointercancel', lift);
      document.removeEventListener('scroll', scrolled, { capture: true });
    };
  }, [root]);

  const members = (layout: Layout): string => layout.flatMap(({ ids }) => ids).sort().join('\n');
  let layout = next;
  if (now === held.current.now) {
    const at = document.activeElement;
    const written = at?.matches(EDITS) && root.current?.contains(at) ? at.closest<HTMLElement>(ROWS) : null;
    if ((down.current || Date.now() < until.current) && members(next) === members(held.current.layout)) layout = held.current.layout;
    else if (written) layout = pinned(next, held.current.layout, rowId(written));
  }
  held.current = { layout, now };

  const waiting = JSON.stringify(layout) !== key;
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => look((n) => n + 1), HOLD_MS / 4);
    return () => clearInterval(timer);
  }, [waiting]);

  if (!waiting) return groups;
  const byId = new Map(groups.flatMap(({ rows }) => rows.map((row) => [row.task.id, row] as const)));
  return layout.map(({ id, ids }) => ({ id, rows: ids.flatMap((one) => byId.get(one) ?? []) }));
}

function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let at = element.parentElement; at; at = at.parentElement) {
    if (at.scrollHeight > at.clientHeight && /auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  }
  return null;
}

interface Place { scroller: HTMLElement | null; focused: HTMLElement | null; /** The row the focus was in. */ at: HTMLElement | null; own: [HTMLElement, number][]; seen: [HTMLElement, number][] }

interface SteadyProps extends Pick<HTMLAttributes<HTMLElement>, 'className' | 'onKeyDown'> {
  as: 'div' | 'ul';
  root: RefObject<HTMLElement>;
  /** What is drawn, in order: as it changes, the person's place in it is kept. */
  order: string;
  /** What the person changed themselves: that is meant to move the list. */
  now: string;
  /** The row whose card is open. */
  open: string | null;
  /** The line that stands for the rows once there are none: it takes the focus the last of them had. */
  empty: RefObject<HTMLElement>;
  children: ReactNode;
}

/**
 * A list whose rows change places on their own without the person losing
 * theirs: the row under the pointer, with the focus or open stays at its
 * height on the screen, else what was in view does, and the focus stays on its
 * control. At the very top with none of these, the newest is let in.
 *
 * A class for getSnapshotBeforeUpdate, which no hook stands for: both are read
 * before the rows move.
 */
export class SteadyList extends Component<SteadyProps> {
  private pointed: HTMLElement | null = null;

  override getSnapshotBeforeUpdate(before: SteadyProps): Place | null {
    const list = this.props.root.current;
    if (!list || before.now !== this.props.now) return null;
    const active = document.activeElement;
    const focused = active instanceof HTMLElement && active !== list && list.contains(active) ? active : null;
    const at = focused?.closest<HTMLElement>(ROWS) ?? null;
    if (before.order === this.props.order) return focused && { scroller: null, focused, at, own: [], seen: [] };
    const scroller = scrollerOf(list);
    const rows = [...list.querySelectorAll<HTMLElement>(ROWS)];
    const topOf = (row: HTMLElement): [HTMLElement, number] => [row, row.getBoundingClientRect().top];
    const open = rows.find((row) => rowId(row) === this.props.open);
    const own = [at, this.pointed, open].flatMap((row) => (row?.isConnected ? [topOf(row)] : []));
    if (!scroller) return { scroller, focused, at, own: [], seen: [] };
    const { top, bottom } = scroller.getBoundingClientRect();
    const inView = ([row, y]: [HTMLElement, number]): boolean => y < bottom && y + row.offsetHeight > top;
    return { scroller, focused, at, own: own.filter(inView), seen: scroller.scrollTop > 0 ? rows.map(topOf).filter(inView) : [] };
  }

  override componentDidUpdate(_props: SteadyProps, _state: unknown, place: Place | null): void {
    if (!place) return;
    const { scroller, focused, at, own, seen } = place;
    const moved = ([row, y]: [HTMLElement, number]): number[] => (row.isConnected ? [row.getBoundingClientRect().top - y] : []);
    // Of all that was in view, what most of it did: one row that went far away takes nobody along.
    const drift = seen.flatMap(moved).sort((a, b) => a - b);
    const by = own.flatMap(moved)[0] ?? drift[drift.length >> 1] ?? 0;
    if (scroller && by !== 0) scroller.scrollTop += by;
    if (!focused || document.activeElement === focused) return;
    // A moved node lets go of the focus; a button that has done its work leaves it on its row, and a row folded away on the fold that took it.
    if (focused.isConnected) focused.focus({ preventScroll: true });
    else if (document.activeElement === null || document.activeElement === document.body) (at?.isConnected ? at.querySelector<HTMLElement>('.task-heading') : this.props.root.current?.querySelector<HTMLElement>('.plan-group-fold, .task-heading') ?? this.props.empty.current)?.focus({ preventScroll: true });
  }

  override render(): ReactNode {
    const { as: Tag, root, className, onKeyDown, children } = this.props;
    return (
      <Tag className={className} onKeyDown={onKeyDown} ref={root as RefObject<HTMLDivElement & HTMLUListElement>}
        onPointerOver={(event) => { this.pointed = event.pointerType === 'mouse' && event.target instanceof Element ? event.target.closest<HTMLElement>(ROWS) : null; }}
        onPointerLeave={() => { this.pointed = null; }}>
        {children}
      </Tag>
    );
  }
}
