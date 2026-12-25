/* One script asked for by a child plan (ADR-0056 M9), at a level of autonomy and a depth, on real git: shared by a test file for each depth. */

import { readFileSync } from 'fs';
import { expect, vi } from 'vitest';
import type { Task } from '../../models/Task';
import type { TreeEvent } from '../../models/TreeEvent';
import { fakeConfig } from '../../testing';
import { treeEventLogFile } from '../../utils/treeEventLog';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { CALL, SCRIPT, SUBMIT, check, childTask, delegated, scriptSpy, tree } from './delegationTestKit';

const LEVELS = {
  Guarded: { autonomousMode: false, autorun: false },
  'Guarded with autorun': { autonomousMode: false, autorun: true },
  Full: { autonomousMode: true, autorun: false },
  'Full with autorun': { autonomousMode: true, autorun: true },
} as const;

export const PUSH = [['git', 'push', 'origin', 'HEAD:refs/heads/from-child']];
const GATE = { id: 'gate', order: 2, title: 'Read the deeper plan', description: 'c', type: 'ai', prompt: 'read it', taskMode: 'plan', readOnly: true, sliceType: 'AFK', autonomy: 'AFK', dependencies: ['e'] };
const STOP = CALL({ status: 'blocked', summary: 'Seen enough.' });

export interface Asked {
  level: keyof typeof LEVELS;
  depth?: 1 | 2;
  task?: Partial<Task>;
  allow?: string[];
}

/** One push asked for by a child at `depth`: whether it was started sealed, what the user was asked, and what the tree's log kept of it. */
export async function childPush({ level, depth = 1, task = {}, allow = [] }: Asked): Promise<{ sealed: boolean[]; cards: unknown[]; effects: TreeEvent[] }> {
  const { autonomousMode, autorun } = LEVELS[level];
  const scripts = scriptSpy();
  const replies: { text: string; isError?: boolean }[] = [];
  const asks = [SUBMIT([childTask('a', 1)]), SCRIPT({ commands: PUSH }, replies), STOP];
  const nested = [SUBMIT([{ id: 'e', order: 1, title: 'Deeper', description: 'deeper', type: 'delegated', goal: 'Push it', budget: { tokens: 3_000_000 }, protectedPaths: ['tests/'], dependencies: [], sliceType: 'AFK', autonomy: 'AFK' }, GATE]), STOP];
  const cards: unknown[] = [];
  const { parent, root } = tree(depth === 1 ? asks : nested, {
    broadcast: (message) => { if (message.type === 'approval_request') cards.push(message); },
    config: fakeConfig({ autonomousMode, approvalPreApproved: allow }),
    settings: { run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', autorun, delegationTokens: 20_000_000 } },
    scriptRunner: scripts.runner, seals: true,
    tasks: [delegated({ budget: { tokens: 12_000_000 }, ...task }), check({ taskMode: 'plan', readOnly: true })],
    below: { e: asks },
  });
  await parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(replies).toHaveLength(1), { timeout: 25_000 });
  parent.destroy();
  await parent.gone;
  const effects = readFileSync(treeEventLogFile('session-root', root), 'utf8').trim().split('\n')
    .flatMap((line) => JSON.parse(line) as TreeEvent | TreeEvent[]).filter((event) => event.kind === 'effect_started');
  return { sealed: scripts.spawned.map((opts) => opts.sealed !== undefined), cards, effects };
}
