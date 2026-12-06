import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Hono } from 'hono';
import { ModelResolver, type ExecImpl, type IConfig, type ModelsResponse, type RunnerManifest, type RunnerRegistry } from '@ordewell/core';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { modelsRoute } from '../models';

// Each runner's listing answers what `listings` holds, once its gate is open:
// a slow CLI is one whose gate the test keeps shut.

function harnessManifest(name: string): RunnerManifest {
  return {
    name,
    displayName: name === 'opencode' ? 'OpenCode' : 'Claude Code',
    runner: { command: name, args: [] },
    modelDiscovery: {
      method: 'command',
      discoveryCommands: [{ command: name, args: ['models'], parser: 'line-by-line' }],
      fallbackModels: [],
    },
  } as unknown as RunnerManifest;
}

const ENV = ['ORDEWELL_SETTINGS_PATH', 'AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY'];

describe('the model catalog a client reads', () => {
  let dir: string;
  let pool: OrchestratorPool;
  let app: Hono;
  let listings: Record<string, string | Error>;
  let asked: string[];
  let held: Map<string, Promise<void>>;
  let release: Array<() => void>;
  const saved: Record<string, string | undefined> = {};

  function hold(runner: string): () => void {
    let open!: () => void;
    held.set(runner, new Promise<void>((resolve) => { open = resolve; }));
    release.push(open);
    return open;
  }

  beforeEach(() => {
    for (const key of ENV) saved[key] = process.env[key];
    for (const key of ENV) delete process.env[key];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-models-refresh-'));
    process.env.ORDEWELL_SETTINGS_PATH = path.join(dir, 'settings.json');
    listings = { opencode: 'opencode/model-x Model X\n', 'claude-code': 'claude-a Claude A\n' };
    asked = [];
    held = new Map();
    release = [];
    const exec: ExecImpl = async (command) => {
      const runner = command.split(' ')[0];
      asked.push(runner);
      await held.get(runner);
      const answer = listings[runner];
      if (answer instanceof Error) throw answer;
      return { stdout: answer };
    };
    const registry = { getManifest: (id: string) => (id in listings ? harnessManifest(id) : undefined) } as unknown as RunnerRegistry;
    const config = { getProviderBaseUrl: () => '', getProviderApiKey: () => '', setProviderModelLists: () => {} } as unknown as IConfig;
    pool = new OrchestratorPool({
      modelResolver: new ModelResolver(registry, config, { execImpl: exec, fetchImpl: async () => new Response('{}', { status: 500 }) }),
      codexSandbox: { ensure: async () => {}, refresh: async () => {} },
    });
    app = new Hono().route('/api/models', modelsRoute(pool));
  });

  afterEach(() => {
    for (const open of release) open();
    pool.destroyAll();
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function models(query = ''): Promise<ModelsResponse> {
    return (await (await app.request(`/api/models${query}`)).json()) as ModelsResponse;
  }

  const ids = (answer: ModelsResponse, runner: string) => answer.modelsByRunner[runner]?.map((m) => m.modelId);

  it('keeps a runner\'s list until refresh=1 asks every runner again', async () => {
    expect(ids(await models(), 'opencode')).toEqual(['opencode/model-x']);
    listings.opencode = 'opencode/model-x Model X\nopencode/model-y Model Y\n';

    expect(ids(await models(), 'opencode')).toEqual(['opencode/model-x']);

    expect(ids(await models('?refresh=1'), 'opencode')).toEqual(['opencode/model-x', 'opencode/model-y']);
  });

  it('answers in time with what it has, naming a slow runner, which a later read has without asking it twice', async () => {
    const open = hold('opencode');

    const early = await pool.getProviderModels(undefined, { withinMs: 50 });

    expect(ids(early, 'claude-code')).toEqual(['claude-a']);
    expect(ids(early, 'opencode')).toEqual([]);
    expect(early.pendingRunners).toEqual(['opencode']);
    expect(early.runnerErrors.opencode).toBe('OpenCode is still being asked for its models. They appear here when it answers.');

    open();
    const late = await pool.getProviderModels(undefined, { withinMs: 5_000 });

    expect(ids(late, 'opencode')).toEqual(['opencode/model-x']);
    expect(late.pendingRunners).toBeUndefined();
    expect(late.runnerErrors).toEqual({});
    expect(asked.filter((runner) => runner === 'opencode')).toHaveLength(1);
  });

  it('gives a runner that failed its own reason beside the others\' models', async () => {
    listings.opencode = new Error('service would not start');

    const answer = await models('?partial=1');

    expect(ids(answer, 'claude-code')).toEqual(['claude-a']);
    expect(answer.runnerErrors.opencode).toBe('OpenCode did not answer when asked for its models. Check that it starts in a terminal, then refresh the models.');
    expect(answer.pendingRunners).toBeUndefined();
  });
});
