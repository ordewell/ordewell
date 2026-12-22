import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { loadSession, saveSession } from '../sessionStore';
import { previewRestore, restoreSession, sessionOpenings, SessionRestoreRefusal } from '../sessionRestore';
import { LeaseHost } from '../../services/sessionLease';
import { createEmptyPlan, createTask, type LegacyPlanState } from '../../models/Task';
import { homeEnv, setEnv } from '../../testEnv';
import { ensureSealKey, isSealed } from '../sessionSeal';

const STEP_MS = 25;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** An unsealed session file as a build from before sealing, or someone else, wrote it. */
function unsealed(workspace: string, id: string, goal: string): string {
  const dir = path.join(workspace, '.ordewell', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const file = `2026-11-01T10-00-00_${goal.toLowerCase().replace(/[^a-z0-9]+/g, '-')}_${id.replace(/^session-/, '').slice(0, 8)}.json`;
  const meta = { id, goal, runners: ['claude-code'], taskCount: 1, status: 'executing', createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-01T10:00:00.000Z' };
  const plan = {
    ...createEmptyPlan(),
    runners: ['claude-code'],
    status: 'executing',
    generatedAt: '2026-11-01T10:00:00.000Z',
    tasks: [createTask({ id: 't1', order: 1, title: 'Set up', type: 'script', script: 'echo hi' })],
    approved: true,
    approvedTasks: ['t1'],
    conversationHistory: [
      { role: 'user', content: goal, timestamp: '2026-11-01T10:00:00.000Z' },
      { role: 'assistant', content: 'One task.', timestamp: '2026-11-01T10:00:01.000Z' },
      { role: 'user', content: 'Go ahead.', timestamp: '2026-11-01T10:00:02.000Z' },
    ],
    runSettings: { mode: 'act' },
    decisionRecord: [{ id: 'd1', text: 'Use Postgres' }],
  };
  fs.writeFileSync(path.join(dir, file), JSON.stringify({ meta, plan }));
  return path.join(dir, file);
}

describe('how each session file will open', () => {
  let workspace: string;
  let home: string;
  let restore: () => void;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-restore-ws-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-restore-home-'));
    restore = setEnv(homeEnv(home));
  });

  afterEach(() => {
    restore();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  /** A machine that ran Ordewell before sealing: one session saved then, then the key. */
  async function upgradedWith(id: string, goal: string): Promise<string> {
    fs.mkdirSync(path.join(home, '.ordewell'), { recursive: true });
    await wait(STEP_MS);
    const file = unsealed(workspace, id, goal);
    await wait(STEP_MS);
    ensureSealKey();
    await wait(STEP_MS);
    return file;
  }

  /** A file that arrived after the key, opened and saved: stripped, with its copy beside it. */
  function strippedSession(id: string, goal: string): string {
    const file = unsealed(workspace, id, goal);
    const opened = loadSession(id, workspace)!;
    saveSession(opened.plan, goal, workspace, id);
    return file;
  }

  it('says sealed, pre-sealing, foreign and stripped, the last with its copy', async () => {
    const preSealing = await upgradedWith('session-aaaaaaaa000000000000000000000000', 'Pre sealing');
    saveSession({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [] } as unknown as LegacyPlanState, 'Sealed one', workspace, 'session-bbbbbbbb000000000000000000000000');
    const foreign = unsealed(workspace, 'session-cccccccc000000000000000000000000', 'Foreign');
    const stripped = strippedSession('session-dddddddd000000000000000000000000', 'Stripped');

    const openings = sessionOpenings(workspace);
    const byId = new Map(openings.map((o) => [o.sessionId, o]));

    expect(openings).toHaveLength(4);
    expect(byId.get('session-aaaaaaaa000000000000000000000000')).toMatchObject({ file: path.basename(preSealing), opens: 'pre-sealing', copies: [] });
    expect(byId.get('session-bbbbbbbb000000000000000000000000')).toMatchObject({ opens: 'sealed', goal: 'Sealed one', copies: [] });
    expect(byId.get('session-cccccccc000000000000000000000000')).toMatchObject({ file: path.basename(foreign), opens: 'foreign', copies: [] });
    const strippedOne = byId.get('session-dddddddd000000000000000000000000')!;
    expect(strippedOne.opens).toBe('stripped');
    expect(strippedOne.file).toBe(path.basename(stripped));
    expect(strippedOne.copies).toHaveLength(1);
    expect(strippedOne.copies[0]).toMatch(new RegExp(`^${path.basename(stripped).replace(/\./g, '\\.')}\\.unsealed-[0-9a-f]{12}$`));
  });

  describe('restoring a stripped session from its copy', () => {
    const ID = 'session-dddddddd000000000000000000000000';

    it('previews the copy: its goal, creation date and number of messages', () => {
      const file = strippedSession(ID, 'Stripped');

      const preview = previewRestore(workspace, path.basename(file));

      expect(preview).toMatchObject({ sessionId: ID, goal: 'Stripped', createdAt: '2026-11-01T10:00:00.000Z', messages: 3 });
      expect(path.basename(preview.copy)).toMatch(/\.unsealed-[0-9a-f]{12}$/);
      expect(fs.realpathSync(path.dirname(preview.file))).toBe(fs.realpathSync(path.join(workspace, '.ordewell', 'sessions')));
    });

    it('is named, command and file, in the notice a stripped session opens with', () => {
      const file = unsealed(workspace, ID, 'Stripped');

      const [notice] = loadSession(ID, workspace)!.plan.conversationHistory ?? [];

      expect(notice.kind).toBe('system');
      expect(notice.content).toContain(`\`ordewell sessions restore ${path.basename(file)}\``);
    });

    it('finds the session by its id too', () => {
      const file = strippedSession(ID, 'Stripped');

      expect(path.basename(previewRestore(workspace, ID).file)).toBe(path.basename(file));
    });

    it('keeps the file aside, then writes the copy sealed, and the session opens with its conversation, approval and settings', () => {
      const file = strippedSession(ID, 'Stripped');
      const stripped = fs.readFileSync(file, 'utf-8');

      const { aside } = restoreSession(previewRestore(workspace, path.basename(file)));

      expect(path.basename(aside)).toMatch(new RegExp(`^${path.basename(file).replace(/\./g, '\\.')}\\.before-restore-[0-9a-f]{12}$`));
      expect(fs.readFileSync(aside, 'utf-8')).toBe(stripped);
      if (process.platform !== 'win32') expect(fs.statSync(aside).mode & 0o777).toBe(0o600);
      expect(isSealed(fs.readFileSync(file, 'utf-8'))).toBe(true);
      const plan = loadSession(ID, workspace)!.plan as LegacyPlanState & Record<string, unknown>;
      expect(plan.conversationHistory?.map((m) => m.content)).toEqual(['Stripped', 'One task.', 'Go ahead.']);
      expect(plan.approved).toBe(true);
      expect(plan.approvedTasks).toEqual(['t1']);
      expect(plan.decisionRecord).toEqual([{ id: 'd1', text: 'Use Postgres' }]);
      expect(plan.runSettings).toEqual({ mode: 'act' });
      expect(plan.goalFromFile).toBeUndefined();
      expect(sessionOpenings(workspace)[0].opens).toBe('sealed');
    });

    it('refuses a session with no copy beside it, and writes nothing', () => {
      const file = unsealed(workspace, ID, 'Stripped');
      const before = fs.readdirSync(path.dirname(file));

      expect(() => previewRestore(workspace, path.basename(file))).toThrow(SessionRestoreRefusal);
      expect(() => previewRestore(workspace, path.basename(file))).toThrow(/No copy is kept beside/);
      expect(fs.readdirSync(path.dirname(file))).toEqual(before);
    });

    it('refuses a --from that is not a copy kept beside that session', () => {
      const file = strippedSession(ID, 'Stripped');
      const [copy] = sessionOpenings(workspace)[0].copies;
      const elsewhere = path.join(workspace, path.basename(copy));
      fs.copyFileSync(path.join(path.dirname(file), copy), elsewhere);
      const other = strippedSession('session-eeeeeeee000000000000000000000000', 'Other');
      const othersCopy = sessionOpenings(workspace).find((o) => o.file === path.basename(other))!.copies[0];

      expect(() => previewRestore(workspace, path.basename(file), elsewhere)).toThrow(/is not a copy kept beside/);
      expect(() => previewRestore(workspace, path.basename(file), othersCopy)).toThrow(/is not a copy kept beside/);
      expect(() => previewRestore(workspace, path.basename(file), path.basename(file))).toThrow(/is not a copy kept beside/);
      expect(previewRestore(workspace, path.basename(file), copy).copy).toBe(path.join(path.dirname(file), copy));
    });

    it('takes the newest copy by default', () => {
      const file = strippedSession(ID, 'Stripped');
      const older = sessionOpenings(workspace)[0].copies[0];
      const newer = `${path.basename(file)}.unsealed-0123456789ab`;
      fs.copyFileSync(path.join(path.dirname(file), older), path.join(path.dirname(file), newer));
      // Dated by hand: Windows copies a file with its modification time, which leaves the two equally new.
      fs.utimesSync(path.join(path.dirname(file), older), new Date('2026-11-02T10:00:00Z'), new Date('2026-11-02T10:00:00Z'));
      fs.utimesSync(path.join(path.dirname(file), newer), new Date('2026-11-02T10:00:01Z'), new Date('2026-11-02T10:00:01Z'));

      expect(path.basename(previewRestore(workspace, path.basename(file)).copy)).toBe(newer);
    });

    describe('once planning again has renamed its file', () => {
      /** A stripped session saved again under a new creation time, as planning again saves it: the copy keeps the old name. */
      function renamedStripped(): { notice: string; renamed: string } {
        const notice = strippedSession(ID, 'Stripped');
        const plan = loadSession(ID, workspace)!.plan;
        saveSession({ ...plan, generatedAt: '2026-12-01T09:00:00.000Z' }, 'Stripped', workspace, ID);
        const renamed = '2026-12-01T09-00-00_stripped_dddddddd.json';
        expect(fs.existsSync(notice)).toBe(false);
        expect(fs.existsSync(path.join(path.dirname(notice), renamed))).toBe(true);
        return { notice, renamed };
      }

      it('restores from the copy by the name the notice gave', () => {
        const { notice, renamed } = renamedStripped();

        const preview = previewRestore(workspace, path.basename(notice));

        expect(path.basename(preview.file)).toBe(renamed);
        expect(path.basename(preview.copy)).toMatch(new RegExp(`^${path.basename(notice).replace(/\./g, '\\.')}\\.unsealed-[0-9a-f]{12}$`));
        expect(preview).toMatchObject({ sessionId: ID, messages: 3 });
      });

      it('restores from the copy by the session id, and by --from', () => {
        const { notice, renamed } = renamedStripped();
        const copy = fs.readdirSync(path.dirname(notice)).find((name) => name.includes('.unsealed-'))!;

        expect(path.basename(previewRestore(workspace, ID).copy)).toBe(copy);
        expect(path.basename(previewRestore(workspace, renamed, copy).copy)).toBe(copy);
        expect(path.basename(previewRestore(workspace, ID, copy).file)).toBe(renamed);
      });

      it('lists the renamed file as stripped, with the copy kept of it under its old name', () => {
        const { notice, renamed } = renamedStripped();

        const [opening] = sessionOpenings(workspace);

        expect(opening).toMatchObject({ file: renamed, sessionId: ID, opens: 'stripped' });
        expect(opening.copies).toHaveLength(1);
        expect(opening.copies[0].startsWith(`${path.basename(notice)}.unsealed-`)).toBe(true);
      });

      it('puts the conversation back into the renamed file', () => {
        const { notice, renamed } = renamedStripped();

        restoreSession(previewRestore(workspace, path.basename(notice)));

        const plan = loadSession(ID, workspace)!.plan;
        expect(plan.conversationHistory?.map((m) => m.content)).toEqual(['Stripped', 'One task.', 'Go ahead.']);
        expect(plan.approved).toBe(true);
        expect(fs.existsSync(path.join(path.dirname(notice), renamed))).toBe(true);
      });
    });

    it('refuses while another live host holds the session, and writes nothing', () => {
      const file = strippedSession(ID, 'Stripped');
      const before = fs.readFileSync(file, 'utf-8');
      const preview = previewRestore(workspace, path.basename(file));
      const other = new LeaseHost();
      const lease = other.lease(() => undefined);
      lease.claim(ID, workspace);
      try {
        expect(() => previewRestore(workspace, path.basename(file))).toThrow(/open in another Ordewell host/);
        expect(() => restoreSession(preview)).toThrow(SessionRestoreRefusal);
      } finally {
        lease.release();
      }
      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
      expect(fs.existsSync(preview.aside)).toBe(false);
    });
  });
});
