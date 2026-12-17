import type { PlannerBackendId } from '../interfaces/IConfig';
import { isAgentPick, isVendorModelFor } from '../interfaces/BaseConfig';
import { isPlannerBackend, runnerForProvider } from './ProviderRegistry';
import type { PlannerModelCandidate, PlannerModelMemory } from './PlannerModelMemory';
import { plannerKeyNeeded } from './plannerBackends';
import { runnerAuthClock } from './runnerAuth';
import { plannerModelRefusal, SIGN_IN_MODEL_PREFIX } from './plannerModels';
import { selectPlanner, type PlannerSelectionChange, type PlannerSelectionCurrent, type PlannerSelectionResult, type PlannerSelectionState } from './selectPlanner';

/**
 * Where a host keeps the planner choice. The daemon keeps it in its
 * environment, the extension in its configuration; each answers `current`
 * through its own resolution, so a write is read back the way the next turn
 * will plan with it.
 */
export interface PlannerChoiceStore {
  /** Who plans now, with where the model came from. Read again after a write: routing may have moved. */
  current(): PlannerSelectionCurrent;
  /** The provider the user named, blank while the one in effect is a detected default. */
  savedProvider(): string;
  /** Save the parts given, in order provider, model, effort; an absent part stays as saved. */
  save(choice: Partial<PlannerSelectionState>): void | Promise<void>;
  /** The user just picked `model`, and it is `provider`'s: a pick belongs to the planner it was made for (ADR-0009). */
  notePick(model: string, provider: PlannerBackendId): void;
  /** Each backend's last pick, which a switch back restores. */
  readonly memory: PlannerModelMemory;
}

/** The planner catalogs a change is judged against; `ModelResolver` is one. */
export interface PlannerCatalogSource {
  plannerCatalog(provider: PlannerBackendId): Promise<PlannerModelCandidate[]>;
  /** What discovery already holds, empty while cold; never spawns a runner. */
  cachedPlannerCatalog(provider: PlannerBackendId): PlannerModelCandidate[];
}

export interface PlannerChangeHost {
  store: PlannerChoiceStore;
  catalogs: PlannerCatalogSource;
  /**
   * Throws to refuse a switch to a coding agent whose readiness blocks a new
   * pick (ADR-0052). A verdict asked at or after `askedSince` (a
   * {@link runnerAuthClock} reading) is this change's own, so it is current.
   */
  refuseBlockedRunner?: (runner: string, askedSince: number) => Promise<void>;
}

/**
 * The one way a host changes who plans (ADR-0009): `selectPlanner` decides,
 * and this applies its answer to the host's store, in the order routing reads
 * it. Changes land one after another, so two quick picks land as the later
 * one; and a change waits for a catalog only where that catalog decides its
 * answer (ADR-0040). A change naming a model the planner cannot start is
 * refused whole, whoever made it: it throws, and nothing is saved.
 */
export class PlannerChangeApplier {
  private changes: Promise<unknown> = Promise.resolve();

  apply(change: PlannerSelectionChange, host: PlannerChangeHost): Promise<PlannerSelectionResult> {
    const next = this.changes.then(() => applyChange(change, host));
    this.changes = next.catch(() => undefined);
    return next;
  }
}

async function applyChange(change: PlannerSelectionChange, host: PlannerChangeHost): Promise<PlannerSelectionResult> {
  const { store, catalogs } = host;
  const before = store.current();
  // A provider Ordewell does not know names no planner: saving it would only
  // be read past at routing, and remembering a pick for it means nothing.
  if (change.provider !== undefined && !isPlannerBackend(change.provider)) return { next: stateOf(before) };
  const judging = catalogJudging(change, before.provider);
  // The catalog's discovery asks the agent whether it is signed in too: its
  // answer is what the check below reads, not a reason to ask again (#13 F1).
  const askedSince = runnerAuthClock();
  // A provider pick never starts an agent's catalog sweep: its model can be
  // restored from memory or from the already-cached catalog, while the fresh
  // runner readiness check below is the only probe it waits for. Explicit
  // sign-in model and effort picks still ask the catalog whose answer decides
  // them, and so does a switch whose model only its catalog can decide.
  const discovered = judging && (change.provider === undefined || switchNeedsCatalog(judging, store.memory, catalogs))
    ? await catalogs.plannerCatalog(judging)
    : undefined;
  // A switch to a coding agent is a new pick; staying on the planner in
  // effect, whatever has become of it since, is not (ADR-0052).
  const incoming = change.provider !== undefined && change.provider !== before.provider ? runnerForProvider(change.provider) : undefined;
  if (incoming) await host.refuseBlockedRunner?.(incoming, askedSince);

  // Read once the waits above are over, so the change is judged against what
  // is in effect when it lands.
  const current = store.current();
  const { memory } = store;
  const provider = change.provider ?? current.provider;
  const catalog = discovered && provider === judging ? discovered : switchCatalog(change, current.provider, memory, catalogs.cachedPlannerCatalog(provider));
  refuseUnstartableModel(provider, change.model?.trim(), catalog);
  const result = selectPlanner(current, change, memory, catalog);
  const { next, remember } = result;
  // A detected default is never saved; a provider the user named is a choice,
  // so it is saved even when it equals the default, or the next detection
  // could move the planner off it.
  const saveProvider = next.provider !== current.provider || (change.provider !== undefined && store.savedProvider() !== next.provider);
  // A provider is never saved without a model to go with it (ADR-0009). An
  // effort on its own leaves the saved model as it was: a detected agent's
  // model in effect can be its remembered one, which a key added later must
  // not find written over the saved model.
  const saveModel = saveProvider || change.model !== undefined;
  if (!remember && !result.recall && !saveModel && change.effort === undefined) return result;

  // A pick with no switch is the agent's own when it plans now, and is
  // remembered for it before the model is written: routing reads that memory,
  // and a found key would otherwise claim a bare id its vendor also names.
  const agentPick = remember && remember.provider === current.provider && isAgentPick(current.provider, remember.model);
  if (agentPick) memory.remember(remember.provider, remember.model, remember.effort);
  await store.save({
    ...(saveProvider ? { provider: next.provider } : {}),
    ...(saveModel ? { model: next.model } : {}),
    effort: next.effort,
  });
  // Read after the save: the pick is for whoever it routes to.
  if (change.model !== undefined) store.notePick(next.model, store.current().provider);
  if (remember && !agentPick) {
    const { provider, model, effort } = remember;
    // A vendor planner is resolved from its model id, so without a switch the
    // pick is keyed by the provider that model now resolves to.
    memory.remember(provider !== current.provider ? provider : store.current().provider, model, effort);
  }
  return result;
}

/**
 * The catalog a switch with no model of its own restores its pick from,
 * without a sweep: the incoming planner's catalog already held, or, while that
 * is cold, the pick it remembers, taken on trust. A cold catalog cannot say the
 * account stopped serving that model, and routing judges it again once the
 * catalog is listed, as it does any saved model.
 */
function switchCatalog(change: PlannerSelectionChange, current: PlannerBackendId, memory: PlannerModelMemory, held: PlannerModelCandidate[]): PlannerModelCandidate[] {
  const provider = change.provider ?? current;
  if (held.length > 0 || provider === current || change.model?.trim()) return held;
  const remembered = memory.getPlannerModel(provider);
  if (!remembered) return held;
  const effort = remembered.effort?.trim();
  return [{ id: remembered.model, variants: effort ? [{ id: effort }] : [] }];
}

/**
 * Whether a switch to `provider` with no model of its own waits for that
 * provider's catalog, as it does only where the catalog decides the answer
 * (ADR-0040) and is not held. An API vendor with nothing remembered cannot plan
 * at all on a blank model, unlike an agent, which plans with its own default,
 * so it waits for its one model list (a request, no agent started). An agent's
 * remembered model shaped like a vendor's slug is told from one only by the
 * agent's own catalog: trusted cold, it would read back as no model at all.
 * Any other remembered pick is restored on trust ({@link switchCatalog}).
 */
function switchNeedsCatalog(provider: PlannerBackendId, memory: PlannerModelMemory, catalogs: PlannerCatalogSource): boolean {
  if (catalogs.cachedPlannerCatalog(provider).length > 0) return false;
  const remembered = memory.getPlannerModel(provider);
  if (!runnerForProvider(provider)) return !remembered;
  return remembered !== undefined && isVendorModelFor(provider, remembered.model);
}

/** A picker never offers such a model, so one is only ever named by hand or by an API client. */
function refuseUnstartableModel(provider: PlannerBackendId, model: string | undefined, catalog: PlannerModelCandidate[]): void {
  const runner = runnerForProvider(provider);
  if (!runner || !model) return;
  const listed = catalog.map((candidate) => ({ modelId: candidate.id, plannerRefusal: candidate.refused }));
  const refusal = plannerModelRefusal(listed, model, runner);
  if (refusal) throw new Error(`${model} cannot plan. ${refusal}`);
}

/**
 * The provider whose catalog decides `change`, so the one worth waiting for:
 * a switch with no model of its own restores the remembered pick only from
 * the incoming catalog, and an agent's effort alone survives only where its
 * model in effect offers it. An explicit model is the user's word whatever
 * the catalog lists, and a cold catalog refuses no effort, so it waits for
 * none: except a sign-in model of a planner on a key, which only the list can
 * say the planner takes.
 */
function catalogJudging(change: PlannerSelectionChange, current: PlannerBackendId): PlannerBackendId | undefined {
  const provider = change.provider ?? current;
  const model = change.model?.trim();
  const runner = runnerForProvider(provider);
  if (runner && model?.startsWith(SIGN_IN_MODEL_PREFIX) && plannerKeyNeeded(runner)) return provider;
  if (provider !== current) return model ? undefined : provider;
  return model === undefined && change.effort !== undefined && runnerForProvider(provider) ? provider : undefined;
}

function stateOf({ provider, model, effort }: PlannerSelectionCurrent): PlannerSelectionState {
  return { provider, model, effort };
}
