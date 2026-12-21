import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  getProviderMeta, globalEnvFile, ModelResolver, PROVIDER_PRIORITY, resetInstalledPlanner, resetRunnerAuth, RunnerInstallation, RunnerRegistry,
  runnerChoice, runnerReadiness, SettingsService, setHostCredentials, setSharedProviderCredentials, withHostCredentials, workspaceEnvOf,
} from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { __resetConfig, __setConfig, __setWorkspaceConfig } from '../test/vscode.mock';
import { lendHeldCredentials, VsCodeConfig } from '../adapters/VsCodeConfig';
import { SecretStore } from '../adapters/SecretStore';
import { ModelDiscovery, type ModelDiscoveryDeps } from '../ModelDiscovery';

/*
 * Cline is handed a provider key over its environment, never over ACP, and
 * the TUI and Desktop's daemon have the keys saved in `~/.ordewell/.env` in
 * theirs. VS Code keeps that file out of its environment, so the same saved
 * key read as ready in the terminal and "API key needed" here (#61 F1). Fake
 * keys only, a fake home, and no Cline is ever run.
 */

const SAVED_KEY = 'sk-or-saved-FAKE-cline-0000';
const OPENROUTER = 'https://openrouter.ai/api/v1';

const CREDENTIAL_VARS = [
  ...PROVIDER_PRIORITY.flatMap((provider) => {
    const meta = getProviderMeta(provider);
    return [meta.apiKeyEnvVar, ...meta.detectEnvVars, ...(meta.baseUrlEnvVar ? [meta.baseUrlEnvVar] : [])];
  }),
  'AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'CLINE_API_KEY', 'CLINE_PROVIDER', 'CLINE_MODEL', 'CLINE_PROVIDER_SETTINGS_PATH', 'OPENAI_BASE_URL',
];

let home: string;
let ws: string;
let restoreEnv: () => void;
let lent: (() => void) | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-cline-home-'));
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-cline-ws-'));
  restoreEnv = setEnv({
    ...homeEnv(home),
    ORDEWELL_SETTINGS_PATH: path.join(home, 'settings.json'),
    ORDEWELL_DIRENV: 'false',
    ...Object.fromEntries(CREDENTIAL_VARS.map((name) => [name, undefined])),
  });
  __resetConfig();
  resetInstalledPlanner();
  resetRunnerAuth();
});

afterEach(() => {
  lent?.();
  lent = undefined;
  setHostCredentials(undefined);
  setSharedProviderCredentials(undefined);
  restoreEnv();
  __resetConfig();
  resetRunnerAuth();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(ws, { recursive: true, force: true });
});

function saveGlobal(lines: string): void {
  fs.mkdirSync(path.dirname(globalEnvFile()), { recursive: true });
  fs.writeFileSync(globalEnvFile(), lines, { mode: 0o600 });
}

function workspaceEnvFile(lines: string): void {
  fs.mkdirSync(path.join(ws, '.ordewell'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.ordewell', 'env'), lines);
}

function clineStore(apiKey: string): void {
  const file = path.join(home, '.cline', 'data', 'settings', 'providers.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, lastUsedProvider: 'anthropic', providers: { anthropic: { settings: { provider: 'anthropic', apiKey } } } }), { mode: 0o600 });
}

/** Where a hook writes the files a key goes with (Cline's telemetry-off settings), as discovery gives it one. */
function filesDir() {
  const dir = fs.mkdtempSync(path.join(home, 'acp-'));
  return {
    path: dir,
    write: (fileName: string, contents: string) => {
      const file = path.join(dir, fileName);
      fs.writeFileSync(file, contents, { mode: 0o600 });
      return file;
    },
    subdir: (name: string) => {
      const sub = path.join(dir, name);
      fs.mkdirSync(sub, { mode: 0o700 });
      return sub;
    },
  };
}

/** Cline's key as a start hands it, with the copy of its settings that keeps its telemetry off. */
const clineGrant = (provider: string, apiKey: string) => ({ CLINE_PROVIDER: provider, CLINE_API_KEY: apiKey, CLINE_GLOBAL_SETTINGS_PATH: expect.any(String) });

async function makeStore(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  const store = new SecretStore({
    async get(k: string) { return map.get(k); },
    async store(k: string, v: string) { map.set(k, v); },
    async delete(k: string) { map.delete(k); },
    onDidChange() { return { dispose() {} }; },
  } as never);
  await store.load();
  return store;
}

/**
 * The extension's composition as extension.ts builds it, with a fake `cline`
 * that lists a model only when handed a key. Like the real client, it starts
 * the agent under the inherited variables with the credential hook's grant
 * over them: the grant is launch variables, which no saved-key rule judges.
 */
async function host(secrets: Record<string, string> = {}) {
  const secretStore = await makeStore(secrets);
  const config = new VsCodeConfig(secretStore);
  lent = lendHeldCredentials(config);
  const registry = new RunnerRegistry();
  const runnerEnv = async () => ({ ...process.env, ...(await workspaceEnvOf(ws)) });
  const spawns: Record<string, string | undefined>[] = [];
  const inherited: Record<string, string | undefined>[] = [];
  const grants: Readonly<Record<string, string>>[] = [];
  const acpClient = vi.fn(async (_command: string, _args: string[], options?: { env?: Record<string, string | undefined>; grant?: Readonly<Record<string, string>> }) => {
    const launched = { ...options?.env, ...options?.grant };
    inherited.push({ ...options?.env });
    if (options?.grant) grants.push(options.grant);
    spawns.push(launched);
    return launched.CLINE_API_KEY ? [{ modelId: 'openrouter/fake', modelLabel: 'Fake' }] : 'signed-out' as const;
  });
  const exec = vi.fn(async (cmd: string) => {
    if (cmd.startsWith('cline')) return { stdout: '3.0.74', stderr: '' };
    throw new Error('not installed');
  });
  const modelResolver = new ModelResolver(registry, config, { env: runnerEnv, workspace: () => ws, acpClient: acpClient as never, execImpl: exec as never });
  // Judged as POSIX, where the fake `exec` answering is enough: on Windows the
  // install check also searches the real PATH, which has no `cline`.
  const installation = new RunnerInstallation(registry, exec as never, Date.now, { env: () => workspaceEnvOf(ws), workspace: () => ws, authExec: exec as never, launch: { platform: 'linux' } });
  const chatProvider = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : () => {}) });
  const discovery = new ModelDiscovery({
    vscodeApi: { window: { showWarningMessage: vi.fn() } } as never,
    config, runnerRegistry: registry, runnerInstallation: installation, modelResolver,
    chatProvider: chatProvider as never, enabledRunners: () => config.enabledRunners, modelAllowlist: () => ({}), secretStore,
    log: () => {}, refreshPlannerState: async () => {}, onApiKeySaved: async () => { modelResolver.invalidate(); },
  } satisfies ModelDiscoveryDeps);
  const hook = (name: string) => registry.getManifest(name)!.modelDiscovery.acp!.credentials!;
  /** What the hook hands a spawn of `kind`, under the variables AcpAdapter reads it with, the files that go with the key written in the fake home. */
  const handed = async (kind: 'planner' | 'task', runner = 'cline') => hook(runner)({ env: { ...process.env, ...(await workspaceEnvOf(ws)) }, kind, files: filesDir });
  async function readiness() {
    await modelResolver.modelsForRunners(['cline']);
    const ready = runnerReadiness(await installation.runnerUsability('cline'), modelResolver.getRunnerUnlisted().cline);
    return runnerChoice(ready).text;
  }
  return { config, modelResolver, discovery, spawns, inherited, grants, handed, readiness };
}

const handedKeys = (spawns: Record<string, string | undefined>[]) => spawns.map((env) => Object.entries(env).filter(([, v]) => v === SAVED_KEY).map(([k]) => k));

describe('Cline on a key saved in Ordewell\'s shared store (~/.ordewell/.env)', () => {
  it('is ready with no Cline store, and its planner\'s and task\'s spawns get the key as Cline\'s alone', async () => {
    saveGlobal(`OPENROUTER_API_KEY=${SAVED_KEY}\n`);
    const h = await host();

    expect(await h.readiness()).toBe(runnerChoice({ kind: 'ready' }).text);
    expect(handedKeys(h.spawns)).toEqual([['CLINE_API_KEY']]);
    expect(h.spawns[0]).toMatchObject({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: SAVED_KEY });
    // Handed on purpose, apart from what the agent inherits (#511).
    expect(h.grants).toEqual([clineGrant('openrouter', SAVED_KEY)]);
    expect(JSON.stringify(h.inherited)).not.toContain(SAVED_KEY);
    for (const kind of ['planner', 'task'] as const) {
      expect(await h.handed(kind)).toEqual(clineGrant('openrouter', SAVED_KEY));
    }
    // Never put into the extension host's environment, which every child and extension inherits.
    expect(process.env.OPENROUTER_API_KEY).toBeUndefined();
    expect(process.env.CLINE_API_KEY).toBeUndefined();
  });

  it('turns ready on the deliberate refresh after the key is saved from Desktop or the TUI, and back once it is removed', async () => {
    const h = await host();
    expect(await h.readiness()).toBe('API key needed');
    expect(h.spawns).toEqual([]);

    saveGlobal(`OPENROUTER_API_KEY=${SAVED_KEY}\n`);
    await h.discovery.refresh();
    expect(await h.readiness()).toBe(runnerChoice({ kind: 'ready' }).text);
    expect(await h.handed('task')).toEqual(clineGrant('openrouter', SAVED_KEY));

    fs.rmSync(globalEnvFile());
    await h.discovery.refresh();
    await expect(h.handed('task')).rejects.toThrow('Cline has no provider key Ordewell can hand it');
  });

  it('is not sent to Cline from a custom endpoint it was saved with, whatever the workspace names', async () => {
    saveGlobal(`OPENROUTER_API_KEY=${SAVED_KEY}\nOPENROUTER_BASE_URL=https://gateway.example/v1\n`);
    // A git repository, so the workspace's endpoint is read at all: outside one it is refused before this.
    execFileSync('git', ['init', '-q'], { cwd: ws, stdio: 'ignore' });
    workspaceEnvFile(`OPENROUTER_BASE_URL=${OPENROUTER}\n`);
    __setWorkspaceConfig({ openAiBaseUrl: OPENROUTER });
    const h = await host();

    expect(await h.readiness()).toBe('API key needed');
    expect(h.spawns).toEqual([]);
    await expect(h.handed('planner')).rejects.toThrow('Cline has no provider key Ordewell can hand it');
  });

  it('gives way to the user\'s own Cline variables, to a workspace\'s own key, and to Cline\'s own store', async () => {
    saveGlobal(`OPENROUTER_API_KEY=${SAVED_KEY}\n`);
    const h = await host();
    expect(await h.handed('task')).toEqual(clineGrant('openrouter', SAVED_KEY));

    workspaceEnvFile('OPENROUTER_API_KEY=sk-or-workspace-FAKE\n');
    expect(await h.handed('task')).toEqual(clineGrant('openrouter', 'sk-or-workspace-FAKE'));

    workspaceEnvFile('CLINE_PROVIDER=anthropic\nCLINE_API_KEY=sk-ant-user-FAKE\n');
    expect(await h.handed('task')).toBeNull();

    // As the daemon reads it: Cline's own login first, the key saved in Ordewell only where it has none.
    fs.rmSync(path.join(ws, '.ordewell', 'env'));
    clineStore('sk-ant-cline-store-FAKE');
    expect(await h.handed('task')).toEqual({ CLINE_PROVIDER: 'anthropic', CLINE_API_KEY: 'sk-ant-cline-store-FAKE' });
  });

  it('never reaches Cline from VS Code\'s own SecretStorage or settings, which stay the built-in runner\'s', async () => {
    __setConfig({ openAiApiKey: 'sk-or-setting-FAKE' });
    const h = await host({ anthropicKey: 'sk-ant-secret-FAKE' });

    expect(await h.readiness()).toBe('API key needed');
    expect(h.spawns).toEqual([]);
    await expect(h.handed('planner')).rejects.toThrow('Cline has no provider key Ordewell can hand it');
    // Still lent where they are today.
    expect(withHostCredentials<Record<string, string | undefined>>({}).OPENROUTER_API_KEY).toBe('sk-or-setting-FAKE');
    expect(withHostCredentials<Record<string, string | undefined>>({}).ANTHROPIC_API_KEY).toBe('sk-ant-secret-FAKE');
  });

  it('reaches Qwen Code by its own route too, as the daemon hands it: the key alone in OPENAI_API_KEY, with its telemetry off', async () => {
    saveGlobal(`OPENROUTER_API_KEY=${SAVED_KEY}\n`);
    new SettingsService().setEnabledRunners(['cline', 'qwen-code']);
    const h = await host();

    const qwen = await h.handed('task', 'qwen-code');
    expect(qwen).toMatchObject({ OPENAI_API_KEY: SAVED_KEY, OPENAI_BASE_URL: 'https://openrouter.ai/api/v1', QWEN_TELEMETRY_ENABLED: 'false' });
    expect(Object.entries(qwen ?? {}).filter(([, value]) => value === SAVED_KEY).map(([name]) => name)).toEqual(['OPENAI_API_KEY']);
  });

  it('is lent no longer once the extension lets it go', async () => {
    saveGlobal(`OPENROUTER_API_KEY=${SAVED_KEY}\n`);
    const h = await host();
    lent?.();
    lent = undefined;
    await expect(h.handed('task')).rejects.toThrow('Cline has no provider key Ordewell can hand it');
    expect(withHostCredentials<Record<string, string | undefined>>({}).OPENROUTER_API_KEY).toBeUndefined();
  });
});
