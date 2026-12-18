import { describe, it, expect } from 'vitest';
import { plannerCandidates, plannerCatalogOf } from '../../plan-utils';

/*
 * A pick for one planner is not another's, vendors included (ADR-0009,
 * amended 2026-10-16): a planner is offered only its own models, so choosing
 * the Anthropic planner never lands on an OpenRouter slug.
 */

const VENDOR_OPTIONS = [
  { id: 'anthropic/claude-sonnet-4', label: 'Anthropic: Claude Sonnet 4', apiProvider: 'openrouter' },
  { id: 'openai/gpt-5', label: 'OpenAI: GPT-5', apiProvider: 'openrouter' },
  { id: 'anthropic:claude-sonnet-4-5', label: 'Claude Sonnet 4.5', apiProvider: 'anthropic' },
  { id: 'anthropic:claude-opus-4-1', label: 'Claude Opus 4.1', apiProvider: 'anthropic' },
  { id: 'openai:gpt-5', label: 'GPT-5', apiProvider: 'openai' },
] as const;

const MODELS_BY_RUNNER = {
  'claude-code': [
    { modelId: 'sonnet', variants: [{ id: 'high' }] },
    { modelId: 'opus' },
  ],
  'kimi-code': [
    { modelId: 'sign-in:kimi-code/kimi-for-coding', plannerRefusal: 'Kimi Code plans only on a key.' },
    { modelId: 'moonshotai/kimi-k3' },
  ],
  codex: [{ modelId: 'gpt-5', variants: [{ id: 'low' }, { id: 'high' }] }],
};

const sources = { modelsByRunner: MODELS_BY_RUNNER, vendorOptions: VENDOR_OPTIONS };

describe('plannerCandidates: a planner is offered only its own models', () => {
  it.each([
    // OpenRouter + Anthropic
    { provider: 'openrouter', offered: ['anthropic/claude-sonnet-4', 'openai/gpt-5'] },
    { provider: 'anthropic', offered: ['anthropic:claude-sonnet-4-5', 'anthropic:claude-opus-4-1'] },
    // OpenRouter + OpenAI
    { provider: 'openai', offered: ['openai:gpt-5'] },
    // A vendor with no options listed has none, never another vendor's.
    { provider: 'google', offered: [] },
    // An agent planner: its own runner's models alone, never a vendor's.
    { provider: 'claude-code', offered: ['sonnet', 'opus'] },
    { provider: 'codex', offered: ['gpt-5'] },
    // The plannerModels() refusals: listed for the agent's tasks, never offered its planner.
    { provider: 'kimi-code', offered: ['moonshotai/kimi-k3'] },
    // An agent with no catalog held, and an id naming no planner, are offered nothing.
    { provider: 'opencode', offered: [] },
    { provider: 'nobody', offered: [] },
  ])('$provider is offered $offered', ({ provider, offered }) => {
    const ids = plannerCandidates(provider, sources).offered.map((m) => ('modelId' in m ? m.modelId : m.id));
    expect(ids).toEqual(offered);
  });

  it('says whose models they are: an agent\'s runner, or the vendor', () => {
    expect(plannerCandidates('codex', sources)).toMatchObject({ kind: 'agent', runner: 'codex' });
    expect(plannerCandidates('anthropic', sources)).toMatchObject({ kind: 'vendor', vendor: 'anthropic' });
  });

  it('keeps an agent\'s refused models listed, to show a saved one as refused', () => {
    const candidates = plannerCandidates('kimi-code', sources);
    expect(candidates.listed.map((m) => ('modelId' in m ? m.modelId : m.id))).toEqual(['sign-in:kimi-code/kimi-for-coding', 'moonshotai/kimi-k3']);
  });

  it('an account\'s planner is offered its own sign-in\'s models, not its agent\'s', () => {
    const byRunner = { ...MODELS_BY_RUNNER, 'claude-code@work': [{ modelId: 'haiku' }] };
    expect(plannerCandidates('claude-code@work', { modelsByRunner: byRunner, vendorOptions: VENDOR_OPTIONS }).offered).toEqual([{ modelId: 'haiku' }]);
  });
});

describe('plannerCatalogOf: what a pick for a planner is judged against', () => {
  it.each([
    { provider: 'anthropic', catalog: [{ id: 'anthropic:claude-sonnet-4-5' }, { id: 'anthropic:claude-opus-4-1' }] },
    { provider: 'openrouter', catalog: [{ id: 'anthropic/claude-sonnet-4' }, { id: 'openai/gpt-5' }] },
    { provider: 'openai', catalog: [{ id: 'openai:gpt-5' }] },
    { provider: 'codex', catalog: [{ id: 'gpt-5', variants: [{ id: 'low' }, { id: 'high' }] }] },
    // A refused model stays, marked, so a saved pick of it is restored as refused rather than swapped unsaid.
    { provider: 'kimi-code', catalog: [{ id: 'sign-in:kimi-code/kimi-for-coding', refused: 'Kimi Code plans only on a key.' }, { id: 'moonshotai/kimi-k3' }] },
  ])('$provider is judged against its own models alone', ({ provider, catalog }) => {
    expect(plannerCatalogOf(provider, sources)).toEqual(catalog);
  });
});
