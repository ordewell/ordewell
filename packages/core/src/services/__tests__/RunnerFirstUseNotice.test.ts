import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { createTask } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import type { INotification } from '../../interfaces/INotification';
import { fakeConfig, fakeFileSystem, FakeWorktreeIsolation, flushMicrotasks, homeEnv, setEnv } from '../../testing';
import { CliAgentAiService } from '../harness/CliAgentAiService';
import { OrdewellMcpServer } from '../mcp';
import { fakeNotification } from './sessionTestKit';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { ANTIGRAVITY_FIRST_USE_NOTICE } from '../../plugins/builtin/antigravity-cli.manifest';

/**
 * A runner's first-use notice (its manifest's `firstUseNotice`): said once per
 * machine, as the first task that runs on that runner starts, by whichever
 * session starts it.
 */

let home: string;
let restore: () => void;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ordewell-first-use-'));
  restore = setEnv(homeEnv(home));
});
afterEach(() => {
  restore();
  chmodSync(home, 0o700);
  rmSync(home, { recursive: true, force: true });
});

function session(notifications: INotification = fakeNotification()) {
  // The notice is said as the start is claimed, before any spawn: this runner starts nothing.
  const runner: IRunner = { spawn: vi.fn(async () => { throw new Error('nothing starts here'); }), stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 };
  const orchestrator = TaskOrchestrator.compose({ config: fakeConfig(), notifications, runner, output: new BufferedTaskOutputSource(), isolation: new FakeWorktreeIsolation(), workspaceRoot: () => '/repo' });
  return { orchestrator, notifications };
}

async function start(orchestrator: TaskOrchestrator, ...runners: string[]): Promise<void> {
  orchestrator.loadPlan(runners.map((assignedRunner, i) => createTask({ id: `t${i + 1}`, order: i + 1, title: `T${i + 1}`, prompt: 'do', assignedRunner })), [...new Set(runners)]);
  for (const [i] of runners.entries()) await orchestrator.forceStartTask(`t${i + 1}`).catch((): undefined => undefined);
  await flushMicrotasks(20);
}

const said = (notifications: INotification) => vi.mocked(notifications.info).mock.calls.map(([message]) => message).filter((m) => m === ANTIGRAVITY_FIRST_USE_NOTICE);

/** A planner conversation on `runner` that gets as far as its spawn, which fails: the notice comes before it. */
async function plan(runner: 'antigravity-cli' | 'goose', notice: (level: 'info' | 'warn' | 'error', message: string) => void): Promise<void> {
  const mcpServer = new OrdewellMcpServer();
  const ai = new CliAgentAiService(fakeConfig({ aiProvider: runner }), {
    spawn: () => { throw new Error('nothing starts here'); },
    resolvePath: async () => '/usr/bin',
    workspaceRoot: () => '/repo',
    isDirectory: () => true,
    exists: () => true,
    mcpServer,
  });
  try {
    await ai.startConversation({
      goal: 'Plan something', runners: [runner], modelsByRunner: { [runner]: [] }, fs: fakeFileSystem(),
      onProgress: () => undefined, plannerTools: { sessionId: 's1', handler: {} }, notice,
    }).catch((): undefined => undefined);
  } finally {
    ai.reset();
    await mcpServer.dispose();
  }
}

describe('a runner\'s first-use notice', () => {
  it('is said as the first Antigravity CLI planner starts, and then not for its first task', async () => {
    const notice = vi.fn();
    await plan('antigravity-cli', notice);
    const { orchestrator, notifications } = session();
    await start(orchestrator, 'antigravity-cli');

    expect(notice.mock.calls).toEqual([['info', ANTIGRAVITY_FIRST_USE_NOTICE]]);
    expect(said(notifications)).toEqual([]);
  });

  it('is not said by a planner on a runner without one', async () => {
    const notice = vi.fn();
    await plan('goose', notice);

    expect(notice.mock.calls.some(([, message]) => message === ANTIGRAVITY_FIRST_USE_NOTICE)).toBe(false);
  });

  it('is said once, as the first Antigravity CLI task starts, and not for another runner\'s task', async () => {
    const { orchestrator, notifications } = session();
    await start(orchestrator, 'claude-code', 'antigravity-cli', 'antigravity-cli');

    expect(said(notifications)).toEqual([ANTIGRAVITY_FIRST_USE_NOTICE]);
  });

  it('is not said again by a later session on the same machine', async () => {
    const first = session();
    await start(first.orchestrator, 'antigravity-cli');
    const second = session();
    await start(second.orchestrator, 'antigravity-cli');

    expect(said(first.notifications)).toHaveLength(1);
    expect(said(second.notifications)).toEqual([]);
  });

  it('is not said for a runner without one', async () => {
    const { orchestrator, notifications } = session();
    await start(orchestrator, 'claude-code', 'codex');

    expect(vi.mocked(notifications.info).mock.calls.flat().some((m) => typeof m === 'string' && /terms/.test(m))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('is said each time where the machine cannot keep the record of it, rather than never', async () => {
    mkdirSync(join(home, '.ordewell'), { mode: 0o500 });
    const first = session();
    await start(first.orchestrator, 'antigravity-cli');
    const second = session();
    await start(second.orchestrator, 'antigravity-cli');

    expect(said(first.notifications)).toHaveLength(1);
    expect(said(second.notifications)).toHaveLength(1);
  });
});
