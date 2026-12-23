import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { discoverAcpModels } from '../harness/acpModels';
import { forgetOrdewellEnv, setOrdewellEnv } from '../../utils/ordewellEnv';
import { setEnv } from '../../testEnv';
import { GROK_BUILD_MANIFEST } from '../../plugins/builtin/grok-build.manifest';
import { homeEnv } from '../../testing';

/**
 * The real client against a stub ACP agent: a node script that records what it
 * is sent and answers just enough of the handshake to misbehave one way at a
 * time.
 */
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ordewell-acpmodels-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function stub(body: string, initialized: unknown = { protocolVersion: 1, agentInfo: { name: 'stub', version: '1' } }): string[] {
  const file = join(dir, 'stub.cjs');
  writeFileSync(file, `
const readline = require('readline');
const fs = require('fs');
const log = (value) => fs.appendFileSync(${JSON.stringify(join(dir, 'seen.jsonl'))}, JSON.stringify(value) + '\\n');
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === 'initialize') return send({ id: msg.id, result: ${JSON.stringify(initialized)} });
  ${body}
});
`);
  return [file];
}

const seen = (): Array<Record<string, unknown>> =>
  readFileSync(join(dir, 'seen.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

const SESSION = `
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 's', configOptions: [
    { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] },
    { type: 'select', id: 'effort', name: 'Effort', category: 'thought_level', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  ] } });`;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('the ACP model client', () => {
  it('opens a session in an empty scratch directory with no MCP servers, sends no prompt, and removes the directory', async () => {
    const models = await discoverAcpModels(process.execPath, stub(SESSION), { timeout: 5000 });
    if (!Array.isArray(models)) expect.unreachable(`answered ${String(models)}, not a list`);

    expect(models.map((m) => [m.modelId, m.variants.map((v) => v.id)])).toEqual([['small', ['low', 'high']], ['large', []]]);
    const sent = seen();
    expect(sent.map((m) => m.method)).toEqual(['initialize', 'session/new']);
    const params = sent[1].params as { cwd: string; mcpServers: unknown[] };
    expect(params.mcpServers).toEqual([]);
    expect(existsSync(params.cwd)).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(['seen.jsonl', 'stub.cjs']);
  });

  it('answers signed-out for an agent that will not open a session until signed in (-32000), instead of throwing', async () => {
    const models = await discoverAcpModels(process.execPath, stub(`
      if (msg.method === 'session/new') return send({ id: msg.id, error: { code: -32000, message: 'Authentication required' } });`), { timeout: 5000 });

    expect(models).toBe('signed-out');
  });

  // Grok Build 1.0.98's `initialize`, as the probe read it: its models and each one's efforts in `_meta.modelState`.
  const GROK_INITIALIZED = {
    protocolVersion: 1,
    _meta: {
      agentVersion: '1.0.98',
      modelState: {
        currentModelId: 'grok-4.6',
        availableModels: [
          { modelId: 'grok-4.6', name: 'Grok 4.6', _meta: { totalContextTokens: 500000, reasoningEfforts: [{ value: 'xhigh' }, { value: 'high', default: true }, { value: 'medium' }, { value: 'low' }] } },
          { modelId: 'grok-4.5', name: 'Grok 4.5', _meta: { reasoningEfforts: [{ value: 'high', default: true }, { value: 'medium' }, { value: 'low' }] } },
        ],
      },
    },
  };

  it('reads the models an agent names in initialize\'s _meta.modelState, with each one\'s efforts, where its session offers no model option', async () => {
    const models = await discoverAcpModels(process.execPath, stub(`
      if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 's' } });`, GROK_INITIALIZED), { timeout: 5000 });

    if (!Array.isArray(models)) expect.unreachable(`answered ${String(models)}, not a list`);
    expect(models).toEqual([
      { modelId: 'grok-4.6', modelLabel: 'Grok 4.6', variants: ['xhigh', 'high', 'medium', 'low'].map((id) => ({ id, label: id.charAt(0).toUpperCase() + id.slice(1) })), contextWindow: 500000 },
      { modelId: 'grok-4.5', modelLabel: 'Grok 4.5', variants: ['high', 'medium', 'low'].map((id) => ({ id, label: id.charAt(0).toUpperCase() + id.slice(1) })) },
    ]);
  });

  it('answers signed-out where the agent refuses the session in words its manifest says mean signed out, as goose 1.57.0 does with no provider', async () => {
    const GOOSE = `
      if (msg.method === 'session/new') return send({ id: msg.id, error: { code: -32603, message: 'Internal error', data: 'Failed to resolve provider and model: Configuration value not found: GOOSE_PROVIDER' } });`;
    expect(await discoverAcpModels(process.execPath, stub(GOOSE), { timeout: 5000, signedOut: /Configuration value not found: GOOSE_PROVIDER/ })).toBe('signed-out');
    // Any other internal error says nothing of the sign-in.
    expect(await discoverAcpModels(process.execPath, stub(GOOSE), { timeout: 5000, signedOut: /not signed in/ })).toBeNull();
  });

  it('lists none of them where the agent will not open a session until signed in: they would not run', async () => {
    const models = await discoverAcpModels(process.execPath, stub(`
      if (msg.method === 'session/new') return send({ id: msg.id, error: { code: -32000, message: 'Authentication required', data: 'no auth method id provided' } });`, GROK_INITIALIZED), { timeout: 5000 });

    expect(models).toBe('signed-out');
  });

  // The deadline is the test's to pass, once the agent is up and has been asked: on the real clock a loaded machine takes longer than a short one to start Node at all.
  it('answers null at the deadline and takes the agent down', async () => {
    const pidFile = join(dir, 'pid');
    const realSetTimeout = setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let answer: unknown = 'none yet';
      const asked = discoverAcpModels(process.execPath, stub(`
      if (msg.method === 'session/new') { fs.writeFileSync(${JSON.stringify(pidFile)} + '.part', String(process.pid)); fs.renameSync(${JSON.stringify(pidFile)} + '.part', ${JSON.stringify(pidFile)}); }`), { timeout: 400 })
        .then((models) => { answer = models; });
      // Not vi.waitFor, which moves the faked clock on at each look.
      while (!existsSync(pidFile)) await new Promise((resolve) => { realSetTimeout(resolve, 20); });
      const pid = Number(readFileSync(pidFile, 'utf8'));

      await vi.advanceTimersByTimeAsync(399);
      expect(answer).toBe('none yet');
      expect(alive(pid)).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      await asked;
      expect(answer).toBeNull();
      vi.useRealTimers();
      await vi.waitFor(() => { if (alive(pid)) throw new Error('still running'); });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops an in-flight agent when discovery is cancelled', async () => {
    const controller = new AbortController();
    const pidFile = join(dir, 'pid');
    const result = discoverAcpModels(process.execPath, stub(`
      if (msg.method === 'session/new') fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`),
    { timeout: 5000, signal: controller.signal });
    await vi.waitFor(() => { if (!existsSync(pidFile)) throw new Error('agent not ready'); });
    const pid = Number(readFileSync(pidFile, 'utf8'));
    controller.abort();
    expect(await result).toBeNull();
    await vi.waitFor(() => { if (alive(pid)) throw new Error('still running'); });
  });

  it('answers null for a binary that is not there', async () => {
    expect(await discoverAcpModels(join(dir, 'missing-agent'), [], { timeout: 2000 })).toBeNull();
  });

  it('answers null when the agent exits before it answers', async () => {
    const models = await discoverAcpModels(process.execPath, stub(`if (msg.method === 'session/new') process.exit(1);`), { timeout: 5000 });

    expect(models).toBeNull();
  });

  it('refuses a request the agent makes of the client, granting it nothing', async () => {
    const models = await discoverAcpModels(process.execPath, stub(`
      if (msg.method === 'session/new') return send({ id: 'r1', method: 'fs/read_text_file', params: { sessionId: 's', path: '/etc/passwd' } });
      if (msg.id === 'r1') return send({ id: 2, result: { sessionId: 's', configOptions: [] } });`), { timeout: 5000 });

    expect(models).toEqual([]);
    expect(seen().find((m) => m.id === 'r1')).toMatchObject({ error: { code: -32601 } });
  });

  it('launches the agent under the environment it is given', async () => {
    const models = await discoverAcpModels(process.execPath, stub(`
      if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 's', models: { currentModelId: 'm', availableModels: [{ modelId: process.env.ACCOUNT_HOME, name: 'x' }] } } });`),
    { timeout: 5000, env: { ...process.env, ACCOUNT_HOME: '/accounts/work' } });
    if (!Array.isArray(models)) expect.unreachable(`answered ${String(models)}, not a list`);

    expect(models.map((m) => m.modelId)).toEqual(['/accounts/work']);
  });
});

describe('the ACP model client on Grok Build\'s own route', () => {
  const check = GROK_BUILD_MANIFEST.modelDiscovery.acp?.signInCheck;
  const home = () => join(dir, 'grok-home');
  /**
   * Grok 1.0.104 as probed: `_x.ai/auth/info` answers `methodId: null` signed
   * out (`XAI_API_KEY` alone too), and `session/new` writes a session under
   * `$GROK_HOME/sessions/<encoded cwd>/` before it refuses one.
   */
  const grok = (methodId: string | null, authInfo = true) => stub(`
    if (msg.method === '_x.ai/auth/info') return ${authInfo ? `send({ id: msg.id, result: { methodId: ${JSON.stringify(methodId)}, email: null } })` : `send({ id: msg.id, error: { code: -32601, message: 'Method not found' } })`};
    if (msg.method === 'session/new') {
      fs.mkdirSync(require('path').join(process.env.GROK_HOME, 'sessions', encodeURIComponent(msg.params.cwd), 's'), { recursive: true });
      if (${JSON.stringify(methodId)} === null) return send({ id: msg.id, error: { code: -32000, message: 'Authentication required', data: 'no auth method id provided' } });
      return send({ id: msg.id, result: { sessionId: 's', configOptions: [{ type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'grok-4.6', options: [{ value: 'grok-4.6', name: 'Grok 4.6' }] }] } });
    }`);
  const ask = (args: string[]) => discoverAcpModels(process.execPath, args, { timeout: 5000, env: { ...process.env, GROK_HOME: home() }, ...(check ? { signInCheck: check } : {}) });

  it('asks whether Grok is signed in before any session, and opens none signed out, so nothing is left in its home', async () => {
    expect(await ask(grok(null))).toBe('signed-out');
    expect(seen().map((m) => m.method)).toEqual(['initialize', '_x.ai/auth/info']);
    expect(existsSync(home())).toBe(false);
  });

  it('lists its models signed in, through the session as before', async () => {
    const models = await ask(grok('grok.com'));
    if (!Array.isArray(models)) expect.unreachable(`answered ${String(models)}, not a list`);
    expect(models.map((m) => m.modelId)).toEqual(['grok-4.6']);
    expect(seen().map((m) => m.method)).toEqual(['initialize', '_x.ai/auth/info', 'session/new']);
  });

  it('asks for a session as before where Grok does not know the check', async () => {
    expect(await ask(grok(null, false))).toBe('signed-out');
    expect(seen().map((m) => m.method)).toEqual(['initialize', '_x.ai/auth/info', 'session/new']);
  });

  /**
   * Only the signed-out `methodId: null` was ever seen. Grok's docs keep its
   * login in `$GROK_HOME/auth.json` (or the file `GROK_AUTH_PATH` names, or
   * `GROK_AUTH`): with one there, a null answer is not trusted, and the
   * session says, so a signed-in Grok answering null still lists its models.
   */
  describe('where it answers null but holds a stored login', () => {
    const signedInAnsweringNull = () => stub(`
      if (msg.method === '_x.ai/auth/info') return send({ id: msg.id, result: { methodId: null } });
      if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 's', configOptions: [{ type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'grok-4.6', options: [{ value: 'grok-4.6', name: 'Grok 4.6' }] }] } });`);
    const askWith = (env: Record<string, string | undefined>) => discoverAcpModels(process.execPath, signedInAnsweringNull(), { timeout: 5000, env: { ...process.env, GROK_HOME: home(), ...env }, ...(check ? { signInCheck: check } : {}) });
    const listed = async (answer: Awaited<ReturnType<typeof discoverAcpModels>>) => {
      if (!Array.isArray(answer)) expect.unreachable(`answered ${String(answer)}, not a list`);
      expect(answer.map((m) => m.modelId)).toEqual(['grok-4.6']);
      expect(seen().map((m) => m.method)).toEqual(['initialize', '_x.ai/auth/info', 'session/new']);
    };

    it('in $GROK_HOME/auth.json', async () => {
      mkdirSync(home(), { recursive: true });
      writeFileSync(join(home(), 'auth.json'), '{}');
      await listed(await askWith({}));
    });

    it('in ~/.grok/auth.json, with no GROK_HOME', async () => {
      const user = join(dir, 'user');
      mkdirSync(join(user, '.grok'), { recursive: true });
      writeFileSync(join(user, '.grok', 'auth.json'), '{}');
      await listed(await askWith({ GROK_HOME: undefined, ...homeEnv(user) }));
    });

    it('in the file GROK_AUTH_PATH names', async () => {
      writeFileSync(join(dir, 'elsewhere.json'), '{}');
      await listed(await askWith({ GROK_AUTH_PATH: join(dir, 'elsewhere.json') }));
    });

    it('in GROK_AUTH', async () => {
      await listed(await askWith({ GROK_AUTH: 'stand-in' }));
    });
  });
});

describe('the environment an ACP agent is probed under', () => {
  it('drops the host-only variables and a parent run\'s marker from the environment it is given', async () => {
    const names = ['VSCODE_IPC_HOOK', 'VSCODE_PID', 'NODE_DEBUG', 'ORDEWELL_RUNNER', 'AGENT_HOME'];
    const env = { ...process.env, VSCODE_IPC_HOOK: '/tmp/vscode-ipc-synthetic.sock', VSCODE_PID: '4242', NODE_DEBUG: 'synthetic', ORDEWELL_RUNNER: '4243', AGENT_HOME: '/accounts/work' };
    const models = await discoverAcpModels(process.execPath, stub(`
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 's', configOptions: [
    { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'none', options: ${JSON.stringify(names)}.filter((name) => process.env[name] !== undefined).map((value) => ({ value, name: value })) },
  ] } });`), { timeout: 5000, env });
    if (!Array.isArray(models)) expect.unreachable(`answered ${String(models)}, not a list`);

    expect(models.map((m) => m.modelId)).toEqual(['AGENT_HOME']);
  });
});

describe('a provider key Ordewell saved, where the workspace sets it too', () => {
  // Synthetic values, never real keys.
  const SAVED = 'sk-saved-synthetic';
  let restore: () => void;
  beforeEach(() => {
    restore = setEnv({ OPENAI_API_KEY: undefined });
    setOrdewellEnv('OPENAI_API_KEY', SAVED);
  });
  afterEach(() => {
    forgetOrdewellEnv();
    restore();
  });

  it('reaches the probe from the workspace, and is held back from the host', async () => {
    const names = (env: Record<string, string | undefined>, workspace?: Record<string, string>) => discoverAcpModels(process.execPath, stub(`
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 's', configOptions: [
    { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'none', options: process.env.OPENAI_API_KEY === '${SAVED}' ? [{ value: 'OPENAI_API_KEY', name: 'k' }] : [] },
  ] } });`), { timeout: 5000, env, ...(workspace ? { workspace } : {}) }).then((models) => (Array.isArray(models) ? models.map((m) => m.modelId) : models));
    expect(await names({ ...process.env })).toEqual([]);
    expect(await names({ ...process.env, OPENAI_API_KEY: SAVED }, { OPENAI_API_KEY: SAVED })).toEqual(['OPENAI_API_KEY']);
  });
});
