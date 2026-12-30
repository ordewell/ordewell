import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { Escalation, PlanGroupId, PlanList, PlanListRow } from '@ordewell/core';
import { doneNote, filterPlanList, runningNote, PLAN_FILTER_EMPTY, PLAN_FILTER_LABELS } from '@ordewell/core/plan-utils';
import { useChatBridge } from '../../bridge';
import { StatusIndicator } from '../../design/status';
import { OpenNeedsYouContext, usePlanFilter } from '../planFilter';
import { taskLabel } from './escalationAnswers';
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
  /** How many of a group to draw at first, with none left out in silence: the caller offers the whole. A group of 0 is not drawn. */
  limits?: Partial<Record<PlanGroupId, number>>;
  /** Drawn past any limit. */
  keep?: (row: PlanListRow<T>) => boolean;
  /** Before anything has started, the rows by what will happen: a stage under its number, or all of them under no heading. */
  stages?: readonly { stage?: number; rows: readonly PlanListRow<T>[] }[];
  /** Draw what is over too: a long plan shown whole on request. */
  whole?: boolean;
  onKeyDown?: React.KeyboardEventHandler<HTMLElement>;
  draw: (row: PlanListRow<T>) => React.ReactNode;
}

/** A wait that is no task's: the run's merge, asked for here as anywhere, or the planner's own question, answered where everything that needs the person is. */
function RunWait({ wait }: { wait: Escalation }) {
  const open = useContext(OpenNeedsYouContext);
  const bridge = useChatBridge();
  const said = taskLabel(wait);
  const merges = wait.kind === 'merge-all';
  return <div className="plan-run-wait" title={wait.guide?.why ?? wait.reason}>
    <span aria-hidden="true"><StatusIndicator status="needs-you" size={14} /></span>
    <span className="plan-run-wait-text">{said}</span>
    {open && <button type="button" className="task-row-action task-row-answer" aria-label={`${merges ? 'Merge all' : 'Answer'}: ${said}`} onClick={merges ? () => bridge.post({ type: 'isolationAction', action: 'merge' }) : open}>{merges ? 'Merge all' : 'Answer'}</button>}
  </div>;
}

/**
 * The rows of a plan: by stage until something has started, then under their
 * four headings, narrowed to the filter. One flat list, so a row that changes
 * group, or whose plan starts, is moved and never drawn anew. What is over is folded to its count and mounts nothing until opened.
 */
export default function GroupedRows<T extends { id: string }>({ list, as = 'div', rows: asRows = true, open, onLeaveOpen, limits = {}, keep, whole = false, stages, onKeyDown, draw }: GroupedRowsProps<T>) {
  const chosen = usePlanFilter();
  const filter = list.started ? chosen : undefined;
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
  // The numbers are the newest whatever is held: they are the filter's own.
  const counts = useMemo(() => new Map(filterPlanList(list, filter).map(({ id, count }) => [id, count])), [list, filter]);
  // A plan that is all over has nothing but that to show, unless it is cut short to leave room for what follows it.
  const overOpen = narrowed || filter === 'subplanners' || whole || (unfolded ?? !(limits.next !== undefined || list.counts['needs-you'] || list.counts.running || list.counts.next));

  const Item = as === 'ul' ? 'li' : 'div';
  const order: string[] = [];
  const drawn: React.ReactNode[] = [];
  const put = (rows: readonly PlanListRow<T>[]): void => rows.forEach((row) => { order.push(row.task.id); drawn.push(draw(row)); });
  const ahead: NonNullable<typeof stages> = stages ?? list.groups;
  if (!list.started) for (const { stage, rows } of ahead) {
    if (stage !== undefined) { order.push(`:stage-${stage}`); drawn.push(<Item key={`:stage-${stage}`} className="plan-stage-head"><h3>Stage {stage}</h3></Item>); }
    put(rows);
  }
  const lines = (waits: readonly Escalation[]): void => waits.forEach((wait) => { order.push(`:${wait.id}`); drawn.push(<Item key={`:${wait.id}`} className="plan-run-wait-item"><RunWait wait={wait} /></Item>); });
  // A run that cannot start stops more than any one task.
  const first = list.waits.filter(({ kind }) => kind === 'blocked-run');
  if (list.started) for (const { id, rows } of shown) {
    if (limits[id] === 0 && !whole && !narrowed) continue;
    const folds = id === 'done' && !narrowed && filter === undefined && !whole;
    if (!narrowed) {
      order.push(`:${id}`);
      const note = id === 'running' ? runningNote({ groups: shown }) : id === 'done' && filter === undefined ? doneNote(list) : null;
      const label = <>{PLAN_FILTER_LABELS[id]} <span className="plan-group-count">{counts.get(id) ?? 0}{note && ` · ${note}`}</span></>;
      drawn.push(<Item key={`:${id}`} className="plan-group-head" data-group={id}>
        <h3>{folds
          ? <button type="button" className="plan-group-fold" aria-expanded={overOpen} onClick={() => setUnfolded(!overOpen)}><span className="task-fold-chevron" aria-hidden="true">{overOpen ? '▾' : '▸'}</span> {label}</button>
          : label}</h3>
      </Item>);
    }
    if (id === 'needs-you' && filter !== 'subplanners') lines(first);
    const limit = id === 'done' && !overOpen ? 0 : whole ? Infinity : id === 'done' || id === 'next' ? more[id] ?? limits[id] ?? PAGE : limits[id] ?? Infinity;
    put(rows.filter((row, i) => i < limit || row.task.id === open || keep?.(row)));
    if (id === 'needs-you' && filter !== 'subplanners') lines(list.waits.filter((wait) => !first.includes(wait)));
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

  const empty = useRef<HTMLParagraphElement>(null);
  return <>
    {/* Before the list, so it is there to take the focus as the last row goes. */}
    {drawn.length === 0 && filter !== undefined && <p className="plan-list-empty" role="status" tabIndex={-1} ref={empty}>{PLAN_FILTER_EMPTY[filter]}</p>}
    <SteadyList as={as} root={root} order={order.join('\n')} now={now} empty={empty} open={open} className={`task-list${asRows ? ' task-list-rows' : ''}${list.started ? ' task-list-grouped' : ''}`} onKeyDown={onKeyDown}>{drawn}</SteadyList>
  </>;
}
