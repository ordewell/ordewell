import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordedRunnerAuth, resetRunnerAuth } from '../runnerAuth';
import { discoverAcpModels } from '../harness/acpModels';
import { runnerChoice, runnerReadiness } from '../runnerChoice';
import { ModelDiscovery, type AcpClientImpl, type ExecImpl } from '../ModelDiscovery';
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
});
