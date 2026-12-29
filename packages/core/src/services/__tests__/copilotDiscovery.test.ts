import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordedRunnerAuth, resetRunnerAuth } from '../runnerAuth';
import { askAccountModels } from '../harness/accountModels';
import { discoverAcpModels } from '../harness/acpModels';
import { runnerChoice, runnerReadiness } from '../runnerChoice';
import { ModelDiscovery, type AccountClientImpl, type AcpClientImpl, type ExecImpl } from '../ModelDiscovery';
import { COPILOT_ACP_ARGS, COPILOT_CLI_MANIFEST } from '../../plugins/builtin/copilot-cli.manifest';
import { COPILOT_CLI_PROFILE } from '../harness/copilotProfile';
import type { DiscoveredModel } from '../../models/Task';
import type { RunnerRegistry } from '../../plugins/RunnerRegistry';

/**
 * Model discovery for copilot-cli against its recordings: `discovery.jsonl`
 * (signed in) and `signed-out.jsonl`, each Copilot 1.0.105's side of an
 * `initialize` and a `session/new` with no MCP server and no prompt.
 */
const FIXTURES = join(__dirname, 'fixtures/acp/copilot-cli');
const HELP_CONFIG = readFileSync(join(FIXTURES, 'help-config.txt'), 'utf8');

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ordewell-copilot-discovery-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); resetRunnerAuth(); });

/** A stand-in for `copilot --acp --stdio`: answers each request with what the recording has Copilot say next. */
function copilotReplaying(name: string, overrides: Record<string, unknown[]> = {}): string[] {
  const entries = readFileSync(join(FIXTURES, `${name}.jsonl`), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { dir: string; line?: { method?: string } });
  const recorded: Record<string, unknown[]> = {};
  let current = '';
  for (const entry of entries) {
    if (entry.dir === 'out' && entry.line?.method) { current = entry.line.method; recorded[current] = []; }
    else if (entry.dir === 'in' && current) recorded[current].push(entry.line);
  }
  const replies = { ...recorded, ...overrides };
  const file = join(dir, 'copilot.cjs');
  writeFileSync(file, `
const replies = ${JSON.stringify(replies)};
require('readline').createInterface({ input: process.stdin }).on('line', (text) => {
  const msg = JSON.parse(text);
  for (const reply of replies[msg.method] ?? []) {
    const out = reply.id !== undefined ? { ...reply, id: msg.id } : reply;
    process.stdout.write(JSON.stringify(out) + '\\n');
  }
});
`);
  return [file];
}

describe('copilot-cli model discovery', () => {
  it('starts Copilot as an ACP agent with the same arguments the task runner uses', () => {
    expect(COPILOT_CLI_MANIFEST.modelDiscovery.method).toBe('acp');
    expect(COPILOT_CLI_MANIFEST.modelDiscovery.acp?.args).toEqual(['--acp', '--stdio']);
    expect(COPILOT_CLI_PROFILE.args.slice(0, COPILOT_ACP_ARGS.length)).toEqual(COPILOT_ACP_ARGS);
  });

  it('finds no model choice in a signed-in Copilot 1.0.105 session, which offers mode and permissions only', async () => {
    expect(await discoverAcpModels(process.execPath, copilotReplaying('discovery'), { timeout: 5000 })).toEqual([]);
  });

  it('reads a signed-out Copilot (-32000) as signed out, not as an answer', async () => {
    expect(await discoverAcpModels(process.execPath, copilotReplaying('signed-out'), { timeout: 5000 })).toBe('signed-out');
  });

  function discovery(answer: Awaited<ReturnType<AcpClientImpl>>, client: AcpClientImpl = async () => answer): ModelDiscovery {
    const exec: ExecImpl = async () => ({ stdout: HELP_CONFIG });
    const registry = { getManifest: (id: string) => (id === 'copilot-cli' ? COPILOT_CLI_MANIFEST : undefined) } as unknown as RunnerRegistry;
    return new ModelDiscovery(registry, exec, undefined, undefined, undefined, undefined, undefined, client);
  }

  it('lists the models of `copilot help config` plus the auto alias when a session opened offering none', async () => {
    const models = await discovery([] as DiscoveredModel[]).discover('copilot-cli');

    expect(models).toHaveLength(32);
    expect(models.map((m) => m.modelId)).toContain('auto');
    expect(models.every((m) => m.runnerId === 'copilot-cli')).toBe(true);
  });

  it('lists none of the build catalog while Copilot opens no session, and says why', async () => {
    for (const [answer, why] of [['signed-out', 'signed-out'], [null, 'no-answer']] as const) {
      const found = discovery(answer);

      expect(await found.discover('copilot-cli')).toEqual([]);
      expect(found.whyUnlisted()['copilot-cli']).toBe(why);
    }
  });

  // #940: a plan with only the automatic choice (Copilot Student, Copilot Free) has every model `help config`
  // prints refused and `auto` opened. Checked on 1.0.121 and 1.0.129 with a Copilot Free account.
  describe('asked by starts on its models', () => {
    type Answer = Awaited<ReturnType<AcpClientImpl>>;
    function startsAnswering(byModel: (model: string) => Answer): { client: AcpClientImpl; asked: string[][]; bare: () => number } {
      const asked: string[][] = [];
      let batch: string[] = [];
      let flush: Promise<void> | null = null;
      let bare = 0;
      const client: AcpClientImpl = async (_command, args) => {
        const at = args.indexOf('--model');
        if (at < 0) { bare += 1; return []; }
        batch.push(args[at + 1]);
        // The starts asked together are one batch.
        flush ??= Promise.resolve().then(() => { asked.push(batch); batch = []; flush = null; });
        await flush;
        return byModel(args[at + 1]);
      };
      return { client, asked, bare: () => bare };
    }

    it('offers the automatic choice alone, signed in, where the plan includes no other model', async () => {
      const { client, asked, bare } = startsAnswering((model) => (model === 'auto' ? [] : 'model-refused'));
      const found = discovery([], client);

      const models = await found.discover('copilot-cli');

      expect(models.map((m) => [m.modelId, m.modelLabel])).toEqual([['auto', 'Auto']]);
      expect(found.whyUnlisted()['copilot-cli']).toBeUndefined();
      expect(recordedRunnerAuth('copilot-cli')).toMatchObject({ state: 'signed-in' });
      // Nothing for a surface to word: the row is ready, with no status and no recovery.
      const readiness = runnerReadiness({ usable: true, auth: recordedRunnerAuth('copilot-cli') }, found.whyUnlisted()['copilot-cli']);
      expect(runnerChoice(readiness)).toMatchObject({ status: 'ready', blocksNewChoice: false });
      expect(runnerChoice(readiness).text).toBeUndefined();
      // The first alone, then four, then the rest with `auto`: a switch to Copilot waits for this (#13 F1).
      expect(asked.map((batch) => batch.length)).toEqual([1, 4, 27]);
      expect(new Set(asked.flat()).size).toBe(32);
      expect(bare()).toBe(0);
      // The answer is whole, so it is kept.
      await found.discover('copilot-cli');
      expect(asked).toHaveLength(3);
    });

    it('offers the automatic choice where a model got no answer, and asks again next time', async () => {
      const { client } = startsAnswering((model) => (model === 'auto' ? [] : model === 'gpt-5.4' ? null : 'model-refused'));
      const found = discovery([], client);

      expect((await found.discover('copilot-cli')).map((m) => m.modelId)).toEqual(['auto']);
      expect(recordedRunnerAuth('copilot-cli')).toMatchObject({ state: 'signed-in' });
      expect(found.getCached('copilot-cli')).toBeUndefined();
    });

    // Signed out, Copilot 1.0.115, 1.0.121 and 1.0.129 refuse any start, `auto` included, with -32000.
    it('reads Copilot signed out where a start is refused for want of a sign-in, and asks no more', async () => {
      const { client, asked } = startsAnswering(() => 'signed-out');
      const found = discovery([], client);

      expect(await found.discover('copilot-cli')).toEqual([]);
      expect(found.whyUnlisted()['copilot-cli']).toBe('signed-out');
      expect(recordedRunnerAuth('copilot-cli')).toMatchObject({ state: 'signed-out', loginCommand: ['copilot', 'login'] });
      expect(asked.flat()).toHaveLength(1);
    });

    it('lists nothing, without calling Copilot signed out, where the automatic choice did not open either', async () => {
      for (const auto of [null, 'model-refused'] as const) {
        resetRunnerAuth();
        const { client } = startsAnswering((model) => (model === 'auto' ? auto : 'model-refused'));
        const found = discovery([], client);

        expect(await found.discover('copilot-cli')).toEqual([]);
        expect(found.whyUnlisted()['copilot-cli']).toBe('no-answer');
        expect(recordedRunnerAuth('copilot-cli')).toBeUndefined();
      }
    });

    it('lists the whole catalog once a start on one of its models opens, and opens no more sessions than that takes', async () => {
      const { client, asked } = startsAnswering((model) => (model === 'gpt-5.4' ? [] : 'model-refused'));
      const found = discovery([], client);

      const models = await found.discover('copilot-cli');

      expect(models).toHaveLength(32);
      expect(found.whyUnlisted()['copilot-cli']).toBeUndefined();
      const batchOpened = asked.findIndex((batch) => batch.includes('gpt-5.4'));
      expect(asked).toHaveLength(batchOpened + 1);
    });

    it('asks one start, and opens one session, where the first model opens', async () => {
      const { client, asked, bare } = startsAnswering(() => []);

      expect(await discovery([], client).discover('copilot-cli')).toHaveLength(32);
      expect(asked.flat()).toHaveLength(1);
      expect(bare()).toBe(0);
    });

    it("tells Copilot's refusal of a model from a missing sign-in, through a real ACP handshake", async () => {
      const refused = { jsonrpc: '2.0', id: 0, error: { code: -32603, message: 'Request session.create failed with message: session construction failed: Model "claude-sonnet-5.5" is not available.' } };
      const start = COPILOT_CLI_MANIFEST.modelDiscovery.acp!.modelStart!;
      const agent = copilotReplaying('discovery', { 'session/new': [refused] });

      expect(await discoverAcpModels(process.execPath, [...agent, ...start.args('claude-sonnet-5.5')], { timeout: 5000, modelRefused: start.refused })).toBe('model-refused');
      expect(await discoverAcpModels(process.execPath, [...copilotReplaying('signed-out'), ...start.args('claude-sonnet-5.5')], { timeout: 5000, modelRefused: start.refused })).toBe('signed-out');
      const again = copilotReplaying('discovery', { 'session/new': [refused] });
      // Without the model's words, the same refusal is no answer, as for any other runner.
      expect(await discoverAcpModels(process.execPath, again, { timeout: 5000 })).toBeNull();
    });

    it('starts a task on a model with the same arguments discovery checks it with', () => {
      expect(COPILOT_CLI_PROFILE.modelArgs?.('gpt-5.4')).toEqual(COPILOT_CLI_MANIFEST.modelDiscovery.acp?.modelStart?.args('gpt-5.4'));
    });
  });

  // What a plan includes, as Copilot's own server says it: `models: []` with an enabled tier is what 1.0.112 to 1.0.129
  // answered for a Copilot Free account, on which 1.0.112 and 1.0.115 open a session on any model, a made-up one too.
  describe('asked for the models its account runs', () => {
    const ask = COPILOT_CLI_MANIFEST.modelDiscovery.acp!.accountModels!;
    const AUTO = { defaultTier: 'balance', tiers: [{ id: 'balance', status: { enabled: true } }, { id: 'hydrafusion', status: { enabled: false } }] };
    const NO_AUTO = { tiers: [{ id: 'balance', status: { enabled: false } }] };

    /** Stands in for `copilot --headless --stdio`, writing `said` (or the raw `text`) in chunks that split a frame and a character. */
    function headless(said: Record<string, unknown>, text?: string): string {
      const file = join(dir, 'headless.cjs');
      writeFileSync(file, `
let input = '';
process.stdin.on('data', (chunk) => {
  input += chunk;
  const at = input.indexOf('\\r\\n\\r\\n');
  if (at < 0 || input.length < at + 4 + Number(/Content-Length: (\\d+)/.exec(input)[1])) return;
  const { id, method } = JSON.parse(input.slice(at + 4));
  const frame = (body) => 'Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body;
  const answer = Buffer.from(${text === undefined ? `frame(JSON.stringify({ jsonrpc: '2.0', method: 'log', params: { text: 'é' } })) + frame(JSON.stringify({ jsonrpc: '2.0', id, ...(method === 'models.list' ? ${JSON.stringify(said)} : { error: { code: -32601, message: method } }) }))` : JSON.stringify(text)});
  const cut = answer.indexOf(0xa9);
  process.stdout.write(answer.subarray(0, Math.max(cut, 1)));
  setTimeout(() => process.stdout.write(answer.subarray(Math.max(cut, 1))), 20);
});
`);
      return file;
    }
    const asking = (file: string, options = {}) => askAccountModels(process.execPath, { ...ask, args: [file] }, { timeout: 5000, ...options });

    it.each([
      ['every model', { models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Söl' }, { id: 'grok-4.7' }], auto: AUTO }, [['gpt-6.2-sol', 'GPT-6.2 Söl'], ['grok-4.7', 'grok-4.7'], ['auto', 'Auto']]],
      ['less those an organisation disabled', { models: [{ id: 'a', policy: { state: 'disabled' } }, { id: 'b', policy: { state: 'enabled' } }] }, [['b', 'b'], ['auto', 'Auto']]],
      ['the automatic choice beside named models, whatever its routing preferences say', { models: [{ id: 'a' }], auto: NO_AUTO }, [['a', 'a'], ['auto', 'Auto']]],
      ['the automatic choice beside named models, with no routing preference named', { models: [{ id: 'a' }], auto: { tiers: [] } }, [['a', 'a'], ['auto', 'Auto']]],
      ['the automatic choice alone', { models: [], auto: AUTO }, [['auto', 'Auto']]],
      ['no model at all', { models: [], auto: NO_AUTO }, []],
      ['the empty list of 1.0.105, which names no tiers', { models: [] }, []],
      ['an unknown shape', { items: [] }, null],
      ['entries that are no model', { models: [null, 'x', { id: 7 }, { id: 'auto' }], auto: AUTO }, [['auto', 'Auto']]],
    ])('reads %s', async (_name, result, expected) => {
      const models = await asking(headless({ result }));
      expect(Array.isArray(models) ? models.map((m) => [m.modelId, m.modelLabel]) : models).toEqual(expected);
    });

    it('has no list from a Copilot that is signed out, broken, silent, missing or no longer wanted', async () => {
      expect(await asking(headless({ error: { code: -32603, message: 'Request models.list failed with message: Not authenticated.' } }))).toBeNull();
      // 1.0.129 with no network.
      expect(await asking(headless({ error: { code: -32603, message: 'Request models.list failed with message: GenericFailure, {"kind":"network","message":"Failed native model HTTP request"}' } }))).toBe('no-answer');
      expect(await asking(headless({}, 'X-Other: 1\r\n\r\nContent-Length: 3\r\n\r\n{{{'), { timeout: 300 })).toBe('silent');
      expect(await asking(headless({}, 'error: unknown option --headless\n'), { timeout: 300 })).toBe('silent');
      const exits = join(dir, 'exits.cjs');
      writeFileSync(exits, 'process.exit(1)');
      expect(await asking(exits)).toBeNull();
      expect(await askAccountModels(join(dir, 'no-such-copilot'), ask)).toBeNull();
      expect(await asking(exits, { signal: AbortSignal.abort() })).toBeNull();
      const late = new AbortController();
      const waiting = asking(headless({}, ' '), { signal: late.signal });
      setTimeout(() => late.abort(), 100);
      expect(await waiting).toBeNull();
    });

    function asked(account: AccountClientImpl, env: NodeJS.ProcessEnv = {}, answer: Awaited<ReturnType<AcpClientImpl>> = []) {
      const starts: string[] = [];
      // As 1.0.115: a session opens on any model.
      const client: AcpClientImpl = async (_command, args) => { starts.push(args[args.length - 1]); return answer; };
      const registry = { getManifest: () => COPILOT_CLI_MANIFEST } as unknown as RunnerRegistry;
      const found = new ModelDiscovery(registry, async () => ({ stdout: HELP_CONFIG }), undefined, undefined, undefined, undefined, async () => env, client, undefined, undefined, account);
      return { found, starts };
    }

    it('offers those alone, with no start, and what a changed plan includes once asked again', async () => {
      let plan: Record<string, unknown> = { models: [], auto: AUTO };
      const { found, starts } = asked(async (_command, given) => given.read(plan));

      expect((await found.discover('copilot-cli')).map((m) => m.modelId)).toEqual(['auto']);
      expect(recordedRunnerAuth('copilot-cli')).toMatchObject({ state: 'signed-in' });
      plan = { models: [{ id: 'grok-4.7' }], auto: AUTO };
      expect((await found.discover('copilot-cli')).map((m) => m.modelId)).toEqual(['auto']);
      found.forget('copilot-cli');
      expect((await found.discover('copilot-cli')).map((m) => m.modelId)).toEqual(['grok-4.7', 'auto']);
      expect(starts).toEqual([]);
    });

    it('starts only the automatic choice where the list is empty, as on 1.0.105', async () => {
      const { found, starts } = asked(async () => []);

      expect((await found.discover('copilot-cli')).map((m) => m.modelId)).toEqual(['auto']);
      expect(recordedRunnerAuth('copilot-cli')).toMatchObject({ state: 'signed-in' });
      expect(found.getCached('copilot-cli')).toHaveLength(1);
      expect(starts).toEqual(['auto']);
    });

    it('waits on no start where Copilot is offline, and asks again next time', async () => {
      const { found, starts } = asked(async () => 'no-answer');

      expect(await found.discover('copilot-cli')).toEqual([]);
      expect(found.whyUnlisted()['copilot-cli']).toBe('no-answer');
      expect(recordedRunnerAuth('copilot-cli')).toBeUndefined();
      expect(found.getCached('copilot-cli')).toBeUndefined();
      expect(starts).toEqual([]);
    });

    it('asks by starts where a later Copilot frames its answer another way, so its models are still listed', async () => {
      const file = headless({}, '{"jsonrpc":"2.0","id":1,"result":{"models":[]}}\n');
      const { found, starts } = asked(() => asking(file, { timeout: 300 }));

      expect(await found.discover('copilot-cli')).toHaveLength(32);
      expect(starts).toHaveLength(1);
    });

    it('gives up after one start where Copilot hangs altogether', async () => {
      const { found, starts } = asked(async () => 'silent', {}, null);

      expect(await found.discover('copilot-cli')).toEqual([]);
      expect(found.whyUnlisted()['copilot-cli']).toBe('no-answer');
      expect(starts).toHaveLength(1);
    });

    it('asks by starts where it has no list, or where Copilot runs on a provider of the user', async () => {
      const none = asked(async () => null);
      expect(await none.found.discover('copilot-cli')).toHaveLength(32);
      expect(none.starts).toHaveLength(1);

      const own = asked(async () => { throw new Error('not asked'); }, { COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:11434/v1' });
      expect(await own.found.discover('copilot-cli')).toHaveLength(32);
      expect(own.starts).toHaveLength(1);
    });
  });
});
