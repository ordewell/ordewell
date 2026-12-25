import React, { createContext, useContext, useMemo, useState } from 'react';
import type { ChildPlanEntry, TreePlanRow } from '@ordewell/core';
import { asksBelow, byStanding, planStanding, plansUnder, progressText } from '@ordewell/core/plan-utils';
// By path, as the plan list draws it: chat stays free of Lucide.
import { StatusIndicator, statusOf } from '../../design/status';
import { useChatBridge } from '../../bridge';
import { useTreePages } from '../treePages';

interface Branches {
  tree: readonly ChildPlanEntry[];
  /** The plans unfolded to show those below them, kept over a row that is folded away and drawn again. */
  unfolded: ReadonlySet<string>;
  toggle: (planId: string) => void;
  /** `taskId`: the question in it to land on. */
  open: (planId: string, taskId?: string) => void;
}

const BranchContext = createContext<Branches | null>(null);

/** What the rows of one plan share: the tree, which of its plans are unfolded, and how one is opened. */
export function BranchProvider({ tree, onOpen, children }: { tree: readonly ChildPlanEntry[] | undefined; onOpen: (planId: string, taskId?: string) => void; children: React.ReactNode }) {
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const value = useMemo<Branches | null>(() => (tree ? {
    tree, unfolded, open: onOpen,
    toggle: (id) => setUnfolded((was) => { const next = new Set(was); if (!next.delete(id)) next.add(id); return next; }),
  } : null), [tree, unfolded, onOpen]);
  return <BranchContext.Provider value={value}>{children}</BranchContext.Provider>;
}

export function useBranches(): Branches | null {
  return useContext(BranchContext);
}

/** One plan under another: a stroke that parts, and the part with the point of colour. */
export function SubplannerMark({ label }: { label?: string }) {
  return <span className="subplanner-mark" title="Subplanner" {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}>
    <svg viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 4v9a5 5 0 0 0 5 5h5M5 7h10" />
      <circle cx="18" cy="7" r="2.5" /><circle cx="18" cy="18" r="2.5" />
    </svg>
  </span>;
}

/** Unfolds the plans below one, where it has any: nothing of the tree is read before. */
export function BranchToggle({ plan, words = false }: { plan: ChildPlanEntry; words?: boolean }) {
  const branches = useBranches();
  const count = branches ? plansUnder(plan.sessionId, branches.tree).length : 0;
  if (!branches || count === 0) return null;
  const open = branches.unfolded.has(plan.sessionId);
  const said = `${count} subplanner${count === 1 ? '' : 's'}`;
  return <button type="button" className={`plan-branch-toggle${words ? ' plan-branch-words' : ''}`} data-branch-toggle="" aria-expanded={open} aria-label={`Subplanners of ${plan.title}, ${count}`} title={said}
    onClick={(event) => { event.stopPropagation(); branches.toggle(plan.sessionId); }}>
    <span aria-hidden="true">{open ? '▾' : '▸'}</span>{words && <> {said}</>}
  </button>;
}

/** The words after "Waits for" and the title may be an author's: text, and nothing else. */
function BranchRow({ plan, row }: { plan: ChildPlanEntry; row: TreePlanRow | undefined }) {
  const { tree, open } = useBranches()!;
  const asks = asksBelow(plan, tree);
  const { standing, kind } = planStanding(plan, row, asks !== undefined);
  const look = statusOf(kind);
  const progress = progressText(row?.tasks);
  const failed = row?.tasks?.failed ?? 0;
  const line = [
    asks ? `${look.label}${asks.plan === plan ? '' : ` · in ${asks.plan.title}`}` : standing === 'waits' ? `Waits for ${row!.waitsFor}` : look.label,
    failed > 0 && `${failed} failed inside`,
  ].filter(Boolean).join(' · ');
  return <li>
    <div className={`plan-branch-row task-row-${look.tone}`} data-status={look.id}>
      <button type="button" className="plan-branch-open" aria-label={`Open subplanner ${[plan.title, line, progress && `${progress} done`].filter(Boolean).join(', ')}`} onClick={() => open(plan.sessionId, asks?.plan === plan ? asks.taskId : undefined)}>
        <span aria-hidden="true" className="plan-branch-status"><StatusIndicator status={look.id} size={14} label={look.label} /></span>
        <span className="plan-branch-title" title={plan.title}>{plan.title}</span>
        {progress && <span className="plan-progress">{progress}</span>}
        <span className="plan-branch-line task-row-status-text" title={line}>{line}</span>
      </button>
      <BranchToggle plan={plan} />
    </div>
    <PlanBranch plan={plan} />
  </li>;
}

/** The plans right below one, once it is unfolded, and each of theirs in turn: what needs an eye first, thirty read at a time (ADR-0055 D20). */
export function PlanBranch({ plan }: { plan: ChildPlanEntry }) {
  const branches = useBranches();
  if (!branches?.unfolded.has(plan.sessionId)) return null;
  return <OpenBranch plan={plan} tree={branches.tree} />;
}

const PAGE = 30;

function OpenBranch({ plan, tree }: { plan: ChildPlanEntry; tree: readonly ChildPlanEntry[] }) {
  const { pages, error, more } = useTreePages(useChatBridge(), { under: plan.node, shown: true, moved: tree });
  const read = new Map(pages.flatMap((page) => page.plans.map((row) => [row.sessionId, row] as const)));
  const below = plansUnder(plan.sessionId, tree);
  // The tree has said their names already, so they are drawn at once and what was read of each comes in.
  const shown = pages.at(-1)?.next === undefined ? below : below.filter(({ sessionId }) => read.has(sessionId));
  const drawn = pages.length === 0 ? below.slice(0, PAGE) : shown;
  const left = below.length - drawn.length;
  if (below.length === 0) return null;
  return <div className="plan-branch">
    {error && <p className="plan-branch-note" role="status">{error}</p>}
    <ul aria-label={`Subplanners of ${plan.title}`}>
      {byStanding(drawn, (one) => planStanding(one, read.get(one.sessionId), asksBelow(one, tree) !== undefined).standing).map((one) => <BranchRow key={one.sessionId} plan={one} row={read.get(one.sessionId)} />)}
    </ul>
    {left > 0 && pages.length > 0 && <button type="button" className="task-row-action" onClick={more}>Show more: {left} left</button>}
  </div>;
}
