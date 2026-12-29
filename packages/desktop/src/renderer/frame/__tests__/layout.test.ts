import { describe, expect, it } from 'vitest';
import {
  numberedTabs, PLAN_GRAPH_TAB, splitTo,
  activeTab, bandDefaults, CENTRE_MIN, initialLayout, PLANNER_TAB, paneBounds, paneSizes, reduceLayout, savedLayout, shown,
  tabKey, widthLimit, type Layout, type LayoutAction, type TabRef, type Viewport,
} from '../layout';

const WIDE: Viewport = { width: 1512, height: 982 };
const file = (id: string): TabRef => ({ kind: 'file', id, title: id });
const run = (...actions: LayoutAction[]): Layout => actions.reduce(reduceLayout, initialLayout(WIDE));
const at = (width: number, height = 900): LayoutAction => ({ type: 'viewport', viewport: { width, height } });
const titles = (layout: Layout, group = 0): string[] => layout.groups[group].tabs.map((tab) => tab.title);

describe('reduceLayout', () => {
  it('starts on the pinned Planner tab, the Sessions sidebar and the plan panel, with the terminal hidden', () => {
    const layout = initialLayout(WIDE);
    expect(titles(layout)).toEqual(['Planner']);
    expect(layout.groups[0].tabs[0]).toMatchObject({ kind: 'planner', fixed: true });
    expect(layout).toMatchObject({ activity: 'sessions', sidebarOpen: true, planOpen: true, terminalOpen: false, drawer: undefined });
    expect(shown(layout)).toEqual({ sidebar: true, plan: true });
  });

  it('swaps a session\'s task and diff tabs out on a switch and brings them back, keeping files', () => {
    const task = (sessionId: string, taskId: string): TabRef => ({ kind: 'task', id: taskId, title: `${sessionId}/${taskId}`, scope: { kind: 'task', sessionId, taskId } });
    const diff: TabRef = { kind: 'diff', id: 'a.ts', title: 'a.ts (Integration)', scope: { kind: 'integration', sessionId: 's1' } };
    let layout = run(
      { type: 'session', sessionId: 's1' },
      { type: 'open', tab: task('s1', 't1') },
      { type: 'open', tab: file('README.md') },
      { type: 'open', tab: diff },
      { type: 'open', tab: task('s1', 't2'), group: 1 },
    );
    layout = reduceLayout(layout, { type: 'activate', group: 0, key: tabKey(task('s1', 't1')) });

    layout = reduceLayout(layout, { type: 'session', sessionId: 's2' });
    expect(layout.groups).toHaveLength(1);
    expect(titles(layout)).toEqual(['Planner', 'README.md']);
    expect(activeTab(layout.groups[0])?.title).toBe('Planner');

    layout = reduceLayout(layout, { type: 'open', tab: task('s2', 't9') });
    layout = reduceLayout(layout, { type: 'session', sessionId: 's1' });
    expect(titles(layout)).toEqual(['Planner', 'README.md', 's1/t1', 'a.ts (Integration)']);
    expect(titles(layout, 1)).toEqual(['s1/t2']);
    expect(activeTab(layout.groups[0])?.title).toBe('s1/t1');

    layout = reduceLayout(layout, { type: 'session', sessionId: 's2' });
    expect(titles(layout)).toEqual(['Planner', 'README.md', 's2/t9']);
    expect(reduceLayout(layout, { type: 'session', sessionId: 's2' })).toBe(layout);
  });

  it('replaces a preview with the next preview, and keeps a kept one', () => {
    let layout = run({ type: 'open', tab: file('a'), preview: true }, { type: 'open', tab: file('b'), preview: true });
    expect(titles(layout)).toEqual(['Planner', 'b']);
    layout = reduceLayout(layout, { type: 'keep', group: 0, key: tabKey(file('b')) });
    layout = reduceLayout(layout, { type: 'open', tab: file('c'), preview: true });
    expect(titles(layout)).toEqual(['Planner', 'b', 'c']);
    expect(layout.groups[0].tabs.map((tab) => tab.preview)).toEqual([false, false, true]);
  });

  it('retitles a tab in both panes and keeps it, and shows, focuses and opens nothing', () => {
    const key = tabKey(file('a'));
    const layout = run({ type: 'open', tab: file('a'), preview: true }, { type: 'open', tab: file('a'), group: 1 }, { type: 'activate', group: 0, key: tabKey(PLANNER_TAB) }, { type: 'focusGroup', group: 1 });
    const next = reduceLayout(layout, { type: 'retitle', key, title: 'A' });
    expect([titles(next), titles(next, 1)]).toEqual([['Planner', 'A'], ['A']]);
    expect(next.groups.flatMap((group) => group.tabs.map((tab) => tab.preview))).toEqual([false, false, false]);
    expect(activeTab(next.groups[0])?.title).toBe('Planner');
    expect(next.focusedGroup).toBe(1);
    expect(reduceLayout(next, { type: 'retitle', key, title: 'A' })).toBe(next);
    expect(reduceLayout(next, { type: 'retitle', key: tabKey(file('b')), title: 'B' })).toBe(next);
  });

  it('keeps a preview opened again for keeps, and shows an open tab rather than opening it twice', () => {
    const layout = run({ type: 'open', tab: file('a'), preview: true }, { type: 'open', tab: file('a') });
    expect(titles(layout)).toEqual(['Planner', 'a']);
    expect(layout.groups[0].tabs[1].preview).toBe(false);
  });

  it('never closes or moves the Planner tab', () => {
    const plan = tabKey(PLANNER_TAB);
    let layout = run({ type: 'open', tab: file('a') }, { type: 'close', group: 0, key: plan });
    expect(titles(layout)).toEqual(['Planner', 'a']);
    layout = reduceLayout(layout, { type: 'move', group: 0, key: tabKey(file('a')), to: 0 });
    expect(titles(layout)).toEqual(['Planner', 'a']);
    layout = reduceLayout(layout, { type: 'activate', group: 0, key: plan });
    expect(reduceLayout(layout, { type: 'closeActive' })).toBe(layout);
  });

  it('activates the neighbour of a closed active tab', () => {
    const layout = run(
      { type: 'open', tab: file('a') }, { type: 'open', tab: file('b') }, { type: 'open', tab: file('c') },
      { type: 'activate', group: 0, key: tabKey(file('b')) }, { type: 'closeActive' },
    );
    expect(titles(layout)).toEqual(['Planner', 'a', 'c']);
    expect(activeTab(layout.groups[0])?.title).toBe('c');
  });

  it('splits the active tab into a second group, and drops a group its last tab leaves', () => {
    let layout = run({ type: 'open', tab: file('a') }, { type: 'split' });
    expect(layout.groups).toHaveLength(2);
    expect(titles(layout, 1)).toEqual(['a']);
    expect(layout.focusedGroup).toBe(1);
    layout = reduceLayout(layout, { type: 'closeActive' });
    expect(layout.groups).toHaveLength(1);
    expect(layout.focusedGroup).toBe(0);
  });

  it('opens beside into the other group, creating it once', () => {
    let layout = run({ type: 'open', tab: file('a'), group: 1 });
    expect(titles(layout, 1)).toEqual(['a']);
    expect(reduceLayout(layout, { type: 'open', tab: file('b'), group: 2 })).toBe(layout);
    layout = reduceLayout(layout, { type: 'open', tab: file('b'), group: 0 });
    expect(titles(layout, 0)).toEqual(['Planner', 'b']);
  });

  it('reorders behind the pinned tab and cycles through the focused group', () => {
    let layout = run({ type: 'open', tab: file('a') }, { type: 'open', tab: file('b') });
    layout = reduceLayout(layout, { type: 'move', group: 0, key: tabKey(file('b')), to: 0 });
    expect(titles(layout)).toEqual(['Planner', 'b', 'a']);
    layout = reduceLayout(layout, { type: 'cycle', delta: 1 });
    expect(activeTab(layout.groups[0])?.title).toBe('a');
    layout = reduceLayout(layout, { type: 'cycle', delta: 1 });
    expect(activeTab(layout.groups[0])?.title).toBe('Planner');
  });

  it('hides the sidebar on a click on the active activity, not on its shortcut', () => {
    expect(run({ type: 'activity', activity: 'sessions', toggle: true }).sidebarOpen).toBe(false);
    expect(run({ type: 'activity', activity: 'sessions' }).sidebarOpen).toBe(true);
    expect(run({ type: 'activity', activity: 'sessions', toggle: true }, { type: 'activity', activity: 'git', toggle: true }))
      .toMatchObject({ activity: 'git', sidebarOpen: true });
  });

  it('sizes the panels by the window band until the user drags one', () => {
    expect(bandDefaults(1280)).toEqual({ sidebar: 240, plan: 340, terminal: 240 });
    expect(bandDefaults(1512)).toEqual({ sidebar: 260, plan: 360, terminal: 240 });
    expect(bandDefaults(1920)).toEqual({ sidebar: 280, plan: 380, terminal: 280 });
    let layout = run({ type: 'resize', pane: 'plan', size: 400 });
    expect(paneSizes(layout).plan).toBe(400);
    layout = reduceLayout(layout, at(1920, 1080));
    expect(paneSizes(layout)).toMatchObject({ sidebar: 280, plan: 400 });
  });

  it('keeps pane sizes inside their bounds, and the centre at its minimum', () => {
    expect(paneSizes(run({ type: 'resize', pane: 'sidebar', size: 5 })).sidebar).toBe(200);
    expect(paneSizes(run(at(2560, 1440), { type: 'resize', pane: 'plan', size: 99_999 })).plan).toBe(560);
    const tall = run({ type: 'resize', pane: 'terminal', size: 99_999 });
    expect(paneSizes(tall).terminal).toBe(paneBounds('terminal', WIDE).max);
    expect(paneBounds('terminal', WIDE).max).toBeLessThanOrEqual(WIDE.height * 0.6);
    // 1512 - 52 activity - 260 sidebar - 560 centre leaves the plan 640, over its own 560.
    const layout = run({ type: 'resize', pane: 'plan', size: 99_999 });
    expect(widthLimit(layout, 'plan')).toBe(560);
    const narrow = run(at(1300));
    expect(widthLimit(narrow, 'sidebar')).toBe(1300 - 52 - 340 - CENTRE_MIN);
  });

  it('hides the sidebar first, then turns the plan panel into its rail, as the window narrows', () => {
    // 52 + 240 + 340 + 560: the sidebar's threshold in the 1280 band; 52 + 340 + 560: the plan's.
    expect(shown(run(at(1200)))).toEqual({ sidebar: true, plan: true });
    expect(shown(run(at(1190)))).toEqual({ sidebar: false, plan: true });
    expect(shown(run(at(960)))).toEqual({ sidebar: false, plan: true });
    expect(shown(run(at(950)))).toEqual({ sidebar: false, plan: false });
    // The user's own choices are kept for when the window widens again.
    expect(run(at(950))).toMatchObject({ sidebarOpen: true, planOpen: true });
  });

  it('gives a squeezed panel back only once the window is wider than its threshold by the hysteresis', () => {
    expect(shown(run(at(1190), at(1200))).sidebar).toBe(false);
    expect(shown(run(at(1190), at(1192 + 24))).sidebar).toBe(true);
  });

  it('opens a squeezed panel as a drawer, and closes the drawer on a pick or once it docks', () => {
    let layout = run(at(1000), { type: 'activity', activity: 'git' });
    expect(layout).toMatchObject({ activity: 'git', drawer: 'sidebar', sidebarOpen: true });
    layout = reduceLayout(layout, { type: 'open', tab: file('a') });
    expect(layout.drawer).toBeUndefined();
    layout = run(at(900), { type: 'drawer', drawer: 'plan', filter: 'running' });
    expect(layout).toMatchObject({ drawer: 'plan', planFilter: 'running' });
    expect(reduceLayout(layout, { type: 'closeDrawer' })).toMatchObject({ drawer: undefined, planFilter: undefined });
    expect(reduceLayout(layout, at(1400)).drawer).toBeUndefined();
    // Wide enough for the plan panel to dock while the sidebar is still squeezed: one Plan, not the drawer over the docked panel.
    const docked = reduceLayout(layout, at(1100));
    expect(shown(docked)).toEqual({ sidebar: false, plan: true });
    expect(docked.drawer).toBeUndefined();
    expect(run(at(1100), { type: 'togglePlan', open: false }, { type: 'drawer', drawer: 'plan' }, at(1000)).drawer).toBe('plan');
  });

  it('collapses the plan panel to its rail and back, opening it over the centre when it cannot dock', () => {
    let layout = run({ type: 'togglePlan', open: false });
    expect(shown(layout).plan).toBe(false);
    layout = reduceLayout(layout, { type: 'togglePlan', open: true });
    expect(shown(layout).plan).toBe(true);
    expect(run(at(900), { type: 'togglePlan', open: true }).drawer).toBe('plan');
  });

  it('keeps the user\'s choices, not what the width did, and resets them', () => {
    const layout = run({ type: 'resize', pane: 'sidebar', size: 300 }, { type: 'toggleTerminal' }, { type: 'activity', activity: 'git' }, at(900));
    const saved = savedLayout(layout);
    expect(saved).toEqual({ sidebar: 300, sidebarOpen: true, planOpen: true, terminalOpen: true });
    const again = initialLayout(WIDE, saved);
    expect(again).toMatchObject({ terminalOpen: true });
    expect(paneSizes(again).sidebar).toBe(300);
    const reset = reduceLayout(again, { type: 'reset' });
    expect(reset).toMatchObject({ activity: 'sessions', sidebarOpen: true, planOpen: true, terminalOpen: false, userSizes: {} });
    expect(titles(reset)).toEqual(['Planner']);
  });

  it('opens on Sessions, whatever was shown last or an older version saved', () => {
    expect(initialLayout(WIDE, savedLayout(run({ type: 'activity', activity: 'changes' }))).activity).toBe('sessions');
    expect(initialLayout(WIDE, { activity: 'changes' } as Parameters<typeof initialLayout>[1]).activity).toBe('sessions');
  });

  describe('the Graph tab', () => {
    const GRAPH = tabKey(PLAN_GRAPH_TAB);
    const PLANNER = tabKey(PLANNER_TAB);
    const s1: LayoutAction = { type: 'session', sessionId: 's1' };
    const s2: LayoutAction = { type: 'session', sessionId: 's2' };
    const plan = (sessionId: string): LayoutAction => ({ type: 'plan', sessionId });
    const activate = (key: string, group = 0): LayoutAction => ({ type: 'activate', group, key });
    const front = (layout: Layout, group = 0): string | undefined => activeTab(layout.groups[group])?.title;

    it('comes with the first plan, beside Planner, and changes nothing that is looked at', () => {
      let layout = run(s1, { type: 'open', tab: file('a') });
      expect(titles(layout)).toEqual(['Planner', 'a']);
      layout = reduceLayout(layout, plan('s1'));
      expect(titles(layout)).toEqual(['Planner', 'Graph', 'a']);
      expect(front(layout)).toBe('a');
      expect(layout.groups[0].tabs[1]).toMatchObject({ fixed: true, preview: false });
      expect(reduceLayout(layout, plan('s1'))).toBe(layout);
    });

    it('is not there to open before there is a plan', () => {
      const layout = run(s1);
      expect(reduceLayout(layout, { type: 'open', tab: PLAN_GRAPH_TAB })).toBe(layout);
    });

    it('is never closed or moved, and nothing goes before it', () => {
      const layout = run(s1, plan('s1'), { type: 'open', tab: file('a') });
      expect(reduceLayout(layout, { type: 'close', group: 0, key: GRAPH })).toBe(layout);
      expect(reduceLayout(layout, { type: 'move', group: 0, key: GRAPH, to: 2 })).toBe(layout);
      expect(titles(reduceLayout(layout, { type: 'move', group: 0, key: tabKey(file('a')), to: 0 }))).toEqual(['Planner', 'Graph', 'a']);
      expect(reduceLayout(reduceLayout(layout, activate(GRAPH)), { type: 'closeActive' }).groups[0].tabs).toHaveLength(3);
    });

    it('belongs to its session: one without a plan has none, and each comes back to the one of the two it was left on', () => {
      let layout = run(s1, plan('s1'), activate(GRAPH), s2);
      expect(titles(layout)).toEqual(['Planner']);
      layout = reduceLayout(layout, plan('s2'));
      expect(front(layout)).toBe('Planner');
      layout = reduceLayout(layout, s1);
      expect(titles(layout)).toEqual(['Planner', 'Graph']);
      expect(front(layout)).toBe('Graph');
      layout = reduceLayout(layout, s2);
      expect(front(layout)).toBe('Planner');
    });

    it('is the one a session is left on though a task\'s tab is in front of it as another session opens', () => {
      const task: TabRef = { kind: 'task', id: 't9', title: 't9', scope: { kind: 'task', sessionId: 's2', taskId: 't9' } };
      const layout = run(s1, plan('s1'), activate(GRAPH), s2, { type: 'open', tab: task }, s1);
      expect(front(layout)).toBe('Graph');
    });

    it('is remembered for the next window, and shown once that session\'s plan is there', () => {
      const saved = savedLayout(run(s1, plan('s1'), activate(GRAPH), s2, plan('s2')));
      expect(saved.graphSessions).toEqual(['s1']);
      let layout = reduceLayout(initialLayout(WIDE, saved), s1);
      expect(front(layout)).toBe('Planner');
      layout = reduceLayout(layout, plan('s1'));
      expect(front(layout)).toBe('Graph');
      // Whoever went to the planner while it loaded stays there.
      layout = [s1, activate(PLANNER), plan('s1')].reduce(reduceLayout, initialLayout(WIDE, saved));
      expect(front(layout)).toBe('Planner');
      expect(savedLayout(layout).graphSessions).toBeUndefined();
    });

    it('remembers no more sessions than somebody goes back to', () => {
      const visits = Array.from({ length: 60 }, (_, i) => `s${i}`).flatMap((id): LayoutAction[] => [{ type: 'session', sessionId: id }, plan(id), activate(GRAPH)]);
      const kept = savedLayout(run(...visits)).graphSessions!;
      expect(kept).toHaveLength(50);
      expect(kept.at(-1)).toBe('s59');
    });

    it('opens a layout an older version left, whatever it said of the graph', () => {
      const olds = [
        { sidebarOpen: true, planOpen: false },
        { tabs: [{ kind: 'plan-graph', id: 'plan-graph' }], active: 'plan-graph::plan-graph' },
        { groups: [{ tabs: [PLANNER_TAB] }, { tabs: [PLAN_GRAPH_TAB] }] },
      ];
      for (const old of olds) {
        const layout = [s1, plan('s1')].reduce(reduceLayout, initialLayout(WIDE, old as Parameters<typeof initialLayout>[1]));
        expect(layout.groups).toHaveLength(1);
        expect(titles(layout)).toEqual(['Planner', 'Graph']);
      }
    });

    it('stands beside the planner by the split, once, and goes back by it', () => {
      for (const from of [PLANNER, GRAPH]) {
        let layout = run(s1, plan('s1'), activate(from), { type: 'split' });
        expect([titles(layout, 0), titles(layout, 1)]).toEqual([['Planner'], ['Graph']]);
        expect([front(layout, 0), front(layout, 1)]).toEqual(['Planner', 'Graph']);
        // The keyboard's side is the one that was split.
        expect(layout.focusedGroup).toBe(from === GRAPH ? 1 : 0);
        expect(splitTo(layout, 0)).toBeUndefined();
        expect(splitTo(layout, 1)).toBe('left');
        layout = reduceLayout(layout, { type: 'focusGroup', group: 1 });
        layout = reduceLayout(layout, { type: 'split' });
        expect(layout.groups).toHaveLength(1);
        expect(titles(layout)).toEqual(['Planner', 'Graph']);
        expect(front(layout)).toBe('Graph');
      }
    });

    it('goes to the head of a pane that has tabs, and leaves the rest of it when it goes back', () => {
      let layout = run(s1, plan('s1'), { type: 'open', tab: file('a'), group: 1 }, activate(GRAPH), { type: 'split' });
      expect(titles(layout, 1)).toEqual(['Graph', 'a']);
      expect(front(layout)).toBe('Planner');
      layout = reduceLayout(layout, { type: 'split' });
      expect([titles(layout, 0), titles(layout, 1)]).toEqual([['Planner', 'Graph'], ['a']]);
      expect(front(layout, 1)).toBe('a');
    });

    it('stays beside Planner when a file opens from there, so the next tab is the next one seen', () => {
      const layout = run(s1, plan('s1'), { type: 'open', tab: file('a') });
      expect(titles(layout)).toEqual(['Planner', 'Graph', 'a']);
      expect(front(reduceLayout(reduceLayout(layout, { type: 'goTo', number: 1 }), { type: 'cycle', delta: 1 }))).toBe('Graph');
    });

    it('is opened in the pane it stands in, never a second time', () => {
      let layout = run(s1, plan('s1'), activate(GRAPH), { type: 'split' }, { type: 'open', tab: PLAN_GRAPH_TAB, group: 0 });
      expect(layout.focusedGroup).toBe(1);
      layout = reduceLayout(layout, { type: 'open', tab: PLANNER_TAB, group: 1 });
      expect(layout.focusedGroup).toBe(0);
      expect([titles(layout, 0), titles(layout, 1)]).toEqual([['Planner'], ['Graph']]);
    });

    it('comes back on its side of the split, and leaves none behind in a session without it', () => {
      let layout = run(s1, plan('s1'), activate(GRAPH), { type: 'split' }, s2);
      expect(layout.groups).toHaveLength(1);
      expect(front(layout)).toBe('Planner');
      layout = reduceLayout(layout, s1);
      expect([titles(layout, 0), titles(layout, 1)]).toEqual([['Planner'], ['Graph']]);
      expect(front(layout, 1)).toBe('Graph');
    });

    it('has no split to offer where Planner is all there is', () => {
      const layout = run(s1);
      expect(splitTo(layout, 0)).toBeUndefined();
      expect(reduceLayout(layout, { type: 'split' })).toBe(layout);
      expect(splitTo(run(s1, { type: 'open', tab: file('a') }), 0)).toBe('right');
    });

    it('numbers the tabs: Planner and Graph first wherever they are, the others from left to right', () => {
      const names = (layout: Layout): string[] => numberedTabs(layout).map(({ tab }) => tab.title);
      expect(names(run(s1, { type: 'open', tab: file('a') }))).toEqual(['Planner', 'a']);
      const split = run(s1, plan('s1'), { type: 'open', tab: file('a') }, { type: 'open', tab: file('b'), group: 1 }, activate(GRAPH), { type: 'split' });
      expect(titles(split, 1)).toEqual(['Graph', 'b']);
      expect(names(split)).toEqual(['Planner', 'Graph', 'a', 'b']);
    });

    it('goes to a tab by its number, 9 to the last, and nowhere by a number no tab has', () => {
      const go = (number: number): LayoutAction => ({ type: 'goTo', number });
      const layout = run(s1, plan('s1'), { type: 'open', tab: file('a') }, { type: 'open', tab: file('b'), group: 1 });
      expect(front(reduceLayout(layout, go(2)))).toBe('Graph');
      expect(reduceLayout(layout, go(3))).toMatchObject({ focusedGroup: 0 });
      expect(reduceLayout(reduceLayout(layout, go(1)), go(9))).toMatchObject({ focusedGroup: 1 });
      expect(reduceLayout(layout, go(5))).toBe(layout);
    });

    it('is seen when it is gone to by number: a drawer over it closes, and the plan panel stays as it was', () => {
      const layout = run(at(900), s1, plan('s1'), { type: 'drawer', drawer: 'plan' }, { type: 'goTo', number: 2 });
      expect(layout).toMatchObject({ drawer: undefined, planOpen: true });
      expect(front(layout)).toBe('Graph');
    });
  });

  it('has one Planner, one Graph for a session with a plan and no empty pane, whatever is done to the tabs', () => {
    for (let seed = 1; seed <= 150; seed += 1) {
      let at = seed * 7919;
      const next = (below: number): number => { at = (at * 48271) % 2147483647; return at % below; };
      const planned = new Set<string>();
      let layout = initialLayout(WIDE, { graphSessions: ['s2'] });
      for (let step = 0; step < 60; step += 1) {
        const group = next(2);
        const tabs = layout.groups[group]?.tabs ?? [];
        const key = tabs[next(Math.max(1, tabs.length))]?.key ?? 'none';
        const sessionId = `s${1 + next(3)}`;
        const actions: LayoutAction[] = [
          { type: 'open', tab: [file('a'), file('b'), PLAN_GRAPH_TAB, PLANNER_TAB][next(4)]!, group, preview: next(2) === 0 }, { type: 'activate', group, key }, { type: 'close', group, key }, { type: 'closeActive' },
          { type: 'move', group, key, to: next(4) }, { type: 'split' }, { type: 'split' }, { type: 'goTo', number: 1 + next(9) }, { type: 'cycle', delta: 1 }, { type: 'focusGroup', group }, { type: 'session', sessionId }, { type: 'plan', sessionId },
        ];
        const action = actions[next(actions.length)]!;
        if (action.type === 'plan') planned.add(action.sessionId);
        layout = reduceLayout(layout, action);
        const where = `${seed}, ${step}: ${JSON.stringify(action)}`;
        const kinds = layout.groups.flatMap(({ tabs: all }) => all.map(({ kind }) => kind));
        expect(kinds.filter((kind) => kind === 'planner'), where).toHaveLength(1);
        expect(kinds.filter((kind) => kind === 'plan-graph'), where).toHaveLength(layout.session !== undefined && planned.has(layout.session) ? 1 : 0);
        for (const one of layout.groups) {
          expect(activeTab(one), where).toBeDefined();
          expect(one.tabs.map(({ fixed }) => fixed), where).toEqual(one.tabs.map(({ fixed }) => fixed).sort((a, b) => Number(b) - Number(a)));
        }
        expect(layout.groups[layout.focusedGroup], where).toBeDefined();
      }
    }
  });

  it('keeps a file open once per view scope', () => {
    const inIntegration: TabRef = { ...file('a'), scope: { kind: 'integration', sessionId: 's1' } };
    const layout = run({ type: 'open', tab: file('a') }, { type: 'open', tab: inIntegration });
    expect(titles(layout)).toEqual(['Planner', 'a', 'a']);
  });
});
