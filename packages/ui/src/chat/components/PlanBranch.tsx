import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ChildPlanEntry, TreePlanRow } from '@ordewell/core';
import { asksBelow, byStanding, planStanding, plansUnder, progressText } from '@ordewell/core/plan-utils';
// By path, as the plan list draws it: chat stays free of Lucide.
import { StatusIndicator, statusOf } from '../../design/status';
import { useChatBridge } from '../../bridge';
import { rowWords, usePlanFilter } from '../planFilter';
import { useTouch } from '../touch';
import { useTreePages } from '../treePages';

interface Branches {
  tree: readonly ChildPlanEntry[];
  /** Whether a plan shows those below it, kept over a row that is folded away and drawn again. */
  unfolded: (planId: string) => boolean;
  /** Under the Subplanners filter every plan is unfolded, and what is known of each is read once for all of them. */
  known: ReadonlyMap<string, TreePlanRow> | undefined;
  toggle: (planId: string) => void;
  /** `taskId`: the question in it to land on. */
  open: (planId: string, taskId?: string) => void;
}

const BranchContext = createContext<Branches | null>(null);

/** As many pages of the tree are read for the whole of it at once: past 300 plans a line says its name and state alone. */
const PAGES = 10;

/** Reads every plan below one, a page at a time: one read for all of the lines, where each branch would ask for its own. */
function WholeTree({ tree, under, onRead }: { tree: readonly ChildPlanEntry[]; under: string | undefined; onRead: (rows: ReadonlyMap<string, TreePlanRow>) => void }) {
  const { pages, more } = useTreePages(useChatBridge(), { ...(under === undefined ? {} : { under }), shown: true, moved: tree });
  useEffect(() => {
    onRead(new Map(pages.flatMap((page) => page.plans.map((row) => [row.sessionId, row] as const))));
    if (pages.at(-1)?.next !== undefined && pages.length < PAGES) more();
  }, [pages, more, onRead]);
  return null;
}

const NONE: ReadonlySet<string> = new Set();

/** What the rows of one plan share: the tree, which of its plans are unfolded, and how one is opened. `under` is the plan these are the rows of, where it is not the session's own. */
export function BranchProvider({ tree, under, onOpen, children }: { tree: readonly ChildPlanEntry[] | undefined; under?: string; onOpen: (planId: string, taskId?: string) => void; children: React.ReactNode }) {
  const all = usePlanFilter() === 'subplanners';
  // What was turned from how it starts: folded, or open under the filter that shows them all.
  const [turned, setTurned] = useState({ some: NONE, all: NONE });
  const [known, setKnown] = useState<ReadonlyMap<string, TreePlanRow>>(new Map());
  const mode = all ? 'all' : 'some';
  const value = useMemo<Branches | null>(() => (tree ? {
    tree, open: onOpen, known: all ? known : undefined,
    unfolded: (id) => turned[mode].has(id) !== all,
    toggle: (id) => setTurned((was) => { const next = new Set(was[mode]); if (!next.delete(id)) next.add(id); return { ...was, [mode]: next }; }),
  } : null), [tree, turned, mode, all, known, onOpen]);
  const nested = tree?.some(({ depth }) => depth > 1) === true;
  return <BranchContext.Provider value={value}>{all && nested && <WholeTree tree={tree!} under={under} onRead={setKnown} />}{children}</BranchContext.Provider>;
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
  const open = branches.unfolded(plan.sessionId);
  const said = `${count} subplanner${count === 1 ? '' : 's'}`;
  return <button type="button" className={`plan-branch-toggle${words ? ' plan-branch-words' : ''}`} data-branch-toggle="" aria-expanded={open} aria-label={`Subplanners of ${plan.title}, ${count}`} title={said}
    onClick={(event) => { event.stopPropagation(); branches.toggle(plan.sessionId); }}>
    <span aria-hidden="true">{open ? '▾' : '▸'}</span>{words && <> <SubplannerMark /> {said}</>}
  </button>;
}

/** The words after "Waits for" and the title may be an author's: text, and nothing else. */
function BranchRow({ plan, row }: { plan: ChildPlanEntry; row: TreePlanRow | undefined }) {
  const { tree, open } = useBranches()!;
  const touch = useTouch() !== null;
  const asks = asksBelow(plan, tree);
  const { standing, kind } = planStanding(plan, row, asks !== undefined);
  const look = statusOf(kind);
  const progress = progressText(row?.tasks);
  const failed = row?.tasks?.failed ?? 0;
  const line = [
    asks ? `${look.label}${asks.plan === plan ? '' : ` · in ${asks.plan.title}`}` : standing === 'waits' ? `Waits for ${row!.waitsFor}` : look.label,
    failed > 0 && `${failed} failed inside`,
  ].filter(Boolean).join(' · ');
  // Which one asks is worth its words among those that do not; that one runs, its mark says.
  const shown = asks ? line : rowWords(line);
  return <li>
    <div className={`plan-branch-row task-row-${look.tone}`} data-status={look.id}>
      <button type="button" className="plan-branch-open" aria-label={`Open subplanner ${[plan.title, line, progress && `${progress} done`].filter(Boolean).join(', ')}`} onClick={() => open(plan.sessionId, asks?.plan === plan ? asks.taskId : undefined)}>
        <span aria-hidden="true" className="plan-branch-status"><StatusIndicator status={look.id} size={14} label={look.label} /></span>
        <span className="plan-branch-title" title={plan.title}>{plan.title}</span>
        {progress && <span className="plan-progress">{progress}</span>}
        {shown && <span className="plan-branch-line task-row-status-text" title={line}>{shown}</span>}
      </button>
      {/* Under a finger it is as wide as a count, so it goes below, as on a task's own row, and the counts stay in line. */}
      <BranchToggle plan={plan} words={touch} />
    </div>
    <PlanBranch plan={plan} />
  </li>;
}

/** The plans right below one, once it is unfolded, and each of theirs in turn: what needs an eye first, thirty read at a time (ADR-0055 D20). */
export function PlanBranch({ plan }: { plan: ChildPlanEntry }) {
  const branches = useBranches();
  if (!branches?.unfolded(plan.sessionId)) return null;
  return <OpenBranch plan={plan} tree={branches.tree} known={branches.known} />;
}

const PAGE = 30;

function OpenBranch({ plan, tree, known }: { plan: ChildPlanEntry; tree: readonly ChildPlanEntry[]; known: ReadonlyMap<string, TreePlanRow> | undefined }) {
  const { pages, error, more } = useTreePages(useChatBridge(), { under: plan.node, shown: known === undefined, moved: tree });
  const [limit, setLimit] = useState(PAGE);
  const read = known ?? new Map(pages.flatMap((page) => page.plans.map((row) => [row.sessionId, row] as const)));
  const below = plansUnder(plan.sessionId, tree);
  // The tree has said their names already, so they are drawn at once and what was read of each comes in.
  const byPage = known === undefined && pages.length > 0;
  const named = new Set(below.slice(0, limit));
  // Names asked for before the first page came stay when it does.
  const paged = !byPage ? named : pages.at(-1)?.next === undefined ? new Set(below) : new Set(below.filter((one) => read.has(one.sessionId) || (limit > PAGE && named.has(one))));
  const asks = (one: ChildPlanEntry): boolean => asksBelow(one, tree) !== undefined;
  // One that asks is never behind the button.
  const drawn = below.filter((one) => paged.has(one) || asks(one));
  const left = below.length - drawn.length;
  if (below.length === 0) return null;
  return <div className="plan-branch">
    {error && <p className="plan-branch-note" role="status">{error}</p>}
    <ul aria-label={`Subplanners of ${plan.title}`}>
      {byStanding(drawn, (one) => planStanding(one, read.get(one.sessionId), asks(one)).standing).map((one) => <BranchRow key={one.sessionId} plan={one} row={read.get(one.sessionId)} />)}
    </ul>
    {left > 0 && <button type="button" className="task-row-action" onClick={byPage ? more : () => setLimit(limit + PAGE)}>Show more: {left} left</button>}
  </div>;
}
