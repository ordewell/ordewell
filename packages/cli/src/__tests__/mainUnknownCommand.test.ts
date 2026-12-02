import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../versionCheck', async () => {
  const { vi: v } = await import('vitest');
  return { startHeadlessVersionCheck: v.fn(), startCliVersionCheck: v.fn() };
});
vi.mock('../utils/env', () => ({ loadEnvFile: vi.fn(), moveAutonomyToSettings: vi.fn() }));

const originalArgv = process.argv;
let err: string[];
let exits: Array<string | number | null | undefined>;

beforeEach(() => {
  err = [];
  exits = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => { exits.push(code); }) as never);
});

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

describe('ordewell <name that Object.prototype owns>', () => {
  // COMMANDS is a plain object, so a lookup by name reaches inherited members
  // and would run them as handlers instead of reporting an unknown command.
  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])('%s is an unknown command', async (name) => {
    vi.resetModules();
    process.argv = ['node', 'ordewell', name];
    await import('../main');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(err).toEqual([`Unknown command: ${name}`, 'Run `ordewell --help` for usage.']);
    expect(exits).toEqual([1]);
  });
});

describe('ordewell unknown command suggestions', () => {
  it('suggests status for stauts without succeeding', async () => {
    vi.resetModules();
    process.argv = ['node', 'ordewell', 'stauts'];
    await import('../main');

    expect(err).toEqual([
      'Unknown command: stauts',
      'Did you mean status?',
      'Run `ordewell --help` for usage.',
    ]);
    expect(exits).toEqual([1]);
  });

  it('does not suggest a command for an unrelated name', async () => {
    vi.resetModules();
    process.argv = ['node', 'ordewell', 'zzzzzzzzzz'];
    await import('../main');

    expect(err).toEqual([
      'Unknown command: zzzzzzzzzz',
      'Run `ordewell --help` for usage.',
    ]);
    expect(exits).toEqual([1]);
  });

  it('preserves the existing long-dash hint', async () => {
    vi.resetModules();
    process.argv = ['node', 'ordewell', '—version'];
    await import('../main');

    expect(err).toEqual([
      'Unknown command: —version',
      'Did you mean --version? It starts with a long dash (—) where -- was meant; some keyboards and apps make that change.',
      'Run `ordewell --help` for usage.',
    ]);
    expect(exits).toEqual([1]);
  });

  it.each([false, true])('only suggests registered commands (containers registered: %s)', async (registered) => {
    const handler = vi.fn();
    vi.resetModules();
    vi.doMock('../commands/registry', () => ({
      COMMANDS: { status: handler, ...(registered ? { containers: handler } : {}) },
    }));
    try {
      process.argv = ['node', 'ordewell', 'contianers'];
      await import('../main');

      expect(err).toEqual([
        'Unknown command: contianers',
        ...(registered ? ['Did you mean containers?'] : []),
        'Run `ordewell --help` for usage.',
      ]);
      expect(exits).toEqual([1]);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('../commands/registry');
      vi.resetModules();
    }
  });
});
