import { uiText } from '@ordewell/core/plan-utils';
import { useCallback, useEffect, useRef, type KeyboardEvent } from 'react';
import { PanelRightClose, PanelRightOpen, Workflow, X } from 'lucide-react';
import type { PlanListFilter } from '@ordewell/core';
import { PLAN_FILTER_LABELS, planListFilters } from '@ordewell/core/plan-utils';
import { LiftPlanFilterContext, OpenNeedsYouContext, PlanFilterBar, PlanFilterContext, SubplannerMark } from '@ordewell/ui';
import { EmptyState, IconButton, PlanGlyph, SectionHeader, StatusIndicator, type StatusId } from '@ordewell/ui/design';
import type { PlanProgress } from './api';
import { formatChord, isMac, parseChord } from './keys';
import { PLAN_GRAPH_TAB, paneSizes } from './layout';
import { useFrameState, useFrameStore } from './store';

function progressStatus(progress: PlanProgress): StatusId {
  if (progress.counts.running > 0) return 'running';
  return progress.total > 0 && progress.done === progress.total ? 'passed' : 'not-started';
}

function typing(target: EventTarget): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

/**
 * The plan beside the planner's conversation (design.md, Plan panel): its
 * header carries the progress, the way to the graph and the collapse, its body
 * the list a view module registers for the 'plan' region. Docked at the right,
 * or a drawer from the rail while the window is too narrow to dock it. Hidden
 * behind the rail rather than gone: a list drawn anew says "No plan yet" until
 * its host replays the plan to it, so a widened window would flash it.
 */
export function PlanPanel({ drawer = false, hidden = false }: { drawer?: boolean; hidden?: boolean }): JSX.Element {
  const store = useFrameStore();
  const { layout, panels, planProgress, commands } = useFrameState();
  const views = panels.filter((panel) => panel.region === 'plan');
  const keys = commands.find((command) => command.id === 'planGraph.open')?.keys;
  const graphHint = keys ? ` (${formatChord(parseChord(keys), isMac(store.platform))})` : '';
  const openGraph = (): void => store.api.openTab(PLAN_GRAPH_TAB);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key.toLowerCase() !== 'g' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || typing(event.target)) return;
    event.preventDefault();
    openGraph();
  };

  const progress = planProgress && planProgress.total > 0 && (
    <span className="frame-plan-progress" aria-label={uiText('{done} of {total} done', { done: planProgress.done, total: planProgress.total })}>
      <StatusIndicator status={progressStatus(planProgress)} size={12} />
      <span aria-hidden="true">{planProgress.done}/{planProgress.total}</span>
    </span>
  );

  // Until something has started there is nothing to tell apart, and a filter left from another session narrows nothing.
  const filter = planProgress?.started ? layout.planFilter : undefined;
  const lift = useCallback(() => store.dispatch({ type: 'planFilter', filter: undefined }), [store]);
  const openNeedsYou = useCallback(() => store.setOverlay('needsYou'), [store]);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => { if (body.current) body.current.scrollTop = 0; }, [filter]);

  return (
    <aside
      className={['frame-plan', drawer ? 'frame-drawer frame-drawer-right' : ''].filter(Boolean).join(' ')}
      aria-label={uiText("Plan")}
      hidden={hidden}
      // The rail is the plan's region while this is hidden: F6 and focusRegion take the first one drawn.
      data-region={hidden ? undefined : 'plan'}
      style={{ width: paneSizes(layout).plan }}
      onKeyDown={onKeyDown}
    >
      <SectionHeader
        className="frame-pane-head frame-plan-head"
        icon={PlanGlyph}
        title={uiText("Plan")}
        level={2}
        actions={(
          <>
            {progress}
            <IconButton icon={Workflow} label={uiText("Open the plan graph")} title={`Open the plan graph (G)${graphHint}`} onClick={openGraph} />
            {drawer
              ? <IconButton icon={X} label={uiText("Close the plan")} onClick={() => store.dispatch({ type: 'closeDrawer' })} />
              : <IconButton icon={PanelRightClose} label={uiText("Collapse the plan panel")} onClick={() => store.dispatch({ type: 'togglePlan', open: false })} />}
          </>
        )}
      />
      {planProgress?.started && <PlanFilterBar counts={planProgress.counts} filter={filter} onFilter={(next) => store.dispatch({ type: 'planFilter', filter: next })} />}
      <LiftPlanFilterContext.Provider value={lift}>
      <OpenNeedsYouContext.Provider value={openNeedsYou}>
      <PlanFilterContext.Provider value={filter}>
        <div className="frame-plan-body" ref={body}>
          {views.length === 0
            ? <EmptyState icon={PlanGlyph} title={uiText("No plan yet.")} body="Describe a goal to the planner." />
            : views.map((view) => <div key={view.id} className="frame-plan-view">{view.render()}</div>)}
        </div>
      </PlanFilterContext.Provider>
      </OpenNeedsYouContext.Provider>
      </LiftPlanFilterContext.Provider>
    </aside>
  );
}

/** Each filter's shape on the rail, where there is no room for its word: a group's is that of what it mostly holds. */
const RAIL_SHAPE: Record<Exclude<PlanListFilter, 'subplanners'>, StatusId> = { 'needs-you': 'needs-you', running: 'running', next: 'not-started', done: 'passed' };

/**
 * The plan panel folded to 44 px: the way back, and a count per filter that
 * opens the plan over the centre showing those tasks (Collapse order).
 */
export function PlanRail(): JSX.Element {
  const store = useFrameStore();
  const { layout, planProgress } = useFrameState();
  const open = layout.drawer === 'plan';
  return (
    <aside className="frame-plan-rail" aria-label={uiText("Plan, collapsed")} data-region="plan">
      <IconButton
        icon={PlanGlyph}
        label={uiText("Show the plan")}
        active={open && !layout.planFilter}
        aria-expanded={open}
        onClick={() => store.dispatch(open && !layout.planFilter ? { type: 'closeDrawer' } : { type: 'drawer', drawer: 'plan' })}
      />
      {planProgress && planListFilters(planProgress.counts).filter((id) => planProgress.counts[id] > 0).map((id) => {
        const count = planProgress.counts[id];
        const label = `${PLAN_FILTER_LABELS[id]}, ${count}`;
        const selected = open && layout.planFilter === id;
        return (
          <button
            key={id}
            type="button"
            className={['frame-rail-count', selected ? 'frame-rail-count-active' : ''].filter(Boolean).join(' ')}
            aria-label={label}
            aria-pressed={selected}
            title={label}
            data-filter-id={id}
            onClick={() => store.dispatch(selected ? { type: 'closeDrawer' } : { type: 'drawer', drawer: 'plan', filter: id })}
          >
            {id === 'subplanners' ? <SubplannerMark /> : <StatusIndicator status={RAIL_SHAPE[id]} size={12} />}
            <span aria-hidden="true">{count}</span>
          </button>
        );
      })}
      <IconButton
        className="frame-rail-expand"
        icon={PanelRightOpen}
        label={uiText("Expand the plan panel")}
        onClick={() => store.dispatch({ type: 'togglePlan', open: true })}
      />
    </aside>
  );
}
