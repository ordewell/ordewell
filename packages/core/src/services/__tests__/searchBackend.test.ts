import { describe, it, expect, vi } from 'vitest';
import { SearchBackends, type SearchConfig } from '../searchBackend';
import type { AiProvider, PlannerBackendId } from '../../interfaces/IConfig';

const unusedGet = async () => { throw new Error('unused'); };

function plannerOn(aiProvider: PlannerBackendId, keys: Partial<Record<AiProvider, string>> = {}, model = 'planner-model'): SearchConfig {
  return {
    aiProvider,
    researchSubagentModel: model,
    getProviderApiKey: (provider) => keys[provider] ?? '',
    getProviderBaseUrl: () => '',
  };
}

function backends() {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
  return { fetch, backends: new SearchBackends({ fetch }) };
}

describe('SearchBackends.providerFor', () => {
  it('searches through DuckDuckGo when nothing is set, whoever plans', () => {
    const { backends: b } = backends();

    expect(b.providerFor(plannerOn('openai', { openai: 'sk' }), {}).id).toBe('duckduckgo');
    expect(b.providerFor(plannerOn('claude-code'), {}).id).toBe('duckduckgo');
  });

  it.each([
    ['openai', 'openai', 'https://api.openai.com/v1/responses'],
    ['openrouter', 'openrouter', 'https://openrouter.ai/api/v1/chat/completions'],
    ['google', 'google', 'https://generativelanguage.googleapis.com/v1beta/models/planner-model:generateContent'],
  ] as const)('with native set, searches through a %s planner\'s own provider on its key', async (planner, id, endpoint) => {
    const { fetch, backends: b } = backends();

    const provider = b.providerFor(plannerOn(planner, { [planner]: 'the-key' }), { ORDEWELL_WEB_SEARCH: 'native' });
    await provider.search('q', unusedGet);

    expect(provider.id).toBe(id);
    expect(fetch.mock.calls[0][0]).toBe(endpoint);
    expect(JSON.stringify(fetch.mock.calls[0][1].headers)).toContain('the-key');
  });

  it('with native set, falls back to DuckDuckGo for a planner whose provider has no search Ordewell drives, or no key', () => {
    const { backends: b } = backends();
    const env = { ORDEWELL_WEB_SEARCH: 'native' };

    expect(b.providerFor(plannerOn('anthropic', { anthropic: 'k' }), env).id).toBe('duckduckgo');
    expect(b.providerFor(plannerOn('claude-code'), env).id).toBe('duckduckgo');
    expect(b.providerFor(plannerOn('openai'), env).id).toBe('duckduckgo');
  });

  it('keeps one provider per configuration, so a push-back cools every session down', () => {
    const { backends: b } = backends();
    const config = plannerOn('openai', { openai: 'sk' });
    const env = { ORDEWELL_WEB_SEARCH: 'native' };

    expect(b.providerFor(config, env)).toBe(b.providerFor(config, env));
    expect(b.providerFor(config, env)).not.toBe(b.providerFor(plannerOn('openai', { openai: 'another' }), env));
  });

  it('searches through Brave with the key the user set', async () => {
    const { fetch, backends: b } = backends();

    const provider = b.providerFor(plannerOn('claude-code'), { ORDEWELL_WEB_SEARCH: 'brave', ORDEWELL_WEB_SEARCH_KEY: 'BSA-key' });
    await provider.search('q', unusedGet);

    expect(provider.id).toBe('brave');
    expect(fetch.mock.calls[0][0]).toMatch(/^https:\/\/api\.search\.brave\.com\//);
  });

  it('searches through the SearXNG instance the user set', async () => {
    const { fetch, backends: b } = backends();

    const provider = b.providerFor(plannerOn('openai'), { ORDEWELL_WEB_SEARCH: 'searxng', ORDEWELL_WEB_SEARCH_URL: 'http://localhost:8888' });
    await provider.search('q', unusedGet);

    expect(provider.id).toBe('searxng');
    expect(fetch.mock.calls[0][0]).toBe('http://localhost:8888/search?q=q&format=json');
  });

  it('never falls back from a keyed backend the user chose: one missing its key or URL says so, and sends nothing', () => {
    const { fetch, backends: b } = backends();

    const brave = b.providerFor(plannerOn('openai'), { ORDEWELL_WEB_SEARCH: 'brave' });
    const searxng = b.providerFor(plannerOn('openai'), { ORDEWELL_WEB_SEARCH: 'searxng', ORDEWELL_WEB_SEARCH_URL: 'not a url' });

    expect(brave.id).toBe('brave');
    expect(brave.unavailable?.()).toMatch(/ORDEWELL_WEB_SEARCH_KEY.*\/key-set brave/);
    expect(searxng.unavailable?.()).toMatch(/ORDEWELL_WEB_SEARCH_URL.*\/key-set searxng/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses an unknown backend name rather than send the query somewhere the user did not name', () => {
    const { backends: b } = backends();

    const provider = b.providerFor(plannerOn('openai', { openai: 'sk' }), { ORDEWELL_WEB_SEARCH: 'bing' });

    expect(provider.unavailable?.()).toBe('ORDEWELL_WEB_SEARCH is "bing", which names no search backend: ask the user to set duckduckgo, native, brave or searxng.');
  });

  it('reads the setting without regard to case or surrounding space', () => {
    const { backends: b } = backends();

    expect(b.providerFor(plannerOn('openai', { openai: 'sk' }), { ORDEWELL_WEB_SEARCH: ' Native ' }).id).toBe('openai');
  });
});
