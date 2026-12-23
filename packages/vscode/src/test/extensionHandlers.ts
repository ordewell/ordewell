import { vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import type { RunBlock } from '@ordewell/ui/host';
import type { ExtensionHandlers } from '../plan/webviewRouter';

const BLOCK: RunBlock = { autonomous: true, run: { ...RUN_SETTINGS_DEFAULTS }, maxParallel: 3, delegationOffered: false };

/** The extension's own answers, each recorded and none of them doing anything. */
export function fakeExtensionHandlers() {
  return {
    ready: vi.fn(), refreshModels: vi.fn(), slashCommand: vi.fn(async () => {}), loginPlanner: vi.fn(async () => {}),
    setPlanner: vi.fn(async () => {}), setPlannerModel: vi.fn(async () => {}),
    setRunnerEnabled: vi.fn(async (_runnerId: string, enabled: boolean) => enabled), runnerOn: vi.fn(() => false), runnersSettled: vi.fn(),
    runBlock: vi.fn(async () => BLOCK), saveRunBlock: vi.fn(async () => BLOCK), showRunBlock: vi.fn(),
    openTaskLog: vi.fn(), openFile: vi.fn(), openLink: vi.fn(), setPlanDockHeight: vi.fn(),
    refreshChildren: vi.fn(async () => {}), openChild: vi.fn(async () => {}), closeChild: vi.fn(), messageChild: vi.fn(async () => {}), answerChildCheckpoint: vi.fn(async () => {}), openChildTaskLog: vi.fn(async () => {}),
  } satisfies ExtensionHandlers;
}
