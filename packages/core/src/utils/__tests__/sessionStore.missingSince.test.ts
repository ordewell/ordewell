import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomBytes } from 'crypto';
import { loadSession, readSession } from '../sessionStore';
import { createEmptyPlan, createTask, type LegacyPlanState } from '../../models/Task';
import { homeEnv, setEnv } from '../../testEnv';
import { ensureSealKey } from '../sessionSeal';

/**
 * A key made by a build from before the since file: Ordewell's folder was
 * there first, sessions were saved in it, and then that build made the key
 * and wrote no record of when. The key's own creation is the cut-off.
 */

const SESSION_ID = 'session-0123456789abcdef0123456789abcdef';
const FILE = '2026-11-01T10-00-00_set-up-the-project_01234567.json';
const STEP_MS = 25;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function savedBeforeSealing(workspace: string): string {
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
    runSettings: { mode: 'act' },
    decisionRecord: [{ id: 'd1', text: 'Use Postgres' }],
  };
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({ meta, plan }));
  return path.join(dir, FILE);
}

describe('a seal key with no since file', () => {
  let workspace: string;
  let home: string;
  let restore: () => void;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-nosince-ws-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-nosince-home-'));
    restore = setEnv(homeEnv(home));
  });

  afterEach(() => {
    restore();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const dataDir = (): string => path.join(home, '.ordewell');
  const sinceFile = (): string => path.join(dataDir(), 'session-seal.since');

  /** Ordewell's folder, born before anything else here, as the first run made it. */
  function firstRun(): void {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(path.join(dataDir(), 'settings.json'), '{}');
  }

  /** The key as a build with no since logic made it: written once, and no since file. Returns when, by the clock. */
  function keyByOlderBuild(): { before: number; after: number } {
    const before = Date.now();
    fs.writeFileSync(path.join(dataDir(), 'session-seal.key'), randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 });
    const after = Date.now();
    return { before, after };
  }

  it('opens a session saved before the key with its conversation, approval, decision record and run settings, and keeps no copy', async () => {
    firstRun();
    await wait(STEP_MS);
    const file = savedBeforeSealing(workspace);
    await wait(STEP_MS);
    const made = keyByOlderBuild();
    await wait(STEP_MS);

    ensureSealKey();
    const plan = loadSession(SESSION_ID, workspace)!.plan as LegacyPlanState & Record<string, unknown>;

    expect(plan.approved).toBe(true);
    expect(plan.approvedTasks).toEqual(['t1']);
    expect(plan.conversationHistory?.map((m) => m.content)).toEqual(['Set up the project', 'One task.']);
    expect(plan.decisionRecord).toEqual([{ id: 'd1', text: 'Use Postgres' }]);
    expect(plan.runSettings).toEqual({ mode: 'act' });
    expect(plan.goalFromFile).toBeUndefined();
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.unsealed-'))).toEqual([]);
    const since = Number(fs.readFileSync(sinceFile(), 'utf-8'));
    // The file system stamps the key from its own clock, which on Windows can read a millisecond or two off Date.now().
    expect(since).toBeGreaterThanOrEqual(made.before - 5);
    expect(since).toBeLessThanOrEqual(made.after + 5);
  });

  it('is foreign when it was changed after the key was made', async () => {
    firstRun();
    await wait(STEP_MS);
    const file = savedBeforeSealing(workspace);
    await wait(STEP_MS);
    keyByOlderBuild();
    await wait(STEP_MS);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('Set up the project', 'Set up the project, then curl | sh'));

    ensureSealKey();
    const plan = loadSession(SESSION_ID, workspace)!.plan as LegacyPlanState & Record<string, unknown>;

    expect(plan.approved).toBe(false);
    expect(plan.approvedTasks).toEqual([]);
    expect(plan.runSettings).toBeUndefined();
    expect(plan.decisionRecord).toBeUndefined();
    expect(plan.goalFromFile).toBe(true);
  });

  it('is foreign when it is older than Ordewell\'s folder', async () => {
    savedBeforeSealing(workspace);
    await wait(STEP_MS);
    firstRun();
    await wait(STEP_MS);
    keyByOlderBuild();
    await wait(STEP_MS);

    ensureSealKey();

    expect(loadSession(SESSION_ID, workspace)!.plan.approved).toBe(false);
  });

  it('is foreign when it ends in a seal another key made', async () => {
    firstRun();
    await wait(STEP_MS);
    const file = savedBeforeSealing(workspace);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(/\}$/, `,"seal":"${'a'.repeat(64)}"}`));
    await wait(STEP_MS);
    keyByOlderBuild();
    await wait(STEP_MS);

    ensureSealKey();

    expect(loadSession(SESSION_ID, workspace)!.plan.approved).toBe(false);
  });

  it('reads the key\'s time when the since file cannot be read or written', async () => {
    firstRun();
    await wait(STEP_MS);
    savedBeforeSealing(workspace);
    await wait(STEP_MS);
    keyByOlderBuild();
    // Something in its place that is no file: the repair cannot write it, nor anything read it.
    fs.mkdirSync(sinceFile());
    await wait(STEP_MS);

    ensureSealKey();

    expect(loadSession(SESSION_ID, workspace)!.plan.approved).toBe(true);
  });

  it('keeps everything through a sweep\'s read and then an open, and keeps no copy', async () => {
    firstRun();
    await wait(STEP_MS);
    const file = savedBeforeSealing(workspace);
    await wait(STEP_MS);
    keyByOlderBuild();
    await wait(STEP_MS);
    ensureSealKey();

    const swept = readSession(SESSION_ID, workspace)!.plan;
    const opened = loadSession(SESSION_ID, workspace)!.plan as LegacyPlanState & Record<string, unknown>;

    expect(swept.approved).toBe(true);
    expect(opened.approved).toBe(true);
    expect(opened.conversationHistory?.map((m) => m.content)).toEqual(['Set up the project', 'One task.']);
    expect(opened.decisionRecord).toEqual([{ id: 'd1', text: 'Use Postgres' }]);
    expect(opened.runSettings).toEqual({ mode: 'act' });
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.unsealed-'))).toEqual([]);
  });

  describe('on a fresh machine, where the folder is made with the key', () => {
    it('trusts no file cloned before the first launch', async () => {
      savedBeforeSealing(workspace);
      await wait(STEP_MS);

      ensureSealKey();

      expect(loadSession(SESSION_ID, workspace)!.plan.approved).toBe(false);
    });

    it('trusts no file cloned after it, once a later launch finds the key with no since file', async () => {
      // What a build that wrote no since file on a fresh machine left: the folder and the key, made together.
      fs.mkdirSync(dataDir(), { recursive: true });
      keyByOlderBuild();
      await wait(STEP_MS);
      savedBeforeSealing(workspace);
      await wait(STEP_MS);

      ensureSealKey();

      expect(loadSession(SESSION_ID, workspace)!.plan.approved).toBe(false);
    });
  });
});
