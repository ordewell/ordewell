import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useRef, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import type { PlanList, PlanListFilter } from '@ordewell/core';
import { isPlanListFilter, PLAN_FILTER_LABELS, planListFilters } from '@ordewell/core/plan-utils';
import PlanHeader from '../chat/components/PlanHeader';
import { PlanFilterContext, planLookOf } from '../chat/planFilter';

/** What the plan is narrowed to, in one control: the system's own menu of the desktop's groups lies unseen over what is chosen, so it is no wider than that. */
function FilterMenu({ counts, filter, onFilter }: { counts: PlanList<unknown>['counts']; filter: PlanListFilter | undefined; onFilter: (filter: PlanListFilter | undefined) => void }): JSX.Element {
  const label = filter ? PLAN_FILTER_LABELS[filter] : uiText("All");
  return (
    <div className="phone-filter" data-on={filter}>
      <span className="phone-filter-shown" aria-hidden="true"><span className="phone-filter-label">{label}</span> <span className="phone-filter-count">{counts[filter ?? 'all']}</span><ChevronDown size={14} /></span>
      <select aria-label={uiText("Show tasks")} value={filter ?? 'all'} onChange={({ target: { value } }) => onFilter(isPlanListFilter(value) ? value : undefined)}>
        <option value="all">{uiText("All")} {counts.all}</option>
        {planListFilters(counts, filter).map((id) => <option key={id} value={id}>{PLAN_FILTER_LABELS[id]} {counts[id]}</option>)}
      </select>
    </div>
  );
}

/** A plan's tasks under one line: what they are narrowed to, and beside it the bar of how the whole plan stands. It stays while the tasks scroll. A plan nothing of has started has nothing to tell apart yet. */
export function FilteredPlan({ list: { started, counts, groups }, filter, onFilter, children }: { list: PlanList<unknown>; filter: PlanListFilter | undefined; onFilter: (filter: PlanListFilter | undefined) => void; children: ReactNode }): JSX.Element {
  const list = useRef<HTMLDivElement>(null);
  const on = started ? filter : undefined;
  const shown = useRef(on);
  useEffect(() => {
    if (shown.current !== on && list.current) list.current.scrollTop = 0;
    shown.current = on;
  }, [on]);
  return (
    <>
      {started && <div className="phone-filter-line">
        <FilterMenu counts={counts} filter={on} onFilter={onFilter} />
        <PlanHeader looks={groups.flatMap(({ rows }) => rows.map(planLookOf))} />
      </div>}
      <div className="phone-scroll" data-filter={on} ref={list}>
        <PlanFilterContext.Provider value={on}>{children}</PlanFilterContext.Provider>
      </div>
    </>
  );
}
