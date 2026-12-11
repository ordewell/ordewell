import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createEmptyPlan } from '../../models/Task';
import { listSessions, saveSession } from '../sessionStore';
import { markSessionOpened } from '../sessionOpened';

let workspace: string;
beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-opened-')); });
afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

const listed = (id: string) => listSessions(workspace).find((meta) => meta.id === id);

describe('when a session was last opened', () => {
  it('is unset for a session nobody has opened, however often it is saved', () => {
    const { id } = saveSession(createEmptyPlan(), 'a goal', workspace);
    saveSession(createEmptyPlan(), 'a goal', workspace, id);
    expect(listed(id)).toBeDefined();
    expect(listed(id)!.lastOpenedAt).toBeUndefined();
  });

  it('is the time it was opened, which a later save leaves as it was', () => {
    const { id } = saveSession(createEmptyPlan(), 'a goal', workspace);
    markSessionOpened(workspace, id, new Date('2026-12-01T09:00:00.000Z'));
    expect(listed(id)!.lastOpenedAt).toBe('2026-12-01T09:00:00.000Z');

    const saved = saveSession(createEmptyPlan(), 'a goal', workspace, id);
    expect(saved.updatedAt).not.toBe('2026-12-01T09:00:00.000Z');
    expect(listed(id)!.lastOpenedAt).toBe('2026-12-01T09:00:00.000Z');
    expect(listed(id)!.updatedAt).toBe(saved.updatedAt);
  });

  it('moves on with each open, one session\'s open leaving another\'s alone', () => {
    const a = saveSession(createEmptyPlan(), 'a', workspace).id;
    const b = saveSession(createEmptyPlan(), 'b', workspace).id;
    markSessionOpened(workspace, a, new Date('2026-12-01T09:00:00.000Z'));
    markSessionOpened(workspace, b, new Date('2026-12-02T09:00:00.000Z'));
    markSessionOpened(workspace, a, new Date('2026-12-03T09:00:00.000Z'));
    expect(listed(a)!.lastOpenedAt).toBe('2026-12-03T09:00:00.000Z');
    expect(listed(b)!.lastOpenedAt).toBe('2026-12-02T09:00:00.000Z');
  });
});
