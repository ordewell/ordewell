import { uiText } from '@ordewell/core/plan-utils';
import * as vscode from 'vscode';
import { noModelListMessage, runnerHasNoModelList, typedRunnerModelId, type RunnerRegistry, type RunnerInstallation, type ModelResolver, type SettingsService, type DiscoveredModel } from '@ordewell/core';

// Show the provider exactly as the runner CLI lists it (the prefix before
// the first `/`) — no renaming, no title-casing.
function providerLabel(key: string | undefined, reported?: string): string {
  return reported || key || 'Unknown';
}

// A runner's own ids are read for no backend: they may hold a `/` of their own,
// or be a JSON pair. One it names none for is listed under the runner.
function groupModels(models: DiscoveredModel[], runnerDisplay: string): Map<string, DiscoveredModel[]> {
  const grouped = new Map<string, DiscoveredModel[]>();
  for (const m of models) {
    const provider = m.runnerProvider || (m.runnerId ? runnerDisplay : m.modelId.includes('/') ? m.modelId.split('/')[0] : uiText('Other'));
    if (!grouped.has(provider)) grouped.set(provider, []);
    grouped.get(provider)!.push(m);
  }
  return grouped;
}

export async function configureModelAllowlist(
  runnerRegistry: RunnerRegistry,
  runnerInstallation: Pick<RunnerInstallation, 'filterInstalled'>,
  modelResolver: ModelResolver,
  settingsService: SettingsService,
  win: Pick<typeof vscode.window, 'showQuickPick' | 'createQuickPick' | 'withProgress' | 'showWarningMessage'> = vscode.window,
  changed?: (allowlist: Record<string, string[]>) => void,
): Promise<void> {
  // The runners the chat's pills offer, by the same check: a coding agent this
  // host has, and a provider runner whose provider is configured, the
  // workspace's own env included (ADR-0070). One it lacks has no models to limit.
  const installed = new Set(await runnerInstallation.filterInstalled(runnerRegistry.list().map(({ manifest }) => manifest.name)));
  const runners = runnerRegistry.list().filter(({ manifest }) => installed.has(manifest.name));
  const runnerItems = runners.map((r) => ({
    label: r.manifest.displayName,
    description: r.manifest.name,
    runner: r.manifest.name,
    displayName: r.manifest.displayName,
  }));
  const picked = await win.showQuickPick(runnerItems, { placeHolder: uiText('Select a runner to configure model allowlist') });
  if (!picked) return;

  const runnerDisplay = picked.displayName;
  const runnerName = picked.runner;
  const byRunner = await win.withProgress(
    { location: vscode.ProgressLocation.Notification, title: uiText('Discovering models for {runnerDisplay}…', { runnerDisplay }) },
    () => {
      // Always re-discover when the picker opens: a cached list from a cold
      // activation-time discovery may be degraded (runner CLI not warm yet),
      // and this is exactly the moment the user needs the real list.
      modelResolver.refreshRunnerModels?.();
      return modelResolver.modelsForRunners([runnerName]);
    },
  );
  const discovered = byRunner?.[runnerName] || [];

  // A provider whose API has no model list offers nothing to tick: an id typed by hand is how a model is allowed (#483).
  const noList = discovered.length === 0 && runnerHasNoModelList(runnerName);
  if (discovered.length === 0 && !noList) {
    const reason = modelResolver.getRunnerDiscoveryErrors?.()[runnerName];
    await win.showWarningMessage(
      `No models discovered for ${runnerDisplay}. ${reason ?? 'Is it installed and configured?'}`,
    );
    return;
  }

  const currentAllowlist = settingsService.getModelAllowlist(runnerName) || [];
  const grouped = groupModels(discovered, runnerDisplay);

  type Row = vscode.QuickPickItem & { modelId?: string };
  const listed = new Set(discovered.map((m) => m.modelId));
  const base: Row[] = [];
  for (const [provider, providerModels] of grouped) {
    const first = providerModels[0];
    const header = providerLabel(provider, first?.runnerProviderLabel);
    base.push({
      label: header,
      kind: vscode.QuickPickItemKind.Separator,
    });
    for (const m of providerModels) {
      base.push({
        label: m.modelLabel,
        description: m.modelId,
        detail: header,
        picked: currentAllowlist.includes(m.modelId),
        modelId: m.modelId,
      });
    }
  }
  // An id allowed by hand is the user's own, listed or not: a row of its own, ticked (#483).
  for (const id of currentAllowlist) if (!listed.has(id)) base.push({ label: id, description: uiText('typed by hand'), picked: true, modelId: id });

  const chosen = await pickModels(win, runnerName, base, noList ? uiText('{noModelListMessage} Select models to allow for {runnerDisplay}.', { noModelListMessage: noModelListMessage(runnerDisplay), runnerDisplay }) : `Select models to allow for ${runnerDisplay}`);
  if (!chosen) return;

  settingsService.setModelAllowlist(runnerName, chosen);
  changed?.(settingsService.getAll().modelAllowlist ?? {});
}

/**
 * The many-select of models, with what is typed in its search box offered as a
 * row of its own after the ones it matches: 'Use "<id>"' allows it as typed, the
 * runner checking it when a task starts. Resolves to the ids allowed, undefined
 * when the user left it.
 */
function pickModels(
  win: Pick<typeof vscode.window, 'createQuickPick'>,
  runner: string,
  base: (vscode.QuickPickItem & { modelId?: string })[],
  placeholder: string,
): Promise<string[] | undefined> {
  type Row = vscode.QuickPickItem & { modelId?: string; typed?: true };
  const qp = win.createQuickPick<Row>();
  qp.canSelectMany = true;
  qp.ignoreFocusOut = true;
  qp.placeholder = placeholder;
  let rows: Row[] = base;
  const ticked = new Set(base.filter((row) => row.picked && row.modelId).map((row) => row.modelId!));
  const show = (items: Row[]): void => {
    qp.items = items;
    qp.selectedItems = items.filter((row) => row.modelId !== undefined && ticked.has(row.modelId));
  };
  const remember = (): void => {
    ticked.clear();
    for (const row of qp.selectedItems) if (row.modelId) ticked.add(row.modelId);
  };
  show(rows);
  return new Promise<string[] | undefined>((resolve) => {
    let settled = false;
    const finish = (ids: string[] | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(ids);
      qp.dispose();
    };
    qp.onDidChangeValue((value) => {
      remember();
      // A typed row that was ticked becomes a row of its own, so it stays once the box is cleared.
      rows = [...rows, ...qp.items.filter((row) => row.typed && row.modelId && ticked.has(row.modelId) && !rows.some((r) => r.modelId === row.modelId)).map((row) => ({ label: row.modelId!, description: uiText('typed by hand'), picked: true, modelId: row.modelId }))];
      // A provider runner starts only <provider>:<model>, so a bare id is joined to the runner's own.
      const id = typedRunnerModelId(runner, value);
      show(id && !rows.some((row) => row.modelId === id)
        ? [...rows, { label: uiText('Use "{id}"', { id }), description: uiText('typed by hand'), alwaysShow: true, modelId: id, typed: true }]
        : rows);
    });
    qp.onDidAccept(() => {
      remember();
      // Enter on the typed row allows it, ticked or not.
      const on = qp.activeItems[0];
      if (on?.typed && on.modelId) ticked.add(on.modelId);
      const order = [...qp.items, ...rows].map((row) => row.modelId).filter((id): id is string => id !== undefined);
      finish([...new Set(order)].filter((id) => ticked.has(id)));
    });
    qp.onDidHide(() => finish(undefined));
    qp.show();
  });
}
