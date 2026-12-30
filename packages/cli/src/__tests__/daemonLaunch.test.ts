import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The standalone binary has no server file beside it: it is its own daemon,
// started as `<binary> __daemon ...` (ADR-0065). Which argv each mode spawns is
// the whole difference, so spawn and the binary check are what is faked here.
const spawned = vi.hoisted(() => ({ calls: [] as Array<{ file: string; args: string[] }>, detached: [] as Array<boolean | undefined>, envs: [] as Array<NodeJS.ProcessEnv | undefined> }));
const sea = vi.hoisted(() => ({ value: false }));
/** When the spawned daemon first answers, on the (faked) clock. */
const ready = vi.hoisted(() => ({ at: 0 }));

vi.mock('child_process', async (original) => {
  const actual = await original<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((file: string, args: string[], options?: { env?: NodeJS.ProcessEnv; detached?: boolean }) => {
      spawned.calls.push({ file, args });
      spawned.detached.push(options?.detached);
      spawned.envs.push(options?.env);
      return Object.assign(new EventEmitter(), { pid: 4242, unref: () => {}, kill: () => true });
    }),
  };
});

// Down until something is spawned, so a start probes, spawns once and is done.
vi.mock('@ordewell/core', async (original) => {
  const actual = await original<typeof import('@ordewell/core')>();
  return { ...actual, isDaemonRunning: async () => spawned.calls.length > 0 && Date.now() >= ready.at, isSea: () => sea.value };
});

import { daemonCommand, ensureDaemon, startDaemon, tuiDaemonOutlives } from '../daemon';
import { handleWeb } from '../commands/web';
import { loadEnvFile } from '../utils/env';
import { globalEnvFile, writeEnvFileVars } from '@ordewell/core';
import { forgetOrdewellEnv } from '@ordewell/core/testing';

// `ordewell web` relays these to its child; left installed, a signal the
// worker gets after this file would reach a fake child that is long gone.
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
let baseline: Record<string, Array<(...a: unknown[]) => void>>;

beforeEach(() => {
  spawned.calls = [];
  spawned.envs = [];
  spawned.detached = [];
  sea.value = false;
  ready.at = 0;
  baseline = Object.fromEntries(SIGNALS.map((s) => [s, process.listeners(s) as Array<(...a: unknown[]) => void>]));
});

afterEach(() => {
  for (const signal of SIGNALS) {
    for (const listener of process.listeners(signal)) if (!baseline[signal].includes(listener as never)) process.off(signal, listener);
  }
});

describe('daemonCommand', () => {
  it('runs the server file under this Node outside the binary', () => {
    const command = daemonCommand(['--port', '5000'], () => '/opt/web/dist/server/main.js', false);
    expect(command).toEqual({ file: process.execPath, args: ['/opt/web/dist/server/main.js', '--port', '5000'] });
  });

  it('runs the binary itself as `__daemon` inside it, never looking for a server file', () => {
    const serverPath = vi.fn(() => '/nowhere/main.js');
    const command = daemonCommand(['--port', '5000', '--pid-file', '/tmp/p'], serverPath, true);
    expect(command).toEqual({ file: process.execPath, args: ['__daemon', '--port', '5000', '--pid-file', '/tmp/p'] });
    expect(serverPath).not.toHaveBeenCalled();
  });
});

describe('the commands that start a daemon, inside the binary', () => {
  it('`ordewell web` runs the binary as its foreground daemon', async () => {
    sea.value = true;
    await handleWeb(['--port', '5123']);
    expect(spawned.calls).toEqual([{ file: process.execPath, args: ['__daemon', '--port', '5123'] }]);
  });

  it('a background daemon gets the same arguments a server file would', async () => {
    sea.value = true;
    await startDaemon(5124, { quiet: true });
    expect(spawned.calls).toHaveLength(1);
    const [{ file, args }] = spawned.calls;
    expect(file).toBe(process.execPath);
    expect(args[0]).toBe('__daemon');
    expect(args.slice(1, 3)).toEqual(['--port', '5124']);
    expect(args[3]).toBe('--pid-file');
    expect(args.slice(5)).toEqual([]);
  });
});

// A TUI's run outlives the TUI (ADR-0084 M7): its daemon has to leave the
// terminal's process group, or a hangup reaches it too.
describe('the daemon a TUI starts', () => {
  it.each(['darwin', 'linux'] as const)('is detached on %s, watches its TUI and goes once idle', async (platform) => {
    await startDaemon(5128, { tui: true, quiet: true, platform });
    expect(spawned.detached).toEqual([true]);
    expect(spawned.calls[0].args.slice(-3)).toEqual(['--watch-parent', String(process.pid), '--exit-when-idle']);
  });

  it('stays in the TUI\'s console on Windows and dies with it', async () => {
    await startDaemon(5129, { tui: true, quiet: true, platform: 'win32' });
    expect(spawned.detached).toEqual([false]);
    expect(spawned.calls[0].args.slice(-2)).toEqual(['--watch-parent', String(process.pid)]);
  });

  it('says which platforms keep a TUI\'s daemon going', () => {
    expect(['darwin', 'linux', 'win32'].map((p) => tuiDaemonOutlives(p as NodeJS.Platform))).toEqual([true, true, false]);
  });
});

// A daemon started from a coding agent's shell outlives that session, and would hand its identity and
// messaging token to every runner it starts, each linked to a session that never asked for it.
describe('the environment a daemon starts under', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  const startedFromClaudeCode = () => {
    vi.stubEnv('CLAUDECODE', '1');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '925f0553-parent');
    vi.stubEnv('CLAUDE_CODE_CHILD_SESSION', '1');
    vi.stubEnv('CLAUDE_CODE_MESSAGING_TOKEN', 'parent-messaging-synthetic');
    vi.stubEnv('CODEX_THREAD_ID', 'thread-parent');
    vi.stubEnv('OPENCODE_SESSION_ID', 'ses_parent');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://gateway.example/anthropic');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/home/u/.claude-work');
    vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=8192');
  };

  const expectNoParentSession = (env: NodeJS.ProcessEnv | undefined) => {
    expect(Object.keys(env ?? {}).filter((name) => /^(CLAUDECODE|CLAUDE_CODE_SESSION_ID|CLAUDE_CODE_CHILD_SESSION|CLAUDE_CODE_MESSAGING_TOKEN|CODEX_THREAD_ID|OPENCODE_SESSION_ID)$/i.test(name))).toEqual([]);
    expect(env?.ANTHROPIC_BASE_URL).toBe('https://gateway.example/anthropic');
    expect(env?.CLAUDE_CONFIG_DIR).toBe('/home/u/.claude-work');
    // The daemon's own Node flags are the user's to set: only a runner leaves them behind.
    expect(env?.NODE_OPTIONS).toBe('--max-old-space-size=8192');
  };

  it('a background daemon leaves the parent agent session behind, and keeps what configures an agent', async () => {
    startedFromClaudeCode();
    await startDaemon(5126, { quiet: true });
    expect(spawned.envs).toHaveLength(1);
    expectNoParentSession(spawned.envs[0]);
  });

  it('`ordewell web` does the same for its foreground daemon', async () => {
    startedFromClaudeCode();
    sea.value = true;
    await handleWeb(['--port', '5127']);
    expectNoParentSession(spawned.envs[0]);
  });

  // The daemon loads ~/.ordewell/.env itself and knows which keys it took from
  // there (ADR-0087); handed the CLI's copy, it would take a saved key for one
  // the user launched it with, and pass it to every agent it starts (#511).
  it('leaves the keys the CLI loaded from ~/.ordewell/.env for the daemon to load, and keeps the ones the shell exported', async () => {
    writeEnvFileVars(globalEnvFile(), { ANTHROPIC_API_KEY: 'sk-ant-saved-synthetic', OPENAI_API_KEY: 'sk-openai-same-synthetic' });
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-same-synthetic');
    try {
      loadEnvFile();
      expect(process.env.ANTHROPIC_API_KEY).toBe('sk-ant-saved-synthetic');
      await startDaemon(5128, { quiet: true });
      expect(spawned.envs[0]?.ANTHROPIC_API_KEY).toBeUndefined();
      expect(spawned.envs[0]?.OPENAI_API_KEY).toBe('sk-openai-same-synthetic');
    } finally {
      forgetOrdewellEnv();
      writeEnvFileVars(globalEnvFile(), { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined });
    }
  });
});

// The terminal UI's first frame waits on this start; a silent wait reads as a hang (F4).
describe('a daemon start that takes a while', () => {
  afterEach(() => { vi.useRealTimers(); });

  const logged = async (answersAfterMs: number): Promise<string[]> => {
    vi.useFakeTimers();
    ready.at = Date.now() + answersAfterMs;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const started = startDaemon(5125, { tui: true });
      await vi.advanceTimersByTimeAsync(answersAfterMs + 1_000);
      await started;
      return log.mock.calls.map(([line]) => String(line));
    } finally {
      log.mockRestore();
    }
  };

  it('says once what it is still waiting for, and where the log is, before the daemon answers', async () => {
    const lines = await logged(8_000);
    const waiting = lines.filter((line) => line.startsWith('Still waiting'));
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toContain('port 5125');
    expect(waiting[0]).toMatch(/Its log: .+/);
    expect(lines.at(-1)).toContain('Server started on http://127.0.0.1:5125');
  });

  it('puts all of it on stderr for a command that only needs the daemon, whose stdout is its own', async () => {
    vi.useFakeTimers();
    ready.at = Date.now() + 8_000;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const needed = ensureDaemon(5130);
      await vi.advanceTimersByTimeAsync(9_000);
      await needed;
      const said = error.mock.calls.map(([line]) => String(line));
      expect(said).toEqual([
        expect.stringMatching(/^Server not running/),
        expect.stringMatching(/^Still waiting/),
        expect.stringMatching(/^Server started on http:\/\/127\.0\.0\.1:5130/),
      ]);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('says nothing more when the daemon answers at once', async () => {
    const lines = await logged(0);
    expect(lines.some((line) => line.startsWith('Still waiting'))).toBe(false);
  });
});
