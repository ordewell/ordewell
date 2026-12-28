import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../../apiClient';
import { handleSessions } from '../sessions';

const WS = path.resolve('/tmp/ws');
const FULL = 'session-9a407a988bb0706e009055b784ac2202';
const OTHER = 'session-1111111111111111111111111111111f';
const DAY = 24 * 60 * 60 * 1000;

function entry(id: string, goal: string, extra: Record<string, unknown> = {}) {
  return { id, goal, runners: ['claude-code'], taskCount: 4, status: 'approved', createdAt: new Date(Date.now() - 3 * DAY - 60_000).toISOString(), ...extra };
}

describe('ordewell sessions delete with part of a session id', () => {
  let out: string;
  let err: string;

  beforeEach(() => {
    out = '';
    err = '';
    vi.spyOn(console, 'log').mockImplementation((...words) => { out += words.join(' ') + '\n'; });
    vi.spyOn(console, 'error').mockImplementation((...words) => { err += words.join(' ') + '\n'; });
    vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => { throw new Error('exit:' + code); });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  function daemon(sessions = [entry(FULL, 'Refactor the\nparser'), entry(OTHER, 'Another goal')]) {
    const deleteSession = vi.fn(async () => ({ ok: true }));
    return { api: { getSessions: vi.fn(async () => sessions), deleteSession } as unknown as ApiClient, deleteSession };
  }
  const run = (args: string[], api: ApiClient, io: Parameters<typeof handleSessions>[2]) =>
    handleSessions(['delete', ...args, '--workspace', WS], api, io);

  it('deletes nothing without a person at the keyboard, and says which full id to use', async () => {
    const { api, deleteSession } = daemon();
    const confirm = vi.fn(async () => true);

    await expect(run(['02'], api, { interactive: false, confirm })).rejects.toThrow('exit:1');

    expect(deleteSession).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(err).toContain(`ordewell sessions delete ${FULL}`);
    expect(err).toContain('"Refactor the parser", created 3 days ago');
    expect(err).toContain('nothing was deleted');
  });

  it('asks a person, naming the session, its goal and its age, and deletes the full id on yes', async () => {
    const { api, deleteSession } = daemon();
    const confirm = vi.fn(async () => true);

    await run(['02'], api, { interactive: true, confirm });

    expect(confirm).toHaveBeenCalledWith(
      `"02" matches ${FULL} ("Refactor the parser", created 3 days ago). Its plan and conversation are removed for good.\nDelete it?`,
    );
    expect(deleteSession).toHaveBeenCalledWith(FULL, WS, { discardUnmerged: false });
    expect(out).toContain(`Deleted session ${FULL}.`);
  });

  it('deletes nothing on no', async () => {
    const { api, deleteSession } = daemon();

    await expect(run(['02'], api, { interactive: true, confirm: async () => false })).rejects.toThrow('exit:1');

    expect(deleteSession).not.toHaveBeenCalled();
    expect(err).toContain('Nothing was deleted.');
  });

  it('keeps --discard-unmerged through the question', async () => {
    const { api, deleteSession } = daemon();

    await run(['02', '--discard-unmerged'], api, { interactive: true, confirm: async () => true });

    expect(deleteSession).toHaveBeenCalledWith(FULL, WS, { discardUnmerged: true });
  });

  it('says a run going now would be stopped', async () => {
    const { api } = daemon([entry(FULL, 'Refactor', { run: { live: true, done: 1, total: 4 } })]);
    const confirm = vi.fn(async () => false);

    await expect(run(['02'], api, { interactive: true, confirm })).rejects.toThrow('exit:1');

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('It is running now. Deleting stops the run'));
  });

  it('asks nothing about a run another process has at work, which cannot be deleted from here', async () => {
    const { api, deleteSession } = daemon([entry(FULL, 'Refactor', { run: { live: true }, heldBy: { pid: 7, surface: 'tui', port: 4000, acquiredAt: '2026-10-24T01:40:00.000Z' } })]);
    const confirm = vi.fn(async () => true);

    await expect(run(['02'], api, { interactive: true, confirm })).rejects.toThrow('exit:1');

    expect(confirm).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
    expect(err).toContain('Stop it there first, then delete it.');
  });

  it('refuses part of an id that matches more than one session', async () => {
    const { api, deleteSession } = daemon([entry(FULL, 'One'), entry('session-2222222222222222222222222222f102', 'Two')]);

    await expect(run(['02'], api, { interactive: true, confirm: async () => true })).rejects.toThrow('exit:1');

    expect(deleteSession).not.toHaveBeenCalled();
    expect(err).toContain(`matches more than one session (${FULL}, session-2222222222222222222222222222f102)`);
  });

  it('leaves part of an id that matches nothing for the daemon to refuse', async () => {
    const { api, deleteSession } = daemon();
    deleteSession.mockResolvedValue({ ok: false, message: 'No session "zz" was found.' } as never);

    await expect(run(['zz'], api, { interactive: true, confirm: async () => true })).rejects.toThrow('exit:1');

    expect(deleteSession).toHaveBeenCalledWith('zz', WS, { discardUnmerged: false });
    expect(err).toContain('No session "zz" was found.');
  });

  it('deletes a full id at once, with nobody to ask', async () => {
    const { api, deleteSession } = daemon();
    const confirm = vi.fn(async () => true);

    await run([FULL], api, { interactive: false, confirm });

    expect(confirm).not.toHaveBeenCalled();
    expect(deleteSession).toHaveBeenCalledWith(FULL, WS, { discardUnmerged: false });
  });
});
