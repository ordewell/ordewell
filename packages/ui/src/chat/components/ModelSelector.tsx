import { uiText } from '@ordewell/core/plan-utils';
import React, { useState, useMemo, useEffect, useRef, useContext, useId } from 'react';
import type { DiscoveredModel, TaskModelAssignment } from '@ordewell/core';
import { clampThinkingEffort, typedRunnerModelId } from '@ordewell/core/plan-utils';
import { ModelDiscoveryContext, RunnerModelNotesContext } from '../modelLoading';
import { LoadingState } from '../../design/LoadingState';

type ApiProvider = 'openrouter' | 'google' | 'openai_compatible' | 'openai' | 'xai' | 'groq' | 'deepseek' | 'together' | 'mistral' | 'anthropic' | 'fireworks' | 'perplexity' | 'zhipu' | 'kimi' | 'cerebras' | 'deepinfra' | 'doubao' | 'qwen' | 'hunyuan' | 'baichuan' | 'minimax' | 'yi' | 'stepfun' | 'siliconflow' | 'cohere' | 'novita';

interface ModelSelectorProps {
  models: DiscoveredModel[];
  currentModel: TaskModelAssignment | undefined;
  onChange: (assignment: TaskModelAssignment) => void;
  configuredProviders?: ApiProvider[];
  modelApiMapping?: Record<string, ApiProvider[]>;
  label?: string;
  /** Called when the dropdown opens, so a stale/degraded catalog can self-heal
   *  the way the TUI's model picker already does (it re-fetches on every open). */
  onOpen?: () => void;
  /**
   * The runner these are for: an empty list says why that runner has none,
   * and a model id the user types is offered as that runner's (ADR-0043).
   */
  runner?: string;
  /**
   * A picker with no runner (the planner's) takes a typed id too: what is typed
   * becomes the id saved, so a vendor's own prefix can be joined to it.
   */
  typedModelId?: (typed: string) => string;
  /**
   * Why no model can be picked right now, shown in place of one: the models
   * and assignment on hand belong to something being replaced, so neither the
   * list nor the effort is offered until this is cleared.
   */
  unavailable?: string;
  /**
   * What the trigger reads while nothing is assigned. A coding-agent planner
   * with no model picked plans with its own default, so it says that rather
   * than asking for a model as though one were missing.
   */
  unassigned?: string;
  /**
   * Ids among `models` that are rows only because the assignment saved them,
   * not because discovery listed them: they do not count as an answer, so a
   * catalog still pending reads as loading beside them.
   */
  savedOnlyIds?: readonly string[];
}

export const API_PROVIDER_LABELS: Record<ApiProvider, string> = {
  openrouter: 'OpenRouter',
  google: 'Gemini',
  openai_compatible: 'Custom',
  openai: 'OpenAI',
  xai: 'xAI',
  groq: 'Groq',
  deepseek: 'DeepSeek',
  together: 'Together',
  mistral: 'Mistral',
  anthropic: 'Anthropic',
  fireworks: 'Fireworks',
  perplexity: 'Perplexity',
  zhipu: 'Zhipu',
  kimi: 'Kimi',
  cerebras: 'Cerebras',
  deepinfra: 'DeepInfra',
  doubao: 'Doubao',
  qwen: 'Qwen',
  hunyuan: 'Hunyuan',
  baichuan: 'Baichuan',
  minimax: 'MiniMax',
  yi: 'Yi',
  stepfun: 'StepFun',
  siliconflow: 'SiliconFlow',
  cohere: 'Cohere',
  novita: 'Novita',
};

/** Whether an id is a runner's own encoding rather than a name to cut at its slashes. */
const isEncodedId = (modelId: string): boolean => modelId.startsWith('[') || modelId.startsWith('{');

/**
 * The backend a model is served by, as its source reported it, else the
 * `provider/model` prefix of its id. A runner's own ids are read for none:
 * they may hold a `/` of their own, or be a JSON pair.
 */
function backendOf(m: DiscoveredModel): string | undefined {
  if (m.runnerProvider) return m.runnerProvider;
  if (m.runnerId || isEncodedId(m.modelId)) return undefined;
  return m.modelId.includes('/') ? m.modelId.split('/')[0] : undefined;
}

/**
 * Header for one group: the runner that would actually be spawned, then the
 * backend serving the model — "OpenCode · openrouter". A runner's catalog names
 * its backends, not itself (OpenCode reports 339 of its 414 models as
 * `openrouter`), so the backend alone never told the user which agent runs it.
 * A runner that names no backend heads its models alone, and a vendor-catalog
 * model, which has no runner, keeps the plain provider label.
 */
export function groupHeader(m: DiscoveredModel): string {
  const key = backendOf(m);
  if (key === undefined) return m.runnerLabel ?? 'Other';
  const backend = providerLabel(key, m.runnerProviderLabel);
  return m.runnerLabel ? `${m.runnerLabel} · ${backend}` : backend;
}

export interface ModelGroup {
  header: string;
  models: DiscoveredModel[];
  /** No model here mapped to a configured API provider — kept visible through pill filtering. */
  allUnknown: boolean;
}

/**
 * One group per (runner, backend) pair, in first-seen order. Known and unknown
 * models share a group: keying them into two maps rendered the same header
 * twice whenever a provider had some of each.
 */
function groupModels(models: DiscoveredModel[], isUnknown: (m: DiscoveredModel) => boolean): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  for (const m of models) {
    const header = groupHeader(m);
    let group = groups.get(header);
    if (!group) {
      group = { header, models: [], allUnknown: true };
      groups.set(header, group);
    }
    group.models.push(m);
    if (!isUnknown(m)) group.allUnknown = false;
  }
  return [...groups.values()];
}

/**
 * Display name for a runner provider: the label the source reported
 * (`runnerProviderLabel`), else the key exactly as a runner CLI lists it
 * (`opencode`, `opencode-go`) — no renaming, no title-casing. The planner
 * dropdown supplies its own reported label (the API-provider name) via
 * `runnerProviderLabel`, so it never falls through to the raw key here.
 */
export function providerLabel(key: string, reported?: string): string {
  return reported || key;
}

export default function ModelSelector({
  models,
  currentModel: assignedModel,
  onChange,
  configuredProviders = [],
  modelApiMapping = {},
  label = 'Model',
  onOpen,
  runner,
  typedModelId,
  unavailable: unavailableReason,
  unassigned,
  savedOnlyIds,
}: ModelSelectorProps) {
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  // Snapshot of the model set taken when the dropdown opens, for the runner it was opened on.
  const [frozen, setFrozen] = useState<{
    runner: string | undefined;
    models: DiscoveredModel[];
    mapping: Record<string, ApiProvider[]>;
  } | null>(null);

  // A runner change starts the picker over: the list opened on the old runner
  // is dropped, and the assignment it carried is not this runner's selection
  // until the host settles one — a new assignment, or one this runner lists.
  // What it carried is the assignment shown before the runner changed: one
  // that lands with the new runner in the same update is the host's own.
  const [shown, setShown] = useState({ runner, assignedModel });
  const [carried, setCarried] = useState<TaskModelAssignment | undefined>(undefined);
  if (runner !== shown.runner || assignedModel !== shown.assignedModel) {
    setShown({ runner, assignedModel });
    if (runner !== shown.runner) {
      setCarried(shown.assignedModel);
      setOpen(false);
      setFrozen(null);
      setSearch('');
    }
  }
  const currentModel = assignedModel !== undefined && assignedModel === carried && !models.some((m) => m.modelId === assignedModel.modelId)
    ? undefined
    : assignedModel;

  const discovery = useContext(ModelDiscoveryContext);
  const loading = discovery?.state === 'loading' && models.length === 0 && unavailableReason === undefined;
  const failed = discovery?.state === 'failed' && models.length === 0 && unavailableReason === undefined;
  const unavailable = unavailableReason ?? (loading ? uiText("Loading models…") : failed ? uiText("Models unavailable") : undefined);
  const notes = useContext(RunnerModelNotesContext);
  const emptyNote = models.length === 0 && unavailable === undefined && runner
    ? notes[runner] ?? uiText('No models listed for this agent.')
    : undefined;
  const [selectedProvider, setSelectedProvider] = useState<ApiProvider | null>(
    configuredProviders[0] ?? null,
  );
  const [dropdownPos, setDropdownPos] = useState({ top: 0, left: 0, width: 0 });

  const snapshot = frozen !== null && frozen.runner === runner ? frozen : null;
  const viewModels = snapshot?.models ?? models;
  const viewMapping = snapshot?.mapping ?? modelApiMapping;

  const pickerId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open && searchInputRef.current) {
      searchInputRef.current.focus({ preventScroll: true });
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handle = (e: MouseEvent) => {
      if (
        dropdownRef.current?.contains(e.target as Node) ||
        triggerRef.current?.contains(e.target as Node)
      ) return;
      setOpen(false);
      setFrozen(null);
    };
    document.addEventListener('mousedown', handle);
    return () => document.removeEventListener('mousedown', handle);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const reposition = () => {
      if (!triggerRef.current) return;
      const rect = triggerRef.current.getBoundingClientRect();
      setDropdownPos({ top: rect.bottom + 2, left: rect.left, width: rect.width });
    };
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
    };
  }, [open]);

  // A list opened before the models went stale must not stay pickable.
  useEffect(() => {
    if (unavailable === undefined || !open) return;
    setOpen(false);
    setFrozen(null);
    // Focus inside the list went to the page with it; anywhere else is the user's.
    if (document.activeElement === document.body) triggerRef.current?.focus({ preventScroll: true });
  }, [unavailable, open]);

  const closeDropdown = () => {
    setOpen(false);
    setFrozen(null);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const handleToggle = () => {
    if (unavailable !== undefined) return;
    if (open) {
      closeDropdown();
      return;
    }
    if (triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      setDropdownPos({ top: rect.bottom + 2, left: rect.left, width: rect.width });
    }
    // An empty list is not worth freezing: what the open fetches should show.
    setFrozen(models.length > 0 ? { runner, models, mapping: modelApiMapping } : null);
    onOpen?.();
    setOpen(true);
  };

  const showPillBar = configuredProviders.length >= 2;
  const activeProvider = showPillBar ? selectedProvider : null;

  const isUnknown = (modelId: string): boolean => {
    const m = viewMapping[modelId];
    return !m || m.length === 0;
  };

  const groups = useMemo(() => {
    const matchesSearch = (m: DiscoveredModel) =>
      !search ||
      m.modelLabel.toLowerCase().includes(search.toLowerCase()) ||
      m.modelId.toLowerCase().includes(search.toLowerCase());

    // An unmapped model is shown whatever the pill selection: the mapping only
    // covers the vendor catalog, so a runner's own models are all "unknown" and
    // filtering them out would empty the picker.
    const visible = viewModels.filter((m) =>
      matchesSearch(m) &&
      (isUnknown(m.modelId) || activeProvider === null || viewMapping[m.modelId].includes(activeProvider)),
    );
    return groupModels(visible, (m) => isUnknown(m.modelId));
  }, [viewModels, search, activeProvider, viewMapping]);

  const selectedModel = unavailable === undefined ? models.find((m) => m.modelId === currentModel?.modelId) : undefined;
  // An assignment whose model isn't in the discovered list (degraded/partial
  // discovery) is still real — the spawn will pass it. Show it rather than
  // pretending nothing is assigned.
  // A plan saved without a label still names its model: by the id's last segment, never a bare provider.
  const assignedLabel = currentModel ? currentModel.modelLabel || (isEncodedId(currentModel.modelId) ? '' : currentModel.modelId.split('/').at(-1)) || currentModel.modelId : '';
  const withBackend = (label: string, key: string | undefined, reported?: string) => (key ? `${label} · ${providerLabel(key, reported)}` : label);
  const triggerText = unavailable !== undefined
    ? unavailable
    : selectedModel
    ? withBackend(selectedModel.modelLabel || assignedLabel, backendOf(selectedModel), selectedModel.runnerProviderLabel)
    : currentModel
      ? withBackend(assignedLabel, backendOf({ modelId: currentModel.modelId, modelLabel: assignedLabel, variants: [] }))
      : unassigned ?? uiText('Select model...');

  const handleSelect = (model: DiscoveredModel) => {
    // Core's one rule for an effort through a model change: its nearest level
    // on the new model, none where it has none, so the badge never claims a
    // variant the session won't use.
    onChange({
      modelId: model.modelId,
      modelLabel: model.modelLabel,
      thinkingEffort: clampThinkingEffort(currentModel?.thinkingEffort, model.variants),
      availableVariants: model.variants.map((v) => v.id),
    });
    setSearch('');
    closeDropdown();
  };

  // An id the user types is offered as this runner's model, listed or not: the
  // user's own pick is never refused, and the runner validates last (ADR-0043).
  const typedId = search.trim();
  // A provider runner starts only <provider>:<model>, so a bare id is joined to the runner's own.
  const typedSaved = typedModelId ? typedModelId(typedId) : runner !== undefined ? typedRunnerModelId(runner, typedId) : typedId;
  const offerTyped = (runner !== undefined || typedModelId !== undefined) && typedId !== '' && !viewModels.some((m) => m.modelId === typedSaved);
  const handleTyped = () => {
    onChange({ modelId: typedSaved, modelLabel: typedId });
    setSearch('');
    closeDropdown();
  };

  const renderModelItem = (m: DiscoveredModel) => {
    const key = backendOf(m);
    return (
      <button
        type="button"
        key={m.modelId}
        className={`model-picker-item ${m.modelId === currentModel?.modelId ? 'selected' : ''}`}
        onClick={() => handleSelect(m)}
        title={`${m.modelLabel}\n${m.modelId}`}
      >
        <span className="model-picker-item-label">{m.modelLabel}</span>
        {key && <span className="model-picker-item-id">{providerLabel(key, m.runnerProviderLabel)}</span>}
      </button>
    );
  };

  return (
    <div className="model-selector">
      <label id={`${pickerId}-label`}>{label}</label>
      <div className="model-selector-row">
        <div
          className="model-picker"
          onKeyDown={(e) => {
            if (!open || e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            setSearch('');
            closeDropdown();
          }}
          onBlur={(e) => {
            // Tabbing away closes the list. A click on its unfocusable parts
            // moves focus to nothing, or to a focusable ancestor of the picker.
            const next = e.relatedTarget as Node | null;
            if (!open || !next || e.currentTarget.contains(next) || next.contains(e.currentTarget)) return;
            setOpen(false);
            setFrozen(null);
          }}
        >
          <button
            type="button"
            ref={triggerRef}
            className={`model-picker-trigger${unavailable !== undefined ? ' unavailable' : ''}`}
            onClick={handleToggle}
            // Not `disabled`: the trigger keeps focus when the picker becomes unavailable.
            {...(unavailable !== undefined ? { 'aria-disabled': true } : {})}
            aria-labelledby={label ? `${pickerId}-label ${pickerId}-value` : `${pickerId}-value`}
            aria-haspopup="dialog"
            aria-expanded={open && unavailable === undefined}
            aria-controls={open && unavailable === undefined ? `${pickerId}-popup` : undefined}
          >
            <span id={`${pickerId}-value`} className="model-picker-label" title={failed ? discovery?.error : triggerText} {...(unavailable !== undefined && !loading ? { role: 'status' } : {})}>
              {loading ? <LoadingState inline label={triggerText} /> : triggerText}
            </span>
            <span className={`model-picker-arrow ${open ? 'open' : ''}`} aria-hidden="true">&#9660;</span>
          </button>
          {open && unavailable === undefined && (
            <div
              ref={dropdownRef}
              id={`${pickerId}-popup`}
              role="dialog"
              aria-label={label ? `Choose ${label.toLowerCase()}` : uiText("Choose a model")}
              className="model-picker-dropdown"
              style={{
                position: 'fixed',
                top: dropdownPos.top,
                left: dropdownPos.left,
                width: dropdownPos.width,
              }}
            >
              {showPillBar && (
                <div className="model-picker-pills" data-testid="provider-pill-bar">
                  {configuredProviders.map((p) => (
                    <button
                      key={p}
                      type="button"
                      className={`provider-pill ${selectedProvider === p ? 'active' : ''}`}
                      onClick={() =>
                        setSelectedProvider((prev) => (prev === p ? null : p))
                      }
                    >
                      {API_PROVIDER_LABELS[p]}
                    </button>
                  ))}
                </div>
              )}
              <div className="model-picker-search">
                <input
                  ref={searchInputRef}
                  type="text"
                  placeholder={uiText("Search models...")}
                  aria-label={uiText("Search models")}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && offerTyped) {
                      e.preventDefault();
                      handleTyped();
                    }
                  }}
                />
              </div>
              <div className="model-picker-list">
                {offerTyped && (
                  <button type="button" className="model-picker-item" onClick={handleTyped}
                    aria-label={uiText('Use model "{typedId}"', { typedId })} title={uiText('Run this task on "{typedId}": the runner checks it when the task starts', { typedId })}>
                    <span className="model-picker-item-label">{uiText("Use “")}{typedId}”</span>
                  </button>
                )}
                {groups.map((group) => (
                  <div
                    key={group.header}
                    className="model-picker-group"
                    {...(group.allUnknown ? { 'data-testid': 'unknown-provider-group' } : {})}
                  >
                    <div className="model-picker-group-header">{group.header}</div>
                    {group.models.map(renderModelItem)}
                  </div>
                ))}
                {groups.length === 0 && !offerTyped && (
                  <div className="model-picker-empty">{emptyNote === undefined ? uiText("No models found") : uiText("No models to pick")}</div>
                )}
              </div>
            </div>
          )}
        </div>

        {selectedModel && selectedModel.variants.length > 0 && (
          <select
            className="ow-select variant-select"
            // The value must reflect what the runner will actually receive:
            // unset (or invalid for this model) renders as "Default" instead
            // of silently displaying a variant that was never assigned.
            value={
              currentModel?.thinkingEffort && selectedModel.variants.some((v) => v.id === currentModel.thinkingEffort)
                ? currentModel.thinkingEffort
                : ''
            }
            onChange={(e) => {
              if (currentModel) {
                onChange({
                  ...currentModel,
                  thinkingEffort: (e.target.value || undefined) as TaskModelAssignment['thinkingEffort'],
                  availableVariants: selectedModel.variants.map((v) => v.id),
                });
              }
            }}
          >
            <option value="">{uiText("Default")}</option>
            {selectedModel.variants.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </select>
        )}
      </div>
      {emptyNote !== undefined && <p className="model-picker-note">{emptyNote}</p>}
      {discovery?.state === 'loading' && models.length > 0 && unavailableReason === undefined && (
        <LoadingState inline label={models.every((m) => savedOnlyIds?.includes(m.modelId)) ? uiText("Loading models…") : uiText("Refreshing models…")} />
      )}
      {failed && onOpen && <button type="button" className="btn-secondary" onClick={onOpen}>{uiText("Retry models")}</button>}
    </div>
  );
}
