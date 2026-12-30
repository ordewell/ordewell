import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RUNNER_IDS } from '@ordewell/core/plan-utils';
import { patient } from '@ordewell/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonCallResult, DaemonStatus, OrdewellBridge, RecentWorkspace, TerminalEvent, TerminalOpenResult, TerminalOpenSpec, UpdateCheckOutcome, UpdateState } from '../../../shared/bridge';
import { Welcome } from '../../Welcome';

vi.mock('../../views/terminal/xterm', async () => (await import('../../test/xtermMock')).fakeXtermModule());

type Route = (params?: Record<string, string>) => Promise<DaemonCallResult>;

const CONNECTED: DaemonStatus = { state: 'connected', port: 7878, owned: true, daemon: { version: '0.4.0', contract: 3 } };
const ok = (data: unknown): Promise<DaemonCallResult> => Promise.resolve({ ok: true, status: 200, data });

function recent(over: Partial<RecentWorkspace> = {}): RecentWorkspace {
  return {
    path: '/Users/me/code/acme',
    name: 'acme',
    displayPath: '~/code/acme',
    openedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    missing: false,
    ...over,
  };
}

interface Bridge {
  app: Record<string, ReturnType<typeof vi.fn>>;
  daemon: Record<string, ReturnType<typeof vi.fn>>;
  shell: Record<string, ReturnType<typeof vi.fn>>;
  terminal: {
    open: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    resize: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    openLink: ReturnType<typeof vi.fn>;
  };
}

/**
 * The welcome window's slice of `window.ordewell`. Routes not given answer
 * 404, as a daemon would for a session nobody holds.
 */
function installBridge({ recents = [], routes = {}, platform = 'darwin' }: {
  recents?: RecentWorkspace[] | Promise<RecentWorkspace[]>;
  routes?: Record<string, Route>;
  platform?: string;
} = {}): Bridge & { changeRecents(next: RecentWorkspace[]): void } {
  let stored = recents;
  const recentsListeners = new Set<() => void>();
  const terminal: Bridge['terminal'] = {
    open: vi.fn(async (spec: TerminalOpenSpec, onEvent: (event: TerminalEvent) => void): Promise<TerminalOpenResult> => {
      void spec;
      void onEvent;
      return { ok: true, id: 7, cwd: '/home/me', shell: 'codex' };
    }),
    write: vi.fn(async () => undefined),
    resize: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    openLink: vi.fn(async () => ({ ok: true })),
  };
  const bridge: Bridge = {
    app: {
      info: vi.fn(() => Promise.resolve({ version: '0.4.0', contract: 3, platform, theme: 'dark' })),
      context: vi.fn(() => Promise.resolve({ kind: 'welcome' })),
      recentWorkspaces: vi.fn(() => Promise.resolve(stored)),
      openWorkspace: vi.fn(() => Promise.resolve(undefined)),
      forgetWorkspace: vi.fn(async (path: string) => {
        stored = (await stored).filter((entry) => entry.path !== path);
        return stored;
      }),
      unforgetWorkspace: vi.fn(() => Promise.resolve(recents)),
      rememberRecent: vi.fn(() => Promise.resolve()),
      openDroppedFolder: vi.fn(() => Promise.resolve({ ok: true })),
      onMenuCommand: vi.fn(() => () => undefined),
      onRecentsChange: vi.fn((cb: () => void) => { recentsListeners.add(cb); return () => { recentsListeners.delete(cb); }; }),
    },
    daemon: {
      call: vi.fn((route: string, params?: Record<string, string>) => {
        const handler = routes[route];
        return handler ? handler(params) : Promise.resolve({ ok: false, status: 404, error: 'HTTP 404' });
      }),
      retry: vi.fn(() => Promise.resolve({ ok: true })),
      restart: vi.fn(() => Promise.resolve({ ok: true })),
      start: vi.fn(() => Promise.resolve({ ok: true })),
    },
    shell: { openExternal: vi.fn(() => Promise.resolve()) },
    terminal,
  };
  Object.defineProperty(window, 'ordewell', { value: bridge as unknown as OrdewellBridge, configurable: true, writable: true });
  return {
    ...bridge,
    changeRecents(next) {
      stored = next;
      for (const cb of [...recentsListeners]) cb();
    },
  };
}

const RUNNERS = {
  runners: [
    { id: 'claude-code', enabled: true, version: '1.4.2', auth: { state: 'signed-in' } },
    {
      id: 'codex', enabled: true,
      auth: {
        state: 'signed-out', loginCommand: ['codex', 'login'],
        signIn: { runner: 'codex', label: 'Codex', login: ['codex', 'login'] },
      },
    },
  ],
};

const KEYED_RUNNERS = {
  runners: [
    ...RUNNERS.runners,
    {
      id: 'gemini-cli', enabled: true,
      auth: { state: 'signed-out', signIn: { runner: 'gemini-cli', label: 'Gemini CLI', key: { provider: 'google', label: 'Google Gemini' } } },
    },
  ],
};

function section(name: string): HTMLElement {
  const heading = screen.getByRole('heading', { name });
  const found = heading.closest('section');
  if (!found) throw new Error(`no section for ${name}`);
  return found;
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Welcome: Check for Updates… with no project open', () => {
  const state = { current: '1.2.0', method: 'download' as const, updater: { phase: 'idle' as const } };

  function withUpdates(outcome: UpdateCheckOutcome, found: Partial<UpdateState> = {}): { choose(command: string): void; update: Record<string, ReturnType<typeof vi.fn>> } {
    const bridge = installBridge();
    const chosen = new Set<(command: string) => void>();
    bridge.app.onMenuCommand = vi.fn((cb: (command: string) => void) => { chosen.add(cb); return () => { chosen.delete(cb); }; });
    const update = {
      state: vi.fn(async () => ({ ...state, ...found })),
      onChange: vi.fn(() => () => undefined),
      check: vi.fn(async () => outcome),
      download: vi.fn(async () => undefined),
    };
    Object.assign(window.ordewell, { update });
    return { choose: (command) => act(() => { for (const cb of [...chosen]) cb(command); }), update };
  }

  it('says so when this is the latest version, as a project window does, and OK puts it away', async () => {
    const { choose } = withUpdates({ kind: 'up-to-date' });
    render(<Welcome status={CONNECTED} />);
    choose('update.check');
    expect(await screen.findByRole('heading', { name: "You're up to date" })).toBeInTheDocument();
    expect(await screen.findByText('Ordewell 1.2.0 is the latest version.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: "You're up to date" })).toBeNull());
  });

  it('offers a newer version it finds, and says when it could not look', async () => {
    const newer = withUpdates({ kind: 'available', latest: '1.3.0' }, { latest: '1.3.0' });
    const { unmount } = render(<Welcome status={CONNECTED} />);
    newer.choose('update.check');
    expect(await screen.findByRole('heading', { name: 'Ordewell 1.3.0 is available. You have 1.2.0.' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument();
    unmount();

    const failing = withUpdates({ kind: 'failed', message: 'No answer from the server.' });
    render(<Welcome status={CONNECTED} />);
    failing.choose('update.check');
    expect(await screen.findByText('No answer from the server.')).toBeInTheDocument();
  });

  it('stays quiet until asked, whatever is known and whatever else the menu runs', async () => {
    const { choose, update } = withUpdates({ kind: 'up-to-date' }, { latest: '1.3.0' });
    render(<Welcome status={CONNECTED} />);
    await screen.findByText('Ordewell 0.4.0');
    choose('layout.reset');
    expect(update.check).not.toHaveBeenCalled();
    expect(screen.queryByText(/is available/)).toBeNull();
  });

  it('answers at once in a window opened for the question', async () => {
    withUpdates({ kind: 'up-to-date' });
    render(<Welcome status={CONNECTED} checkUpdates />);
    expect(await screen.findByRole('heading', { name: "You're up to date" })).toBeInTheDocument();
  });
});

describe('Welcome: the hero and the footer', () => {
  it('draws the wordmark, Open folder with its shortcut, the hints and the app version', async () => {
    installBridge();
    render(<Welcome status={CONNECTED} />);
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    const open = screen.getByRole('button', { name: /Open folder…/ });
    // The shortcut is named only once the platform is known.
    expect(open).not.toHaveAttribute('aria-keyshortcuts');
    expect(await screen.findByText('Ordewell 0.4.0')).toBeInTheDocument();
    expect(open).toHaveAttribute('aria-keyshortcuts', 'Meta+O');
    expect(screen.getByText('Open project')).toBeInTheDocument();
    expect(screen.getByText('⌘Q')).toBeInTheDocument();
  });

  it('opens a folder on ⌘O on macOS, and not on Ctrl+O', async () => {
    const bridge = installBridge();
    render(<Welcome status={CONNECTED} />);
    await screen.findByText('Ordewell 0.4.0', {}, { timeout: patient(10_000) });
    fireEvent.keyDown(window, { key: 'o', ctrlKey: true });
    expect(bridge.app.openWorkspace).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'o', metaKey: true });
    expect(bridge.app.openWorkspace).toHaveBeenCalledWith(undefined);
  });

  it('arms ⌘O in the same commit that names it, not one effect later', async () => {
    const bridge = installBridge();
    render(<Welcome status={CONNECTED} />);
    const open = screen.getByRole('button', { name: /Open folder…/ });
    // A MutationObserver runs right after React's commit and before its passive
    // effects: the earliest moment a user could press the key the button names.
    const calls = await new Promise<number[]>((resolve) => {
      const observer = new MutationObserver(() => {
        if (open.getAttribute('aria-keyshortcuts') !== 'Meta+O') return;
        observer.disconnect();
        fireEvent.keyDown(window, { key: 'o', ctrlKey: true });
        const afterCtrl = bridge.app.openWorkspace.mock.calls.length;
        fireEvent.keyDown(window, { key: 'o', metaKey: true });
        resolve([afterCtrl, bridge.app.openWorkspace.mock.calls.length]);
      });
      observer.observe(open, { attributes: true });
    });
    expect(calls).toEqual([0, 1]);
  });

  it('uses Ctrl+O on Linux and shows Ctrl+Q to quit', async () => {
    const bridge = installBridge({ platform: 'linux' });
    render(<Welcome status={CONNECTED} />);
    await screen.findByText('Ordewell 0.4.0');
    expect(screen.getByText('Ctrl+Q')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'O', ctrlKey: true });
    expect(bridge.app.openWorkspace).toHaveBeenCalledTimes(1);
  });

  it('says the daemon is connecting before main has a status, then its port and version', async () => {
    installBridge();
    const { rerender } = render(<Welcome status={undefined} />);
    const footer = screen.getByRole('contentinfo');
    expect(within(footer).getByText('daemon: connecting …')).toBeInTheDocument();
    expect(within(footer).queryByRole('button', { name: 'Retry' })).toBeNull();
    rerender(<Welcome status={CONNECTED} />);
    expect(within(footer).getByText('daemon :7878 · owned · 0.4.0')).toBeInTheDocument();
  });

  it('says the daemon is starting while this app starts its own', () => {
    installBridge();
    render(<Welcome status={{ state: 'connecting', port: 7878, starting: true }} />);
    expect(within(screen.getByRole('contentinfo')).getByText('daemon: starting …')).toBeInTheDocument();
  });

  it('offers Retry in the footer when the daemon failed', async () => {
    const bridge = installBridge();
    render(<Welcome status={{ state: 'failed', port: 7878, message: 'exited', logPath: '/tmp/d.log' }} />);
    const footer = screen.getByRole('contentinfo');
    expect(within(footer).getByText('Daemon failed')).toBeInTheDocument();
    fireEvent.click(within(footer).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(bridge.daemon.retry).toHaveBeenCalled());
  });
});

describe('Welcome: recent projects', () => {
  it('shows skeleton cards while the store loads', () => {
    installBridge({ recents: new Promise(() => undefined) });
    render(<Welcome status={undefined} />);
    const recents = section('Recent projects');
    expect(recents).toHaveAttribute('aria-busy', 'true');
    expect(recents.querySelectorAll('.welcome-skeleton').length).toBeGreaterThan(0);
  });

  it('shows the empty card when nothing was opened yet', async () => {
    installBridge({ recents: [] });
    render(<Welcome status={CONNECTED} />);
    expect(await screen.findByText(/Open any folder, usually a git repository/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Open folder…/ })).toHaveLength(1);
  });

  it('redraws when a project window opens or switches to a folder', async () => {
    const bridge = installBridge({ recents: [recent()] });
    render(<Welcome status={CONNECTED} />);
    expect(await within(section('Recent projects')).findByText('acme')).toBeInTheDocument();
    act(() => bridge.changeRecents([recent({ path: '/Users/me/code/billing', name: 'billing', displayPath: '~/code/billing' }), recent()]));
    expect(await within(section('Recent projects')).findByText('billing')).toBeInTheDocument();
  });

  it('shows an error banner with Retry when the store cannot be read', async () => {
    const bridge = installBridge();
    bridge.app.recentWorkspaces.mockRejectedValueOnce(new Error('EACCES: recents.json'));
    render(<Welcome status={CONNECTED} />);
    const alert = await within(section('Recent projects')).findByRole('alert');
    expect(alert).toHaveTextContent('The recent projects could not be read');
    expect(alert).toHaveTextContent('EACCES: recents.json');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/Open any folder, usually a git repository/)).toBeInTheDocument();
  });

  it('draws a card from the store, then its branch, last session and Needs you from the daemon', async () => {
    const bridge = installBridge({
      recents: [recent({ lastSession: { id: 's0', goal: 'old goal', status: 'completed', updatedAt: '2026-11-01T00:00:00Z' } })],
      routes: {
        'git.repos': () => ok({ repos: [{ repo: '.', branch: 'feature/tax' }] }),
        'sessions.list': () => ok([{ id: 's1', goal: 'Split tax lines', status: 'running', updatedAt: '2026-11-04T11:00:00Z', taskCount: 2 }]),
        'plans.escalations': () => ok({ escalations: [{ id: 'e1' }, { id: 'e2' }] }),
      },
    });
    render(<Welcome status={CONNECTED} />);
    const card = (await screen.findByRole('button', { name: 'acme' })).closest('li');
    if (!card) throw new Error('no card');
    expect(card).toHaveTextContent('~/code/acme');
    expect(card).toHaveTextContent('5 minutes ago');
    expect(await within(card).findByText('feature/tax')).toBeInTheDocument();
    expect(card).toHaveTextContent('Split tax lines');
    expect(within(card).getByLabelText('Needs you: 2')).toBeInTheDocument();
    await waitFor(() => expect(bridge.app.rememberRecent).toHaveBeenCalledWith('/Users/me/code/acme', expect.objectContaining({
      git: { kind: 'branch', name: 'feature/tax' },
      lastSession: expect.objectContaining({ id: 's1' }),
    })));

    fireEvent.click(card);
    expect(bridge.app.openWorkspace).toHaveBeenCalledWith('/Users/me/code/acme');
  });

  it('says that the last session\'s work is not merged, once the daemon has asked git, and stores no word of it', async () => {
    let answer: (result: DaemonCallResult) => void = () => undefined;
    const bridge = installBridge({
      recents: [recent()],
      routes: {
        'git.repos': () => ok({ repos: [{ repo: '.', branch: 'main' }] }),
        'sessions.list': () => ok([{ id: 's1', goal: 'Split tax lines', status: 'completed', updatedAt: '2026-11-04T11:00:00Z', taskCount: 2 }]),
        'plans.escalations': () => ok({ escalations: [] }),
        'sessions.last': () => new Promise((resolve) => { answer = resolve; }),
      },
    });
    render(<Welcome status={CONNECTED} />);
    const card = (await screen.findByRole('button', { name: 'acme' })).closest('li')!;
    // Git may take its time: the card says what it knows meanwhile.
    expect(await within(card).findByText('· Settled')).toBeInTheDocument();

    await act(async () => { answer(await ok({ last: { sessionId: 's1', goal: 'Split tax lines', done: 2, total: 2, passed: true, merge: 'unmerged' } })); });

    expect(within(card).getByText('· Not merged')).toBeInTheDocument();
    expect(within(card).queryByText('· Settled')).toBeNull();
    expect(bridge.app.rememberRecent).toHaveBeenCalledTimes(1);
  });

  it('says that the last run was cut off, and how far it came', async () => {
    installBridge({
      recents: [recent()],
      routes: {
        'git.repos': () => ok({ repos: [{ repo: '.', branch: 'main' }] }),
        'sessions.list': () => ok([{ id: 's1', goal: 'Split tax lines', status: 'approved', updatedAt: '2026-11-04T11:00:00Z', taskCount: 2 }]),
        'plans.escalations': () => ok({ escalations: [] }),
        'sessions.last': () => ok({ last: { sessionId: 's1', goal: 'Split tax lines', done: 1, total: 2, passed: true, run: 'interrupted', merge: 'unmerged' } }),
      },
    });
    render(<Welcome status={CONNECTED} />);
    expect(await screen.findByText('· 1 of 2 passed, interrupted, not merged')).toBeInTheDocument();
  });

  it.each([
    ['merged work', { sessionId: 's1', merge: 'merged' }],
    ['another session than the one it names', { sessionId: 's9', merge: 'unmerged' }],
    ['the edits a failed task left, with nothing passed', { sessionId: 's1', merge: 'unmerged', done: 0, failed: 1 }],
    ['no last session', null],
  ])('keeps the session\'s own word for %s', async (_what, last) => {
    installBridge({
      recents: [recent()],
      routes: {
        'git.repos': () => ok({ repos: [{ repo: '.', branch: 'main' }] }),
        'sessions.list': () => ok([{ id: 's1', goal: 'Split tax lines', status: 'completed', updatedAt: '2026-11-04T11:00:00Z', taskCount: 2 }]),
        'plans.escalations': () => ok({ escalations: [] }),
        'sessions.last': () => ok({ last }),
      },
    });
    render(<Welcome status={CONNECTED} />);
    expect(await screen.findByText('· Settled')).toBeInTheDocument();
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('· Not merged')).toBeNull();
  });

  it("says Running for a session whose run is live, and stores only its saved status, which outlives the run", async () => {
    const bridge = installBridge({
      recents: [recent()],
      routes: {
        'git.repos': () => ok({ repos: [{ repo: '.', branch: 'main' }] }),
        // Saved Approved throughout its run: only `run` says it is at work now.
        'sessions.list': () => ok([{ id: 's1', goal: 'Split tax lines', status: 'approved', updatedAt: '2026-11-04T11:00:00Z', taskCount: 2, run: { live: true } }]),
        'plans.escalations': () => ok({ escalations: [] }),
      },
    });
    render(<Welcome status={CONNECTED} />);
    const card = (await screen.findByRole('button', { name: 'acme' })).closest('li');
    if (!card) throw new Error('no card');
    expect(await within(card).findByText('· Running')).toBeInTheDocument();
    await waitFor(() => expect(bridge.app.rememberRecent).toHaveBeenCalledWith('/Users/me/code/acme', expect.objectContaining({
      lastSession: { id: 's1', goal: 'Split tax lines', status: 'approved', updatedAt: '2026-11-04T11:00:00Z' },
    })));
  });

  it('keeps the stored lines and says live state is unavailable when the daemon is down', async () => {
    installBridge({ recents: [recent({ git: { kind: 'branch', name: 'main' }, lastSession: { id: 's0', goal: 'Stored goal', status: 'completed', updatedAt: '2026-11-01T00:00:00Z' } })] });
    render(<Welcome status={{ state: 'port-taken', port: 7878 }} />);
    const card = (await screen.findByRole('button', { name: 'acme' })).closest('li');
    if (!card) throw new Error('no card');
    expect(card).toHaveTextContent('main');
    expect(card).toHaveTextContent('Stored goal');
    expect(card).toHaveTextContent('Live state unavailable');
  });

  it('shows a missing folder that does not open, and forgets it', async () => {
    const bridge = installBridge({ recents: [recent({ missing: true, name: 'gone', path: '/x/gone', displayPath: '/x/gone' })] });
    render(<Welcome status={CONNECTED} />);
    const name = await screen.findByText('gone');
    const card = name.closest('li');
    if (!card) throw new Error('no card');
    expect(card).toHaveAttribute('data-state', 'missing');
    expect(card).toHaveTextContent('Folder not found');
    expect(within(card).queryByRole('button', { name: 'gone' })).toBeNull();
    fireEvent.click(card);
    expect(bridge.app.openWorkspace).not.toHaveBeenCalled();
    // A missing folder is never asked of the daemon.
    expect(bridge.daemon.call).not.toHaveBeenCalledWith('git.repos', expect.anything());

    fireEvent.click(within(card).getByRole('button', { name: 'Forget gone' }));
    await waitFor(() => expect(bridge.app.forgetWorkspace).toHaveBeenCalledWith('/x/gone'));
    expect(await screen.findByText(/Open any folder, usually a git repository/)).toBeInTheDocument();
  });

  it('undoes a Forget from the toast', async () => {
    const entries = [recent(), recent({ path: '/Users/me/code/beta', name: 'beta', displayPath: '~/code/beta' })];
    const bridge = installBridge({ recents: entries });
    render(<Welcome status={undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Forget beta' }));
    const toast = await screen.findByText('Forgot beta.');
    expect(screen.queryByRole('button', { name: 'beta' })).toBeNull();
    fireEvent.click(within(toast.parentElement as HTMLElement).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(bridge.app.unforgetWorkspace).toHaveBeenCalledWith('/Users/me/code/beta'));
    expect(await screen.findByRole('button', { name: 'beta' })).toBeInTheDocument();
    expect(screen.queryByText('Forgot beta.')).toBeNull();
  });

  it('shows nine cards and the rest behind Show all', async () => {
    const many = Array.from({ length: 11 }, (_, index) => recent({ path: `/p/${index}`, name: `proj-${index}`, displayPath: `/p/${index}` }));
    installBridge({ recents: many });
    render(<Welcome status={undefined} />);
    await screen.findByRole('button', { name: 'proj-0' });
    expect(screen.queryByRole('button', { name: 'proj-10' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all (11)' }));
    expect(screen.getByRole('button', { name: 'proj-10' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show fewer' })).toBeInTheDocument();
  });
});

describe('Welcome: dropping a folder', () => {
  function drop(target: HTMLElement, files: File[]): void {
    const list = Object.assign([...files], { item: (index: number) => files[index] ?? null });
    fireEvent.dragEnter(target, { dataTransfer: { types: ['Files'], files: list } });
    expect(document.querySelector('.welcome-drop')).not.toBeNull();
    fireEvent.drop(target, { dataTransfer: { types: ['Files'], files: list } });
  }

  it('hands one dropped item to main and toasts its refusal', async () => {
    const bridge = installBridge();
    bridge.app.openDroppedFolder.mockResolvedValueOnce({ ok: false, message: 'Not a folder: notes.txt' });
    const { container } = render(<Welcome status={CONNECTED} />);
    const file = new File(['x'], 'notes.txt');
    drop(container.firstElementChild as HTMLElement, [file]);
    expect(document.querySelector('.welcome-drop')).toBeNull();
    expect(await screen.findByText('Not a folder: notes.txt')).toBeInTheDocument();
    expect(bridge.app.openDroppedFolder).toHaveBeenCalledWith(file);
  });

  it('refuses more than one item without asking main', async () => {
    const bridge = installBridge();
    const { container } = render(<Welcome status={CONNECTED} />);
    drop(container.firstElementChild as HTMLElement, [new File(['a'], 'a'), new File(['b'], 'b')]);
    expect(await screen.findByText('Drop one folder.')).toBeInTheDocument();
    expect(bridge.app.openDroppedFolder).not.toHaveBeenCalled();
  });
});

describe('Welcome: runners', () => {
  it('draws a card per known runner with its state, version and sign-in command', async () => {
    installBridge({ routes: { 'runners.list': () => ok(RUNNERS) } });
    render(<Welcome status={CONNECTED} />);
    const runners = section('Runners');
    const claude = await within(runners).findByText('Signed in');
    expect(claude.closest('li')).toHaveTextContent('version 1.4.2');
    const codex = runners.querySelector('[data-runner="codex"]');
    expect(codex).toHaveTextContent('Signed out');
    expect(codex).toHaveTextContent('codex login');
    const opencode = runners.querySelector('[data-runner="opencode"]');
    expect(opencode).toHaveAttribute('data-state', 'missing');
    expect(opencode).toHaveTextContent('Install OpenCode, then Retry.');
  });

  // A Claude-only user saw eight red Not installed cards around the one that works (F9).
  it('puts the agents that work first and folds the missing ones under More agents, with their count, not in red', async () => {
    installBridge({ routes: { 'runners.list': () => ok({ runners: [
      { id: 'claude-code', enabled: true, auth: { state: 'signed-out', signIn: { runner: 'claude-code', label: 'Claude Code', login: ['claude', 'auth', 'login'] } } },
      { id: 'codex', enabled: true, auth: { state: 'signed-in' } },
    ] }) } });
    render(<Welcome status={CONNECTED} />);
    const runners = section('Runners');
    await within(runners).findByText('Signed in');
    const top = runners.querySelector('ul.welcome-runners') as HTMLElement;
    expect([...top.querySelectorAll(':scope > li')].map((card) => card.getAttribute('data-runner'))).toEqual(['codex', 'claude-code']);

    const more = runners.querySelector('details.welcome-more') as HTMLDetailsElement;
    expect(more.open).toBe(false);
    expect(within(more).getByText(`More agents (${RUNNER_IDS.length - 2})`)).toBeInTheDocument();
    const missing = [...more.querySelectorAll('li[data-runner]')];
    expect(missing).toHaveLength(RUNNER_IDS.length - 2);
    for (const card of missing) {
      expect(card).toHaveAttribute('data-state', 'missing');
      expect(card.querySelector('.welcome-tone-failed')).toBeNull();
    }
  });

  it('offers the sign-in command of a signed-out agent to copy', async () => {
    installBridge({ routes: { 'runners.list': () => ok(RUNNERS) } });
    render(<Welcome status={CONNECTED} />);
    const codex = (await screen.findByText('Signed out')).closest('li') as HTMLElement;
    expect(within(codex).getByRole('button', { name: 'Copy the Codex sign-in command' })).toBeInTheDocument();
  });

  it('has no More agents when every agent is installed', async () => {
    installBridge({ routes: { 'runners.list': () => ok({ runners: KNOWN_ON }) } });
    render(<Welcome status={CONNECTED} />);
    const runners = section('Runners');
    await waitFor(() => expect(runners.querySelectorAll('[data-runner]')).toHaveLength(RUNNER_IDS.length));
    expect(runners.querySelector('details.welcome-more')).toBeNull();
  });

  it('words a signed-out agent as core does and offers its own Log in', async () => {
    installBridge({ routes: { 'runners.list': () => ok(RUNNERS) } });
    render(<Welcome status={CONNECTED} />);
    const codex = (await screen.findByText('Signed out')).closest('li') as HTMLElement;
    expect(codex).toHaveTextContent('Sign in with the Log in button, or run codex login.');
    expect(within(codex).getByRole('button', { name: 'Log in' })).toBeInTheDocument();
  });

  it('opens the key entry for an agent whose way in is a key', async () => {
    installBridge({ routes: { 'runners.list': () => ok(KEYED_RUNNERS) } });
    render(<Welcome status={CONNECTED} />);
    const gemini = (await screen.findByText('Use the Set API key… button and choose Google Gemini to hand it a key.')).closest('li') as HTMLElement;
    expect(gemini).toHaveTextContent('Gemini CLI');
    fireEvent.click(within(gemini).getByRole('button', { name: 'Set API key…' }));
    expect(await screen.findByRole('dialog', { name: 'API key for Google Gemini' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('draws a provider runner the daemon lists as the built-in runner on its key, with no Log in', async () => {
    installBridge({ routes: { 'runners.list': () => ok({ runners: [
      ...RUNNERS.runners,
      { id: 'openrouter', name: 'OpenRouter', enabled: true, auth: { state: 'signed-in' }, plans: false, provider: 'openrouter' },
    ] }) } });
    render(<Welcome status={CONNECTED} />);
    const runners = section('Runners');
    const openrouter = await waitFor(() => {
      const card = runners.querySelector<HTMLElement>('li[data-runner="openrouter"]');
      expect(card).not.toBeNull();
      return card as HTMLElement;
    });
    expect(openrouter).toHaveTextContent('OpenRouter');
    expect(openrouter).toHaveTextContent('Key set');
    expect(openrouter).toHaveTextContent('The built-in runner, on your OpenRouter key.');
    expect(within(openrouter).queryByRole('button')).toBeNull();
  });

  it('offers the key entry for every provider under the cards, since a provider with no key has no card', async () => {
    installBridge({ routes: { 'runners.list': () => ok(RUNNERS) } });
    render(<Welcome status={CONNECTED} />);
    const runners = section('Runners');
    await within(runners).findByText('Signed in');
    const line = within(runners).getByText('An API key adds a built-in runner on most providers.').closest('p') as HTMLElement;
    fireEvent.click(within(line).getByRole('button', { name: 'Set API key…' }));
    const dialog = await screen.findByRole('dialog');
    // No provider is chosen for the person: the entry asks which one.
    expect(within(dialog).getByRole('combobox', { name: 'Provider' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // Bug: the Welcome window's key entry saved Custom's key alone, never its endpoint, and an empty key as one.
  it('saves Custom from the key line by its endpoint, with an empty key that takes the old one away', async () => {
    const bridge = installBridge({ routes: { 'runners.list': () => ok(RUNNERS), 'settings.update': () => ok({}) } });
    render(<Welcome status={CONNECTED} />);
    const runners = section('Runners');
    await within(runners).findByText('Signed in');
    fireEvent.click(within(runners).getByRole('button', { name: 'Set API key…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Provider' }), { target: { value: 'openai_compatible' } });
    fireEvent.change(within(dialog).getByLabelText('Endpoint URL'), { target: { value: 'http://localhost:11434/v1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(bridge.daemon.call).toHaveBeenCalledWith('settings.update', undefined, {
      env: { OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:11434/v1', OPENAI_COMPATIBLE_API_KEY: '' },
    }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // Without this the first goal in the project window is refused for want of a model (ADR-0076).
  it('names the planner model as the next step when the saved key\'s vendor now plans with none picked', async () => {
    for (const [answer, says] of [[{ aiProvider: 'openai', orchestratorModel: '' }, true], [{ aiProvider: 'claude-code', orchestratorModel: '' }, false], [{ aiProvider: 'openai', orchestratorModel: 'gpt-5' }, false]] as const) {
      installBridge({ routes: { 'runners.list': () => ok(RUNNERS), 'settings.update': () => ok(answer) } });
      const { unmount } = render(<Welcome status={CONNECTED} />);
      const runners = section('Runners');
      await within(runners).findByText('Signed in');
      const line = within(runners).getByText('An API key adds a built-in runner on most providers.').closest('p') as HTMLElement;
      fireEvent.click(within(line).getByRole('button', { name: 'Set API key…' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(within(dialog).getByRole('combobox', { name: 'Provider' }), { target: { value: 'openai' } });
      fireEvent.change(within(dialog).getByLabelText('API key'), { target: { value: 'sk-test' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      const note = 'OpenAI now plans. Pick its planner model in Settings, under Planner, before your first goal.';
      if (says) expect(await within(runners).findByText(note)).toBeInTheDocument();
      else await waitFor(() => expect(within(runners).queryByText(note)).toBeNull());
      unmount();
    }
  });

  it('says the daemon refused Custom\'s endpoint, from the Welcome window too', async () => {
    installBridge({ routes: { 'runners.list': () => ok(RUNNERS), 'settings.update': () => ok({ rejectedEnvKeys: ['OPENAI_COMPATIBLE_BASE_URL'] }) } });
    render(<Welcome status={CONNECTED} />);
    const runners = section('Runners');
    await within(runners).findByText('Signed in');
    fireEvent.click(within(runners).getByRole('button', { name: 'Set API key…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Provider' }), { target: { value: 'openai_compatible' } });
    fireEvent.change(within(dialog).getByLabelText('Endpoint URL'), { target: { value: 'http://localhost:11434/v1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    expect(await within(runners).findByRole('alert')).toHaveTextContent('The daemon refused the Custom endpoint.');
  });

  it('offers two ways to start when nothing is installed, and every agent core ships behind the first', async () => {
    const bridge = installBridge({ routes: { 'runners.list': () => ok({ runners: [] }) } });
    render(<Welcome status={CONNECTED} />);
    const runners = section('Runners');
    await within(runners).findByRole('heading', { name: 'Ordewell needs a coding agent or an API key to start.' });
    expect(within(runners).getAllByRole('button').map((button) => button.textContent)).toEqual(['Choose a coding agent', 'Add an API key']);
    fireEvent.click(within(runners).getByRole('link', { name: 'Watch the film' }));
    expect(bridge.shell.openExternal).toHaveBeenCalledWith('https://ordewell.ai/#run');
    expect(runners).not.toHaveTextContent('Claude Code');

    fireEvent.click(within(runners).getByRole('button', { name: 'Choose a coding agent' }));
    for (const name of ['Claude Code', 'Codex', 'OpenCode', 'Pi', 'GitHub Copilot CLI', 'Qwen Code', 'Cline', 'Gemini CLI', 'Cursor', 'goose', 'Antigravity CLI', 'DeepSeek Harness', 'Grok Build', 'Kimi Code']) {
      expect(within(runners).getByText(name)).toBeInTheDocument();
    }
    fireEvent.click(within(runners).getByRole('button', { name: /^Codex/ }));
    fireEvent.click(within(runners).getByRole('link', { name: 'Codex install guide' }));
    expect(bridge.shell.openExternal).toHaveBeenCalledWith('https://github.com/openai/codex');
  });

  // Perplexity's key plans and adds no runner, so the runner list alone looks like no key at all.
  it('does not ask for a key when the one set only plans, and still offers the agents', async () => {
    installBridge({ routes: { 'runners.list': () => ok({ runners: [] }), 'models.list': () => ok({ providers: ['perplexity'] }) } });
    render(<Welcome status={CONNECTED} />);
    const runners = section('Runners');
    expect(await within(runners).findByText(`More agents (${RUNNER_IDS.length})`)).toBeInTheDocument();
    expect(within(runners).queryByRole('heading', { name: /^Ordewell needs/ })).toBeNull();
    expect(within(runners).getByRole('button', { name: 'Set API key…' })).toBeInTheDocument();
  });

  it('still offers the two ways when the catalog names a provider whose runner the list does not have', async () => {
    installBridge({ routes: { 'runners.list': () => ok({ runners: [] }), 'models.list': () => ok({ providers: ['openrouter'] }) } });
    render(<Welcome status={CONNECTED} />);
    expect(await within(section('Runners')).findByRole('button', { name: 'Choose a coding agent' })).toBeInTheDocument();
  });

  it('opens the key entry on Add an API key', async () => {
    installBridge({ routes: { 'runners.list': () => ok({ runners: [] }) } });
    render(<Welcome status={CONNECTED} />);
    fireEvent.click(await within(section('Runners')).findByRole('button', { name: 'Add an API key' }));
    expect(within(await screen.findByRole('dialog')).getByRole('combobox', { name: 'Provider' })).toBeInTheDocument();
  });

  it('shows skeleton runners until the daemon connects', () => {
    const bridge = installBridge({ routes: { 'runners.list': () => ok(RUNNERS) } });
    render(<Welcome status={{ state: 'connecting', port: 7878 }} />);
    const runners = section('Runners');
    expect(runners).toHaveAttribute('aria-busy', 'true');
    expect(runners.querySelectorAll('.welcome-skeleton').length).toBeGreaterThan(0);
    expect(bridge.daemon.call).not.toHaveBeenCalledWith('runners.list');
  });

  it('turns a failed list into the error banner, and Retry asks again', async () => {
    let answer: DaemonCallResult = { ok: false, status: 500, error: 'HTTP 500', data: { error: 'probe crashed' } };
    installBridge({ routes: { 'runners.list': () => Promise.resolve(answer) } });
    render(<Welcome status={CONNECTED} />);
    const alert = await within(section('Runners')).findByRole('alert');
    expect(alert).toHaveTextContent('The daemon did not list its runners');
    expect(alert).toHaveTextContent('probe crashed');
    expect(alert).toHaveTextContent('GET /api/runners · status 500');
    answer = { ok: true, status: 200, data: RUNNERS };
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await within(section('Runners')).findByText('Signed in')).toBeInTheDocument();
  });

  // The first probe can take a while on a cold machine: the row names it from the start, not blank skeletons (F4).
  it('names what the runner row waits for at once: the daemon starting, then the agents being detected', async () => {
    installBridge({ routes: { 'runners.list': () => new Promise(() => undefined) } });
    const { rerender } = render(<Welcome status={{ state: 'connecting', port: 7878, starting: true }} />);
    expect(within(section('Runners')).getByRole('status')).toHaveTextContent("Starting Ordewell's daemon on port 7878…");
    rerender(<Welcome status={{ state: 'connecting', port: 7878 }} />);
    expect(within(section('Runners')).getByRole('status')).toHaveTextContent("Connecting to Ordewell's daemon on port 7878…");
    rerender(<Welcome status={CONNECTED} />);
    expect(within(section('Runners')).getByRole('status'))
      .toHaveTextContent('Looking for coding agents on your PATH, then asking each one whether it is signed in.');
  });

  it('never stays checking: a list that does not come times out into the error banner', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    installBridge({ routes: { 'runners.list': () => new Promise(() => undefined) } });
    render(<Welcome status={CONNECTED} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(within(section('Runners')).getByRole('status')).toHaveTextContent('Looking for coding agents on your PATH');
    await act(async () => { await vi.advanceTimersByTimeAsync(13_000); });
    const alert = within(section('Runners')).getByRole('alert');
    expect(alert).toHaveTextContent('did not answer within 15 seconds');
    expect(alert).toHaveTextContent('no response');
  });

  it('says so when every runner is off', async () => {
    installBridge({ routes: { 'runners.list': () => ok({ runners: KNOWN_OFF }) } });
    render(<Welcome status={CONNECTED} />);
    expect(await screen.findByText('No runners are on. Turn one on in Settings.')).toBeInTheDocument();
  });

  it("shows the daemon's own card, with its actions, when the handshake failed", async () => {
    const bridge = installBridge();
    render(<Welcome status={{ state: 'mismatch', port: 7878, daemon: { version: '0.3.0', contract: 2 }, app: { version: '0.4.0', contract: 3 } }} />);
    const alert = within(section('Runners')).getByRole('alert');
    expect(alert).toHaveTextContent('The running daemon is another version');
    fireEvent.click(within(alert).getByRole('button', { name: 'Restart daemon' }));
    await waitFor(() => expect(bridge.daemon.restart).toHaveBeenCalled());
    expect(bridge.daemon.call).not.toHaveBeenCalledWith('runners.list');
  });
});

const KNOWN_OFF = RUNNER_IDS.map((id) => ({ id, enabled: false }));
const KNOWN_ON = KNOWN_OFF.map(({ id }) => ({ id, enabled: true, auth: { state: 'signed-in' } }));

describe('Welcome: another machine (ADR-0084)', () => {
  function withRemote(): Record<string, ReturnType<typeof vi.fn>> {
    const remote = {
      hosts: vi.fn(async () => [{ target: 'devbox', source: 'ssh-config' }]),
      connect: vi.fn(async (target: string) => ({ ok: true, target, home: '/home/me' })),
      listFolder: vi.fn(async () => ({ ok: true, path: '/home/me', folders: [] })),
      openFolder: vi.fn(async (target: string) => ({ ok: true, target, home: '/home/me' })),
      release: vi.fn(async () => undefined),
    };
    Object.assign(window.ordewell, { remote });
    return remote;
  }

  it('offers Connect to a machine beside Open folder', async () => {
    installBridge({ recents: [] });
    const remote = withRemote();
    render(<Welcome status={CONNECTED} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect to a machine…' }));
    expect(await screen.findByRole('dialog', { name: 'Connect to a machine' })).toBeInTheDocument();
    await waitFor(() => expect(remote.hosts).toHaveBeenCalled());
  });

  it('draws a remote recent with its machine, asks this machine\'s daemon nothing about it, and reopens it over ssh', async () => {
    const bridge = installBridge({
      recents: [recent({ path: '/srv/app', name: 'app', displayPath: '/srv/app', host: 'devbox' })],
      routes: { 'git.repos': () => ok({ repos: [] }), 'sessions.list': () => ok([]) },
    });
    const remote = withRemote();
    render(<Welcome status={CONNECTED} />);
    const card = (await within(section('Recent projects')).findByText('app')).closest('li');
    if (!card) throw new Error('no card');
    expect(card).toHaveTextContent('On devbox');
    expect(card).not.toHaveTextContent('preview');
    fireEvent.click(within(card).getByRole('button', { name: 'app' }));
    await waitFor(() => expect(remote.openFolder).toHaveBeenCalledWith('devbox', '/srv/app'));
    expect(bridge.app.openWorkspace).not.toHaveBeenCalled();
    expect(bridge.daemon.call).not.toHaveBeenCalledWith('git.repos', expect.anything());
  });

  it('says a recent folder on a Windows machine is a preview', async () => {
    installBridge({ recents: [recent({ path: 'C:\\code\\app', name: 'app', displayPath: 'C:\\code\\app', host: 'winbox' })] });
    withRemote();
    render(<Welcome status={CONNECTED} />);
    const card = (await within(section('Recent projects')).findByText('app')).closest('li');
    expect(card).toHaveTextContent('On winbox (preview)');
  });
});
