import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PlanGroupId, PlanList, PlanListRow } from '@ordewell/core';
import { filterPlanList, PLAN_FILTER_EMPTY, PLAN_FILTER_LABELS } from '@ordewell/core/plan-utils';
import { usePlanFilter } from '../planFilter';
import { SteadyList, useHeldGroups } from '../steadyList';

/** What is next or over can run to hundreds: this many are drawn, and as many more each time they are asked for. */
const PAGE = 50;

interface GroupedRowsProps<T extends { id: string }> {
  list: PlanList<T>;
  as?: 'div' | 'ul';
  /** Drawn as the panel's rows, not as cards. */
  rows?: boolean;
  /** The row whose card is open: drawn whatever its group or the filter, since it is being read. */
  open: string | null;
  /** The filter was changed and leaves the open card out. */
  onLeaveOpen?: () => void;
  /** How many of a group to draw at first. */
  limits?: Partial<Record<PlanGroupId, number>>;
  /** Draw what is over too: a long plan shown whole on request. */
  whole?: boolean;
  onKeyDown?: React.KeyboardEventHandler<HTMLElement>;
  draw: (row: PlanListRow<T>) => React.ReactNode;
}

/**
 * The rows of a started plan under their four headings, narrowed to the
 * filter. One flat list, so a row that changes group is moved and never drawn
 * anew. What is over is folded to its count and mounts nothing until opened.
 */
export default function GroupedRows<T extends { id: string }>({ list, as = 'div', rows: asRows = true, open, onLeaveOpen, limits = {}, whole = false, onKeyDown, draw }: GroupedRowsProps<T>) {
  const filter = usePlanFilter();
  const root = useRef<HTMLElement>(null);
  const [unfolded, setUnfolded] = useState<boolean | null>(null);
  const [more, setMore] = useState<Partial<Record<PlanGroupId, number>>>({});
  const narrowed = filter !== undefined && filter !== 'subplanners';

  const leave = useRef(onLeaveOpen);
  leave.current = onLeaveOpen;
  const was = useRef(filter);
  useEffect(() => {
    if (was.current === filter) return;
    was.current = filter;
    setMore({});
    if (open !== null && !filterPlanList(list, filter).some(({ rows }) => rows.some(({ task }) => task.id === open))) leave.current?.();
  }, [filter, list, open]);

  const now = JSON.stringify([filter ?? null, unfolded, more, whole]);
  const groups = useHeldGroups(root, list.groups, now);
  const shown = useMemo(() => filterPlanList({ ...list, groups }, filter), [list, groups, filter]);
  // A plan that is all over has nothing but that to show, unless it is cut short to leave room for what follows it.
  const overOpen = narrowed || filter === 'subplanners' || whole || (unfolded ?? !(limits.next !== undefined || list.counts['needs-you'] || list.counts.running || list.counts.next));

  const Item = as === 'ul' ? 'li' : 'div';
  const order: string[] = [];
  const drawn: React.ReactNode[] = [];
  const put = (rows: readonly PlanListRow<T>[]): void => rows.forEach((row) => { order.push(row.task.id); drawn.push(draw(row)); });
  for (const { id, rows } of shown) {
    const folds = id === 'done' && !narrowed && filter === undefined && !whole;
    if (!narrowed) {
      order.push(`:${id}`);
      const label = <>{PLAN_FILTER_LABELS[id]} <span className="plan-group-count">{rows.length}</span></>;
      drawn.push(<Item key={`:${id}`} className="plan-group-head" data-group={id}>
        <h3>{folds
          ? <button type="button" className="plan-group-fold" aria-expanded={overOpen} onClick={() => setUnfolded(!overOpen)}><span className="task-fold-chevron" aria-hidden="true">{overOpen ? '▾' : '▸'}</span> {label}</button>
          : label}</h3>
      </Item>);
    }
    const limit = id === 'done' && !overOpen ? 0 : whole ? Infinity : id === 'done' || id === 'next' ? more[id] ?? limits[id] ?? PAGE : Infinity;
    put(rows.filter(({ task }, i) => i < limit || task.id === open));
    const left = limit === 0 ? 0 : rows.length - limit;
    if (left > 0 && limits[id] === undefined) {
      drawn.push(<Item key={`:more-${id}`} className="plan-group-more"><button type="button" className="task-row-action" onClick={() => {
        // The button goes on under what it brought: the focus goes to the first of that.
        const last = order.filter((one) => rows.some(({ task }) => task.id === one)).at(-1);
        setMore({ ...more, [id]: limit + PAGE });
        requestAnimationFrame(() => [...root.current?.querySelectorAll<HTMLElement>('[data-task-id], [data-child-task]') ?? []].find((row, i, all) => (all[i - 1]?.dataset.taskId ?? all[i - 1]?.dataset.childTask) === last)?.querySelector<HTMLElement>('.task-heading')?.focus({ preventScroll: true }));
      }}>Show more: {left} left</button></Item>);
    }
  }
  // Being read as it left the filter: it stays until it is closed.
  if (open !== null && !order.includes(open)) put(groups.flatMap(({ rows }) => rows.filter(({ task }) => task.id === open)));

  return <>
    <SteadyList as={as} root={root} order={order.join('\n')} now={now} open={open} className={`task-list${asRows ? ' task-list-rows' : ''} task-list-grouped`} onKeyDown={onKeyDown}>{drawn}</SteadyList>
    {drawn.length === 0 && filter !== undefined && <p className="plan-list-empty" role="status">{PLAN_FILTER_EMPTY[filter]}</p>}
  </>;
}
