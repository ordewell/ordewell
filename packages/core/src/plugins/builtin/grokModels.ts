import type { DiscoveredModel } from '../../models/Task';

interface OpenRouterModel {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  supported_parameters?: unknown;
}

/**
 * The models Grok Build can run on Ordewell's OpenRouter key: OpenRouter's
 * catalog (`GET /api/v1/models`), less those it says take no tools, since
 * Grok works by calling them. On that key Grok runs the plan's model as an
 * OpenRouter id in a `[model.*]` of its own home (ADR-0060), so these are its
 * models there; its own `grok-4.x`, which carry no credential on that key,
 * are never among them.
 */
export function parseOpenRouterToolModels(output: string): DiscoveredModel[] {
  let data: unknown;
  try {
    data = (JSON.parse(output) as { data?: unknown }).data;
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return (data as OpenRouterModel[]).flatMap((model) => {
    if (typeof model.id !== 'string' || !model.id) return [];
    const parameters = model.supported_parameters;
    if (Array.isArray(parameters) && !parameters.includes('tools')) return [];
    const label = typeof model.name === 'string' && model.name ? model.name : model.id;
    const contextWindow = typeof model.context_length === 'number' && model.context_length > 0 ? { contextWindow: model.context_length } : {};
    return [{ modelId: model.id, modelLabel: label, runnerProvider: 'openrouter', runnerProviderLabel: 'OpenRouter', variants: [], ...contextWindow }];
  });
}
