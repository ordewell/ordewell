import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../ClaudeCodeAdapter';
import { CodexAdapter } from '../CodexAdapter';
import type { AgentAdapter, AgentProcessDeps, TaskStartOptions } from '../AgentAdapter';
import { resolveTaskRunnerFlags } from '../../../plugins/resolveArgs';
import { CLAUDE_CODE_MANIFEST } from '../../../plugins/builtin/claude-code.manifest';
import { CODEX_MANIFEST } from '../../../plugins/builtin/codex.manifest';
import { ABSENT_REPO, codexAnswer, fakeProcessDeps, fakeSpawn, fixture } from '../../__tests__/harnessTestKit';
import { homeEnv, setEnv } from '../../../testEnv';
import { CodexSandboxAvailability } from '../codexSandbox';
import { RunnerRegistry } from '../../../plugins/RunnerRegistry';
import { globalEnvFile, loadEnvFileInto, writeEnvFileVars } from '../../../utils/globalEnvFile';
import { forgetOrdewellEnv } from '../../../utils/ordewellEnv';

/**
 * A provider key Ordewell saved itself (`/key-set`, `~/.ordewell/.env`) is for
 * its own API planner and built-in runner. Loaded into Ordewell's environment,
 * it must not reach a coding agent Ordewell starts, which would sign in with it
 * instead of the account the user chose for that agent (#511). A key the user
 * exported in their own shell is theirs to hand on, whatever its value: what
 * decides is where the value came from, not what it is. What each purpose
 * keeps of every other kind of variable is `childEnv.test.ts`'s table.
 */

// Synthetic values, never real keys.
const SAVED = { ANTHROPIC_API_KEY: 'sk-ant-saved-synthetic', OPENAI_API_KEY: 'sk-openai-saved-synthetic', GEMINI_API_KEY: 'gemini-saved-synthetic', XAI_API_KEY: 'xai-saved-synthetic' };

let restoreHome: () => void;
beforeEach(() => {
  restoreHome = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-saved-keys-'))));
});
afterEach(() => {
  forgetOrdewellEnv();
  vi.unstubAllEnvs();
  restoreHome();
});

/** Saves the keys as `/key-set` does, and loads them into this process as the CLI and the daemon do at their start. */
function savedAndLoaded(keys: Record<string, string>): void {
  writeEnvFileVars(globalEnvFile(), keys);
  for (const name of Object.keys(keys)) vi.stubEnv(name, undefined);
  loadEnvFileInto(process.env, globalEnvFile());
}

function deps(spawned: ReturnType<typeof fakeSpawn>, envs: NodeJS.ProcessEnv[], workspace: Record<string, string> = {}): AgentProcessDeps {
  return fakeProcessDeps(
    (command, args, options) => { envs.push(options.env); return spawned.spawn(command, args, options); },
    { platform: 'linux', workspaceEnv: async () => workspace },
  );
}

const claudeTask: TaskStartOptions = { kind: 'task', cwd: ABSENT_REPO, mode: 'acceptEdits', flags: resolveTaskRunnerFlags(CLAUDE_CODE_MANIFEST, { mode: 'acceptEdits' }) };
const codexTask: TaskStartOptions = { kind: 'task', cwd: ABSENT_REPO, mode: 'agent', flags: resolveTaskRunnerFlags(CODEX_MANIFEST, { mode: 'agent' }) };

async function started(adapter: AgentAdapter, start: Promise<void>, envs: NodeJS.ProcessEnv[]): Promise<NodeJS.ProcessEnv> {
  try {
    await start;
    return envs[0];
  } finally {
    adapter.dispose();
  }
}

describe('Claude Code', () => {
  it('starts without the Anthropic key Ordewell saved, so it runs on its own sign-in', async () => {
    savedAndLoaded(SAVED);
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = new ClaudeCodeAdapter(deps(spawned, envs));
    const env = await started(adapter, adapter.start(claudeTask), envs);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });
});

describe('Codex', () => {
  it('starts without the OpenAI key Ordewell saved, so it runs on its own sign-in', async () => {
    savedAndLoaded(SAVED);
    const spawned = fakeSpawn([fixture('codex', 'handshake'), codexAnswer('task-thread')]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = new CodexAdapter(deps(spawned, envs));
    const env = await started(adapter, adapter.start(codexTask), envs);
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });
});

describe('a key the user exported in their own shell', () => {
  it('reaches the agent, since it is not the one Ordewell saved', async () => {
    writeEnvFileVars(globalEnvFile(), SAVED);
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-exported-synthetic');
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = new ClaudeCodeAdapter(deps(spawned, envs));
    const env = await started(adapter, adapter.start(claudeTask), envs);
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-exported-synthetic');
  });

  // Bug: judged by value, a key exported on purpose was dropped when the same key was also saved with /key-set.
  it('reaches Claude Code though the same value is saved', async () => {
    writeEnvFileVars(globalEnvFile(), SAVED);
    vi.stubEnv('ANTHROPIC_API_KEY', SAVED.ANTHROPIC_API_KEY);
    loadEnvFileInto(process.env, globalEnvFile());
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = new ClaudeCodeAdapter(deps(spawned, envs));
    const env = await started(adapter, adapter.start(claudeTask), envs);
    expect(env.ANTHROPIC_API_KEY).toBe(SAVED.ANTHROPIC_API_KEY);
  });

  it('reaches Codex though the same value is saved', async () => {
    writeEnvFileVars(globalEnvFile(), SAVED);
    vi.stubEnv('OPENAI_API_KEY', SAVED.OPENAI_API_KEY);
    loadEnvFileInto(process.env, globalEnvFile());
    const spawned = fakeSpawn([fixture('codex', 'handshake'), codexAnswer('task-thread')]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = new CodexAdapter(deps(spawned, envs));
    const env = await started(adapter, adapter.start(codexTask), envs);
    expect(env.OPENAI_API_KEY).toBe(SAVED.OPENAI_API_KEY);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });
});

describe('a key from the workspace', () => {
  it('reaches the agent: the project\'s own .ordewell/env sets it on purpose', async () => {
    savedAndLoaded(SAVED);
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = new ClaudeCodeAdapter(deps(spawned, envs, { ANTHROPIC_API_KEY: SAVED.ANTHROPIC_API_KEY }));
    const env = await started(adapter, adapter.start(claudeTask), envs);
    expect(env.ANTHROPIC_API_KEY).toBe(SAVED.ANTHROPIC_API_KEY);
  });
});

describe('the probe of Codex\'s sandbox', () => {
  it('starts Codex without the OpenAI key Ordewell saved, a key exported in the shell kept', async () => {
    savedAndLoaded(SAVED);
    vi.stubEnv('XAI_API_KEY', 'xai-exported-synthetic');
    const spawned = fakeSpawn([], { probe: () => ({ code: 0 }) });
    const envs: NodeJS.ProcessEnv[] = [];
    const probeDeps: AgentProcessDeps = {
      spawn: (command, args, options) => { envs.push(options.env); return spawned.spawn(command, args, options); },
      fetch: (async () => { throw new Error('no HTTP in this test'); }) as unknown as typeof fetch,
      platform: 'linux',
      resolvePath: async () => '/usr/bin',
    };
    await new CodexSandboxAvailability(new RunnerRegistry(), probeDeps, { cwd: '/repo', env: process.env }).refresh();
    expect(envs).toHaveLength(1);
    expect(envs[0].OPENAI_API_KEY).toBeUndefined();
    expect(envs[0].XAI_API_KEY).toBe('xai-exported-synthetic');
  });
});
