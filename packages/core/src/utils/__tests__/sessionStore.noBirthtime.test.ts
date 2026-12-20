import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/** A file system that keeps no birth time: Node reports it as zero. */
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const statSync = ((target: fs.PathLike, ...rest: unknown[]) => {
    const stats = (real.statSync as (...a: unknown[]) => fs.Stats)(target, ...rest);
    if (stats && (String(target).endsWith(`${path.sep}.ordewell`) || String(target).endsWith(`${path.sep}session-seal.key`))) {
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { birthtimeMs: 0 }) as fs.Stats;
    }
    return stats;
  }) as typeof real.statSync;
  return { ...real, default: { ...real, statSync }, statSync };
});

import { loadSession } from '../sessionStore';
import { createEmptyPlan, createTask } from '../../models/Task';
import { homeEnv, setEnv } from '../../testEnv';
import { ensureSealKey } from '../sessionSeal';

const SESSION_ID = 'session-0123456789abcdef0123456789abcdef';
const FILE = '2026-11-01T10-00-00_set-up-the-project_01234567.json';
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('a session saved before files were sealed, on a file system with no birth time', () => {
  let workspace: string;
  let home: string;
  let restore: () => void;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-nobirth-ws-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-nobirth-home-'));
    restore = setEnv(homeEnv(home));
  });

  afterEach(() => {
    restore();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('keeps its approval when the folder\'s entries were changed after it was saved', async () => {
    const settings = path.join(home, '.ordewell', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '{}');
    await wait(25);
    const dir = path.join(workspace, '.ordewell', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const meta = { id: SESSION_ID, goal: 'Set up the project', runners: ['claude-code'], taskCount: 1, status: 'executing', createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-01T10:00:00.000Z' };
    const plan = { ...createEmptyPlan(), runners: ['claude-code'], status: 'executing', tasks: [createTask({ id: 't1', order: 1, title: 'Set up', type: 'script', script: 'echo hi' })], approved: true, approvedTasks: ['t1'] };
    fs.writeFileSync(path.join(dir, FILE), JSON.stringify({ meta, plan }));
    await wait(25);
    // A settings save: atomic, so the entry's time moves past the session's.
    fs.writeFileSync(settings, '{"theme":"dark"}');
    await wait(25);

    const loaded = loadSession(SESSION_ID, workspace)!.plan;

    expect(loaded.approved).toBe(true);
    expect(loaded.approvedTasks).toEqual(['t1']);
  });

  it('trusts no file cloned before the first launch of a fresh machine, whose folder is made with the key', async () => {
    const dir = path.join(workspace, '.ordewell', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const meta = { id: SESSION_ID, goal: 'Set up the project', runners: ['claude-code'], taskCount: 1, status: 'executing', createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-01T10:00:00.000Z' };
    const plan = { ...createEmptyPlan(), runners: ['claude-code'], status: 'executing', tasks: [createTask({ id: 't1', order: 1, title: 'Set up', type: 'script', script: 'echo hi' })], approved: true, approvedTasks: ['t1'] };
    fs.writeFileSync(path.join(dir, FILE), JSON.stringify({ meta, plan }));
    await wait(25);

    ensureSealKey();
    await wait(25);

    expect(loadSession(SESSION_ID, workspace)!.plan.approved).toBe(false);
  });

  it('trusts no file cloned before the first launch of a fresh 0.17.8 or 0.17.9, which made the key and no since file', async () => {
    const dir = path.join(workspace, '.ordewell', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const meta = { id: SESSION_ID, goal: 'Set up the project', runners: ['claude-code'], taskCount: 1, status: 'executing', createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-01T10:00:00.000Z' };
    const plan = { ...createEmptyPlan(), runners: ['claude-code'], status: 'executing', tasks: [createTask({ id: 't1', order: 1, title: 'Set up', type: 'script', script: 'echo hi' })], approved: true, approvedTasks: ['t1'] };
    fs.writeFileSync(path.join(dir, FILE), JSON.stringify({ meta, plan }));
    await wait(25);
    // What those releases left on a fresh machine: a key, and nothing said of a boundary.
    fs.mkdirSync(path.join(home, '.ordewell'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ordewell', 'session-seal.key'), Buffer.alloc(32, 7).toString('base64url'), { mode: 0o600 });
    await wait(25);

    const loaded = loadSession(SESSION_ID, workspace)!.plan;

    expect(loaded.approved).toBe(false);
    expect(loaded.approvedTasks).toEqual([]);
    expect(fs.existsSync(path.join(home, '.ordewell', 'session-seal.since'))).toBe(false);
  });
});
