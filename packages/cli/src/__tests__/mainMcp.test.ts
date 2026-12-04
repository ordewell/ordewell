import { afterEach, describe, expect, it, vi } from 'vitest';

/** `ordewell mcp` through the real main.ts and registry: no version check, since its stderr is a log nobody reads (ADR-0083 S5). */
const hoisted = vi.hoisted(() => ({ served: [] as string[][] }));

vi.mock('../versionCheck', () => ({ startHeadlessVersionCheck: vi.fn(), startCliVersionCheck: vi.fn() }));
vi.mock('../utils/env', () => ({ loadEnvFile: vi.fn(), moveAutonomyToSettings: vi.fn() }));
vi.mock('../commands/status', () => ({ handleStatus: vi.fn(async () => {}) }));
vi.mock('../commands/mcp', () => ({ handleMcp: vi.fn(async (args: string[]) => { hoisted.served.push(args); }) }));
vi.mock('@ordewell/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ordewell/core')>()),
  migrateOldConfigDir: vi.fn(),
}));

const originalArgv = process.argv;

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

async function ordewell(...args: string[]): Promise<void> {
  vi.resetModules();
  process.argv = ['node', 'ordewell', ...args];
  await import('../main');
  await new Promise((resolve) => setTimeout(resolve, 50));
}

describe('ordewell mcp', () => {
  it('serves without starting a version check', async () => {
    await ordewell('mcp', '--port', '4100');
    const { startHeadlessVersionCheck } = await import('../versionCheck');
    expect(hoisted.served).toEqual([['--port', '4100']]);
    expect(startHeadlessVersionCheck).not.toHaveBeenCalled();
  });

  it('another command still starts one, so the exclusion is mcp\'s alone', async () => {
    await ordewell('status');
    const { startHeadlessVersionCheck } = await import('../versionCheck');
    expect(startHeadlessVersionCheck).toHaveBeenCalledTimes(1);
  });
});
