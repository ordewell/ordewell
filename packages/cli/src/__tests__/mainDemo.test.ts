import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `ordewell demo` through the real main.ts (ADR-0079): it runs the demo and
 * nothing else a command start does. No version check, which would ping and
 * count an install (ADR-0048), and no settings read, moved or migrated.
 */
const hoisted = vi.hoisted(() => ({
  calls: [] as string[],
  demo: [] as string[][],
}));

// Two commands stand in for the registry, so no real handler reaches a daemon.
vi.mock('../commands/registry', () => ({
  COMMANDS: {
    demo: (args: string[]) => { hoisted.demo.push(args); },
    status: () => undefined,
  },
}));
vi.mock('../versionCheck', () => ({
  startHeadlessVersionCheck: () => { hoisted.calls.push('version check'); },
  startCliVersionCheck: () => { hoisted.calls.push('version check'); },
}));
vi.mock('../utils/env', () => ({
  loadEnvFile: () => { hoisted.calls.push('loadEnvFile'); },
  moveAutonomyToSettings: () => { hoisted.calls.push('moveAutonomyToSettings'); },
}));
vi.mock('@ordewell/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ordewell/core')>()),
  migrateOldConfigDir: () => { hoisted.calls.push('migrateOldConfigDir'); },
}));

const originalArgv = process.argv;
let out: string[];

async function ordewell(...args: string[]): Promise<void> {
  vi.resetModules();
  process.argv = ['node', 'ordewell', ...args];
  await import('../main');
  await new Promise((resolve) => setTimeout(resolve, 20));
}

beforeEach(() => {
  hoisted.calls.length = 0;
  hoisted.demo.length = 0;
  out = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
});

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

describe('ordewell demo', () => {
  it('runs the demo, with no version check and no settings read or migrated', async () => {
    await ordewell('demo');

    expect(hoisted.demo).toEqual([[]]);
    expect(hoisted.calls).toEqual([]);
  });

  it('prints its own usage for --help, saying it is scripted', async () => {
    await ordewell('demo', '--help');

    expect(hoisted.demo).toEqual([]);
    expect(hoisted.calls).toEqual([]);
    const text = out.join('\n');
    expect(text).toContain('Usage: ordewell demo');
    expect(text).toContain('Scripted demo: no real agent ran.');
  });

  it('is listed in the global help', async () => {
    await ordewell('--help');

    expect(out.join('\n')).toMatch(/ordewell demo\s+Watch a scripted run/);
  });

  it('still reads settings and checks the version for any other command', async () => {
    await ordewell('status');

    expect(hoisted.calls).toEqual(expect.arrayContaining(['migrateOldConfigDir', 'loadEnvFile', 'version check']));
  });
});
