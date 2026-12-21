import {
  EnvConfig,
  collectProviderCredentials,
  configuredProviders,
  fetchAllProviderModels,
  toOrchestratorOptions,
  ORCHESTRATOR_SHORTCUTS,
  getProviderMeta,
  hasModelList,
  noModelListMessage,
  type AiProvider,
  type OrchestratorOption,
} from '@ordewell/core';
import { handleModel } from './model';
import { flag } from '../utils';
import { providerListingLine, RERUN_TO_RETRY } from '../vendorListing';

const PER_PROVIDER_LIMIT = 50;

export async function handleModels(subArgs: string[]): Promise<void> {
  // `models` lists every provider's catalog straight from the config, with no
  // daemon involved — the one command that still works before a server exists.
  // Setting a model is a different job, and it belongs to whoever owns the
  // "push to the daemon, then persist" ordering: `ordewell model set`.
  const setTo = flag(subArgs, '--set');
  if (setTo) {
    // Both spellings, `--set <id>` and `--set=<id>`, as every flag reads: looked up as a whole token, `--set=<id>` listed models instead.
    const rest = subArgs.filter((arg, i) => arg !== '--set' && subArgs[i - 1] !== '--set' && !arg.startsWith('--set='));
    return handleModel(['set', setTo, ...rest]);
  }

  const config = new EnvConfig();
  const providers = configuredProviders(config);

  if (providers.length === 0) {
    console.error('No providers configured. Set an API key for a provider, e.g.:');
    console.error('  OPENROUTER_API_KEY=...   (OpenRouter)');
    console.error('  GEMINI_API_KEY=...       (Google Gemini)');
    console.error('  OPENAI_API_KEY=...       (OpenAI)');
    console.error('  OPENAI_COMPATIBLE_BASE_URL=...  (self-hosted / OpenAI-compatible)');
    process.exit(1);
  }

  const { apiKeys, baseUrls } = collectProviderCredentials(config);

  let models: OrchestratorOption[];
  let errors: Record<string, string>;
  let stale: Record<string, number>;
  try {
    const result = await fetchAllProviderModels({ apiKeys, baseUrls });
    models = toOrchestratorOptions(result.models, ORCHESTRATOR_SHORTCUTS);
    errors = result.errors;
    stale = result.stale;
  } catch (err) {
    // A hard throw here means the whole fan-out failed (not a single provider);
    // surface it and stop rather than printing an empty list.
    console.error(`Failed to fetch models: ${err instanceof Error ? (err as Error).message : String(err)}`);
    process.exit(1);
    return;
  }

  const providerLabel = (p: AiProvider) => getProviderMeta(p)?.label ?? p;

  console.log(
    `\nAvailable models (${models.length}) across ${providers.length} configured provider(s):`,
  );

  // Group under each configured provider, in priority order, so every model
  // is shown next to the provider whose key serves it.
  for (const provider of providers) {
    const forProvider = models.filter((m) => m.apiProvider === provider);
    if (forProvider.length === 0) continue;
    // Read from models.dev, not asked of the provider: said once, at the head of its models.
    console.log(`\n${providerLabel(provider)}${forProvider.some((m) => m.suggested) ? ' (suggestions from models.dev; no model list)' : ''}`);
    for (const m of forProvider.slice(0, PER_PROVIDER_LIMIT)) {
      const price = m.pricing ? ` · $${m.pricing}/MTok` : '';
      console.log(`  ${m.id}`);
      console.log(`    ${m.label}${price}`);
    }
    if (forProvider.length > PER_PROVIDER_LIMIT) {
      console.log(`  ... and ${forProvider.length - PER_PROVIDER_LIMIT} more (showing first ${PER_PROVIDER_LIMIT})`);
    }
  }

  // Flag anything that didn't work: a configured provider whose catalog fetch
  // failed, or one that returned nothing. A provider with no list to ask is no
  // failure: it is said to have none.
  const producing = new Set(models.map((m) => m.apiProvider));
  const failed = providers.filter((p) => errors[p]);
  const unlisted = providers.filter((p) => !errors[p] && !producing.has(p) && !hasModelList(p));
  const empty = providers.filter((p) => !errors[p] && !producing.has(p) && hasModelList(p));

  if (failed.length > 0 || empty.length > 0 || unlisted.length > 0) {
    console.error('');
    for (const p of failed) {
      console.error(providerListingLine(providerLabel(p), errors[p]!, stale[p], RERUN_TO_RETRY));
    }
    for (const p of empty) {
      console.error(`⚠ ${providerLabel(p)}: the provider listed no models.`);
    }
    for (const p of unlisted) {
      console.error(noModelListMessage(providerLabel(p)));
    }
  }

  // No fabricated fallback: an unset planner model is refused by an API
  // planner (no_model) and means the agent's own default for a harness one.
  const currentModel = config.orchestratorModel;
  console.log(
    currentModel
      ? `\n  Current planner model: ${currentModel}`
      : '\n  Current planner model: none set',
  );
  console.log(`  Set with: ordewell models --set <model_id>`);
}
