import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { configureModelAllowlist } from '../configureModelAllowlist';
import { RunnerRegistry, ModelResolver, SettingsService } from '@ordewell/core';
import { __quickPicks, __resetQuickPicks, window, type FakeQuickPick } from '../../test/vscode.mock';

describe('configureModelAllowlist', () => {
  let registry: RunnerRegistry;
  /** Every runner the registry holds, as installed: a test that is about which are narrows it. */
  let installation: { filterInstalled: Mock<(runners: string[]) => Promise<string[]>> };
  let modelResolver: ModelResolver;
  let settingsService: SettingsService;
  let mockWin: {
    showQuickPick: ReturnType<typeof vi.fn>;
    createQuickPick: typeof window.createQuickPick;
    withProgress: ReturnType<typeof vi.fn>;
    showWarningMessage: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    registry = new RunnerRegistry();
    installation = { filterInstalled: vi.fn(async (runners: string[]) => runners) };
    modelResolver = { modelsForRunners: vi.fn() } as unknown as ModelResolver;
    settingsService = {
      getModelAllowlist: vi.fn(),
      setModelAllowlist: vi.fn(),
      getAll: vi.fn(() => ({})),
    } as unknown as SettingsService;
    __resetQuickPicks();
    mockWin = {
      showQuickPick: vi.fn(),
      createQuickPick: window.createQuickPick,
      withProgress: vi.fn(),
      showWarningMessage: vi.fn(),
    };
  });

  // Bug: a key only the workspace env held listed the provider runner's pill, but this picker read the host's env alone and left it out.
  it('offers exactly the runners the chat\'s pills offer: what the install check lists', async () => {
    mockWin.showQuickPick.mockResolvedValue(undefined);
    installation.filterInstalled.mockResolvedValue(['codex', 'openrouter']);

    await configureModelAllowlist(registry, installation, modelResolver, settingsService, mockWin as never);

    expect(installation.filterInstalled).toHaveBeenCalledWith(registry.list().map((entry) => entry.manifest.name));
    expect(mockWin.showQuickPick).toHaveBeenCalledTimes(1);
    const [items, options] = mockWin.showQuickPick.mock.calls[0];
    expect(items).toEqual([
      { label: 'Codex', description: 'codex', runner: 'codex', displayName: 'Codex' },
      { label: 'OpenRouter', description: 'openrouter', runner: 'openrouter', displayName: 'OpenRouter' },
    ]);
    expect(options.placeHolder).toContain('runner');
  });

  it('shows progress notification while discovering models for the picked runner', async () => {
    const runnerName = registry.list()[0].manifest.name;
    const runnerDisplay = registry.list()[0].manifest.displayName;
    mockWin.showQuickPick.mockResolvedValue({ runner: runnerName, displayName: runnerDisplay });
    mockWin.withProgress.mockImplementation(async (_opts: unknown, fn: () => Promise<unknown>) => fn());
    (modelResolver.modelsForRunners as import('vitest').Mock).mockResolvedValue({});

    await configureModelAllowlist(registry, installation, modelResolver, settingsService, mockWin as never);

    expect(mockWin.withProgress).toHaveBeenCalledTimes(1);
    const [progressOpts] = mockWin.withProgress.mock.calls[0];
    expect(progressOpts.title).toContain(runnerDisplay);
    expect(modelResolver.modelsForRunners).toHaveBeenCalledWith([runnerName]);
  });

  it('when discovery returns empty list, shows warning and does not show multi-select', async () => {
    const runnerName = registry.list()[0].manifest.name;
    const runnerDisplay = registry.list()[0].manifest.displayName;
    mockWin.showQuickPick.mockResolvedValue({ runner: runnerName, displayName: runnerDisplay });
    mockWin.withProgress.mockImplementation(async (_opts: unknown, fn: () => Promise<unknown>) => fn());
    (modelResolver.modelsForRunners as import('vitest').Mock).mockResolvedValue({ [runnerName]: [] });

    await configureModelAllowlist(registry, installation, modelResolver, settingsService, mockWin as never);

    expect(mockWin.showWarningMessage).toHaveBeenCalledWith(
      `No models discovered for ${runnerDisplay}. Is it installed and configured?`,
    );
    expect(mockWin.showQuickPick).toHaveBeenCalledTimes(1);
  });

  it('says why the runner listed nothing, as core words it', async () => {
    const runnerName = registry.list()[0].manifest.name;
    const runnerDisplay = registry.list()[0].manifest.displayName;
    mockWin.showQuickPick.mockResolvedValue({ runner: runnerName, displayName: runnerDisplay });
    mockWin.withProgress.mockImplementation(async (_opts: unknown, fn: () => Promise<unknown>) => fn());
    (modelResolver.modelsForRunners as import('vitest').Mock).mockResolvedValue({ [runnerName]: [] });
    modelResolver.getRunnerDiscoveryErrors = () => ({ [runnerName]: 'It is not signed in.' });

    await configureModelAllowlist(registry, installation, modelResolver, settingsService, mockWin as never);

    expect(mockWin.showWarningMessage).toHaveBeenCalledWith(`No models discovered for ${runnerDisplay}. It is not signed in.`);
  });

  /** The runner is picked, discovery answers `models`, and the model picker is on screen: the test drives it, then ends it. */
  async function openModels(models: unknown[], runnerName = registry.list()[0].manifest.name, options: { allowlist?: string[] } = {}) {
    const runnerDisplay = registry.list().find((entry) => entry.manifest.name === runnerName)!.manifest.displayName;
    mockWin.showQuickPick.mockResolvedValueOnce({ runner: runnerName, displayName: runnerDisplay });
    mockWin.withProgress.mockImplementation(async (_opts: unknown, fn: () => Promise<unknown>) => fn());
    (modelResolver.modelsForRunners as import('vitest').Mock).mockResolvedValue({ [runnerName]: models });
    (settingsService.getModelAllowlist as import('vitest').Mock).mockReturnValue(options.allowlist);
    const changed = vi.fn();
    const done = configureModelAllowlist(registry, installation, modelResolver, settingsService, mockWin as never, changed);
    await new Promise<void>((resolve) => setImmediate(resolve));
    return { qp: __quickPicks[__quickPicks.length - 1], done, runnerName, runnerDisplay, changed };
  }
  const labelsOf = (qp: FakeQuickPick) => qp.items.map((item) => (item as { label: string }).label);

  it('groups a runner\'s own ids under the runner, reading no backend out of them', async () => {
    const { qp, done, runnerDisplay } = await openModels([
      { modelId: 'meta-llama/llama-4', modelLabel: 'Llama 4', runnerId: registry.list()[0].manifest.name, variants: [] },
      { modelId: '["openrouter","qwen/qwen3"]', modelLabel: 'Qwen3', runnerId: registry.list()[0].manifest.name, variants: [] },
    ]);
    expect(labelsOf(qp)).toEqual([runnerDisplay, 'Llama 4', 'Qwen3']);
    qp.__escape();
    await done;
  });

  it('when discovery returns models, shows multi-select with pre-checked items from current allowlist', async () => {
    const { qp, done, runnerDisplay } = await openModels([
      { modelId: 'model-a', modelLabel: 'Model A', variants: [] },
      { modelId: 'model-b', modelLabel: 'Model B', variants: [] },
    ], undefined, { allowlist: ['model-a'] });

    expect(mockWin.showQuickPick).toHaveBeenCalledTimes(1);
    expect(qp.canSelectMany).toBe(true);
    expect(qp.placeholder).toContain(runnerDisplay);
    expect(qp.items).toHaveLength(3);
    expect(qp.items[0]).toMatchObject({ kind: 1 });
    expect(qp.items[1]).toMatchObject({ label: 'Model A', description: 'model-a' });
    expect(qp.items[2]).toMatchObject({ label: 'Model B', description: 'model-b' });
    expect(qp.selectedItems.map((item) => (item as { label: string }).label)).toEqual(['Model A']);
    expect(mockWin.showWarningMessage).not.toHaveBeenCalled();
    qp.__escape();
    await done;
  });

  it('on accept, saves selected model IDs via settingsService', async () => {
    const { qp, done, runnerName } = await openModels([
      { modelId: 'model-a', modelLabel: 'Model A', variants: [] },
      { modelId: 'model-b', modelLabel: 'Model B', variants: [] },
    ]);
    qp.__acceptMany(1, 2);
    await done;

    expect(settingsService.setModelAllowlist).toHaveBeenCalledWith(runnerName, ['model-a', 'model-b']);
  });

  it('on accept, hands the saved allowlist on so the task cards flag against it', async () => {
    (settingsService as unknown as { getAll: () => unknown }).getAll = () => ({ modelAllowlist: { any: ['model-a'] } });
    const { qp, done, changed } = await openModels([{ modelId: 'model-a', modelLabel: 'Model A', variants: [] }]);
    qp.__acceptMany(1);
    await done;

    expect(changed).toHaveBeenCalledWith({ any: ['model-a'] });
  });

  it('on accept with empty selection, saves empty array', async () => {
    const { qp, done, runnerName } = await openModels([{ modelId: 'model-a', modelLabel: 'Model A', variants: [] }]);
    qp.__acceptMany();
    await done;

    expect(settingsService.setModelAllowlist).toHaveBeenCalledWith(runnerName, []);
  });

  it('when user cancels multi-select, does not change settings', async () => {
    const { qp, done } = await openModels([{ modelId: 'model-a', modelLabel: 'Model A', variants: [] }]);
    qp.__escape();
    await done;

    expect(settingsService.setModelAllowlist).not.toHaveBeenCalled();
  });

  describe('a model id typed in the search box (#483)', () => {
    it('is a row of its own after the matches, allowed beside the ticks as typed', async () => {
      const { qp, done, runnerName } = await openModels([{ modelId: 'model-a', modelLabel: 'Model A', variants: [] }], undefined, { allowlist: ['model-a'] });

      qp.__type('ep-20260101-abcde');
      expect(labelsOf(qp)).toEqual([expect.any(String), 'Model A', 'Use "ep-20260101-abcde"']);
      expect((qp.items.at(-1) as { alwaysShow?: boolean }).alwaysShow).toBe(true);
      // The tick on Model A survives the rows being redrawn.
      expect(qp.selectedItems.map((item) => (item as { label: string }).label)).toEqual(['Model A']);
      qp.__acceptMany(1, 2);
      await done;

      expect(settingsService.setModelAllowlist).toHaveBeenCalledWith(runnerName, ['model-a', 'ep-20260101-abcde']);
    });

    it('is allowed by Enter on its row, ticked or not', async () => {
      const { qp, done, runnerName } = await openModels([{ modelId: 'model-a', modelLabel: 'Model A', variants: [] }]);
      qp.__type('ep-1');
      qp.__accept(2);
      await done;

      expect(settingsService.setModelAllowlist).toHaveBeenCalledWith(runnerName, ['ep-1']);
    });

    it('is offered for a runner whose provider has no model list, which says so rather than ending in a warning, and is saved under the runner prefix it starts with', async () => {
      const { qp, done, runnerDisplay } = await openModels([], 'hunyuan');
      expect(mockWin.showWarningMessage).not.toHaveBeenCalled();
      expect(qp.placeholder).toContain(`${runnerDisplay} has no model list: type a model id to use one.`);
      expect(labelsOf(qp)).toEqual([]);
      qp.__type('hunyuan-turbos-latest');
      qp.__accept(0);
      await done;

      expect(settingsService.setModelAllowlist).toHaveBeenCalledWith('hunyuan', ['hunyuan:hunyuan-turbos-latest']);
    });

    it('is offered again, ticked, once allowed, where the runner does not list it', async () => {
      const { qp, done } = await openModels([{ modelId: 'model-a', modelLabel: 'Model A', variants: [] }], undefined, { allowlist: ['ep-1'] });

      expect(labelsOf(qp)).toEqual([expect.any(String), 'Model A', 'ep-1']);
      expect(qp.selectedItems.map((item) => (item as { label: string }).label)).toEqual(['ep-1']);
      qp.__escape();
      await done;
    });
  });
});
