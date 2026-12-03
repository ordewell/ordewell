import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { RunnerRegistry } from '../RunnerRegistry';
import { addRunnerAccount, removeRunnerAccount } from '../../services/RunnerAccounts';
import { homeEnv, setEnv } from '../../testEnv';
import { PROVIDER_RUNNER_IDS } from '../../services/providerRunners';
import type { IConfig } from '../../interfaces/IConfig';

const config = (enabledRunners: string[]) => ({ enabledRunners }) as IConfig;

describe('RunnerRegistry', () => {
  it('lists only built-ins in picker order', () => {
    const registry = new RunnerRegistry();
    expect(registry.list().map((entry) => entry.manifest.name)).toEqual(['claude-code', 'codex', 'opencode', 'pi', 'copilot-cli', 'qwen-code', 'cline', 'gemini-cli', 'cursor-agent', 'goose', 'antigravity-cli', 'deepseek-harness', 'grok-build', 'kimi-code', ...PROVIDER_RUNNER_IDS]);
    expect(registry.getManifest('claude-code')?.runner.command).toBe('claude');
    expect(registry.get('codex')?.manifest).toBe(registry.getManifest('codex'));
  });

  it('does not resolve removed or unknown runners', () => {
    const registry = new RunnerRegistry();
    for (const id of ['custom-runner', 'toString', '__proto__', '']) {
      expect(registry.get(id)).toBeUndefined();
      expect(registry.getManifest(id)).toBeUndefined();
    }
  });

  it('filters enabled runners against built-ins, retaining picker order', () => {
    const registry = new RunnerRegistry();
    expect(registry.listEnabledIds(config(['custom-runner', 'opencode', 'claude-code']))).toEqual(['claude-code', 'opencode']);
    expect(registry.listEnabled(config([]))).toEqual([]);
  });

  it("lists each account's runner right after its agent, under the account's id and label (ADR-0082)", () => {
    const restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-registry-'))));
    try {
      const registry = new RunnerRegistry();
      const work = addRunnerAccount({ runner: 'claude-code', label: 'Work' });
      addRunnerAccount({ runner: 'codex', label: 'Personal' });
      expect(registry.list().map((entry) => entry.manifest.name).slice(0, 5)).toEqual(['claude-code', 'claude-code:work', 'codex', 'codex:personal', 'opencode']);
      const manifest = registry.getManifest('claude-code:work');
      expect(manifest).toMatchObject({ name: 'claude-code:work', displayName: 'Claude Code · Work', runner: { command: 'claude' } });
      expect(manifest?.account).toEqual({ runner: 'claude-code', id: 'work', label: 'Work', home: work.home, env: { CLAUDE_CONFIG_DIR: work.home } });
      // A host probe's mode reasons for the agent are the account's too: it is the same binary.
      registry.setUnavailableModes('claude-code', { auto: 'no classifier here' });
      expect(registry.getManifest('claude-code:work')?.modes?.find((mode) => mode.id === 'auto')?.unavailable).toBe('no classifier here');
      expect(registry.listEnabledIds(config(['claude-code:work', 'codex']))).toEqual(['claude-code:work', 'codex']);
      removeRunnerAccount('claude-code:work');
      expect(registry.get('claude-code:work')).toBeUndefined();
    } finally {
      restore();
    }
  });
});
