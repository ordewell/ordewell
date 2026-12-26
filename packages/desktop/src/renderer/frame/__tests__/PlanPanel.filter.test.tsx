import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { usePlanFilter } from '@ordewell/ui';
import { PlanPanel } from '../PlanPanel';
import { FrameProvider, FrameStore, useFrameState } from '../store';

/** Stands in for the plan's list: what does the frame tell it to narrow itself to? */
function Probe() {
  return <span data-testid="filter">{usePlanFilter() ?? 'all'}</span>;
}

/** Mimics Frame: PlanPanel is a drawer exactly while layout.drawer is 'plan'. */
function PanelFromState() {
  const { layout } = useFrameState();
  return <PlanPanel drawer={layout.drawer === 'plan'} />;
}

function mount(viewport: { width: number; height: number }) {
  const store = new FrameStore({
    workspace: '/work/acme', platform: 'linux', viewport, persistLayout: () => {},
  });
  store.api.registerPanel({ region: 'plan', id: 'plan', title: 'Plan', render: () => <Probe /> });
  render(<FrameProvider value={store}><PanelFromState /></FrameProvider>);
  return store;
}

/** Only a squeezed plan can be a drawer; a wide window docks it. */
const NARROW = { width: 900, height: 800 };
const WIDE = { width: 1512, height: 982 };

const PROGRESS = { done: 0, total: 1, started: true, counts: { all: 1, 'needs-you': 0, running: 1, next: 0, done: 0, subplanners: 0 } };

/** One filter for the list, docked or a drawer, and none while there is nothing to tell apart. */
describe('PlanPanel — the filter its list is told', () => {
  it.each([['a drawer', NARROW], ['docked', WIDE]])('reaches the list in %s, and goes when it is chosen again', (_name, viewport) => {
    const store = mount(viewport);
    const told = () => screen.getByTestId('filter').textContent;
    act(() => { store.api.setPlanProgress(PROGRESS); store.dispatch({ type: 'drawer', drawer: 'plan' }); });
    expect(told()).toBe('all');
    const running = screen.getByRole('button', { name: 'Running, 1' });
    fireEvent.click(running);
    expect(told()).toBe('running');
    expect(running).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(running);
    expect(told()).toBe('all');
  });

  it('narrows nothing before the plan has started', () => {
    const store = mount(WIDE);
    act(() => { store.api.setPlanProgress({ ...PROGRESS, started: false }); store.dispatch({ type: 'planFilter', filter: 'running' }); });
    expect(screen.getByTestId('filter')).toHaveTextContent('all');
    expect(screen.queryByRole('group', { name: 'Show tasks' })).toBeNull();
  });
});
