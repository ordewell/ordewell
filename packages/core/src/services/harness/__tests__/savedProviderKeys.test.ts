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
import { probeEnv, runnerEnv, withoutSavedProviderKeys } from '../runnerEnv';
import { CodexSandboxAvailability } from '../codexSandbox';
import { RunnerRegistry } from '../../../plugins/RunnerRegistry';
import { globalEnvFile, writeEnvFileVars } from '../../../utils/globalEnvFile';

/**
 * A provider key Ordewell saved itself (`/key-set`, `~/.ordewell/.env`) is for
 * its own API planner and built-in runner. Loaded into Ordewell's environment,
 * it must not reach a coding agent Ordewell starts, which would sign in with it
 * instead of the account the user chose for that agent (#511). A key the user
 * exported in their own shell, with another value, is theirs to hand on.
 */

// Synthetic values, never real keys.
const SAVED = { ANTHROPIC_API_KEY: 'sk-ant-saved-synthetic', OPENAI_API_KEY: 'sk-openai-saved-synthetic', GEMINI_API_KEY: 'gemini-saved-synthetic', XAI_API_KEY: 'xai-saved-synthetic' };

let restoreHome: () => void;
beforeEach(() => {
  restoreHome = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-saved-keys-'))));
});
afterEach(() => {
  vi.unstubAllEnvs();
  restoreHome();
});

/** Saves the keys as `/key-set` does, and loads them into this process as the CLI and the daemon do at their start. */
function savedAndLoaded(keys: Record<string, string>): void {
  writeEnvFileVars(globalEnvFile(), keys);
  for (const [name, value] of Object.entries(keys)) vi.stubEnv(name, value);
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
});

describe('the environment of any child Ordewell starts', () => {
  it('drops every saved provider key, from the host and a workspace alike, under any spelling', () => {
    savedAndLoaded(SAVED);
    const env = runnerEnv('/usr/bin', { Xai_Api_Key: SAVED.XAI_API_KEY }, {}, undefined, 'linux');
    expect(Object.keys(env).filter((name) => name.toUpperCase() in SAVED)).toEqual([]);
  });

  it('keeps a key the adapter hands on purpose, whatever its value', () => {
    savedAndLoaded(SAVED);
    const env = runnerEnv('/usr/bin', {}, { GEMINI_API_KEY: SAVED.GEMINI_API_KEY }, undefined, 'linux');
    expect(env.GEMINI_API_KEY).toBe(SAVED.GEMINI_API_KEY);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('drops a key saved in quotes, which the daemon holds as typed and the file reads back without them', () => {
    // `/key-set anthropic "sk-ant-..."` sends the value as typed: a settings
    // write puts it in the daemon's environment quotes and all, and the file
    // line `ANTHROPIC_API_KEY="sk-ant-..."` reads back unquoted.
    savedAndLoaded({ ANTHROPIC_API_KEY: '"sk-ant-quoted-synthetic"', OPENAI_API_KEY: "'sk-openai-quoted-synthetic' " });
    const env = runnerEnv('/usr/bin', {}, {}, undefined, 'linux');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  it('drops a key saved in quotes from a probe and a research tool command too', () => {
    savedAndLoaded({ ANTHROPIC_API_KEY: '"sk-ant-quoted-synthetic"' });
    expect(probeEnv('/usr/bin').ANTHROPIC_API_KEY).toBeUndefined();
    expect(withoutSavedProviderKeys().ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('judges the file as it stands, so a key replaced since the start is the user\'s', () => {
    savedAndLoaded(SAVED);
    writeEnvFileVars(globalEnvFile(), { ANTHROPIC_API_KEY: 'sk-ant-replaced-synthetic' });
    expect(runnerEnv('/usr/bin', {}, {}, undefined, 'linux').ANTHROPIC_API_KEY).toBe(SAVED.ANTHROPIC_API_KEY);
  });

  it('never carries an MCP token or the web-search key and URL, from the host or a workspace', () => {
    savedAndLoaded(SAVED);
    vi.stubEnv('ORDEWELL_MCP_TOKEN_0', 'Bearer parent-synthetic');
    vi.stubEnv('ORDEWELL_WEB_SEARCH_KEY', 'BSA-synthetic');
    vi.stubEnv('ORDEWELL_WEB_SEARCH_URL', 'https://search.example');
    const env = runnerEnv('/usr/bin', { ORDEWELL_MCP_TOKEN_1: 'Bearer workspace-synthetic', ORDEWELL_WEB_SEARCH_KEY: 'workspace-synthetic' }, {}, undefined, 'linux');
    expect(Object.keys(env).filter((name) => /^ORDEWELL_(MCP_TOKEN_|WEB_SEARCH_(KEY|URL)$)/.test(name))).toEqual([]);
  });

  it('is the same for a probe of an agent: its version, sign-in status or model list', () => {
    savedAndLoaded(SAVED);
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-exported-synthetic');
    const env = probeEnv('/usr/bin', { ...process.env, CODEX_HOME: '/accounts/work' });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBe('sk-openai-exported-synthetic');
    expect(env.CODEX_HOME).toBe('/accounts/work');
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
