import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createEmptyPlan, createTask, loadSession, saveSession } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { handleSessions } from '../sessions';
import { handleSessionsRestore } from '../sessionRestore';

const ID = 'session-dddddddd000000000000000000000000';
const FILE = '2026-11-01T10-00-00_stripped_dddddddd.json';

async function capture(fn: () => Promise<void> | void) {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((m: string) => { logs.push(String(m)); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((m: string) => { errs.push(String(m)); });
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
  let exitCode: number | null = null;
  try {
    await fn();
  } catch (err) {
    const match = (err instanceof Error ? err.message : '').match(/^exit:(\d+)$/);
    if (match) exitCode = Number(match[1]);
    else throw err;
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { stdout: logs.join('\n'), stderr: errs.join('\n'), exitCode };
}

describe('ordewell sessions restore', () => {
  let workspace: string;
  let home: string;
  let restoreEnv: () => void;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-cli-restore-ws-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-cli-restore-home-'));
    restoreEnv = setEnv(homeEnv(home));
  });

  afterEach(() => {
    restoreEnv();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const sessionsDir = (): string => path.join(workspace, '.ordewell', 'sessions');
  const args = (...rest: string[]): string[] => ['restore', ...rest, '--workspace', workspace];

  /** A session file that arrived from elsewhere with its conversation, opened and saved here: stripped, its copy beside it. */
  function strippedSession(goal = 'Stripped'): string {
    fs.mkdirSync(sessionsDir(), { recursive: true });
    const meta = { id: ID, goal, runners: ['claude-code'], taskCount: 1, status: 'executing', createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-01T10:00:00.000Z' };
    const plan = {
      ...createEmptyPlan(),
      runners: ['claude-code'],
      status: 'executing',
      generatedAt: '2026-11-01T10:00:00.000Z',
      tasks: [createTask({ id: 't1', order: 1, title: 'Set up', type: 'script', script: 'echo hi' })],
      approved: true,
      approvedTasks: ['t1'],
      conversationHistory: [
        { role: 'user', content: 'Stripped', timestamp: '2026-11-01T10:00:00.000Z' },
        { role: 'assistant', content: 'One task.', timestamp: '2026-11-01T10:00:01.000Z' },
      ],
    };
    fs.writeFileSync(path.join(sessionsDir(), FILE), JSON.stringify({ meta, plan }));
    const opened = loadSession(ID, workspace)!;
    saveSession(opened.plan, goal, workspace, ID);
    return path.join(sessionsDir(), FILE);
  }

  const copies = (): string[] => fs.readdirSync(sessionsDir()).filter((f) => f.startsWith(`${FILE}.unsealed-`));
  const asides = (): string[] => fs.readdirSync(sessionsDir()).filter((f) => f.includes('.before-restore-'));

  it('lists how each session file will open, read-only, with --json for scripts', async () => {
    const file = strippedSession();
    const before = fs.readFileSync(file, 'utf-8');

    const listed = await capture(() => handleSessions(args('--list')));
    const json = await capture(() => handleSessions(args('--list', '--json')));

    expect(listed.exitCode).toBeNull();
    expect(listed.stdout).toContain('stripped, copy beside it');
    expect(listed.stdout).toContain(FILE);
    expect(listed.stdout).toContain(`ordewell sessions restore ${FILE}`);
    expect(JSON.parse(json.stdout)).toEqual({
      workspace,
      sessions: [{ file: FILE, sessionId: ID, goal: 'Stripped', opens: 'stripped', copies: copies() }],
    });
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    expect(asides()).toEqual([]);
  });

  it('shows the copy\'s goal, creation date and messages, and with --dry-run changes nothing', async () => {
    const file = strippedSession();
    const before = fs.readFileSync(file, 'utf-8');

    const out = await capture(() => handleSessionsRestore(args(FILE, '--dry-run')));

    expect(out.exitCode).toBeNull();
    expect(out.stdout).toContain('Stripped');
    expect(out.stdout).toContain('2026-11-01T10:00:00.000Z');
    expect(out.stdout).toContain('2 messages');
    expect(out.stdout).toContain('will count as your own');
    expect(out.stdout).toContain(copies()[0]);
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    expect(asides()).toEqual([]);
  });

  it('prints the goal as plain text, in the list and beside the prompt', async () => {
    strippedSession('Add a \x1b[2K\x1b[1A\x1b]0;title\x07\x1b[31mlogin\r page\x9b');

    const listed = await capture(() => handleSessions(args('--list')));
    const shown = await capture(() => handleSessionsRestore(args(ID), { interactive: true, confirm: async () => false }));

    expect(listed.stdout).toContain('.json  Add a login page\n');
    expect(shown.stdout).toContain('  Goal:     Add a login page\n');
    for (const out of [listed.stdout, shown.stdout]) {
      // eslint-disable-next-line no-control-regex
      expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    }
  });

  it('refuses with no terminal to confirm on and no --yes', async () => {
    const file = strippedSession();
    const before = fs.readFileSync(file, 'utf-8');
    const confirm = vi.fn(async () => true);

    const out = await capture(() => handleSessionsRestore(args(FILE), { interactive: false, confirm }));

    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain('--yes');
    expect(confirm).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    expect(asides()).toEqual([]);
  });

  it('changes nothing when the prompt is declined', async () => {
    const file = strippedSession();
    const before = fs.readFileSync(file, 'utf-8');

    const out = await capture(() => handleSessionsRestore(args(FILE), { interactive: true, confirm: async () => false }));

    expect(out.exitCode).toBe(1);
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    expect(asides()).toEqual([]);
  });

  it('restores on confirmation, keeping the file aside, and the session reopens with its full conversation', async () => {
    const file = strippedSession();
    const before = fs.readFileSync(file, 'utf-8');

    const out = await capture(() => handleSessionsRestore(args(ID), { interactive: true, confirm: async () => true }));

    expect(out.exitCode).toBeNull();
    expect(asides()).toHaveLength(1);
    expect(fs.readFileSync(path.join(sessionsDir(), asides()[0]), 'utf-8')).toBe(before);
    expect(out.stdout).toContain(asides()[0]);
    const plan = loadSession(ID, workspace)!.plan;
    expect(plan.conversationHistory?.map((m) => m.content)).toEqual(['Stripped', 'One task.']);
    expect(plan.approved).toBe(true);
  });

  it('restores with --yes and no terminal, without asking', async () => {
    strippedSession();
    const confirm = vi.fn(async () => false);

    const out = await capture(() => handleSessionsRestore(args(FILE, '--yes'), { interactive: false, confirm }));

    expect(out.exitCode).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    expect(loadSession(ID, workspace)!.plan.approved).toBe(true);
  });

  it('refuses a --from outside the session\'s own copies', async () => {
    strippedSession();
    const outside = path.join(workspace, copies()[0]);
    fs.copyFileSync(path.join(sessionsDir(), copies()[0]), outside);

    const out = await capture(() => handleSessionsRestore(args(FILE, '--from', outside, '--yes')));

    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain('is not a copy kept beside');
    expect(asides()).toEqual([]);
  });

  it('refuses a session with no copy', async () => {
    fs.mkdirSync(sessionsDir(), { recursive: true });
    saveSession({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [] }, 'Sealed', workspace, ID);

    const out = await capture(() => handleSessionsRestore(args(ID, '--yes')));

    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain('No copy is kept beside');
  });
});
