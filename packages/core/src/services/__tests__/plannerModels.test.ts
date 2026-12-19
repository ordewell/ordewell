import { describe, it, expect } from 'vitest';
import { ModelResolver } from '../ModelResolver';
import type { AcpClientImpl, ExecImpl } from '../ModelDiscovery';
import { selectPlanner } from '../selectPlanner';
import { describeRefusedPlannerModel, plannerModelName, plannerModelRefusal, plannerModels, typedPlannerModelId, typedRunnerModelId, unlistedPicks } from '../plannerModels';
import type { RunnerRegistry } from '../../plugins/RunnerRegistry';
import type { IConfig } from '../../interfaces/IConfig';
import { KIMI_CODE_MANIFEST } from '../../plugins/builtin/kimi-code.manifest';
import { parseModelId } from '../harness/ordewell/models';

/*
 * Every planner model choice offers only what the runner's planner can start
 * (ADR-0060): Kimi Code plans only on a key, so its `kimi login` models run
 * tasks and are no planner's pick.
 */

const KEY = 'sk-or-v1-test-key-never-sent-anywhere';
const SIGNED_IN: AcpClientImpl = async () => [{ modelId: 'kimi-code/kimi-for-coding', modelLabel: 'kimi-for-coding', variants: [] }];
const noCommands: ExecImpl = async () => { throw new Error('no model listing command'); };
const openRouter = (async () => new Response(JSON.stringify({ data: [
  { id: 'moonshotai/kimi-k3', name: 'MoonshotAI: Kimi K3', context_length: 262144, supported_parameters: ['tools'] },
] }))) as unknown as typeof fetch;

function resolver(env: Record<string, string | undefined>, client: AcpClientImpl = SIGNED_IN): ModelResolver {
  const registry = { getManifest: (id: string) => (id === 'kimi-code' ? KIMI_CODE_MANIFEST : undefined) } as unknown as RunnerRegistry;
  return new ModelResolver(registry, {} as IConfig, { execImpl: noCommands, fetchImpl: openRouter, acpClient: client, env: async () => env });
}

const noMemory = { getPlannerModel: () => undefined };
const on = { provider: 'claude-code', model: '', effort: '' } as const;

describe('a planner\'s model choices', () => {
  it('leave out what the planner cannot start, which the runner still lists for tasks', async () => {
    const models = (await resolver({ OPENROUTER_API_KEY: KEY }).modelsForRunners(['kimi-code']))['kimi-code']!;
    expect(models.map((m) => m.modelId)).toEqual(['sign-in:kimi-code/kimi-for-coding', 'moonshotai/kimi-k3']);
    expect(plannerModels(models).map((m) => m.modelId)).toEqual(['moonshotai/kimi-k3']);
    expect(plannerModelRefusal(models, 'sign-in:kimi-code/kimi-for-coding')).toMatch(/\/key-set/);
    expect(plannerModelRefusal(models, 'moonshotai/kimi-k3')).toBeUndefined();
  });

  it('say why a planner has none, in the words of the route, with the way back', async () => {
    const kimi = resolver({});
    await kimi.modelsForRunners(['kimi-code']);
    expect(kimi.getRunnerDiscoveryErrors()).toEqual({});
    expect(kimi.getPlannerDiscoveryErrors()['kimi-code']).toMatch(/Save an OpenAI-compatible provider key with \/key-set/);
  });

  // Bug: the agent answered and only OpenRouter's catalog failed, yet the planner was said to have an agent that "did not answer".
  it('name the key\'s catalog, not the agent, as what failed where only that catalog did', async () => {
    const down = (async () => new Response('upstream down', { status: 502 })) as unknown as typeof fetch;
    const registry = { getManifest: (id: string) => (id === 'kimi-code' ? KIMI_CODE_MANIFEST : undefined) } as unknown as RunnerRegistry;
    const kimi = new ModelResolver(registry, {} as IConfig, { execImpl: noCommands, fetchImpl: down, acpClient: SIGNED_IN, env: async () => ({ OPENROUTER_API_KEY: KEY }) });
    await kimi.modelsForRunners(['kimi-code']);
    const said = kimi.getPlannerDiscoveryErrors()['kimi-code'];
    expect(said).toBe('OpenRouter did not list its models for Kimi Code on your OpenRouter key (HTTP 502). Check the key and the connection, then refresh the models.');
    expect(said).not.toMatch(/did not answer/);
  });

  it('default to the first model the planner can start when none was chosen', async () => {
    const catalog = await resolver({ OPENROUTER_API_KEY: KEY }).plannerCatalog('kimi-code');
    expect(selectPlanner(on, { provider: 'kimi-code' }, noMemory, catalog).next.model).toBe('moonshotai/kimi-k3');
  });

  it('default to no model, not to one the planner would refuse, where it has none', async () => {
    const catalog = await resolver({}).plannerCatalog('kimi-code');
    const { next, recall } = selectPlanner(on, { provider: 'kimi-code' }, noMemory, catalog);
    expect(next.model).toBe('');
    expect(recall?.source).toBe('none');
  });

  it('restore a saved pick the planner refuses, saying so, rather than swapping it for another', async () => {
    const catalog = await resolver({ OPENROUTER_API_KEY: KEY }).plannerCatalog('kimi-code');
    const memory = { getPlannerModel: () => ({ model: 'sign-in:kimi-code/kimi-for-coding' }) };
    const { next, recall } = selectPlanner(on, { provider: 'kimi-code' }, memory, catalog);
    expect(next.model).toBe('sign-in:kimi-code/kimi-for-coding');
    expect(recall?.source).toBe('remembered');
    expect(recall?.refused).toMatch(/\/key-set/);
    expect(describeRefusedPlannerModel(next.model, recall!.refused!)).toMatch(/^The saved planner model sign-in:kimi-code\/kimi-for-coding cannot plan\. Kimi Code plans/);
  });
});

describe('a saved model of the agent\'s own sign-in that is no longer listed', () => {
  // Signed out, or discovery still cold: the list says nothing, but the planner still cannot run on that sign-in.
  const saved = 'sign-in:kimi-code/kimi-for-coding';
  const words = 'Kimi Code plans only on an OpenAI-compatible provider key saved in Ordewell, not on its own sign-in. Pick a model on that key, or save one with /key-set.';

  it('is refused for a planner that plans only on a key, an account of it too', () => {
    expect(plannerModelRefusal([], saved, 'kimi-code')).toBe(words);
    expect(plannerModelRefusal([{ modelId: 'moonshotai/kimi-k3' }], saved, 'kimi-code:work')).toBe(words);
  });

  it('is not refused where the list names it and refuses nothing: the user\'s own variables take the route out', () => {
    expect(plannerModelRefusal([{ modelId: saved }], saved, 'kimi-code')).toBeUndefined();
  });

  it('leaves alone a model on the key, and a planner that needs no key', () => {
    expect(plannerModelRefusal([], 'moonshotai/kimi-k3', 'kimi-code')).toBeUndefined();
    expect(plannerModelRefusal([], 'sign-in:anything', 'claude-code')).toBeUndefined();
    expect(plannerModelRefusal([], 'sign-in:anything')).toBeUndefined();
  });
});

describe('a planner model id the user typed, switching away and back', () => {
  const store = () => {
    const saved = new Map<string, { model: string; effort?: string }>();
    return { getPlannerModel: (provider: string) => saved.get(provider), setPlannerModel: (provider: string, entry?: { model: string; effort?: string }) => void (entry ? saved.set(provider, entry) : saved.delete(provider)) };
  };
  const openai = [{ id: 'openai:gpt-4o' }];
  const codex = [{ id: 'gpt-5' }];
  const at = (provider: string, model: string) => ({ provider, model, effort: '' });

  it('comes back as typed for a vendor that lists models, not as its first listed one', () => {
    const memory = store();
    const typed = typedPlannerModelId('openai', 'ft:gpt-4o:my-org');
    const first = selectPlanner(at('codex', 'gpt-5'), { provider: 'openai', model: typed }, memory, openai);
    memory.setPlannerModel('openai', first.remember);
    const away = selectPlanner(first.next, { provider: 'codex' }, memory, codex);
    expect(away.next.model).toBe('gpt-5');
    expect(selectPlanner(away.next, { provider: 'openai' }, memory, openai).next.model).toBe('openai:ft:gpt-4o:my-org');
  });

  it('comes back for a provider with no model list, which has no catalog to hold it', () => {
    const memory = store();
    memory.setPlannerModel('doubao', { model: 'doubao:ep-20260101-abc' });
    const back = selectPlanner(at('codex', 'gpt-5'), { provider: 'doubao' }, memory, []);
    expect(back.next.model).toBe('doubao:ep-20260101-abc');
    expect(back.recall?.source).toBe('remembered');
  });
});

describe('a model id the user types for a runner', () => {
  it('goes to a provider runner as <provider>:<model>, the only form it starts', () => {
    expect(typedRunnerModelId('doubao', ' ep-20260101-abcde ')).toBe('doubao:ep-20260101-abcde');
    expect(typedRunnerModelId('openrouter', 'acme/model-x')).toBe('openrouter:acme/model-x');
    expect(typedRunnerModelId('openai_compatible', 'qwen3:8b')).toBe('openai_compatible:qwen3:8b');
    expect(parseModelId(typedRunnerModelId('doubao', 'ep-20260101-abc'))).toEqual({ provider: 'doubao', model: 'ep-20260101-abc' });
  });

  it('is not prefixed twice', () => {
    expect(typedRunnerModelId('doubao', 'doubao:ep-1')).toBe('doubao:ep-1');
  });

  it('stays as typed for a coding agent, an account of one included, and when blank', () => {
    expect(typedRunnerModelId('codex', ' gpt-9 ')).toBe('gpt-9');
    expect(typedRunnerModelId('claude-code', 'sign-in:x')).toBe('sign-in:x');
    expect(typedRunnerModelId('doubao', '   ')).toBe('');
  });
});

describe('a model id the user types for a planner', () => {
  it('goes to a vendor planner under that vendor\'s own prefix, as its listed ids do', () => {
    expect(typedPlannerModelId('doubao', ' ep-20260101-abcde ')).toBe('doubao:ep-20260101-abcde');
    expect(typedPlannerModelId('hunyuan', 'hunyuan-turbos-latest')).toBe('hunyuan:hunyuan-turbos-latest');
    // A listed vendor takes the id too: the user's pick is never refused (ADR-0043).
    expect(typedPlannerModelId('anthropic', 'claude-opus-9')).toBe('anthropic:claude-opus-9');
  });

  it('is not prefixed twice, nor where the vendor\'s ids carry none', () => {
    expect(typedPlannerModelId('doubao', 'doubao:ep-1')).toBe('doubao:ep-1');
    expect(typedPlannerModelId('openrouter', 'acme/model-x')).toBe('acme/model-x');
  });

  it('stays the agent\'s own id for a coding-agent planner', () => {
    expect(typedPlannerModelId('claude-code', ' claude-opus-9 ')).toBe('claude-opus-9');
  });

  it('is nothing when blank', () => {
    expect(typedPlannerModelId('doubao', '   ')).toBe('');
  });

  it('reads back without the prefix it was sent under', () => {
    expect(plannerModelName('doubao', 'doubao:ep-1')).toBe('ep-1');
    expect(plannerModelName('claude-code', 'doubao:ep-1')).toBe('doubao:ep-1');
  });

  it('is offered again beside the listed ones: what the catalog does not list of what was picked, once each', () => {
    expect(unlistedPicks(['a', 'b'], ['b', ' c ', undefined, '', 'c', 'a'])).toEqual(['c']);
    expect(unlistedPicks([], ['ep-1'])).toEqual(['ep-1']);
  });
});
