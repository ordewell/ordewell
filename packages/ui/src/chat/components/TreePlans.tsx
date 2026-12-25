import React, { useEffect, useRef, useState } from 'react';
import type { ChildPlanEntry, TreePlanRow } from '@ordewell/core';
import { spendCount } from '@ordewell/core/plan-utils';
// By path, as the plan list draws it: chat stays free of Lucide.
import { StatusIndicator, type StatusId } from '../../design/status';
import { useChatBridge } from '../../bridge';
import { LoadingState } from '../../design/LoadingState';
import { useTreePages } from '../treePages';

/** A plan's place as a person reads it: the root is where they stand, so it is not said. */
const place = (node: string): string => node.split('/').slice(1).join('/');

const ENDS: Partial<Record<TreePlanRow['status'], StatusId>> = { completed: 'passed', failed: 'failed', skipped: 'skipped' };

/** How a plan's line is marked, and where it stands in its page: what waits, failed or runs before what needs no eye. */
export function lookOf(row: TreePlanRow, asksPerson: boolean): { status: StatusId; label: string; rank: number } {
  if (asksPerson) return { status: 'needs-you', label: 'Needs you', rank: 0 };
  if (row.state === 'ended') {
    const status = ENDS[row.status] ?? 'not-started';
    return { status, label: status === 'passed' ? 'Done' : status === 'failed' ? 'Failed' : status === 'skipped' ? 'Skipped' : 'Ended', rank: status === 'failed' ? 1 : 5 };
  }
  const failed = (row.tasks?.failed ?? 0) > 0;
  if (row.waitsFor) return { status: 'blocked', label: 'Waits', rank: failed ? 1 : 2 };
  const runs = row.state === 'working' || (row.tasks?.running ?? 0) > 0;
  return runs ? { status: 'running', label: 'Running', rank: failed ? 1 : 3 } : { status: 'not-started', label: 'Between turns', rank: failed ? 1 : 4 };
}

function countsOf({ tasks }: TreePlanRow): string {
  if (!tasks) return '';
  const total = Object.values(tasks).reduce((sum: number, n: number) => sum + n, 0);
  if (total === 0) return 'No plan yet';
  return [`${tasks.completed} of ${total} done`, ...(tasks.failed > 0 ? [`${tasks.failed} failed`] : [])].join(', ');
}

/** The words after "Waits for" and the title may be an author's: text, and nothing else. */
function PlanLine({ row, asksPerson, onOpen }: { row: TreePlanRow; asksPerson: boolean; onOpen: () => void }) {
  const look = lookOf(row, asksPerson);
  const counts = countsOf(row);
  const spent = row.tokens && `${spendCount(row.tokens.spent, row.tokens.estimated)} spent, ${spendCount(row.tokens.left, row.tokens.estimated)} left`;
  const waits = row.waitsFor && `Waits for ${row.waitsFor}`;
  const facts = [counts, waits, spent].filter(Boolean).join(' · ');
  const said = [`Open subplanner ${place(row.node)} ${row.title}: ${look.label}`, counts, spent, waits].filter(Boolean).join('. ');
  return <li>
    <button type="button" className="tree-plan" aria-label={said} onClick={onOpen}>
      <span aria-hidden="true" title={look.label}><StatusIndicator status={look.status} size={14} label={look.label} /></span>
      <span className="tree-plan-node">{place(row.node)}</span>
      <span className="tree-plan-title" title={row.title}>{row.title}</span>
      {facts && <span className="tree-plan-facts" title={facts}>{facts}</span>}
    </button>
  </li>;
}

/** How many plans stand below, from the tree's list: a retried task's earlier plans lead nowhere, and count once with the one that stands. */
export function standingPlans(tree: readonly ChildPlanEntry[]): number {
  return new Set(tree.map((entry) => JSON.stringify([entry.parent, entry.taskId ?? entry.sessionId]))).size;
}

/**
 * Every plan below, on a line each: folded to its count until a person asks,
 * and read only while it is open, so a tree of any size costs a glance
 * nothing.
 */
export default function TreePlans({ heading, count, under, tree, onOpen }: { heading: string; count: number; under?: string; tree: readonly ChildPlanEntry[]; onOpen: (childId: string) => void }) {
  const bridge = useChatBridge();
  const [open, setOpen] = useState(false);
  const { pages, error, more } = useTreePages(bridge, { ...(under === undefined ? {} : { under }), shown: open, moved: tree });
  const list = useRef<HTMLUListElement>(null);
  // The button that asked for more goes with the last page, so the focus goes on to the first line it brought.
  const landAt = useRef<number | null>(null);
  const drawn = pages.reduce((n, page) => n + page.plans.length, 0);
  useEffect(() => {
    if (landAt.current === null || drawn <= landAt.current) return;
    list.current?.querySelectorAll<HTMLElement>('.tree-plan')[landAt.current]?.focus();
    landAt.current = null;
  }, [drawn]);
  const asks = new Set(tree.flatMap((entry) => (entry.leftToPerson?.length ? [entry.sessionId] : [])));
  const rows = pages.flatMap((page) => page.plans
    .map((row) => ({ row, asksPerson: asks.has(row.sessionId) }))
    .sort((a, b) => lookOf(a.row, a.asksPerson).rank - lookOf(b.row, b.asksPerson).rank));
  const last = pages.at(-1);
  const left = last?.next === undefined ? 0 : last.total - last.next + 1;
  return <section className="tree-plans" aria-label={heading}>
    <button type="button" className="tree-plans-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="task-fold-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
      <span>{heading}</span> <span className="tree-plans-count">{last?.total ?? count}</span>
    </button>
    {open && error && <p className="tree-plans-note" role="status">{error}</p>}
    {open && !error && !last && <LoadingState inline label="Reading the plans…" />}
    {open && rows.length > 0 && <ul aria-label={heading} ref={list}>
      {rows.map(({ row, asksPerson }) => <PlanLine key={row.sessionId} row={row} asksPerson={asksPerson} onOpen={() => onOpen(row.sessionId)} />)}
    </ul>}
    {open && left > 0 && <button type="button" className="task-row-action" onClick={() => { landAt.current = drawn; more(); }}>Show more: {left} left</button>}
  </section>;
}
