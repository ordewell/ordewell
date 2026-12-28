import type { AiProvider } from '../interfaces/IConfig';
import type { BillableTokens } from '../models/Usage';
import { VENDORS } from './apiProviders';
import { modelDetails, modelsDevOwner, type ModelDetailsStore, type ModelPricing, type TokenPrices } from './ModelDetails';

/** One call as it is priced: its reporter and model as its usage record names them. */
export interface PricedCall {
  source: string;
  model: string;
  tokens: BillableTokens;
  /** The tokens are a sum across several calls, whose prompts' own lengths are not known. */
  aggregate?: boolean;
}

/** What a call comes to at list price, in USD, or undefined where that is not known. */
export type ListPricer = (call: PricedCall) => number | undefined;

/**
 * Vendors whose list price is not all a call costs, so it is not known from
 * models.dev: DeepSeek charges twice as much in its peak hours, and Perplexity
 * adds a fee per search.
 */
const PRICED_BEYOND_TOKENS: ReadonlySet<string> = new Set(['deepseek', 'perplexity']);

/** Who makes the models an agent offers under its own sign-in, whatever plan it sells them on. */
const MAKERS = ['anthropic', 'openai', 'google', 'xai'] as const;

/** Agents that offer one maker's models under that maker's ids. */
const AGENT_MAKER: Readonly<Record<string, readonly string[]>> = { 'claude-code': ['anthropic'], codex: ['openai'], 'gemini-cli': ['google'] };

/** An effort some agents write into a model's id (Antigravity's `gemini-4-carbon-high`): a level, not another model. */
const EFFORT_SUFFIX = /-(low|medium|high|xhigh)$/;

/**
 * What a call comes to at its model's list price, from what models.dev states
 * (`ModelDetails`) and nothing else: a model it does not list, a price it lacks
 * for tokens the call used, or a price that depends on more than the tokens
 * gives none, never a guess (ADR-0017 U1).
 */
export function listPriceOf({ source, model, tokens, aggregate }: PricedCall, options: { details?: ModelDetailsStore; baseUrlOf?: (provider: AiProvider) => string } = {}): number | undefined {
  const pricing = pricingOf(source, model, options.details ?? modelDetails(), options.baseUrlOf ?? (() => ''));
  if (!pricing || pricing.reasoning !== undefined) return undefined;
  const prices = pricesFor(pricing, tokens, aggregate === true);
  return prices && priced(tokens, prices);
}

function pricingOf(source: string, model: string, details: ModelDetailsStore, baseUrlOf: (provider: AiProvider) => string): (ModelPricing & { maker: string }) | undefined {
  const found = (key: string, id: string): (ModelPricing & { maker: string }) | undefined => {
    const maker = key.split(':')[0];
    const pricing = PRICED_BEYOND_TOKENS.has(maker) ? undefined : details.lookupKey(key, id)?.pricing;
    // models.dev states 0 for a model that is free and for one sold in a plan alike.
    return pricing && pricing.input + pricing.output > 0 ? { ...pricing, maker } : undefined;
  };
  const vendor = (provider: string, id: string): (ModelPricing & { maker: string }) | undefined => {
    if (!Object.hasOwn(VENDORS, provider)) return undefined;
    const baseUrl = baseUrlOf(provider as AiProvider) || VENDORS[provider as AiProvider].defaultBaseUrl;
    // An endpoint of the user's own is not known to charge what the vendor lists.
    if (PRICED_BEYOND_TOKENS.has(provider) || !ofVendor(provider as AiProvider, baseUrl)) return undefined;
    const pricing = details.lookup(provider as AiProvider, id, baseUrl)?.pricing;
    return pricing && pricing.input + pricing.output > 0 ? { ...pricing, maker: provider } : undefined;
  };
  // The built-in runner names a model `<provider>:<model>`.
  if (source === 'ordewell') {
    const at = model.indexOf(':');
    return at > 0 ? vendor(model.slice(0, at), model.slice(at + 1)) : undefined;
  }
  if (Object.hasOwn(VENDORS, source)) return vendor(source, model);
  const id = model.replace(/\[[^\]]*\]$/, '');
  const slash = id.indexOf('/');
  if (slash > 0) {
    // Grok Build takes a key only for OpenRouter, whose ids have a slash of their own.
    if (source === 'grok-build') return found('openrouter', id);
    const owner = modelsDevOwner(id.slice(0, slash));
    return owner && found(owner.key, id.slice(slash + 1));
  }
  for (const maker of AGENT_MAKER[source] ?? MAKERS) {
    const pricing = found(maker, id) ?? (EFFORT_SUFFIX.test(id) ? found(maker, id.replace(EFFORT_SUFFIX, '')) : undefined);
    if (pricing) return pricing;
  }
  return undefined;
}

/** Whether `baseUrl` is the vendor's own: its default host, or its host in China. */
function ofVendor(provider: AiProvider, baseUrl: string): boolean {
  const host = (url: string): string | undefined => {
    try { return new URL(url).hostname.toLowerCase(); } catch { return undefined; }
  };
  const at = host(baseUrl);
  const china = VENDORS[provider].modelsDev?.china;
  return at !== undefined && (at === host(VENDORS[provider].defaultBaseUrl)
    || (china !== undefined && (at.endsWith('.cn') || china.hosts.some((h) => at === h || at.endsWith(`.${h}`)))));
}

function pricesFor(pricing: ModelPricing & { maker: string }, tokens: BillableTokens, aggregate: boolean): (TokenPrices & { maker: string }) | undefined {
  const prompt = tokens.freshInput + tokens.cacheRead + (tokens.cacheWrite ?? 0);
  const tier = pricing.tiers?.filter(({ over }) => prompt > over).at(-1);
  // A sum this long may be many short prompts or one long one, which cost apart.
  if (tier && aggregate) return undefined;
  // What a long prompt costs in fast mode is not stated.
  if (tokens.fast) return pricing.fast && !tier ? { ...pricing.fast, maker: pricing.maker } : undefined;
  return { ...(tier ?? pricing), maker: pricing.maker };
}

function priced(tokens: BillableTokens, prices: TokenPrices & { maker: string }): number | undefined {
  const { freshInput, cacheRead, cacheWrite = 0, cacheWriteHour = 0, output } = tokens;
  // Cached tokens at the price of new ones would overstate them several times over.
  if (cacheRead > 0 && prices.cacheRead === undefined) return undefined;
  // A vendor with no price for a write charges it as the input it is.
  const write = prices.cacheWrite ?? prices.input;
  // models.dev states Anthropic's five-minute write. The hour's is twice the input, by Anthropic's own price page.
  const writeHour = prices.maker === 'anthropic' ? 2 * prices.input : write;
  return (freshInput * prices.input + cacheRead * (prices.cacheRead ?? 0) + (cacheWrite - cacheWriteHour) * write
    + cacheWriteHour * writeHour + output * prices.output) / 1_000_000;
}
