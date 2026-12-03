import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { failedRestrictionCheck } from '../acpRestrictionCheck';
import type { AgentProcessDeps, SpawnFn } from '../AgentAdapter';

/**
 * A restriction's check runs without any provider key (ADR-0060, R3), whichever
 * layer would have handed it one: the host's variables, the workspace's
 * (`.ordewell/env`, direnv) or the start's own.
 */

/** A check that fails while any of `names` is in its environment. */
const checkWithout = (names: readonly string[]) => [
  '-e',
  `const found = ${JSON.stringify(names)}.filter((n) => n in process.env); if (found.length) { console.log('saw ' + found.join(',')); process.exit(3); }`,
];

describe('a restriction check', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function run(workspace: Record<string, string>, names: readonly string[], env: Record<string, string> = {}): Promise<string | null> {
    const dir = mkdtempSync(join(tmpdir(), 'ordewell-restriction-check-'));
    dirs.push(dir);
    const deps: AgentProcessDeps = {
      spawn: spawn as unknown as SpawnFn,
      fetch: async () => { throw new Error('no HTTP in this test'); },
      resolvePath: async () => dirname(process.execPath),
      workspaceEnv: async () => workspace,
    };
    return failedRestrictionCheck(deps, { cwd: dir, startIn: dir, command: process.execPath, args: checkWithout(names), env });
  }

  it('runs without a provider key the workspace sets', async () => {
    expect(await run({ OPENROUTER_API_KEY: 'sk-or-v1-synthetic' }, ['OPENROUTER_API_KEY'])).toBeNull();
  });

  it('runs without a provider key the host sets', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-synthetic');
    vi.stubEnv('XAI_API_KEY', 'xai-synthetic');
    expect(await run({}, ['OPENAI_API_KEY', 'XAI_API_KEY'])).toBeNull();
  });

  it('keeps the variables that are not a provider key', async () => {
    const failed = await run({ KIMI_SHARE_DIR: '/kept' }, ['KIMI_SHARE_DIR', 'KIMI_CONFIG_HOME'], { KIMI_CONFIG_HOME: '/also' });
    expect(failed).toContain('saw KIMI_SHARE_DIR,KIMI_CONFIG_HOME');
  });
});
