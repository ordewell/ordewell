// What a session does with new commits its run took in from the user's branch (ADR-0013): one quiet line, one line for the planner, and an off switch.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTask, type LegacyPlanState } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import type { TookIn } from '../../interfaces/IWorktreeIsolation';
import { fakeConfig, FakeWorktreeIsolation } from '../../testing';
import { PlannerBriefing, type BriefingSource } from '../PlannerBriefing';
import { tookInLine } from '../mergeWording';
import type { SessionNotice } from '../SessionMessage';
import { FakeRunnerSession, fakeNotification, makeSession } from './sessionTestKit';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); vi.unstubAllEnvs(); });

const three: TookIn = { repo: '.', branch: 'main', commits: 3 };

async function started(newCommits: TookIn[]) {
  const iso = new FakeWorktreeIsolation();
  iso.newCommits = newCommits;
  const notices: SessionNotice[] = [];
  const notifications = fakeNotification();
  const info = vi.spyOn(notifications, 'info');
  const runner: IRunner = { spawn: vi.fn(async ({ taskId }: Parameters<IRunner['spawn']>[0]) => new FakeRunnerSession('s', taskId)), stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 };
  const heard = vi.fn().mockResolvedValue({ kind: 'message', text: 'ok', researchLog: [] });
  const session = makeSession({ aiService: { startConversation: vi.fn(), continueConversation: heard, hasActiveConversation: () => true }, isolation: iso, runner, notifications, workspaceRoot: () => '/repo', config: fakeConfig({ worktreeIsolation: true }), onNotice: (n) => notices.push(n) });
  cleanup.push(() => session.destroy());
  const plan: LegacyPlanState = {
    tasks: [createTask({ id: 'c1', order: 1, title: 'Change', prompt: 'change' })],
    generatedAt: '2026-12-28T00:00:00Z', lastUpdated: '2026-12-28T00:00:00Z', status: 'approved', runners: ['claude-code'],
  };
  session.loadPlan(plan, 'goal', '/repo');
  await session.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(runner.spawn).toHaveBeenCalled());
  return { iso, session, heard, said: notices.map((n) => n.message).filter((m) => m.includes('Took in')), toasts: info.mock.calls.flat().filter((m) => String(m).includes('Took in')) };
}

describe('a session whose run took in new commits', () => {
  it('says so in one quiet line, with no notification and nothing added to the planner\'s transcript', async () => {
    const { said, toasts, session } = await started([three]);
    expect({ said, toasts }).toEqual({ said: ['Took in 3 new commits from main'], toasts: [] });
    expect(JSON.stringify(session.planState?.conversationHistory ?? [])).not.toContain('Took in');
  });

  it('opens no planner turn for it, and tells the next one in a line, once', async () => {
    const { session, heard } = await started([three]);
    expect(heard).not.toHaveBeenCalled();
    await session.continueConversation('How is it going?');
    await session.continueConversation('And now?');
    const lines = heard.mock.calls.map(([message]) => String(message).split('\n').filter((line) => line.includes('Took in')));
    expect(lines).toEqual([['Took in 3 new commits from main.'], []]);
  });

  it('takes in nothing with ORDEWELL_NO_TAKE_IN=1, and says nothing', async () => {
    vi.stubEnv('ORDEWELL_NO_TAKE_IN', '1');
    const { iso, said } = await started([three]);
    expect({ left: iso.newCommits, said }).toEqual({ left: [three], said: [] });
  });
});

describe('the line itself', () => {
  it.each<[TookIn[], string]>([
    [[three], 'Took in 3 new commits from main'],
    [[{ ...three, commits: 1 }], 'Took in 1 new commit from main'],
    [[three, { ...three, commits: 2 }], 'Took in 5 new commits from main'],
    [[{ repo: 'api', branch: 'main', commits: 3 }, { repo: 'web', branch: 'dev', commits: 1 }], 'Took in 3 new commits from main in api, 1 from dev in web'],
  ])('%j', (took, line) => { expect(tookInLine(took)).toBe(line); });
});

describe('what the planner hears', () => {
  const briefing = () => new PlannerBriefing({ autorun: () => false, scope: () => ({ enabledRunners: [], allowlist: {} }), tasks: () => [], compactions: () => 0, surfaceFacts: () => null } as unknown as BriefingSource);

  it('is one line with its next turn, however often the run took something in, and nothing after', () => {
    const b = briefing();
    b.opened(false);
    expect(b.brief().blocks).toEqual([]);
    b.tookIn([three]);
    b.tookIn([{ ...three, commits: 2 }]);
    const turn = b.brief();
    expect(turn.blocks).toEqual(['Took in 5 new commits from main.']);
    b.tookIn([{ ...three, commits: 1 }]);
    turn.heard();
    expect(b.brief().blocks).toEqual(['Took in 1 new commit from main.']);
  });
});
