import { describeRefusedPlannerModel, getProviderMeta, HEADLESS_CLI_COMMANDS, noModelListMessage, runnerForProvider, typedPlannerModelId, vendorHasNoModelList } from '@ordewell/core';
import { findEnvFile, writeEnvVar } from '../utils/env';
import { plannerModelsFor, plannerRefusalOf, vendorModelRefusal } from '../plannerModelSwitch';
import type { ApiClient } from '../apiClient';
import { positionals } from '../utils';
import { connect, fail, fetchCatalog, headlessPlannerModelRefusal, headlessSignedOut } from './shared';
import { providerListingLine, RERUN_TO_RETRY } from '../vendorListing';

const USAGE = 'Usage: ordewell model [show | set <model-id>]';

/**
 * The planner's model. Unlike `ordewell models --set`, which only ever wrote
 * `.env` and told the user to restart, this pushes to the live daemon first and
 * persists second, the same seam the TUI's `/planner` model step uses, so the
 * change lands on the next plan without a restart.
 */
export async function handleModel(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [action, modelId] = positionals(subArgs);

  if (action && action !== 'show' && action !== 'set') {
    fail(`Unknown model action: "${action}"`, USAGE);
  }

  const api = await connect(subArgs, injectedApi);

  if (action !== 'set') {
    await showModels(api);
    return;
  }

  if (!modelId?.trim()) fail(USAGE);

  const settings = await api.getSettings();
  const provider = typeof settings.aiProvider === 'string' ? settings.aiProvider : '';
  // The user's own id is never refused for a list, whatever the planner and
  // listed or not: the agent or provider validates it last (#483, ADR-0043).
  // What stays refused is what its planner cannot start (ADR-0060), and a
  // vendor's model handed to an agent that cannot run it while it lists none.
  const runner = runnerForProvider(provider);
  if (runner) {
    const catalog = await fetchCatalog(api);
    const known = catalog.models.filter((m) => m.runners?.includes(runner));
    const refused = plannerRefusalOf(known, runner, modelId);
    if (refused) fail(`${modelId} cannot plan. ${headlessPlannerModelRefusal(refused)}`);
    const refusal = known.length === 0 ? vendorModelRefusal(provider, modelId, HEADLESS_CLI_COMMANDS.pickPlanner) : null;
    if (refusal) fail(refusal);
  }
  // A vendor planner's ids carry the vendor's own prefix, which a typed one is joined to.
  const planned = typedPlannerModelId(provider, modelId);

  // The daemon keeps the effort only where the new model offers it, so `.env`
  // takes whichever it settled on rather than the previous model's level.
  const settled = await api.updateSettings({ orchestratorModel: planned });
  // A daemon that reports none has none: written as '' it clears the level, as
  // `ordewell planner-effort default` does.
  const effort = typeof settled.plannerThinkingEffort === 'string' ? settled.plannerThinkingEffort : '';
  const envFile = findEnvFile();
  writeEnvVar(envFile, 'ORCHESTRATOR_MODEL', planned);
  writeEnvVar(envFile, 'ORDEWELL_PLANNER_EFFORT', effort);
  process.env.ORCHESTRATOR_MODEL = planned;
  process.env.ORDEWELL_PLANNER_EFFORT = effort;
  console.log(`Planner model set to ${planned}.`);
}

async function showModels(api: ApiClient): Promise<void> {
  const [settings, catalog] = await Promise.all([api.getSettings(), fetchCatalog(api)]);
  const provider = typeof settings.aiProvider === 'string' ? settings.aiProvider : '';
  const current = typeof settings.orchestratorModel === 'string' ? settings.orchestratorModel : '';
  const runner = runnerForProvider(provider);

  const options = plannerModelsFor(catalog, provider);

  console.log(`\nPlanner model new sessions start with: ${current || '(backend default)'}`);
  console.log(`Planner backend: ${provider || '(default)'}${runner ? `: showing ${runner} models only` : ''}\n`);

  const refused = plannerRefusalOf(catalog.models, runner ?? undefined, current);
  if (refused) console.log(`  ${headlessPlannerModelRefusal(describeRefusedPlannerModel(current, refused))}\n`);

  const noPlannerModel = runner ? catalog.plannerErrors[runner] : undefined;
  if (options.length === 0 && noPlannerModel) {
    console.log(`  No ${runner} planner model to choose: ${headlessPlannerModelRefusal(noPlannerModel)}`);
  } else if (options.length === 0 && !runner && vendorHasNoModelList(provider)) {
    // Its API has no list: no key or refresh would fill one (ADR-0089).
    console.log(`  ${noModelListMessage(getProviderMeta(provider)?.label ?? provider)}`);
  } else if (options.length === 0) {
    // A signed-out agent's list stays empty after any refresh, so its reason
    // replaces the refresh hint.
    const reason = runner ? catalog.runnerErrors[runner] : undefined;
    console.log(reason
      ? `  No ${runner} models discovered: ${headlessSignedOut(reason)}`
      : runner
        ? `  No ${runner} models discovered yet: try \`ordewell refresh\`.`
        : '  No models discovered. Configure a provider key with `ordewell key set <provider>`.');
  }

  for (const m of options) {
    const detail = [
      m.provider,
      m.pricing,
      m.variants?.length ? `${m.variants.length} effort level${m.variants.length === 1 ? '' : 's'}` : undefined,
    ].filter(Boolean).join(' · ');
    console.log(`  ${m.id === current ? '*' : ' '} ${m.id}`);
    if (detail) console.log(`      ${m.label}: ${detail}`);
  }

  const failed = Object.entries(catalog.providerErrors);
  for (const [id, message] of failed) {
    console.error(providerListingLine(id, message, catalog.providerStale[id], RERUN_TO_RETRY));
  }

  console.log(`\n  ${USAGE}`);
}
