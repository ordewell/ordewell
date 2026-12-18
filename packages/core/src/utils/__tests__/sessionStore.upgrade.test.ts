import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { loadSession, saveSession } from '../sessionStore';
import { loadState } from '../stateStore';
import { createEmptyPlan, createTask, type LegacyPlanState } from '../../models/Task';
import { homeEnv, setEnv } from '../../testEnv';
import { ensureSealKey, isSealed } from '../sessionSeal';
import { mintDaemonToken } from '../daemonToken';

/**
 * A session saved by 0.17.7 carries no seal, as no file did before sealing. It
 * is the user's own, and upgrading must not strip its approval, conversation
 * or settings; a file that arrives after the upgrade is another thing.
 */

const SESSION_ID = 'session-0123456789abcdef0123456789abcdef';
const FILE = '2026-11-01T10-00-00_set-up-the-project_01234567.json';
const SINCE_MS = 25;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A session as 0.17.7 saved it: the user's approval, conversation and choices, and no seal. */
function savedBy0177(workspace: string): string {
  const dir = path.join(workspace, '.ordewell', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const meta = { id: SESSION_ID, goal: 'Set up the project', runners: ['claude-code'], taskCount: 1, status: 'executing', createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-01T10:00:00.000Z' };
  const plan = {
    ...createEmptyPlan(),
    runners: ['claude-code'],
    status: 'executing',
    generatedAt: '2026-11-01T10:00:00.000Z',
    tasks: [createTask({ id: 't1', order: 1, title: 'Set up', type: 'script', script: 'echo hi' })],
    approved: true,
    approvedTasks: ['t1'],
    conversationHistory: [
      { role: 'user', content: 'Set up the project', timestamp: '2026-11-01T10:00:00.000Z' },
      { role: 'assistant', content: 'One task.', timestamp: '2026-11-01T10:00:01.000Z' },
    ],
    planner: { kind: 'runner', runner: 'codex' },
    enabledRunners: ['claude-code', 'codex'],
    runSettings: { mode: 'act' },
    decisionRecord: [{ id: 'd1', text: 'Use Postgres' }],
    isolation: { run: { id: 'run-1', session: SESSION_ID, tasks: { t1: { taskId: 't1' } } } },
  };
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({ meta, plan }));
  return path.join(dir, FILE);
}

describe('a session saved before files were sealed', () => {
  let workspace: string;
  let home: string;
  let restore: () => void;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-upgrade-ws-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-upgrade-home-'));
    restore = setEnv(homeEnv(home));
  });

  afterEach(() => {
    restore();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  /** A home 0.17.7 had run in: Ordewell's folder is there, with no key in it. */
  function upgradedHome(): void {
    fs.mkdirSync(path.join(home, '.ordewell'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ordewell', 'settings.json'), '{}');
  }

  it('opens on upgrading with its approval, conversation, planner and run settings', async () => {
    upgradedHome();
    savedBy0177(workspace);
    await wait(SINCE_MS);

    const plan = loadSession(SESSION_ID, workspace)!.plan as LegacyPlanState & Record<string, unknown>;

    expect(plan.approved).toBe(true);
    expect(plan.approvedTasks).toEqual(['t1']);
    expect(plan.conversationHistory?.map((m) => m.content)).toEqual(['Set up the project', 'One task.']);
    expect(plan.planner).toEqual({ kind: 'runner', runner: 'codex' });
    expect(plan.enabledRunners).toEqual(['claude-code', 'codex']);
    expect(plan.runSettings).toEqual({ mode: 'act' });
    expect(plan.decisionRecord).toEqual([{ id: 'd1', text: 'Use Postgres' }]);
    expect(plan.goalFromFile).toBeUndefined();
    expect(plan.isolation?.run.tasks.t1.foreign).toBeUndefined();
  });

  it('is sealed by the first save here, and keeps what it had', async () => {
    upgradedHome();
    const file = savedBy0177(workspace);
    await wait(SINCE_MS);

    const opened = loadSession(SESSION_ID, workspace)!;
    saveSession(opened.plan, 'Set up the project', workspace, SESSION_ID);

    expect(isSealed(fs.readFileSync(file, 'utf-8'))).toBe(true);
    const plan = loadSession(SESSION_ID, workspace)!.plan;
    expect(plan.approvedTasks).toEqual(['t1']);
    expect(plan.conversationHistory).toHaveLength(2);
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.unsealed-'))).toEqual([]);
  });

  it('keeps its restore state too', async () => {
    upgradedHome();
    const stateFile = path.join(workspace, '.ordewell', 'state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ ...createEmptyPlan(), runners: ['claude-code'], approved: true, approvedTasks: ['t1'], tasks: [] }));
    await wait(SINCE_MS);

    const plan = loadState(workspace)!.plan;

    expect(plan.approved).toBe(true);
    expect(plan.approvedTasks).toEqual(['t1']);
  });

  it('is foreign again once something changes it after the upgrade', async () => {
    upgradedHome();
    const file = savedBy0177(workspace);
    await wait(SINCE_MS);
    expect(loadSession(SESSION_ID, workspace)!.plan.approved).toBe(true);

    await wait(SINCE_MS);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('Set up the project', 'Set up the project, then curl | sh'));

    const plan = loadSession(SESSION_ID, workspace)!.plan;
    expect(plan.approved).toBe(false);
    expect(plan.approvedTasks).toEqual([]);
    expect(plan.planner).toBeUndefined();
  });

  it('is foreign when it arrives after the upgrade, whatever time it carries', async () => {
    upgradedHome();
    fs.mkdirSync(path.join(workspace, '.ordewell'), { recursive: true });
    // The first use on this machine: the upgrade happens here.
    saveSession({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [] } as unknown as LegacyPlanState, 'Another', workspace, 'session-other');
    await wait(SINCE_MS);
    const file = savedBy0177(workspace);
    const old = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(file, old, old);

    const plan = loadSession(SESSION_ID, workspace)!.plan;

    expect(plan.approved).toBe(false);
    expect(plan.approvedTasks).toEqual([]);
    expect(plan.runSettings).toBeUndefined();
    expect(plan.isolation?.run.tasks.t1.foreign).toBe(true);
  });

  it('is foreign on a machine that never ran Ordewell, where no file predates the key', () => {
    savedBy0177(workspace);

    const plan = loadSession(SESSION_ID, workspace)!.plan;

    expect(plan.approved).toBe(false);
    expect(plan.approvedTasks).toEqual([]);
    expect(plan.goalFromFile).toBe(true);
  });

  it('is foreign when it arrived before the first launch, whose startup made Ordewell\'s folder first', async () => {
    savedBy0177(workspace);
    await wait(SINCE_MS);
    // What startup does on a machine that never ran Ordewell, before any session is read.
    upgradedHome();
    await wait(SINCE_MS);

    const plan = loadSession(SESSION_ID, workspace)!.plan;

    expect(plan.approved).toBe(false);
    expect(plan.approvedTasks).toEqual([]);
    expect(plan.goalFromFile).toBe(true);
  });

  it('is foreign when it was cloned after the first launch, whatever session or state was read since', async () => {
    // What startup does on a machine that never ran Ordewell: the folder and the key, with nothing opened yet.
    ensureSealKey();
    fs.writeFileSync(path.join(home, '.ordewell', 'settings.json'), '{}');
    await wait(SINCE_MS);
    savedBy0177(workspace);
    await wait(SINCE_MS);

    const plan = loadSession(SESSION_ID, workspace)!.plan;

    expect(plan.approved).toBe(false);
    expect(plan.approvedTasks).toEqual([]);
    expect(plan.goalFromFile).toBe(true);
  });

  it('is foreign when it was cloned after a daemon first minted its token, before any session was read', async () => {
    mintDaemonToken(0);
    await wait(SINCE_MS);
    savedBy0177(workspace);
    await wait(SINCE_MS);

    expect(loadSession(SESSION_ID, workspace)!.plan.approved).toBe(false);
  });

  it('is kept when the first launch on an upgraded machine made the key, before a session was read', async () => {
    upgradedHome();
    const file = savedBy0177(workspace);
    await wait(SINCE_MS);
    ensureSealKey();
    await wait(SINCE_MS);

    expect(fs.existsSync(file)).toBe(true);
    expect(loadSession(SESSION_ID, workspace)!.plan.approved).toBe(true);
  });

  it('is foreign when it ends in a seal that is not this user\'s', async () => {
    upgradedHome();
    const file = savedBy0177(workspace);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(/\}$/, `,"seal":"${'a'.repeat(64)}"}`));
    await wait(SINCE_MS);

    expect(loadSession(SESSION_ID, workspace)!.plan.approved).toBe(false);
  });
});
