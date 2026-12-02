import { describe, it, expect, vi } from 'vitest';
import { HttpWebFetcher } from '../HttpWebFetcher';
import { WebReadPolicy } from '../webReadPolicy';
import { ApprovalPolicy, effectiveApprovalMode, type ApprovalModeSetting } from '../ApprovalPolicy';
import { GeminiNativeSearch, OpenAiNativeSearch } from '../apiSearchProviders';
import { SearchBackends } from '../searchBackend';
import type { ApprovalRequest } from '../../interfaces/IApproval';
import type { ISearchProvider } from '../../interfaces/ISearchProvider';
import { fakeSecret } from './fakeSecret';

// Every search through an API backend goes through the same web-read policy as
// DuckDuckGo's (ADR-0027): decided before any provider sees the query, and its
// exclusions applied to the hits that come back.

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** An OpenAI Responses answer citing each URL once. */
function citing(...urls: string[]) {
  const text = urls.map((url, i) => `Fact ${i} ([site](${url})).`).join(' ');
  let at = 0;
  const annotations = urls.map((url, i) => {
    const start = text.indexOf('([site]', at);
    at = start + 1;
    return { type: 'url_citation', start_index: start, end_index: start + url.length + 10, url, title: `Source ${i}` };
  });
  return { output: [{ type: 'message', content: [{ type: 'output_text', text, annotations }] }] };
}

interface Setup {
  setting?: ApprovalModeSetting;
  autonomous?: boolean;
  allow?: string[];
  answer?: boolean;
  budget?: number;
  turn?: () => string;
}

function setup(provider: ISearchProvider | (() => ISearchProvider), given: Setup = {}) {
  const { setting = 'auto', autonomous = false, allow = [], answer = true, budget, turn } = given;
  const ask = vi.fn(async (_req: ApprovalRequest) => answer);
  const decisions: { req: ApprovalRequest; granted: boolean; source: string }[] = [];
  const approval = new ApprovalPolicy({
    mode: (kind) => effectiveApprovalMode(setting, autonomous, kind),
    preApproved: allow,
    ask,
    onDecision: (req, granted, source) => decisions.push({ req, granted, source }),
  });
  const policy = new WebReadPolicy({
    approval, env: () => ({}), resolveHost: async () => ['93.184.215.14'],
    ...(budget !== undefined ? { budget: () => budget } : {}),
    ...(turn ? { turn } : {}),
  });
  const pageTransport = vi.fn();
  const fetcher = new HttpWebFetcher({ policy, fetchImpl: pageTransport, searchProvider: provider });
  return { fetcher, ask, decisions, pageTransport };
}

function openAi(fetch = vi.fn().mockResolvedValue(json(citing('https://vitest.dev/guide/')))) {
  return { fetch, provider: new OpenAiNativeSearch({ apiKey: 'sk-test', model: 'gpt-5-mini', fetch }) };
}

describe('HttpWebFetcher.search through an API backend', () => {
  it('decides the query under the backend\'s own scope before the provider sees it, then lists its hits', async () => {
    const { fetch, provider } = openAi();
    const { fetcher, ask, pageTransport } = setup(provider, { setting: 'ask' });

    const result = await fetcher.search('vitest config');

    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toMatchObject({ kind: 'web_search', subject: 'vitest config', scope: 'web_search:openai' });
    expect(ask.mock.calls[0][0].detail).toContain('OpenAI web search');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(pageTransport).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true });
    expect(result.output).toContain('1. Source 0\n   https://vitest.dev/guide/');
  });

  it('sends nothing when the search is declined', async () => {
    const { fetch, provider } = openAi();
    const { fetcher } = setup(provider, { setting: 'ask', answer: false });

    const result = await fetcher.search('vitest config');

    expect(result.success).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends nothing past an exclusion of the backend, in any mode', async () => {
    const { fetch, provider } = openAi();
    const { fetcher, decisions } = setup(provider, { setting: 'allow', allow: ['!web_search:openai'] });

    const result = await fetcher.search('vitest config');

    expect(result.output).toContain('web_search:openai is excluded');
    expect(fetch).not.toHaveBeenCalled();
    expect(decisions).toEqual([expect.objectContaining({ granted: false, source: 'excluded' })]);
  });

  it('sends no query that carries a secret', async () => {
    const { fetch, provider } = openAi();
    const { fetcher } = setup(provider);

    const result = await fetcher.search(`docs for ${fakeSecret('github')}`);

    expect(result.output).toMatch(/secret/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('spends the turn\'s web-read budget, and sends nothing once it is spent', async () => {
    const { fetch, provider } = openAi();
    const { fetcher } = setup(provider, { budget: 1, turn: () => 'turn-1' });

    expect((await fetcher.search('one')).success).toBe(true);
    const second = await fetcher.search('two');

    expect(second.output).toMatch(/web-read budget \(1\)/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('withholds a hit on an excluded origin, and says how many', async () => {
    const fetch = vi.fn().mockResolvedValue(json(citing('https://internal.example.com/wiki', 'https://vitest.dev/guide/')));
    const { provider } = openAi(fetch);
    const { fetcher } = setup(provider, { allow: ['!https://internal.example.com/*'] });

    const result = await fetcher.search('vitest config');

    expect(result.output).not.toContain('internal.example.com');
    expect(result.output).toContain('1. Source 1\n   https://vitest.dev/guide/');
    expect(result.output).toContain('1 result withheld: its site is excluded by the planner allowlist.');
  });

  it('judges a redirect link by the site it stands for', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ candidates: [{ groundingMetadata: { groundingChunks: [
      { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA', title: 'internal.example.com' } },
    ] } }] }));
    const provider = new GeminiNativeSearch({ apiKey: 'k', model: 'gemini-2.5-flash', fetch });
    const { fetcher } = setup(provider, { allow: ['!https://internal.example.com/*'] });

    const result = await fetcher.search('wiki');

    expect(result.success).toBe(false);
    expect(result.output).not.toContain('grounding-api-redirect');
    expect(result.output).toContain('1 result withheld');
  });

  it('cools down on a push-back and answers the next search before the policy', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ error: { message: 'slow down' } }, 429));
    const { provider } = openAi(fetch);
    const { fetcher, ask } = setup(provider, { setting: 'ask' });

    const first = await fetcher.search('one');
    const second = await fetcher.search('two');

    expect(first.output).toMatch(/temporarily unavailable/i);
    expect(second.output).toMatch(/temporarily unavailable/i);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports a provider failure and does not fall back to another backend', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ error: { message: 'Internal error' } }, 500));
    const { provider } = openAi(fetch);
    const { fetcher, pageTransport } = setup(provider);

    const result = await fetcher.search('one');

    expect(result).toEqual({ success: false, output: 'Web search failed: OpenAI web search answered HTTP 500: Internal error', truncated: false });
    expect(pageTransport).not.toHaveBeenCalled();
  });

  it('answers a backend the user has not finished setting up before the policy, so nobody is asked and no budget is spent', async () => {
    const backends = new SearchBackends({ fetch: vi.fn() });
    const config = { aiProvider: 'openai' as const, researchSubagentModel: 'm', getProviderApiKey: () => '', getProviderBaseUrl: () => '' };
    const { fetcher, ask } = setup(() => backends.providerFor(config, { ORDEWELL_WEB_SEARCH: 'brave' }), { setting: 'ask', budget: 1, turn: () => 't' });

    const result = await fetcher.search('one');

    expect(result.success).toBe(false);
    expect(result.output).toContain('/key-set brave');
    expect(ask).not.toHaveBeenCalled();
    expect(fetcher.remaining()).toBe(1);
  });

  it('asks which backend to use at each search, so a changed setting applies to the next one', async () => {
    const first = openAi();
    const second = openAi();
    let current = first.provider;
    const { fetcher } = setup(() => current);

    await fetcher.search('one');
    current = second.provider;
    await fetcher.search('two');

    expect(first.fetch).toHaveBeenCalledTimes(1);
    expect(second.fetch).toHaveBeenCalledTimes(1);
  });
});
