import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Key } from '../keys';

const daemon = vi.hoisted(() => ({
  ensureDaemonOwned: vi.fn(async () => ({ port: 4000, owned: true })),
  resolvePort: vi.fn(() => 4000),
  findFreePort: vi.fn(async () => 4000),
  stopDaemon: vi.fn(async () => {}),
  tuiDaemonOutlives: vi.fn(() => true),
}));

const leftDaemon = vi.hoisted(() => ({
  findLeftDaemon: vi.fn(async (): Promise<{ port: number; sessionId: string } | null> => null),
  daemonHasLiveRun: vi.fn(async () => false),
}));

const apiClient = vi.hoisted(() => ({
  // Swapped per test to hold or shape the daemon's settings reply.
  getSettings: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
  // Swapped per test to shape the runner rows, auth included.
  getRunners: vi.fn(async (): Promise<Record<string, unknown>> => ({ runners: [], orchestratorModel: '' })),
  accountLogin: vi.fn(),
  listSkills: vi.fn(async () => ({ skills: [] as Array<Record<string, unknown>> })),
  updateSettings: vi.fn(async (_changes: Record<string, unknown>): Promise<Record<string, unknown>> => ({})),
  noteActive: vi.fn(async () => ({ ok: true })),
  adoptSession: vi.fn(async (_sessionId: string) => ({ goal: 'The run left behind', plan: { tasks: [] } })),
  ApiClient: vi.fn(function stub() {
    return {
      noteActive: () => apiClient.noteActive(),
      adoptSession: (id: string) => apiClient.adoptSession(id),
      followSession: () => ({ ready: Promise.resolve(true), ended: new Promise(() => {}), close() {} }),
      accountLogin: (id: string) => apiClient.accountLogin(id),
      getRunners: () => apiClient.getRunners(),
      getSettings: () => apiClient.getSettings(),
      listSkills: () => apiClient.listSkills(),
      updateSettings: (changes: Record<string, unknown>) => apiClient.updateSettings(changes),
      getModels: async () => ({ models: [] }),
    };
  }),
}));

const fakeTerminal = vi.hoisted(() => {
  const state = {
    // The test whose screen `draw` is. No test quits its TUI, so an earlier
    // test's is still redrawing: it must not paint the running test's screen.
    screen: 0,
    onKey: undefined as ((key: Key) => void) | undefined,
    mouse: undefined as boolean | undefined,
    draw: vi.fn(),
    close: vi.fn(),
    reset: vi.fn(),
    suspend: vi.fn(),
    resume: vi.fn(),
  };
  return state;
});

vi.mock('../../daemon', () => daemon);
vi.mock('../../leftDaemon', () => leftDaemon);
vi.mock('../../apiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../apiClient')>();
  return { ...actual, ApiClient: apiClient.ApiClient };
});
vi.mock('../../utils/env', () => ({ saveEnvVar: vi.fn(), shellEnvValue: vi.fn(() => undefined) }));
vi.mock('../terminal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../terminal')>()),
  openTerminal: vi.fn((options: { onKey(key: Key): void; mouse?: boolean }) => {
    fakeTerminal.onKey = options.onKey;
    fakeTerminal.mouse = options.mouse;
    const screen = fakeTerminal.screen;
    return {
      size: () => ({ rows: 24, cols: 80 }),
      draw: (frame: string[]) => { if (screen === fakeTerminal.screen) fakeTerminal.draw(frame); },
      close: fakeTerminal.close,
      reset: fakeTerminal.reset,
      suspend: fakeTerminal.suspend,
      resume: fakeTerminal.resume,
      setMouse: vi.fn(),
    };
  }),
}));

import { handleTui, type LoginSpawn } from '../index';
import type { SelfUpdateDeps } from '../../selfUpdate';
import { augmentedPath, claimDaemon, clearAugmentedPathCache, daemonClaimedBy, releaseDaemonClaim, startVersionCheck } from '@ordewell/core';
import { fakeSea } from '@ordewell/core/testing';
import { findCommand, registerSkillCommands } from '../slash';
import { saveEnvVar } from '../../utils/env';
import { fakeRemote, type FakeRemote } from './fakeRemote';

type SignalName = 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGCONT' | 'uncaughtException';
const SIGNALS: SignalName[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGCONT', 'uncaughtException'];

// Signal names are widened to `never` at the call because `process.listeners`
// overloads on the built-in event union; take the listener type from the call
// itself rather than restating it, which is what forced a bare `Function` here.
const listenersFor = (signal: SignalName) => process.listeners(signal as never);

describe('handleTui', () => {
  let priorListeners: Map<SignalName, ReturnType<typeof listenersFor>>;
  let exitSpy: MockInstance<(code?: string | number | null) => never>;
  let isTtyDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    fakeTerminal.screen += 1;
    fakeTerminal.draw.mockReset();
    apiClient.getSettings.mockImplementation(async () => ({}));
    apiClient.getRunners.mockImplementation(async () => ({ runners: [], orchestratorModel: '' }));
    daemon.ensureDaemonOwned.mockImplementation(async () => ({ port: 4000, owned: true }));
    daemon.tuiDaemonOutlives.mockImplementation(() => true);
    leftDaemon.findLeftDaemon.mockImplementation(async () => null);
    leftDaemon.daemonHasLiveRun.mockImplementation(async () => false);
    fakeTerminal.onKey = undefined;
    priorListeners = new Map(SIGNALS.map((s) => [s, listenersFor(s)]));
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    isTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  });

  afterEach(() => {
    // handleTui registers signal handlers it never removes (the process dies
    // with the TUI); a test process lives on, so strip what this run added.
    for (const signal of SIGNALS) {
      const before = priorListeners.get(signal) ?? [];
      for (const listener of listenersFor(signal)) {
        if (!before.includes(listener)) process.removeListener(signal as never, listener as never);
      }
    }
    exitSpy.mockRestore();
    if (isTtyDescriptor) Object.defineProperty(process.stdin, 'isTTY', isTtyDescriptor);
  });

  const frame = (): string =>
    // eslint-disable-next-line no-control-regex
    (fakeTerminal.draw.mock.calls.at(-1)![0] as string[]).join('\n').replace(/\x1b\[[0-9;]*m/g, '');

  const type = (text: string): void => {
    for (const char of text) fakeTerminal.onKey!({ name: 'char', char });
    fakeTerminal.onKey!({ name: 'enter' });
  };

  it('refuses to start without an interactive terminal', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy.mockImplementation((() => { throw new Error('exit'); }) as never);

    await expect(handleTui([])).rejects.toThrow('exit');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('interactive terminal'));
    expect(exitSpy).toHaveBeenCalledWith(1);
    error.mockRestore();
  });

  it('refuses to start for a workspace that does not exist, naming the path and both remedies', async () => {
    // Resolved, as the workspace is, so Windows names it on the current drive.
    const missing = path.resolve('/definitely/does/not/exist/ordewell-workspace');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy.mockImplementation((() => { throw new Error('exit'); }) as never);

    await expect(handleTui(['--workspace', missing])).rejects.toThrow('exit');

    expect(error).toHaveBeenCalledWith(expect.stringContaining(missing));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('--workspace'));
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(daemon.ensureDaemonOwned).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('boots the daemon, opens the terminal, and paints the first frame', async () => {
    void handleTui([]);

    await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
    expect(daemon.ensureDaemonOwned).toHaveBeenCalledWith(4000, { tui: true, cwd: process.cwd() });
    // With its workspace, so a session a restarted daemon dropped is re-adopted from there.
    expect(apiClient.ApiClient).toHaveBeenCalledWith(4000, process.cwd(), 'tui');
    const frame = fakeTerminal.draw.mock.calls[0][0] as string[];
    expect(frame).toHaveLength(24);
    // Painted before the daemon has answered whether any agent is installed.
    expect(frame.join('\n')).toContain('Detecting coding agents…');
    expect(frame.join('\n')).not.toMatch(/needs one coding agent|not set|none enabled/);
  });

  it('leaves the alternate screen before printing a fatal error, so the message survives', async () => {
    void handleTui([]);
    await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const order: string[] = [];
    fakeTerminal.close.mockImplementation(() => { order.push('close'); });
    error.mockImplementation(() => { order.push('print'); });

    const added = listenersFor('uncaughtException').filter((l) => !priorListeners.get('uncaughtException')!.includes(l));
    (added[0] as (err: Error) => void)(new Error('boom'));

    expect(order[0]).toBe('close');
    expect(order).toContain('print');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('boom'));
    error.mockRestore();
  });

  it('picks a private free port by default, so two unflagged sessions never share a daemon', async () => {
    void handleTui([]);

    await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
    expect(daemon.findFreePort).toHaveBeenCalled();
    expect(daemon.resolvePort).not.toHaveBeenCalled();
  });

  it('starts its private daemon in the workspace, so the login probe asks that account', async () => {
    // The daemon judges a login from its own cwd's environment; started from
    // the shell's directory instead of `--workspace`, `/login` signs one
    // account in while the probe and the gate keep reporting the other out.
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-tui-workspace-'));
    try {
      void handleTui(['--workspace', workspace]);

      await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
      expect(daemon.ensureDaemonOwned).toHaveBeenCalledWith(4000, { tui: true, cwd: workspace });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('resolves a relative --workspace once, so its daemon is not handed <ws>/<ws>', async () => {
    // The daemon runs with the workspace as its cwd. A raw `sub` sent on each
    // request is then resolved again against the daemon's cwd, so the probe
    // reads a directory that does not exist and ignores the workspace's env.
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-tui-relative-'));
    const cwd = process.cwd();
    try {
      fs.mkdirSync(path.join(parent, 'sub'), { recursive: true });
      process.chdir(parent);
      void handleTui(['--workspace', 'sub']);

      await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
      const resolved = path.resolve('sub');
      expect(daemon.ensureDaemonOwned).toHaveBeenCalledWith(4000, { tui: true, cwd: resolved });
      expect(apiClient.ApiClient).toHaveBeenCalledWith(4000, resolved, 'tui');
    } finally {
      process.chdir(cwd);
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('drives the well-known daemon instead when --port is passed explicitly', async () => {
    daemon.resolvePort.mockReturnValueOnce(3742);
    void handleTui(['--port', '3742']);

    await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
    expect(daemon.resolvePort).toHaveBeenCalledWith(['--port', '3742']);
    expect(daemon.findFreePort).not.toHaveBeenCalled();
    expect(daemon.ensureDaemonOwned).toHaveBeenCalledWith(3742, { tui: true, cwd: process.cwd() });
  });

  it('honours ORDEWELL_AUTONOMOUS_MODE=false from the environment', async () => {
    vi.stubEnv('ORDEWELL_AUTONOMOUS_MODE', 'false');
    vi.stubEnv('NO_COLOR', '1');
    void handleTui([]);

    await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
    const frame = (fakeTerminal.draw.mock.calls.at(-1)![0] as string[]).join('\n');
    // eslint-disable-next-line no-control-regex
    expect(frame.replace(/\x1b\[[0-9;]*m/g, '')).toMatch(/Autonomy\s+Guarded/);
    expect(frame).not.toContain('Full');
    vi.unstubAllEnvs();
  });

  describe('plan approval line on the first frame', () => {
    let home: string;
    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-tui-home-'));
      fs.mkdirSync(path.join(home, '.ordewell'), { recursive: true });
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      // SettingsService prefers this over the home directory, so an ambient
      // override would make the fixture under HOME dead code.
      vi.stubEnv('ORDEWELL_SETTINGS_PATH', path.join(home, '.ordewell', 'settings.json'));
      vi.stubEnv('NO_COLOR', '1');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    });

    const firstFrame = (): string =>
      // eslint-disable-next-line no-control-regex
      (fakeTerminal.draw.mock.calls[0][0] as string[]).join('\n').replace(/\x1b\[[0-9;]*m/g, '');

    it('shows Guarded on the first frame of a fresh install', async () => {
      void handleTui([]);

      await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
      expect(firstFrame()).toMatch(/Autonomy\s+Guarded/);
      expect(firstFrame()).not.toMatch(/Autonomy\s+Full/);
    });

    it('warns, and does not promise approval, when the saved settings have autorun on', async () => {
      fs.writeFileSync(path.join(home, '.ordewell', 'settings.json'), JSON.stringify({ autorun: true }));
      void handleTui([]);

      await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
      expect(firstFrame()).toContain('Autorun is on');
      expect(firstFrame()).not.toContain('Nothing runs until');
    });

    it('promises approval when the saved settings have autorun off', async () => {
      fs.writeFileSync(path.join(home, '.ordewell', 'settings.json'), JSON.stringify({ autorun: false }));
      void handleTui([]);

      await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
      expect(firstFrame()).toContain('Nothing runs until you run the plan.');
    });

    describe('attached to a daemon this TUI did not start', () => {
      const frameAt = (index: number): string =>
        // eslint-disable-next-line no-control-regex
        (fakeTerminal.draw.mock.calls[index][0] as string[]).join('\n').replace(/\x1b\[[0-9;]*m/g, '');
      const lastFrame = (): string => frameAt(fakeTerminal.draw.mock.calls.length - 1);

      it('says nothing about approval until the daemon reports its own autorun, then warns', async () => {
        // The daemon may read a different settings file than this process
        // does, so the local "off" must not be shown as the daemon's answer.
        fs.writeFileSync(path.join(home, '.ordewell', 'settings.json'), JSON.stringify({ autorun: false }));
        daemon.ensureDaemonOwned.mockImplementation(async () => ({ port: 4000, owned: false }));
        let reply!: (settings: Record<string, unknown>) => void;
        let settingsAsked!: () => void;
        const asked = new Promise<void>((resolve) => { settingsAsked = resolve; });
        apiClient.getSettings.mockImplementation(() => {
          settingsAsked();
          return new Promise((resolve) => { reply = resolve; });
        });
        let warned!: () => void;
        const warning = new Promise<void>((resolve) => { warned = resolve; });
        fakeTerminal.draw.mockImplementation(() => {
          if (lastFrame().includes('Autorun is on')) warned();
        });
        void handleTui(['--port', '4000']);

        await asked;
        expect(firstFrame()).not.toContain('Nothing runs until');
        expect(firstFrame()).not.toContain('Autorun is on');
        expect(lastFrame()).not.toContain('Nothing runs until');

        reply({ run: { autorun: true } });
        await warning;
        expect(lastFrame()).not.toContain('Nothing runs until');
      });

      it('offers no Subplanners until that daemon says it offers them, whatever this shell would', async () => {
        vi.stubEnv('ORDEWELL_DELEGATION', '');
        daemon.ensureDaemonOwned.mockImplementation(async () => ({ port: 4000, owned: false }));
        apiClient.getSettings.mockImplementation(() => new Promise(() => {}));
        void handleTui(['--port', '4000']);
        await vi.waitFor(() => expect(fakeTerminal.onKey).toBeDefined());

        type('/settings');
        await vi.waitFor(() => expect(frame()).toContain('Autonomy'));
        for (let i = 0; i < 6; i += 1) fakeTerminal.onKey!({ name: 'tab' });
        await vi.waitFor(() => expect(frame()).toContain('enter sets'));
        expect(frame()).not.toMatch(/subplanner/i);
        vi.unstubAllEnvs();
      });

      it('promises approval once the daemon reports autorun off', async () => {
        daemon.ensureDaemonOwned.mockImplementation(async () => ({ port: 4000, owned: false }));
        let painted!: () => void;
        const approval = new Promise<void>((resolve) => { painted = resolve; });
        fakeTerminal.draw.mockImplementation(() => {
          if (lastFrame().includes('Nothing runs until you run the plan.')) painted();
        });
        apiClient.getSettings.mockImplementation(async () => ({ run: { autorun: false } }));
        void handleTui(['--port', '4000']);

        await approval;
        expect(lastFrame()).toContain('Nothing runs until you run the plan.');
      });
    });
  });

  it('captures the mouse by default, so the wheel works without anyone opting in', async () => {
    void handleTui([]);

    await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
    expect(fakeTerminal.mouse).toBe(true);
  });

  it.each(['false', '0'])('leaves the mouse alone when ORDEWELL_TUI_MOUSE=%s says so', async (value) => {
    vi.stubEnv('ORDEWELL_TUI_MOUSE', value);
    void handleTui([]);

    await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
    expect(fakeTerminal.mouse).toBe(false);
    vi.unstubAllEnvs();
  });

  it('rebuilds the terminal and repaints on SIGCONT, after a Ctrl-Z hands it back bare', async () => {
    void handleTui([]);
    await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());

    fakeTerminal.draw.mockClear();
    process.emit('SIGCONT');

    await vi.waitFor(() => expect(fakeTerminal.reset).toHaveBeenCalled());
    expect(fakeTerminal.draw).toHaveBeenCalled();
  });

  it('says that somebody is at the keyboard, once for many keys, and draws them when the daemon will not hear it', async () => {
    apiClient.noteActive.mockClear();
    apiClient.noteActive.mockRejectedValueOnce(new Error('Not found'));
    void handleTui([]);
    await vi.waitFor(() => expect(fakeTerminal.onKey).toBeDefined());
    expect(apiClient.noteActive).not.toHaveBeenCalled();

    for (const char of 'hello') fakeTerminal.onKey!({ name: 'char', char });
    await vi.waitFor(() => expect(apiClient.noteActive).toHaveBeenCalled());
    expect(apiClient.noteActive).toHaveBeenCalledTimes(1);
  });

  it('ctrl-c tears down: terminal restored, owned daemon stopped, process exits 0', async () => {
    void handleTui([]);
    await vi.waitFor(() => expect(fakeTerminal.onKey).toBeDefined());

    fakeTerminal.onKey!({ name: 'ctrl-c' });

    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
    expect(fakeTerminal.close).toHaveBeenCalled();
    expect(daemon.stopDaemon).toHaveBeenCalledWith(4000);
  });

  it('waits for the owned daemon\'s stop before exiting, so the stop is not abandoned', async () => {
    let stopped!: () => void;
    daemon.stopDaemon.mockImplementationOnce(() => new Promise<void>((resolve) => { stopped = resolve; }));
    void handleTui([]);
    await vi.waitFor(() => expect(fakeTerminal.onKey).toBeDefined());

    fakeTerminal.onKey!({ name: 'ctrl-c' });

    await vi.waitFor(() => expect(daemon.stopDaemon).toHaveBeenCalledWith(4000));
    expect(fakeTerminal.close).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    stopped();
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
  });

  it('exits after a bounded wait when the owned daemon\'s stop never settles', async () => {
    daemon.stopDaemon.mockImplementationOnce(() => new Promise<void>(() => {}));
    void handleTui([]);
    await vi.waitFor(() => expect(fakeTerminal.onKey).toBeDefined());
    vi.useFakeTimers();
    try {
      fakeTerminal.onKey!({ name: 'ctrl-c' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(exitSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a daemon it did not spawn running on exit', async () => {
    daemon.ensureDaemonOwned.mockResolvedValueOnce({ port: 4000, owned: false });
    void handleTui([]);
    await vi.waitFor(() => expect(fakeTerminal.onKey).toBeDefined());

    fakeTerminal.onKey!({ name: 'ctrl-c' });

    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
    expect(daemon.stopDaemon).not.toHaveBeenCalled();
  });

  // A session runs where the work is done, and keeps running there when its
  // TUI is closed or its terminal drops (ADR-0084 M7).
  describe('a run that outlives the TUI', () => {
    let log: MockInstance<(...data: unknown[]) => void>;
    beforeEach(() => {
      vi.stubEnv('NO_COLOR', '1');
      log = vi.spyOn(console, 'log').mockImplementation(() => {});
    });
    afterEach(() => {
      log.mockRestore();
      vi.unstubAllEnvs();
    });

    async function started(args: string[] = []): Promise<void> {
      void handleTui(args);
      await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
    }
    const exitedZero = () => vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
    const logged = () => log.mock.calls.map(([line]) => String(line)).join('\n');

    async function quitDuringARun(): Promise<void> {
      leftDaemon.daemonHasLiveRun.mockImplementation(async () => true);
      await started();
      fakeTerminal.onKey!({ name: 'ctrl-c' });
      await vi.waitFor(() => expect(frame()).toContain('Keep running in the background, or stop the run?'));
      expect(exitSpy).not.toHaveBeenCalled();
    }

    it('asks on quit, and keeping leaves the daemon running and says how to get back', async () => {
      await quitDuringARun();

      fakeTerminal.onKey!({ name: 'enter' });

      await exitedZero();
      expect(leftDaemon.daemonHasLiveRun).toHaveBeenCalledWith(4000);
      expect(daemon.stopDaemon).not.toHaveBeenCalled();
      expect(fakeTerminal.close).toHaveBeenCalled();
      expect(logged()).toContain('ordewell tui');
    });

    it('asks on quit, and stopping takes the daemon down', async () => {
      await quitDuringARun();

      fakeTerminal.onKey!({ name: 'char', char: '2' });

      await exitedZero();
      expect(daemon.stopDaemon).toHaveBeenCalledWith(4000);
    });

    it('quits without asking when no run is live, stopping its daemon', async () => {
      await started();

      fakeTerminal.onKey!({ name: 'ctrl-c' });

      await exitedZero();
      expect(daemon.stopDaemon).toHaveBeenCalledWith(4000);
      expect(logged()).not.toContain('keeps going');
    });

    it('keeps the daemon when the terminal goes away, asking nothing', async () => {
      leftDaemon.daemonHasLiveRun.mockImplementation(async () => true);
      await started();

      process.emit('SIGHUP');

      await exitedZero();
      expect(daemon.stopDaemon).not.toHaveBeenCalled();
      expect(fakeTerminal.close).toHaveBeenCalled();
    });

    it.each(['SIGTERM', 'SIGINT'] as const)('takes the default on %s: keeps a live run, stops an idle daemon', async (signal) => {
      leftDaemon.daemonHasLiveRun.mockImplementation(async () => true);
      await started();
      process.emit(signal);
      await exitedZero();
      expect(daemon.stopDaemon).not.toHaveBeenCalled();
    });

    it('stops an idle daemon on SIGTERM', async () => {
      await started();
      process.emit('SIGTERM');
      await exitedZero();
      expect(daemon.stopDaemon).toHaveBeenCalledWith(4000);
    });

    it('keeps a live run when the TUI itself crashes', async () => {
      leftDaemon.daemonHasLiveRun.mockImplementation(async () => true);
      await started();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      const added = listenersFor('uncaughtException').filter((l) => !priorListeners.get('uncaughtException')!.includes(l));
      (added[0] as (err: Error) => void)(new Error('write EIO'));

      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
      expect(daemon.stopDaemon).not.toHaveBeenCalled();
      error.mockRestore();
    });

    it('never asks about a daemon it did not start, which it leaves running anyway', async () => {
      daemon.ensureDaemonOwned.mockImplementation(async () => ({ port: 4000, owned: false }));
      leftDaemon.daemonHasLiveRun.mockImplementation(async () => true);
      await started(['--port', '4000']);

      fakeTerminal.onKey!({ name: 'ctrl-c' });

      await exitedZero();
      expect(daemon.stopDaemon).not.toHaveBeenCalled();
      expect(leftDaemon.daemonHasLiveRun).not.toHaveBeenCalled();
    });

    describe('where the daemon goes with the TUI, as on Windows', () => {
      beforeEach(() => {
        daemon.tuiDaemonOutlives.mockImplementation(() => false);
        leftDaemon.daemonHasLiveRun.mockImplementation(async () => true);
      });

      it('quits without asking and stops it', async () => {
        await started();
        fakeTerminal.onKey!({ name: 'ctrl-c' });
        await exitedZero();
        expect(daemon.stopDaemon).toHaveBeenCalledWith(4000);
        expect(leftDaemon.findLeftDaemon).not.toHaveBeenCalled();
      });

      it('stops it on a hangup', async () => {
        await started();
        process.emit('SIGHUP');
        await exitedZero();
        expect(daemon.stopDaemon).toHaveBeenCalledWith(4000);
      });
    });

    describe('a later TUI in the folder', () => {
      beforeEach(() => {
        leftDaemon.findLeftDaemon.mockImplementation(async () => ({ port: 4555, sessionId: 'session-left' }));
        daemon.ensureDaemonOwned.mockImplementation(async () => ({ port: 4555, owned: false }));
      });
      afterEach(() => { releaseDaemonClaim(4555); });

      it('rejoins the daemon left there and its session instead of starting another', async () => {
        await started();

        expect(leftDaemon.findLeftDaemon).toHaveBeenCalledWith(process.cwd());
        expect(daemon.findFreePort).not.toHaveBeenCalled();
        expect(daemon.ensureDaemonOwned).toHaveBeenCalledWith(4555, { tui: true, cwd: process.cwd() });
        // Named on the daemon, so it does not go as idle, nor a third TUI take it too.
        expect(daemonClaimedBy(4555)).toBe(process.pid);
        await vi.waitFor(() => expect(apiClient.adoptSession).toHaveBeenCalledWith('session-left'));
        await vi.waitFor(() => expect(frame()).toContain('Rejoined'));
      });

      it('treats the rejoined daemon as its own on quit', async () => {
        await started();

        fakeTerminal.onKey!({ name: 'ctrl-c' });

        await exitedZero();
        expect(daemon.stopDaemon).toHaveBeenCalledWith(4555);
      });

      // Two TUIs can find the same daemon before either has claimed it: the first claim wins.
      it('starts its own daemon when another TUI claimed the one it found, and never stops that one', async () => {
        claimDaemon(4555, process.ppid);
        daemon.ensureDaemonOwned.mockImplementation(async () => ({ port: 4000, owned: true }));

        await started();
        fakeTerminal.onKey!({ name: 'ctrl-c' });
        await exitedZero();

        expect(daemon.findFreePort).toHaveBeenCalled();
        expect(daemon.ensureDaemonOwned).not.toHaveBeenCalledWith(4555, expect.anything());
        expect(daemon.stopDaemon).not.toHaveBeenCalledWith(4555);
        expect(daemonClaimedBy(4555)).toBe(process.ppid);
        expect(apiClient.adoptSession).not.toHaveBeenCalled();
      });

      it('keeps to the port it was told to use', async () => {
        daemon.resolvePort.mockReturnValueOnce(3742);
        daemon.ensureDaemonOwned.mockImplementation(async () => ({ port: 3742, owned: false }));

        await started(['--port', '3742']);

        expect(daemon.ensureDaemonOwned).toHaveBeenCalledWith(3742, { tui: true, cwd: process.cwd() });
        expect(apiClient.adoptSession).not.toHaveBeenCalled();
      });
    });
  });

  describe('/login', () => {
    const signedOut = {
      id: 'claude-code', name: 'Claude Code', enabled: true,
      auth: { state: 'signed-out', loginCommand: ['claude', 'login'] },
    };
    const signedIn = {
      ...signedOut,
      auth: { state: 'signed-in', loginCommand: ['claude', 'login'] },
    };

    /** A `/login` typed at a TUI whose active planner is a signed-out Claude Code. */
    async function signedOutTui(): Promise<{ child: EventEmitter; spawn: ReturnType<typeof vi.fn> }> {
      apiClient.getSettings.mockImplementation(async () => ({ aiProvider: 'claude-code' }));
      apiClient.getRunners.mockImplementation(async () => ({ runners: [signedOut], orchestratorModel: '' }));
      const child = new EventEmitter();
      const spawn = vi.fn(() => child);
      vi.stubEnv('NO_COLOR', '1');
      void handleTui([], { spawn: spawn as unknown as LoginSpawn });

      await vi.waitFor(() => expect(frame()).toContain('Claude Code is not signed in'));
      return { child, spawn };
    }

    it('hands the terminal to the command the runner declares, then takes it back and repaints sign-in', async () => {
      const { child, spawn } = await signedOutTui();
      // A host with Claude Code installed would resolve `claude` to its binary
      // on PATH; this test is about the argv the runner declares.
      const original = process.env.PATH;
      try {
        process.env.PATH = '/definitely-not-a-real-bin';
        clearAugmentedPathCache();
        type('/login');
        await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      } finally {
        process.env.PATH = original;
        clearAugmentedPathCache();
      }

      expect(fakeTerminal.suspend).toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledWith('claude', ['login'], expect.objectContaining({
        stdio: 'inherit',
        cwd: process.cwd(),
      }));

      // The daemon's fresh probe finds the account signed in; the reload after
      // the child is what lets the red line clear without a /refresh.
      apiClient.getRunners.mockImplementation(async () => ({ runners: [signedIn], orchestratorModel: '' }));
      child.emit('exit', 0, null);

      await vi.waitFor(() => expect(fakeTerminal.resume).toHaveBeenCalled());
      await vi.waitFor(() => expect(frame()).toContain('Claude Code is signed in.'));
      expect(frame()).not.toContain('Claude Code is not signed in');
      vi.unstubAllEnvs();
    });

    it('runs the login with the same augmented PATH the probe and planner-spawn use', async () => {
      // A GUI-launched TUI inherits a minimal PATH; the probe and the planner
      // find an agent in ~/.local/bin, so its own login must start too.
      const { child, spawn } = await signedOutTui();
      const original = process.env.PATH;
      try {
        process.env.PATH = '/definitely-not-a-real-bin';
        clearAugmentedPathCache();
        type('/login');
        await vi.waitFor(() => expect(spawn).toHaveBeenCalled());

        const env = vi.mocked(spawn).mock.calls[0][2]?.env as NodeJS.ProcessEnv;
        // The block is a plain object, and Windows spells the key its own way (`withPath`).
        const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
        expect(await augmentedPath()).toContain(path.join(os.homedir(), '.local', 'bin'));
        expect(env[pathKey]).toContain(path.join(os.homedir(), '.local', 'bin'));
        child.emit('exit', 1, null);
      } finally {
        process.env.PATH = original;
        clearAugmentedPathCache();
        vi.unstubAllEnvs();
      }
    });

    it("runs an account's login under its own folder, over the workspace's variables", async () => {
      const home = path.join(os.tmpdir(), 'ordewell-account-work');
      apiClient.getSettings.mockImplementation(async () => ({ aiProvider: 'claude-code:work' }));
      apiClient.getRunners.mockImplementation(async () => ({
        runners: [{ ...signedOut, id: 'claude-code:work', name: 'Claude Code · Work', account: { runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Work' } }],
        orchestratorModel: '',
      }));
      apiClient.accountLogin.mockImplementation(async () => ({ runner: 'claude-code:work', label: 'Claude Code · Work', argv: ['claude', 'auth', 'login'], env: { CLAUDE_CONFIG_DIR: home } }));
      const child = new EventEmitter();
      const spawn = vi.fn(() => child);
      vi.stubEnv('NO_COLOR', '1');
      vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(os.tmpdir(), 'ordewell-account-default'));
      const original = process.env.PATH;
      try {
        process.env.PATH = '/definitely-not-a-real-bin';
        clearAugmentedPathCache();
        void handleTui([], { spawn: spawn as unknown as LoginSpawn });
        await vi.waitFor(() => expect(frame()).toContain('Claude Code · work'));

        type('/login');
        await vi.waitFor(() => expect(spawn).toHaveBeenCalled());

        expect(spawn).toHaveBeenCalledWith('claude', ['auth', 'login'], expect.objectContaining({
          env: expect.objectContaining({ CLAUDE_CONFIG_DIR: home }),
        }));
        expect(apiClient.accountLogin).toHaveBeenCalledWith('claude-code:work');
        child.emit('exit', 0, null);
        await vi.waitFor(() => expect(fakeTerminal.resume).toHaveBeenCalled());
      } finally {
        process.env.PATH = original;
        clearAugmentedPathCache();
        vi.unstubAllEnvs();
      }
    });

    it('takes the terminal back and names the command when the login cannot start', async () => {
      const { child } = await signedOutTui();

      type('/login');
      await vi.waitFor(() => expect(fakeTerminal.suspend).toHaveBeenCalled());
      child.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }));

      await vi.waitFor(() => expect(fakeTerminal.resume).toHaveBeenCalled());
      await vi.waitFor(() => expect(frame()).toContain('Could not run claude'));
      vi.unstubAllEnvs();
    });

    it('lets the login keep its own Ctrl-C, so cancelling it does not take the TUI down', async () => {
      const { child } = await signedOutTui();

      type('/login');
      await vi.waitFor(() => expect(fakeTerminal.suspend).toHaveBeenCalled());
      // The tty delivers Ctrl-C to the whole foreground group, the child
      // included; the parent's handler must leave the login to it.
      process.emit('SIGINT');
      expect(exitSpy).not.toHaveBeenCalled();

      child.emit('exit', 130, null);
      await vi.waitFor(() => expect(fakeTerminal.resume).toHaveBeenCalled());
      vi.unstubAllEnvs();
    });
  });

  describe('/update', () => {
    const binary = { sea: fakeSea('0.12.6'), execPath: '/home/me/.local/bin/ordewell', realpath: (p: string) => p };

    /** A copy the installer put in ~/.local/bin, whose every effect is recorded in order. */
    function installed(overrides: Partial<SelfUpdateDeps> = {}) {
      const events: string[] = [];
      const said: string[] = [];
      const deps: SelfUpdateDeps = {
        sea: binary,
        env: {},
        platform: 'linux',
        writable: () => true,
        download: async () => '#!/bin/sh\n',
        run: async (command, args) => {
          events.push(`ran ${[command, ...args].join(' ')}`);
          return 0;
        },
        output: (command, args) => (command === '/home/me/.local/bin/ordewell' && args[0] === '--version' ? '0.13.0' : null),
        say: (line) => said.push(line),
        warn: (line) => said.push(line),
        ...overrides,
      };
      daemon.stopDaemon.mockImplementation(async () => { events.push('daemon stopped'); });
      fakeTerminal.close.mockImplementation(() => { events.push('terminal closed'); });
      return { deps, events, said };
    }

    afterEach(() => {
      vi.unstubAllEnvs();
      daemon.stopDaemon.mockImplementation(async () => {});
      fakeTerminal.close.mockImplementation(() => {});
    });

    it('names the newer version an earlier answer remembered, and /update, on every start', async () => {
      vi.stubEnv('ORDEWELL_NO_VERSION_CHECK', '');
      vi.stubEnv('DO_NOT_TRACK', '');
      vi.stubEnv('NO_COLOR', '1');
      const now = new Date().toISOString();
      const dir = path.join(os.homedir(), '.ordewell');
      const file = path.join(dir, 'version-check.json');
      fs.mkdirSync(dir, { recursive: true });
      // A ping within the day, so this start sends nothing and shows what the last one answered.
      fs.writeFileSync(file, JSON.stringify({
        installId: '3f0c1d9e-0000-4000-8000-000000000000', installIdAt: now, noticeShownAt: now, lastCheckAt: now, latest: '999.0.0', latestAt: now,
      }));
      try {
        for (let start = 0; start < 2; start++) {
          fakeTerminal.draw.mockClear();
          void handleTui([], { selfUpdate: installed().deps });

          await vi.waitFor(() => expect(frame()).toContain('Ordewell 999.0.0 is out (you have 0.12.6)'));
          expect(frame()).toContain('type /update');
        }
      } finally {
        fs.rmSync(file, { force: true });
      }
    });

    describe('the status row’s update indicator', () => {
      const file = path.join(os.homedir(), '.ordewell', 'version-check.json');
      const longAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      const remember = (state: Record<string, unknown>): void => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ installId: '3f0c1d9e-0000-4000-8000-000000000000', installIdAt: longAgo, noticeShownAt: longAgo, ...state }));
      };
      const statusRow = (): string => frame().split('\n').find((row) => row.includes('↑ 999.0.0')) ?? '';

      beforeEach(() => {
        vi.stubEnv('ORDEWELL_NO_VERSION_CHECK', '');
        vi.stubEnv('DO_NOT_TRACK', '');
        // In CI the check sends nothing, and these cases are about what a ping brings.
        vi.stubEnv('CI', '');
        vi.stubEnv('NO_COLOR', '1');
      });
      afterEach(() => {
        vi.unstubAllGlobals();
        fs.rmSync(file, { force: true });
      });

      it('shows from the first frame for a version an earlier answer remembered, though the daily line was shown today', async () => {
        const now = new Date().toISOString();
        // `updateShownAt` is the headless commands' once-a-day mark, shared with this file: it must not hide the TUI's.
        remember({ lastCheckAt: now, latest: '999.0.0', latestAt: now, updateShownAt: now });
        void handleTui([], { selfUpdate: installed().deps });

        await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
        const first = (fakeTerminal.draw.mock.calls[0]![0] as string[]).join('\n');
        expect(first).toContain('↑ 999.0.0 available · /update');
        expect(first).toContain('Ordewell 999.0.0 is out (you have 0.12.6)');
      });

      it('shows an answer that arrives mid-session', async () => {
        remember({ lastCheckAt: longAgo });
        let answer!: (response: { status: number; text(): Promise<string> }) => void;
        vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { answer = resolve; })));
        void handleTui([], { selfUpdate: installed().deps });
        await vi.waitFor(() => expect(answer).toBeDefined());
        await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
        expect(frame()).not.toContain('available · /update');

        answer({ status: 200, text: async () => JSON.stringify({ latest: '999.0.0' }) });

        await vi.waitFor(() => expect(statusRow()).toContain('↑ 999.0.0 available · /update'));
      });

      it('shows, within the hour and with no ping of its own, a version another process wrote to the shared file', async () => {
        const fetch = vi.fn();
        vi.stubGlobal('fetch', fetch);
        // A ping within the day: this TUI sends nothing, and only the file can tell it.
        remember({ lastCheckAt: new Date().toISOString() });
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        try {
          void handleTui([], { selfUpdate: installed().deps });
          await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
          expect(frame()).not.toContain('available · /update');

          // A headless `ordewell status` in another terminal pinged and wrote the answer.
          const now = new Date().toISOString();
          remember({ lastCheckAt: now, latest: '999.0.0', latestAt: now });
          await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

          await vi.waitFor(() => expect(statusRow()).toContain('↑ 999.0.0 available · /update'));
          expect(frame()).toContain('Ordewell 999.0.0 is out (you have 0.12.6) — type /update');
          expect(fetch).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      it('shows a version that a newer copy on the machine learned by its own ping', async () => {
        remember({ lastCheckAt: longAgo });
        // That copy is already on 999.0.0, so the answer names nothing newer for it; it is still news for this one.
        const newer = startVersionCheck({
          version: '999.0.0',
          onNotice: () => {},
          env: {},
          stateDir: path.dirname(file),
          fetch: async () => ({ status: 200, text: async () => JSON.stringify({ latest: '999.0.0' }) }),
        });
        await newer.settled();
        newer.stop();

        void handleTui([], { selfUpdate: installed().deps });

        await vi.waitFor(() => expect(statusRow()).toContain('↑ 999.0.0 available · /update'));
      });

      it.each([
        ['ORDEWELL_NO_VERSION_CHECK', '1'],
        ['DO_NOT_TRACK', '1'],
        ['DO_NOT_TRACK', 'true'],
      ])('shows nothing with %s=%s', async (name, value) => {
        vi.stubEnv(name, value);
        const now = new Date().toISOString();
        remember({ lastCheckAt: now, latest: '999.0.0', latestAt: now });
        void handleTui([], { selfUpdate: installed().deps });

        await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
        expect(frame()).not.toContain('999.0.0');
      });
    });

    it('asks first, naming the command, then leaves the screen, stops its daemon, updates and exits 0', async () => {
      vi.stubEnv('NO_COLOR', '1');
      const copy = installed();
      void handleTui([], { selfUpdate: copy.deps });
      await vi.waitFor(() => expect(fakeTerminal.onKey).toBeDefined());

      type('/update');

      await vi.waitFor(() => expect(frame()).toContain('Update Ordewell?'));
      expect(frame()).toContain('ORDEWELL_INSTALL_DIR=/home/me/.local/bin');
      expect(copy.events).toEqual([]);

      fakeTerminal.onKey!({ name: 'enter' });

      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
      // The daemon goes first: an update may replace the files it runs from.
      expect(copy.events).toEqual(['terminal closed', 'daemon stopped', 'ran sh -s']);
      expect(copy.said).toContain('Ordewell 0.12.6 → 0.13.0');
      expect(copy.said.at(-1)).toBe('Start ordewell again to use the new version.');
      expect(exitSpy).toHaveBeenCalledTimes(1);
    });

    it('exits with the update’s own status when it fails', async () => {
      vi.stubEnv('NO_COLOR', '1');
      const copy = installed({ run: async () => 3 });
      void handleTui([], { selfUpdate: copy.deps });
      await vi.waitFor(() => expect(fakeTerminal.onKey).toBeDefined());

      type('/update');
      await vi.waitFor(() => expect(frame()).toContain('Update Ordewell?'));
      fakeTerminal.onKey!({ name: 'enter' });

      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(3));
      expect(copy.said.at(-1)).toBe('Start ordewell again to carry on with this version.');
    });

    it('leaves Ctrl-C to the update while it runs', async () => {
      vi.stubEnv('NO_COLOR', '1');
      let finish!: (status: number) => void;
      const copy = installed({ run: () => new Promise<number>((resolve) => { finish = resolve; }) });
      void handleTui([], { selfUpdate: copy.deps });
      await vi.waitFor(() => expect(fakeTerminal.onKey).toBeDefined());

      type('/update');
      await vi.waitFor(() => expect(frame()).toContain('Update Ordewell?'));
      fakeTerminal.onKey!({ name: 'enter' });
      await vi.waitFor(() => expect(finish).toBeDefined());

      process.emit('SIGINT');
      expect(exitSpy).not.toHaveBeenCalled();

      finish(130);
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(130));
    });

    it('stays open and says what would update a copy no command can', async () => {
      vi.stubEnv('NO_COLOR', '1');
      const copy = installed({ sea: { sea: null, realpath: (p: string) => p }, entry: path.join(os.tmpdir(), 'ordewell-src', 'packages', 'cli', 'dist', 'main.js') });
      void handleTui([], { selfUpdate: copy.deps });
      await vi.waitFor(() => expect(fakeTerminal.onKey).toBeDefined());

      type('/update');

      // The notice names the copy's folder, under this host's temp folder, so where its words wrap varies.
      await vi.waitFor(() => expect(frame().replace(/\s+/g, ' ')).toContain('pull and rebuild it to update. Nothing was run.'));
      expect(frame()).not.toContain('Update Ordewell?');
      expect(copy.events).toEqual([]);
      expect(exitSpy).not.toHaveBeenCalled();
    });
  });

  describe('over ssh', () => {
    let remote: FakeRemote;
    let log: MockInstance<(...args: unknown[]) => void>;

    beforeEach(() => {
      remote = fakeRemote('/srv/app');
      log = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.stubEnv('NO_COLOR', '1');
      apiClient.getSettings.mockImplementation(async () => ({ autonomousMode: true }));
    });
    afterEach(() => {
      remote.dispose();
      log.mockRestore();
      vi.unstubAllEnvs();
      registerSkillCommands([]);
    });

    const start = async (args = ['--ssh', 'box', 'app']): Promise<void> => {
      void handleTui(args, { ssh: remote });
      await vi.waitFor(() => expect(fakeTerminal.draw).toHaveBeenCalled());
    };

    it('drives the folder there through the forward, starting no server here, and says On <host>', async () => {
      await start();

      expect(daemon.ensureDaemonOwned).not.toHaveBeenCalled();
      expect(daemon.findFreePort).not.toHaveBeenCalled();
      expect(leftDaemon.findLeftDaemon).not.toHaveBeenCalled();
      const [port, workspace, surface, forwarded] = apiClient.ApiClient.mock.calls[0] as unknown as [number, string, string, { hostPort: number; token(): string }];
      expect([port, workspace, surface]).toEqual([remote.forwards[0].localPort, '/srv/app', 'tui']);
      expect([forwarded.hostPort, forwarded.token()]).toEqual([3742, 'remote-token']);
      expect(frame().split('\n')[0].trim()).toBe('On box · /srv/app');
      // The server there says what its own settings are.
      expect(frame()).toMatch(/Autonomy\s+Full/);
    });

    it('offers the skills of the folder there as commands', async () => {
      apiClient.listSkills.mockImplementationOnce(async () => ({ skills: [{ name: 'far-skill', description: 'Over there', appliesTo: 'planner' }] }));
      await start();

      expect(findCommand('far-skill')).toBeDefined();
    });

    it('leaves the server there running on quit, without asking, and ends the forward', async () => {
      await start();
      fakeTerminal.onKey!({ name: 'ctrl-c' });

      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
      expect(daemon.stopDaemon).not.toHaveBeenCalled();
      expect(leftDaemon.daemonHasLiveRun).not.toHaveBeenCalled();
      expect(remote.forwards[0].closed).toBe(true);
      expect(log).toHaveBeenCalledWith('Disconnected from box. Ordewell keeps running there.');
    });

    it('ends the forward when the terminal goes away', async () => {
      await start();
      const added = listenersFor('SIGHUP').filter((l) => !priorListeners.get('SIGHUP')!.includes(l));
      (added[0] as () => void)();

      expect(remote.forwards[0].closed).toBe(true);
      expect(daemon.stopDaemon).not.toHaveBeenCalled();
    });

    it('says when the connection drops', async () => {
      await start();
      remote.forwards[0].drop();

      await vi.waitFor(() => expect(frame().replace(/\s+/g, ' ')).toContain('Lost the connection to box'));
    });

    it('says how to sign a runner in there, and runs nothing on this computer', async () => {
      apiClient.getSettings.mockImplementation(async () => ({ aiProvider: 'claude-code' }));
      apiClient.getRunners.mockImplementation(async () => ({
        runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true, auth: { state: 'signed-out', loginCommand: ['claude', 'auth', 'login'] } }],
        orchestratorModel: '',
      }));
      const spawn = vi.fn();
      void handleTui(['--ssh', 'box'], { ssh: remote, spawn: spawn as unknown as LoginSpawn });
      await vi.waitFor(() => expect(frame()).toContain('Claude Code is not signed in'));
      type('/login');

      await vi.waitFor(() => expect(frame().replace(/\s+/g, ' ')).toContain('Sign in on box itself'));
      expect(frame().replace(/\s+/g, ' ')).toContain('`claude auth login`');
      expect(spawn).not.toHaveBeenCalled();
      expect(fakeTerminal.suspend).not.toHaveBeenCalled();
    });

    it('does not update this computer from a session on another', async () => {
      await start();
      type('/update');

      await vi.waitFor(() => expect(frame().replace(/\s+/g, ' ')).toContain('To update Ordewell on box'));
    });

    it('keeps its mouse choice here and writes nothing else of this computer', async () => {
      await start();
      type('/mouse off');

      await vi.waitFor(() => expect(saveEnvVar).toHaveBeenCalledWith('ORDEWELL_TUI_MOUSE', 'false'));
      type('/key-set deepseek sk-remote');
      await vi.waitFor(() => expect(apiClient.updateSettings).toHaveBeenCalledWith({ env: { DEEPSEEK_API_KEY: 'sk-remote' } }));
      expect(saveEnvVar).toHaveBeenCalledTimes(1);
    });

    const refused = async (args: string[]): Promise<string> => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      exitSpy.mockImplementation((() => { throw new Error('exit'); }) as never);
      await expect(handleTui(args, { ssh: remote })).rejects.toThrow('exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(fakeTerminal.draw).not.toHaveBeenCalled();
      const message = String(error.mock.calls[0][0]);
      error.mockRestore();
      return message;
    };

    it('prints how to connect once from a terminal when ssh would prompt', async () => {
      remote.answers.connect = { code: 255, stdout: '', stderr: 'Permission denied (publickey).' };

      const message = await refused(['--ssh', 'box', '/srv/app']);

      expect(message).toContain('Connect once from a terminal');
      expect(message).toContain('  1. Run: ssh box');
      expect(message).toContain('  3. Run: ordewell tui --ssh box /srv/app');
    });

    it('refuses --port beside --ssh before running ssh', async () => {
      const message = await refused(['--ssh', 'box', '--port', '4000']);

      expect(message).toContain('--port does not apply with --ssh');
      expect(remote.scripts).toEqual([]);
    });
  });
});
