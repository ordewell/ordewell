import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonStatus } from '../../../shared/bridge';
import type { TabRef } from '../api';
import { registerFrameCommands } from '../commands';
import { Frame } from '../Frame';
import { FrameProvider, FrameStore } from '../store';

const CONNECTED: DaemonStatus = { state: 'connected', port: 3700, owned: true, daemon: { version: '0.12.3', contract: 1 } };

let offs: Array<() => void> = [];
afterEach(() => { for (const off of offs) off(); offs = []; });

/** The frame reads the window's size on mount (useViewport), so a test sets it the way a window would. */
function sizeWindow(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
}
beforeEach(() => sizeWindow(1512, 982));

function mount(platform = 'linux', host?: string, workspace?: string): { store: FrameStore; persist: ReturnType<typeof vi.fn> } {
  const persist = vi.fn();
  const store = new FrameStore({
    workspace: workspace ?? '/work/acme', platform, viewport: { width: window.innerWidth, height: window.innerHeight }, persistLayout: persist,
    ...(host !== undefined ? { host } : {}),
  });
  const { api } = store;
  offs.push(
    registerFrameCommands(store),
    api.registerTabKind({ kind: 'planner', entry: 'textarea', render: () => <textarea aria-label="Message the planner" /> }),
    api.registerTabKind({ kind: 'plan-graph', entry: '[data-card]', render: () => <div><button type="button">Now</button>The graph<button type="button" data-card>#1</button></div> }),
    api.registerTabKind({ kind: 'file', entry: '[role="textbox"]', render: (tab) => <LateFile id={tab.id} /> }),
    api.registerTabKind({ kind: 'settings', render: () => <p>Settings page</p> }),
    api.registerSidebar({ activity: 'sessions', id: 'sessions', title: 'Sessions', render: () => <p>Session list</p> }),
    api.registerSidebar({ activity: 'explorer', id: 'files', title: 'Files', render: () => <p>File tree</p> }),
    api.registerPanel({ region: 'plan', id: 'plan', title: 'Plan', render: () => <p>The task list</p> }),
  );
  render(<FrameProvider value={store}><Frame daemon={CONNECTED} /></FrameProvider>);
  return { store, persist };
}

/** A file as its editor comes: the tab first, the text a moment later. */
function LateFile({ id }: { id: string }): JSX.Element {
  const [there, setThere] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setThere(true), 5); return () => clearTimeout(timer); }, []);
  return <div>Contents of {id}{there && <div role="textbox" tabIndex={0} aria-label={`Text of ${id}`} />}</div>;
}

const file = (id: string): TabRef => ({ kind: 'file', id, title: id });
const tabs = (): string[] => within(screen.getByRole('tablist', { name: 'Editor tabs' })).getAllByRole('tab').map((tab) => tab.textContent ?? '');
const views = (): HTMLElement => screen.getByRole('tablist', { name: 'Views' });

describe('the frame', () => {
  it('draws its landmarks, with every icon button named', () => {
    mount();
    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.getByRole('main', { name: 'Centre' })).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Plan' })).toHaveTextContent('The task list');
    expect(screen.getByRole('navigation', { name: 'Sessions' })).toHaveTextContent('Session list');
    expect(screen.getByRole('contentinfo')).toHaveTextContent('Daemon v0.12.3');
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
    for (const button of screen.getAllByRole('button')) expect(button).toHaveAccessibleName();
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('acme');
  });

  it('keeps Needs you, the primary action and More actions in the title bar', () => {
    const { store } = mount();
    act(() => store.api.setPrimaryAction({ label: 'Run plan', run: () => {} }));
    const title = screen.getByRole('banner');
    expect(within(title).getByRole('button', { name: 'Needs you' })).toBeInTheDocument();
    expect(within(title).getByRole('button', { name: 'Run plan' })).toBeInTheDocument();
    fireEvent.click(within(title).getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menuitem', { name: 'Reset layout' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'New window' })).toBeInTheDocument();
  });

  it('puts focus on the ⋯ menu\'s first drawn item, past a scope chip the bar has room for, and closes on Escape', () => {
    const { store } = mount();
    offs.push(store.api.registerSlot({ slot: 'title.scope', id: 'scope', render: () => <button type="button">This session</button> }));
    // What the stylesheet does above its breakpoint: the menu's copy of the chip is not drawn.
    const drawn = vi.fn(function (this: HTMLElement) { return !this.closest('.frame-more-scope'); });
    HTMLElement.prototype.checkVisibility = drawn;
    try {
      const more = within(screen.getByRole('banner')).getByRole('button', { name: 'More actions' });
      fireEvent.click(more);
      expect(screen.getByRole('menuitem', { name: /in Explorer/ })).toHaveFocus();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      expect(screen.queryByRole('menu', { name: 'More actions' })).not.toBeInTheDocument();
      expect(more).toHaveFocus();
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'checkVisibility');
    }
  });
});

describe('activity switching', () => {
  it('switches the sidebar, marks the selected view, and hides the sidebar on a second click', () => {
    mount();
    const sessions = within(views()).getByRole('tab', { name: 'Sessions' });
    const explorer = within(views()).getByRole('tab', { name: 'Explorer' });
    expect(sessions).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(explorer);
    expect(explorer).toHaveAttribute('aria-selected', 'true');
    expect(sessions).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('navigation', { name: 'Explorer' })).toHaveTextContent('File tree');
    expect(screen.queryByText('Session list')).not.toBeInTheDocument();

    fireEvent.click(explorer);
    expect(screen.queryByRole('navigation', { name: 'Explorer' })).not.toBeInTheDocument();
    expect(explorer).toHaveAttribute('aria-selected', 'false');
  });

  it('switches by shortcut, and hides the sidebar on the same shortcut again', () => {
    mount();
    expect(within(views()).getByRole('tab', { name: 'Changes' })).toHaveAttribute('title', 'Changes (Alt+3)');
    fireEvent.keyDown(window, { key: '3', code: 'Digit3', altKey: true });
    expect(screen.getByRole('navigation', { name: 'Changes' })).toHaveTextContent('Nothing here yet.');
    fireEvent.keyDown(window, { key: '3', code: 'Digit3', altKey: true });
    expect(screen.queryByRole('navigation', { name: 'Changes' })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true });
    expect(screen.getByRole('navigation', { name: 'Changes' })).toBeInTheDocument();
  });

  it('opens the sidebar as a drawer over the centre in a narrow window, and Escape closes it', () => {
    sizeWindow(1100, 800);
    mount();
    expect(screen.queryByRole('navigation', { name: 'Sessions' })).not.toBeInTheDocument();
    fireEvent.click(within(views()).getByRole('tab', { name: 'Sessions' }));
    expect(screen.getByRole('navigation', { name: 'Sessions' })).toHaveClass('frame-drawer');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('navigation', { name: 'Sessions' })).not.toBeInTheDocument();
  });

  it('leaves a drawer open when a control inside already used the Escape (a task chat taking back a queued message)', () => {
    sizeWindow(900, 800);
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Show the plan' }));
    const used = (event: KeyboardEvent): void => event.preventDefault();
    document.body.addEventListener('keydown', used);
    try {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
      expect(screen.getByRole('complementary', { name: 'Plan' })).toBeInTheDocument();
    } finally {
      document.body.removeEventListener('keydown', used);
    }
  });

  it('moves focus into a drawer as it opens and back to its opener as Escape closes it', () => {
    sizeWindow(900, 800);
    mount();
    const opener = screen.getByRole('button', { name: 'Show the plan' });
    opener.focus();
    fireEvent.click(opener);
    const drawer = screen.getByRole('complementary', { name: 'Plan' });
    expect(drawer).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(screen.queryByRole('complementary', { name: 'Plan' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(opener);
  });

  it('opens Settings as a tab from the gear', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('tab', { name: /Settings/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Settings page');
  });
});

describe('the plan panel', () => {
  it('goes to the Graph on G and on Mod+Shift+G, and has no button for it', () => {
    const { store } = mount();
    const plan = screen.getByRole('complementary', { name: 'Plan' });
    const toGraph = [
      () => fireEvent.keyDown(within(plan).getByRole('button', { name: 'Collapse the plan panel' }), { key: 'g', code: 'KeyG' }),
      () => fireEvent.keyDown(window, { key: 'G', code: 'KeyG', ctrlKey: true, shiftKey: true }),
    ];
    // Before there is a plan there is nowhere to go.
    for (const go of toGraph) go();
    expect(tabs()).toEqual(['Planner']);
    act(() => store.api.sessionHasPlan('s1'));
    for (const go of toGraph) {
      act(() => store.api.openTab({ kind: 'planner', id: 'planner', title: 'Planner' }));
      go();
      expect(screen.getByRole('tab', { name: 'Graph' })).toHaveAttribute('aria-selected', 'true');
    }
    expect(within(plan).queryByRole('button', { name: /graph/i })).not.toBeInTheDocument();
  });

  it('collapses to the rail and expands again, and keeps the choice', () => {
    const { persist } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse the plan panel' }));
    expect(screen.queryByRole('complementary', { name: 'Plan' })).not.toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Plan, collapsed' })).toBeInTheDocument();
    expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({ planOpen: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand the plan panel' }));
    expect(screen.getByRole('complementary', { name: 'Plan' })).toHaveTextContent('The task list');
  });

  // UI audit F2: a view drawn anew says "No plan yet" until its host replays the plan to it.
  it('keeps its view mounted as the window widens past the dock, opens it as a drawer, and collapses it', () => {
    sizeWindow(900, 800);
    const { store } = mount();
    let mounts = 0;
    function Counted(): JSX.Element {
      useEffect(() => { mounts += 1; }, []);
      return <p>The counted list</p>;
    }
    act(() => { store.api.registerPanel({ region: 'plan', id: 'plan', title: 'Plan', render: () => <Counted /> }); });
    expect(mounts).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Show the plan' }));
    expect(screen.getByRole('complementary', { name: 'Plan' })).toHaveTextContent('The counted list');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    sizeWindow(1512, 982);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(screen.getByRole('complementary', { name: 'Plan' })).toHaveTextContent('The counted list');
    fireEvent.click(screen.getByRole('button', { name: 'Collapse the plan panel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand the plan panel' }));
    expect(mounts).toBe(1);
  });

  it('is a rail with counts in a narrow window, whose count opens the plan over the centre', () => {
    sizeWindow(900, 800);
    const { store } = mount();
    act(() => store.api.setPlanProgress({ done: 1, total: 4, started: true, counts: { all: 4, 'needs-you': 0, running: 1, next: 2, done: 1, subplanners: 0 } }));
    expect(screen.queryByRole('complementary', { name: 'Plan' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Running, 1' }));
    const drawer = screen.getByRole('complementary', { name: 'Plan' });
    expect(within(drawer).getByRole('button', { name: 'Running, 1' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close the plan' }));
    expect(screen.queryByRole('complementary', { name: 'Plan' })).not.toBeInTheDocument();
  });
});

describe('the Graph tab', () => {
  it('appears with the first plan, says its key and that it is pinned, and takes neither the front nor the keyboard', () => {
    const { store } = mount('darwin');
    const box = screen.getByRole('textbox', { name: 'Message the planner' });
    box.focus();
    act(() => store.api.sessionHasPlan('s1'));
    expect(tabs()).toEqual(['Planner', 'Graph']);
    expect(box).toHaveFocus();
    expect(screen.getByRole('tab', { name: 'Planner' })).toHaveAttribute('aria-selected', 'true');
    const graph = screen.getByRole('tab', { name: 'Graph' });
    expect(graph).toHaveAttribute('title', 'Graph (⌘2)');
    expect(graph).toHaveAccessibleDescription('pinned');
    expect(graph).toHaveAttribute('draggable', 'false');
    expect(screen.queryByRole('button', { name: 'Close Graph' })).not.toBeInTheDocument();
    fireEvent.keyDown(graph, { key: 'Delete' });
    expect(tabs()).toEqual(['Planner', 'Graph']);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('is drawn only while it is shown: the Planner alone keeps what it holds', () => {
    const { store } = mount();
    act(() => store.api.sessionHasPlan('s1'));
    expect(screen.queryByText('The graph')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Graph' }));
    expect(screen.getByRole('tabpanel')).toHaveTextContent('The graph');
    fireEvent.click(screen.getByRole('tab', { name: 'Planner' }));
    expect(screen.queryByText('The graph')).not.toBeInTheDocument();
  });

  it('stands beside the Planner by the split button, once, and its pane\'s button takes it back', () => {
    const { store } = mount();
    // The planner alone has nothing to put beside it.
    expect(screen.queryByRole('button', { name: 'Split right' })).not.toBeInTheDocument();
    act(() => store.api.sessionHasPlan('s1'));
    fireEvent.click(screen.getByRole('button', { name: 'Split right' }));
    expect(screen.getAllByRole('tab', { name: 'Graph' })).toHaveLength(1);
    expect(screen.getAllByRole('tabpanel').map((panel) => panel.textContent)).toEqual(['', 'NowThe graph#1']);
    expect(screen.queryByRole('button', { name: 'Split right' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Move Graph left' }));
    expect(tabs()).toEqual(['Planner', 'Graph']);
    expect(screen.queryByRole('tablist', { name: 'Editor tabs, right group' })).not.toBeInTheDocument();
  });

  it('keeps both fixed tabs out of what scrolls', () => {
    const { store } = mount();
    act(() => { store.api.sessionHasPlan('s1'); store.api.openTab(file('a.ts')); });
    const scroller = document.querySelector('.frame-tabs')!;
    expect(screen.getAllByRole('tab', { selected: undefined }).filter((tab) => scroller.contains(tab)).map((tab) => tab.textContent)).toEqual(['a.ts']);
  });
});

describe('the number keys', () => {
  const press = (digit: number, init: KeyboardEventInit = {}): void => {
    fireEvent.keyDown(document.activeElement ?? window, { key: String(digit), code: `Digit${digit}`, ctrlKey: true, ...init });
  };
  const shown = (): string => screen.getAllByRole('tab', { selected: true }).filter((tab) => tab.closest('.frame-tabs-head')).map((tab) => tab.textContent).join('|');

  it('go to the tabs from left to right, 9 to the last, and by one no tab has nowhere', () => {
    const { store } = mount();
    act(() => { store.api.openTab(file('a.ts')); store.api.openTab(file('b.ts')); });
    press(2);
    expect(shown()).toBe('a.ts');
    act(() => store.api.sessionHasPlan('s1'));
    press(2);
    expect(shown()).toBe('Graph');
    press(4);
    expect(shown()).toBe('b.ts');
    press(5);
    expect(shown()).toBe('b.ts');
    press(1);
    expect(shown()).toBe('Planner');
    press(9);
    expect(shown()).toBe('b.ts');
    press(3, { code: 'Numpad3' });
    expect(shown()).toBe('a.ts');
  });

  it('leave a half-typed message as it is, and the keyboard where one goes on', async () => {
    const { store } = mount();
    act(() => { store.api.sessionHasPlan('s1'); store.api.openTab(file('a.ts')); });
    press(1);
    const box = screen.getByRole('textbox', { name: 'Message the planner' });
    await waitFor(() => expect(box).toHaveFocus());
    fireEvent.change(box, { target: { value: 'half-typed' } });
    press(2);
    // On a card, not on the first button of the strip above them.
    await waitFor(() => expect(screen.getByRole('button', { name: '#1' })).toHaveFocus());
    press(3);
    // The editor comes after its tab: the keyboard waits for it.
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Text of a.ts' })).toHaveFocus());
    press(1);
    await waitFor(() => expect(box).toHaveFocus());
    expect(box).toHaveValue('half-typed');
  });

  it('do nothing under the command palette, which does not list them', () => {
    const { store } = mount();
    act(() => store.api.sessionHasPlan('s1'));
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    press(2);
    expect(shown()).toBe('Planner');
    const listed = screen.getAllByRole('option').map((option) => option.textContent);
    expect(listed.filter((text) => /tab \d|Ctrl\+\d/.test(text ?? ''))).toEqual([]);
    expect(listed).toContain('Show ExplorerAlt+2');
    expect(listed).toContain('Go to the graphCtrl+Shift+G');
  });
});

describe('tabs', () => {
  it('pins the Planner first: selected, and with no close button', () => {
    mount();
    expect(tabs()).toEqual(['Planner']);
    expect(screen.getByRole('tab', { name: /Planner/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('button', { name: 'Close Planner' })).not.toBeInTheDocument();
    expect(screen.getByRole('tabpanel')).toContainElement(screen.getByRole('textbox', { name: 'Message the planner' }));
  });

  it('goes back to the planner on Mod+L, from any tab', () => {
    const { store } = mount();
    act(() => store.api.openTab(file('a.ts')));
    fireEvent.keyDown(window, { key: 'l', code: 'KeyL', ctrlKey: true });
    expect(screen.getByRole('tab', { name: /Planner/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps the Planner drawn, its draft and all, across a look at another tab', () => {
    const { store } = mount();
    const box = screen.getByRole('textbox', { name: 'Message the planner' });
    fireEvent.change(box, { target: { value: 'half-typed draft' } });
    act(() => store.api.openTab(file('a.ts')));
    fireEvent.click(screen.getByRole('tab', { name: /Planner/ }));
    expect(screen.getByRole('textbox', { name: 'Message the planner' })).toBe(box);
    expect(box).toHaveValue('half-typed draft');
  });

  it('scrolls a tab opened past the strip\'s edge into view', () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const { store } = mount();
    act(() => store.api.openTab(file('a.ts')));
    expect(scrolled.mock.contexts.at(-1)).toBe(screen.getByRole('tab', { name: /a\.ts/ }));
  });

  it('brings the active tab back into view when the strip narrows', () => {
    const resized: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resized.push(callback); }
      observe(): void {}
      disconnect(): void {}
    });
    try {
      const scrolled = vi.fn();
      Element.prototype.scrollIntoView = scrolled;
      const { store } = mount();
      act(() => store.api.openTab(file('a.ts')));
      scrolled.mockClear();
      act(() => { for (const callback of resized) callback(); });
      expect(scrolled.mock.contexts).toContain(screen.getByRole('tab', { name: /a\.ts/ }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('scrolls the strip sideways on a wheel, and fades each edge with tabs past it', () => {
    const { store } = mount();
    act(() => store.api.openTab(file('a.ts')));
    const strip = document.querySelector('.frame-tabs')!;
    Object.defineProperties(strip, { clientWidth: { configurable: true, value: 300 }, scrollWidth: { configurable: true, value: 900 } });
    fireEvent.scroll(strip);
    expect(strip).toHaveClass('frame-tabs-past-end');
    expect(strip).not.toHaveClass('frame-tabs-past-start');

    fireEvent.wheel(strip, { deltaY: 120 });
    expect(strip.scrollLeft).toBe(120);
    fireEvent.scroll(strip);
    expect(strip).toHaveClass('frame-tabs-past-start');
    expect(strip).toHaveClass('frame-tabs-past-end');
  });

  it('replaces a preview with the next one, and keeps a tab on a double click', () => {
    const { store } = mount();
    act(() => store.api.openTab(file('a.ts'), { preview: true }));
    act(() => store.api.openTab(file('b.ts'), { preview: true }));
    expect(tabs()).toEqual(['Planner', 'b.ts']);
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Contents of b.ts');

    fireEvent.doubleClick(screen.getByRole('tab', { name: /b\.ts/ }));
    act(() => store.api.openTab(file('c.ts'), { preview: true }));
    expect(tabs()).toEqual(['Planner', 'b.ts', 'c.ts']);
    expect(screen.getByRole('tab', { name: /c\.ts/ })).toHaveClass('frame-tab-preview');
    expect(screen.getByRole('tab', { name: /b\.ts/ })).not.toHaveClass('frame-tab-preview');
  });

  it('closes by its button and by Mod+W, never the Planner tab', () => {
    const { store } = mount();
    act(() => store.api.openTab(file('a.ts')));
    act(() => store.api.openTab(file('b.ts')));
    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }));
    expect(tabs()).toEqual(['Planner', 'b.ts']);
    fireEvent.keyDown(window, { key: 'w', code: 'KeyW', ctrlKey: true });
    expect(tabs()).toEqual(['Planner']);
    fireEvent.keyDown(window, { key: 'w', code: 'KeyW', ctrlKey: true });
    expect(tabs()).toEqual(['Planner']);
  });

  it('splits right into a second group, opens beside into the other, and drops a group left empty', () => {
    const { store } = mount();
    act(() => store.api.openTab(file('a.ts')));
    fireEvent.click(screen.getByRole('button', { name: 'Split right' }));
    const right = screen.getByRole('tablist', { name: 'Editor tabs, right group' });
    expect(within(right).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['a.ts']);
    act(() => store.api.openTab(file('b.ts'), { beside: true }));
    expect(tabs()).toEqual(['Planner', 'a.ts', 'b.ts']);
    // Closed everywhere it is open: the right group, left empty, goes.
    act(() => store.api.closeTab(file('a.ts')));
    expect(tabs()).toEqual(['Planner', 'b.ts']);
    expect(screen.queryByRole('tablist', { name: 'Editor tabs, right group' })).not.toBeInTheDocument();
  });

  it('moves between tabs with the arrows, reorders with Mod+Shift+arrow, and closes with Delete', async () => {
    const { store } = mount();
    act(() => store.api.openTab(file('a.ts')));
    act(() => store.api.openTab(file('b.ts')));
    const b = screen.getByRole('tab', { name: /b\.ts/ });
    b.focus();
    fireEvent.keyDown(b, { key: 'ArrowLeft' });
    const a = screen.getByRole('tab', { name: /a\.ts/ });
    expect(a).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(a).toHaveFocus());
    expect(a).toHaveAttribute('tabindex', '0');
    expect(b).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(a, { key: 'ArrowRight', ctrlKey: true, shiftKey: true });
    expect(tabs()).toEqual(['Planner', 'b.ts', 'a.ts']);

    fireEvent.keyDown(screen.getByRole('tab', { name: /a\.ts/ }), { key: 'Delete' });
    expect(tabs()).toEqual(['Planner', 'b.ts']);
    await waitFor(() => expect(screen.getByRole('tab', { name: /b\.ts/ })).toHaveFocus());
  });

  it('reorders by drag and drop', () => {
    const { store } = mount();
    act(() => store.api.openTab(file('a.ts')));
    act(() => store.api.openTab(file('b.ts')));
    const data = new Map<string, string>();
    const dataTransfer = {
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? '',
      get types() { return [...data.keys()]; },
      effectAllowed: 'move',
      dropEffect: 'move',
    };
    fireEvent.dragStart(screen.getByRole('tab', { name: /b\.ts/ }), { dataTransfer });
    fireEvent.dragOver(screen.getByRole('tab', { name: /a\.ts/ }), { dataTransfer });
    fireEvent.drop(screen.getByRole('tab', { name: /a\.ts/ }), { dataTransfer });
    expect(tabs()).toEqual(['Planner', 'b.ts', 'a.ts']);
  });
});

describe('the command palette', () => {
  it('opens on Mod+K, filters, runs the chosen command on Enter, and closes', () => {
    const { store } = mount('darwin');
    const ran = vi.fn();
    act(() => { offs.push(store.api.registerCommand({ id: 'git.fetch', title: 'Fetch from remote', run: ran })); });
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true });
    const input = screen.getByRole('combobox', { name: 'Search commands' });
    expect(input).toHaveFocus();
    expect(screen.getByRole('option', { name: /Toggle sidebar/ })).toHaveTextContent('⌘B');

    fireEvent.change(input, { target: { value: 'fetch rem' } });
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Fetch from remote']);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(ran).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument();
  });

  it('lists New window with its menu chord, runs it from the palette, and binds no key of its own', () => {
    const { store } = mount('darwin');
    const open = vi.spyOn(store.projects, 'newWindow');
    fireEvent.keyDown(window, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true });
    expect(open).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true });
    const input = screen.getByRole('combobox', { name: 'Search commands' });
    fireEvent.change(input, { target: { value: 'new window' } });
    expect(screen.getByRole('option', { name: /New window/ })).toHaveTextContent('⇧⌘N');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(open).toHaveBeenCalledOnce();
  });

  it('lists a command for each theme and saves the one chosen', async () => {
    const set = vi.fn(async () => ({}));
    Object.defineProperty(window, 'ordewell', { configurable: true, value: { prefs: { get: vi.fn(), set } } });
    mount();
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    const input = screen.getByRole('combobox', { name: 'Search commands' });
    fireEvent.change(input, { target: { value: 'theme' } });
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Theme: Dark', 'Theme: Light', 'Theme: System']);

    fireEvent.change(input, { target: { value: 'theme: light' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(set).toHaveBeenCalledWith('theme', 'light'));
  });

  it('moves the choice with the arrows and says when nothing matches', () => {
    mount();
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    const input = screen.getByRole('combobox');
    const [first, second] = screen.getAllByRole('option');
    expect(first).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(second).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', second.id);
    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(screen.getByText('No command matches.')).toBeInTheDocument();
  });

  it('gives focus back on Escape', () => {
    mount();
    const explorer = within(views()).getByRole('tab', { name: 'Explorer' });
    explorer.focus();
    fireEvent.keyDown(explorer, { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(screen.getByRole('combobox')).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(explorer).toHaveFocus();
  });

  it('leaves out a command while it is disabled', () => {
    const { store } = mount();
    let ready = false;
    act(() => { offs.push(store.api.registerCommand({ id: 'session.merge', title: 'Merge all', enabled: () => ready, run: () => {} })); });
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'merge' } });
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
    ready = true;
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'merge' } });
    expect(screen.getByRole('option', { name: 'Merge all' })).toBeInTheDocument();
  });
});

describe('panels, banners and the title bar', () => {
  it('toggles the terminal on Ctrl+` and hides it from its button', () => {
    mount('darwin');
    expect(screen.queryByRole('region', { name: 'Terminal' })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: '`', code: 'Backquote', ctrlKey: true });
    expect(screen.getByRole('region', { name: 'Terminal' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hide terminal' }));
    expect(screen.queryByRole('region', { name: 'Terminal' })).not.toBeInTheDocument();
  });

  it('opens the terminal from the activity bar button, outside the Views tablist', () => {
    mount('darwin');
    const toggle = screen.getByRole('button', { name: 'Toggle terminal' });
    expect(toggle).toHaveAttribute('title', 'Toggle terminal (⌃`)');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(within(views()).queryByRole('button', { name: 'Toggle terminal' })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByRole('region', { name: 'Terminal' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Toggle terminal' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Hide terminal' })).toHaveAttribute('title', 'Hide terminal (Ctrl+`)');
  });

  it('resizes a pane from the keyboard and keeps the size', () => {
    const { persist } = mount();
    const sash = screen.getByRole('separator', { name: 'Resize sidebar' });
    fireEvent.keyDown(sash, { key: 'ArrowRight' });
    expect(sash).toHaveAttribute('aria-valuenow', '276');
    expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({ sidebar: 276, sidebarOpen: true }));
    fireEvent.keyDown(sash, { key: 'Home' });
    expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({ sidebar: 200 }));
  });

  it('bounds the plan panel so the centre keeps its minimum', () => {
    mount();
    const sash = screen.getByRole('separator', { name: 'Resize plan panel' });
    expect(sash).toHaveAttribute('aria-valuenow', '360');
    fireEvent.keyDown(sash, { key: 'ArrowLeft' });
    expect(sash).toHaveAttribute('aria-valuenow', '376');
    fireEvent.keyDown(sash, { key: 'End' });
    // 1512 wide: 52 activity bar, 260 sidebar and a 560 centre leave the plan 640, past its own 560.
    expect(sash).toHaveAttribute('aria-valuenow', '560');
  });

  it('shows a banner, says its title once, and runs its action', async () => {
    const { store } = mount();
    const retry = vi.fn();
    let dismiss = (): void => {};
    act(() => { dismiss = store.api.showBanner({ id: 'daemon', tone: 'warning', title: 'Reconnecting', actions: [{ label: 'Retry now', run: retry }] }); });
    expect(screen.getByRole('heading', { name: 'Reconnecting' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting');
    fireEvent.click(screen.getByRole('button', { name: 'Retry now' }));
    expect(retry).toHaveBeenCalledOnce();
    await act(async () => { await Promise.resolve(); });
    act(() => dismiss());
    expect(screen.queryByRole('heading', { name: 'Reconnecting' })).not.toBeInTheDocument();
  });

  it('gives a banner nobody else can close a Dismiss, and none to one that stands until it stops being true', () => {
    const { store } = mount();
    let close = (): void => {};
    act(() => {
      close = store.api.showBanner({ id: 'said', tone: 'warning', title: 'Something went wrong' });
      store.api.showBanner({ id: 'link', tone: 'warning', title: 'Reconnecting', standing: true });
    });
    const region = (name: string) => within(screen.getByRole('region', { name }));
    expect(region('Reconnecting').queryByRole('button')).not.toBeInTheDocument();
    fireEvent.click(region('Something went wrong').getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('region', { name: 'Something went wrong' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Reconnecting' })).toBeInTheDocument();
    act(() => close());
  });

  it('closes a banner it gave a Dismiss by the function it answered with', () => {
    const { store } = mount();
    let close = (): void => {};
    act(() => { close = store.api.showBanner({ id: 'said', tone: 'warning', title: 'Something went wrong' }); });
    act(() => close());
    expect(screen.queryByRole('region', { name: 'Something went wrong' })).not.toBeInTheDocument();
  });

  it('badges Needs you and runs the primary action', () => {
    const { store } = mount();
    const go = vi.fn();
    act(() => { store.api.setNeedsYouCount(3); store.api.setPrimaryAction({ label: 'Run plan', run: go }); });
    expect(screen.getByRole('button', { name: 'Needs you, 3' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Run plan' }));
    expect(go).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Needs you, 3' }));
    expect(screen.getByRole('dialog', { name: 'Needs you' })).toHaveTextContent('Nothing needs you.');
    expect(within(views()).getByRole('tab', { name: 'Sessions, 3 need you' })).toBeInTheDocument();
  });

  it('folds an empty Needs you section to its header with a 0, and opens it when something waits (W7)', () => {
    let waiting = 0;
    const { store } = mount();
    act(() => { offs.push(store.api.registerSidebar({ activity: 'sessions', id: 'needs-you', title: 'Needs you', order: 0, collapsible: true, count: () => waiting, render: () => <p>The waits</p> })); });
    const toggle = (): HTMLElement => screen.getByRole('button', { name: /^Needs you\s*\(\d+\)$/ });
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(toggle()).toHaveTextContent('(0)');
    expect(screen.queryByText('The waits')).not.toBeInTheDocument();

    waiting = 2;
    act(() => store.api.setNeedsYouCount(2));
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('The waits')).toBeInTheDocument();
  });
});

describe('a window on another machine (ADR-0084)', () => {
  it('says which machine in the title bar', () => {
    mount('linux', 'devbox');
    expect(screen.getByRole('banner')).toHaveTextContent('On devbox');
  });

  it('says a Windows machine is a preview', () => {
    mount('linux', 'winbox', 'C:\\work\\acme');
    expect(screen.getByRole('banner')).toHaveTextContent('On winbox (preview)');
  });

  it('offers the terminal, which main opens on that machine', () => {
    const { store } = mount('linux', 'devbox');
    expect(screen.getByRole('button', { name: 'Toggle terminal' })).toBeInTheDocument();
    expect(store.getSnapshot().commands.some((command) => command.id === 'terminal.toggle')).toBe(true);
  });

  it('keeps the terminal in a window on this machine', () => {
    mount();
    expect(screen.getByRole('button', { name: 'Toggle terminal' })).toBeInTheDocument();
    expect(screen.queryByText('On devbox')).toBeNull();
  });
});

describe('the command palette\'s list', () => {
  it('keeps the chosen command in view as the arrow keys move it', () => {
    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this.id); });
    offs.push(() => vi.restoreAllMocks());
    const { store } = mount();
    act(() => store.setOverlay('palette'));
    const input = screen.getByRole('combobox', { name: 'Search commands' });
    const options = screen.getAllByRole('option');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(scrolled.at(-1)).toBe(options.at(-1)!.id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(scrolled.at(-1)).toBe(options[0]!.id);

    // The pointer is already on what it chooses, so the list stays still under it.
    const before = scrolled.length;
    fireEvent.mouseMove(options[1]!);
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    expect(scrolled).toHaveLength(before);
  });

  it('starts at the top again when the search changes', () => {
    const { store } = mount();
    act(() => store.setOverlay('palette'));
    const list = screen.getByRole('listbox', { name: 'Commands' });
    list.scrollTop = 200;
    fireEvent.change(screen.getByRole('combobox', { name: 'Search commands' }), { target: { value: 'o' } });
    expect(list.scrollTop).toBe(0);
  });
});
