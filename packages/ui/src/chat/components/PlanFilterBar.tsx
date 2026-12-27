import { uiText } from '@ordewell/core/plan-utils';
import type { PlanList, PlanListFilter } from '@ordewell/core';
import { PLAN_FILTER_LABELS, planListFilters } from '@ordewell/core/plan-utils';

/** The plan's filter, the same choices in the same words wherever a plan is listed. The four groups always stand, so none moves under a finger as work goes on. */
export function PlanFilterBar({ counts, filter, onFilter }: { counts: PlanList<unknown>['counts']; filter: PlanListFilter | undefined; onFilter: (filter: PlanListFilter | undefined) => void }): JSX.Element {
  const chip = (on: PlanListFilter | undefined, label: string, count: number): JSX.Element => (
    <button key={label} type="button" className="plan-filter" data-empty={count === 0 ? true : undefined} aria-pressed={filter === on} aria-label={`${label}, ${count}`} onClick={() => onFilter(filter === on ? undefined : on)}>
      {label}{count > 0 && <> <span className="plan-filter-count">{count}</span></>}
    </button>
  );
  return (
    <div className="plan-filters" role="group" aria-label={uiText("Show tasks")}>
      {chip(undefined, 'All', counts.all)}
      {planListFilters(counts, filter).map((id) => chip(id, PLAN_FILTER_LABELS[id], counts[id]))}
    </div>
  );
}
