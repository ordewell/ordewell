import { uiText } from '@ordewell/core/plan-utils';
import * as vscode from 'vscode';
import { AGENT_DEFAULT_MODEL, describeRefusedPlannerModel, plannerCandidates, plannerModelName, plannerModelRefusal, runnerHasNoModelList, typedPlannerModelId, unlistedPicks, type PlannerBackendId, type DiscoveredModel, type PlannerModelRecall } from '@ordewell/core';
import type { PlannerBackend } from '@ordewell/ui/protocol';
import { vendorListingWarning } from '@ordewell/ui/host';
import type { VendorModelOption } from '../plan/PlannerModelSwitch';

export interface PlannerVendorModel extends VendorModelOption {
  label: string;
  description?: string;
  pricing?: string;
}

export interface PlannerWizardDeps {
  /** What plans right now, read at the start so the steps can mark and pre-select it. */
  current(): { provider: PlannerBackendId; model: string; effort: string };
  /** Every planner the user could pick; unusable ones are filtered from the steps. */
  plannerBackends(): Promise<PlannerBackend[]>;
  modelsForRunner(runner: string): Promise<DiscoveredModel[]>;
  /** Why that runner's planner has no model to choose, once its models were read; undefined where it has some. */
  plannerError?(runner: string): string | undefined;
  vendorModels(provider: PlannerBackendId): Promise<PlannerVendorModel[]>;
  /** Why that vendor's model list did not load, read once its models were, and since when the list offered meanwhile is (ms since the epoch); undefined where it loaded. */
  vendorListing?(provider: PlannerBackendId): { error: string; staleSince?: number } | undefined;
  recall(provider: PlannerBackendId, harnessModels: DiscoveredModel[] | undefined, vendorOptions: VendorModelOption[] | undefined): PlannerModelRecall;
  /** Writes provider, model and effort together and tells the webview once. */
  applyChoice(provider: PlannerBackendId, modelId: string, effort: string): Promise<void>;
}

type Item = vscode.QuickPickItem & { key: string };

interface StepView {
  step: number;
  totalSteps: number;
  placeholder: string;
  items: Item[];
  /** Key to highlight; the first item when absent or unmatched. */
  active?: string;
  back: boolean;
  /** What an id typed in the search box becomes, on a step that takes one: a row 'Use "<id>"' follows the matches (#483). */
  typed?: (text: string) => string;
}

type Outcome = { kind: 'accept'; key: string } | { kind: 'back' } | { kind: 'cancel' };

interface Candidate {
  id: string;
  label: string;
  detail?: string;
  variants: { id: string; label: string }[];
}

interface Catalog {
  candidates: Candidate[];
  recall: PlannerModelRecall;
  /** The runner's whole list, for what is said of a saved model its planner cannot start. */
  listed: readonly DiscoveredModel[];
  /** Why there is nothing to choose, where the agent's own default would be refused too. */
  empty?: string;
  /** A vendor's list that did not load: why, and whether the one offered is the last good one, since when. */
  listing?: string;
}

const RUNNER_DEFAULT = '';
/** The key of the row that keeps a saved model the planner cannot start: no model id begins with a NUL. */
const KEEP_SAVED = '\u0000keep-saved';

/**
 * A coding agent's own default model, offered first: an agent with no model
 * picked plans, so the step must not read as a setting still missing, and an
 * empty catalog leaves it as the one choice rather than ending the wizard.
 */
const AGENT_DEFAULT: Candidate = {
  id: '',
  label: AGENT_DEFAULT_MODEL[0].toUpperCase() + AGENT_DEFAULT_MODEL.slice(1),
  detail: uiText('The agent\'s own default model and effort'),
  variants: [],
};

/**
 * Harness → Model → Effort as one quick pick, or from the model step when
 * `start` names the backend. Nothing is written until the
 * last step is accepted, so backing out — or dismissing — leaves the planner
 * exactly as it was; the three settings can't be left half-switched.
 */
export async function runPlannerWizard(deps: PlannerWizardDeps, options: { start?: PlannerBackendId } = {}): Promise<void> {
  // Only what can actually plan is offered: an unavailable agent is left out of
  // the step rather than listed struck through (ADR-0009). A user naming one explicitly
  // still hears why through the `/planner <id>` command.
  const backends = (await deps.plannerBackends()).filter((b) => b.usable);
  if (backends.length === 0) {
    vscode.window.showWarningMessage(uiText('No planner available: install a coding agent, or add an API key with /key-set.'));
    return;
  }
  const current = deps.current();
  const hasHarness = backends.some((b) => b.kind === 'harness');

  const qp = vscode.window.createQuickPick<Item>();
  qp.ignoreFocusOut = true;
  const ask = presenter(qp);
  qp.show();

  try {
    let backend: PlannerBackend | undefined;
    let candidates: Candidate[] = [];
    let catalog: Catalog | undefined;
    let recall: PlannerModelRecall | undefined;
    let modelId: string | undefined;
    let step: 'harness' | 'model' | 'effort' = 'harness';

    // Opened on one backend's models, as after its key is saved: the harness
    // is already chosen, and Back still reaches the list.
    const start = options.start ? backends.find((b) => b.id === options.start) : undefined;
    if (start) {
      const opened = await loadCatalog(start, deps);
      if (opened.candidates.length > 0 || opened.listing) {
        backend = start;
        catalog = opened;
        candidates = opened.candidates;
        recall = opened.recall;
        step = 'model';
      }
    }

    for (;;) {
      if (step === 'harness') {
        const outcome = await ask({
          step: 1,
          totalSteps: hasHarness ? 3 : 2,
          placeholder: uiText('Who researches your goal and writes the plan?'),
          items: backends.map((b) => ({
            key: b.id,
            label: b.label,
            description: b.id === current.provider ? 'current' : undefined,
            detail: b.reason,
          })),
          active: backend?.id ?? current.provider,
          back: false,
        });
        if (outcome.kind !== 'accept') return;
        const picked = backends.find((b) => b.id === outcome.key);
        if (!picked) continue;
        if (backend?.id !== picked.id) {
          modelId = undefined;
          catalog = await loadCatalog(picked, deps);
          candidates = catalog.candidates;
          recall = catalog.recall;
        }
        backend = picked;
        // A vendor can have nothing to offer, and so can an agent that plans only on a key Ordewell lacks.
        // A provider whose API has no model list offers nothing by design: an id typed by hand is its pick.
        // So does one whose list did not load: its step says why, and keeps the saved model and a typed id.
        if (candidates.length === 0 && !(picked.kind === 'vendor' && (runnerHasNoModelList(picked.id) || catalog?.listing))) {
          vscode.window.showWarningMessage(catalog?.empty ?? uiText('No {label} models discovered yet. Run /refresh.', { label: picked.label }));
          return;
        }
        step = 'model';
        continue;
      }

      if (!backend) return;
      const isHarness = backend.kind === 'harness';

      if (step === 'model') {
        const remembered = recall?.model || candidates[0]?.id || '';
        const active = backend.id === current.provider && candidates.some((c) => c.id === current.model)
          ? current.model
          : remembered;
        const saved = backend.id === current.provider ? plannerModelRefusal(catalog?.listed ?? [], current.model, backend.runner) : undefined;
        // What was saved or remembered for this planner that its list does not hold, one typed by hand, is a row of its own again.
        const typedBefore: Candidate[] = unlistedPicks(candidates.map((c) => c.id), [backend.id === current.provider && !saved ? current.model : undefined, recall?.model])
          .map((id) => ({ id, label: plannerModelName(backend!.id, id), detail: uiText('typed by hand'), variants: [] }));
        // A saved model the planner cannot start is a row of its own to keep,
        // opened on, so Enter never writes another model over it; as in the
        // terminal UI, keeping it writes nothing.
        const kept: Item[] = saved ? [{ key: KEEP_SAVED, label: uiText('Saved: {model} cannot plan', { model: current.model }), detail: saved }] : [];
        const outcome = await ask({
          step: 2,
          totalSteps: isHarness && candidates.some((c) => c.variants.length > 0) ? 3 : 2,
          placeholder: saved ? describeRefusedPlannerModel(current.model, saved) : catalog?.listing ?? `Pick the planner model for ${backend.label}`,
          items: [...kept, ...[...candidates, ...typedBefore].map((c) => ({ key: c.id, label: c.label, description: c.id, detail: c.detail }))],
          active: modelId ?? (saved ? KEEP_SAVED : active),
          back: true,
          typed: (text) => typedPlannerModelId(backend!.id, text),
        });
        if (outcome.kind === 'cancel') return;
        if (outcome.kind === 'back') { step = 'harness'; continue; }
        if (outcome.key === KEEP_SAVED) return;
        modelId = outcome.key;
        // An id typed in the box is no row of the list: it is the pick as typed, and the provider validates last.
        const chosen = [...candidates, ...typedBefore].find((c) => c.id === modelId)
          ?? { id: modelId, label: plannerModelName(backend.id, modelId), variants: [] };
        if (isHarness && chosen && chosen.variants.length > 0) {
          step = 'effort';
          continue;
        }
        await finish(deps, backend, chosen, RUNNER_DEFAULT);
        return;
      }

      const chosen = candidates.find((c) => c.id === modelId);
      if (!chosen) return;
      const declared = (effort: string | undefined): effort is string => !!effort && chosen.variants.some((v) => v.id === effort);
      const preferred = [
        backend.id === current.provider && chosen.id === current.model ? current.effort : undefined,
        recall?.model === chosen.id ? recall.effort : undefined,
      ].find(declared) ?? RUNNER_DEFAULT;
      const outcome = await ask({
        step: 3,
        totalSteps: 3,
        placeholder: `Thinking effort for ${chosen.label}`,
        items: [
          { key: RUNNER_DEFAULT, label: uiText('Runner default'), detail: uiText('Let the agent choose') },
          ...chosen.variants.map((v) => ({ key: v.id, label: v.label })),
        ],
        active: preferred,
        back: true,
      });
      if (outcome.kind === 'cancel') return;
      if (outcome.kind === 'back') { step = 'model'; continue; }
      await finish(deps, backend, chosen, outcome.key);
      return;
    }
  } finally {
    qp.dispose();
  }
}

async function loadCatalog(
  backend: PlannerBackend,
  deps: PlannerWizardDeps,
): Promise<Catalog> {
  if (backend.kind === 'harness' && backend.runner) {
    const listed = await deps.modelsForRunner(backend.runner);
    const own = plannerCandidates(backend.id, { modelsByRunner: { [backend.id]: listed } });
    const models = own.kind === 'agent' ? own.offered : [];
    const recall = deps.recall(backend.id, listed, undefined);
    const empty = models.length === 0 ? deps.plannerError?.(backend.runner) : undefined;
    if (empty) return { candidates: [], recall, listed, empty };
    return {
      listed,
      candidates: [AGENT_DEFAULT, ...models.map((m) => ({
        id: m.modelId,
        label: m.modelLabel,
        detail: m.variants.length > 0
          ? `${m.variants.length} effort level${m.variants.length === 1 ? '' : 's'}`
          : uiText('runner default effort'),
        variants: m.variants.map((v) => ({ id: v.id, label: v.label })),
      }))],
      recall,
    };
  }
  const options = await deps.vendorModels(backend.id);
  // Read after the models, since asking for them is what finds a list that did not load.
  const failed = deps.vendorListing?.(backend.id);
  return {
    ...(failed ? { listing: uiText('{vendorListingWarning} Run /refresh to retry, or type a model id.', { vendorListingWarning: vendorListingWarning(backend.label, failed.error, failed.staleSince) }) } : {}),
    listed: [],
    candidates: options.map((o) => ({
      id: o.id,
      label: o.label,
      detail: `${o.description ?? ''}${o.pricing ? ` · $${o.pricing}/MTok` : ''}`.trim() || undefined,
      variants: [],
    })),
    recall: deps.recall(backend.id, undefined, options),
  };
}

async function finish(deps: PlannerWizardDeps, backend: PlannerBackend, model: Candidate | undefined, effort: string): Promise<void> {
  if (!model) return;
  await deps.applyChoice(backend.id, model.id, effort);
  const level = model.variants.find((v) => v.id === effort);
  const parts = [backend.label, model.label];
  if (model.variants.length > 0) parts.push(level ? `${level.label} effort` : 'default effort');
  vscode.window.showInformationMessage(`Planner: ${parts.join(' · ')}`);
}

/**
 * One picker reused for every step — VS Code's native multi-step pattern — so
 * the window doesn't flicker between steps. Hiding the picker ourselves after
 * the last step is not a cancellation: no step is pending then.
 */
function presenter(qp: vscode.QuickPick<Item>): (view: StepView) => Promise<Outcome> {
  let pending: ((outcome: Outcome) => void) | undefined;
  const settle = (outcome: Outcome) => {
    const resolve = pending;
    pending = undefined;
    resolve?.(outcome);
  };
  qp.onDidAccept(() => {
    const picked = qp.selectedItems[0];
    if (picked) settle({ kind: 'accept', key: picked.key });
  });
  qp.onDidTriggerButton((button) => {
    if (button === vscode.QuickInputButtons.Back) settle({ kind: 'back' });
  });
  qp.onDidHide(() => settle({ kind: 'cancel' }));
  // The row an id typed in the box becomes, after the rows it matches and shown whatever they say.
  let shown: StepView | undefined;
  qp.onDidChangeValue((value) => {
    const text = value.trim();
    const id = shown?.typed && text ? shown.typed(text) : undefined;
    const base = shown?.items ?? [];
    qp.items = id && !base.some((item) => item.key === id)
      ? [...base, { key: id, label: uiText('Use "{text}"', { text }), description: uiText('typed by hand'), alwaysShow: true }]
      : base;
  });

  return (view) => new Promise<Outcome>((resolve) => {
    pending = resolve;
    shown = view;
    qp.value = '';
    qp.title = 'Planner';
    qp.step = view.step;
    qp.totalSteps = view.totalSteps;
    qp.placeholder = view.placeholder;
    qp.buttons = view.back ? [vscode.QuickInputButtons.Back] : [];
    qp.items = view.items;
    const active = view.items.find((i) => i.key === view.active) ?? view.items[0];
    qp.activeItems = active ? [active] : [];
  });
}
