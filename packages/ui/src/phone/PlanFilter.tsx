import { useEffect, useRef, type ReactNode } from 'react';
import { PlanFilterActiveContext, planFilters, type PlanStatusCounts } from '../chat/planFilter';
import { Button } from '../design/Button';
import { STATUSES, StatusIndicator, type StatusId } from '../design/status';

/** A plan's tasks under the chips that filter them, by the desktop rail's own groups and words. The chips stay where they are while the tasks scroll. */
export function FilteredPlan({ counts, filter, onFilter, children }: { counts: PlanStatusCounts; filter: StatusId | undefined; onFilter: (filter: StatusId | undefined) => void; children: ReactNode }): JSX.Element {
  const list = useRef<HTMLDivElement>(null);
  const shown = useRef(filter);
  useEffect(() => {
    if (shown.current !== filter && list.current) list.current.scrollTop = 0;
    shown.current = filter;
  }, [filter]);
  const total = Object.values(counts).reduce((sum: number, n: number) => sum + n, 0);
  const chip = (on: StatusId | undefined, label: string, count: number): JSX.Element => (
    <button key={label} type="button" className="phone-filter" aria-pressed={filter === on} aria-label={`${label}, ${count}`} onClick={() => onFilter(filter === on ? undefined : on)}>
      {on !== undefined && <StatusIndicator status={on} size={12} />}
      {label} <span className="phone-filter-count">{count}</span>
    </button>
  );
  return (
    <>
      {total > 0 && (
        <div className="phone-filters" role="group" aria-label="Show tasks">
          {chip(undefined, 'All', total)}
          {planFilters(counts, filter).map(({ status, label, count }) => chip(status, label, count))}
        </div>
      )}
      <div className="phone-scroll" data-filter={filter} ref={list}>
        <PlanFilterActiveContext.Provider value={filter !== undefined}>{children}</PlanFilterActiveContext.Provider>
        {filter !== undefined && !counts[filter] && (
          <div className="phone-empty" role="status">
            <p>No task is under “{STATUSES[filter].label}” now.</p>
            <Button onClick={() => onFilter(undefined)}>Show all tasks</Button>
          </div>
        )}
      </div>
    </>
  );
}
