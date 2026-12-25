import { useEffect, useRef, type ReactNode } from 'react';
import type { PlanList, PlanListFilter } from '@ordewell/core';
import { PlanFilterBar } from '../chat/components/PlanFilterBar';
import { PlanFilterContext } from '../chat/planFilter';

/** A plan's tasks under the chips that filter them, by the desktop's own groups and words. The chips stay where they are while the tasks scroll. A plan nothing of has started has nothing to tell apart yet. */
export function FilteredPlan({ list: { started, counts }, filter, onFilter, children }: { list: PlanList<unknown>; filter: PlanListFilter | undefined; onFilter: (filter: PlanListFilter | undefined) => void; children: ReactNode }): JSX.Element {
  const list = useRef<HTMLDivElement>(null);
  const on = started ? filter : undefined;
  const shown = useRef(on);
  useEffect(() => {
    if (shown.current !== on && list.current) list.current.scrollTop = 0;
    shown.current = on;
  }, [on]);
  return (
    <>
      {started && <PlanFilterBar counts={counts} filter={on} onFilter={onFilter} />}
      <div className="phone-scroll" data-filter={on} ref={list}>
        <PlanFilterContext.Provider value={on}>{children}</PlanFilterContext.Provider>
      </div>
    </>
  );
}
