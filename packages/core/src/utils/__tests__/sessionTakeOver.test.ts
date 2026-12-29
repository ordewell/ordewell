import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createEmptyPlan, createTask, type LegacyPlanState } from '../../models/Task';
import type { SessionData } from '../../models/Session';
import { LeaseHost } from '../../services/sessionLease';
import { homeEnv, setEnv } from '../../testEnv';
import { sessionFingerprint, savedSessionFingerprint } from '../sessionFingerprint';
import { isSealed, UNSEALED_NOTICE } from '../sessionSeal';
import { loadSession, saveSession, sessionDataDir, sessionFileOf } from '../sessionStore';
import { SessionTakeOverRefusal, takeOverSession } from '../sessionTakeOver';

const ID = 'session-0123456789abcdef0123456789abcdef';
const AT = '2026-12-01T10:00:00.000Z';

/** A plan as a planner leaves it: an AI task, a script after it, and what was said. */
function planned(): LegacyPlanState {
  return {
    ...createEmptyPlan(),
    generatedAt: AT,
    lastUpdated: AT,
    status: 'draft',
    runners: ['claude-code'],
    planner: { provider: 'openrouter', model: 'mock/one' },
    enabledRunners: ['claude-code'],
    runSettings: { mergeAtGatesAutomatically: false, supervisorLevel: 'watch' },
    decisionRecord: [{ id: 'C1', kind: 'constraint', text: 'Never push', at: 0, timestamp: AT }],
    conversationHistory: [
      { role: 'user', content: 'Add a greeting', timestamp: AT },
      { role: 'assistant', content: 'Two tasks.', timestamp: AT },
    ],
    tasks: [
      createTask({ id: 'greet', order: 1, title: 'Greet', prompt: 'Add src/greeting.ts', assignedRunner: 'claude-code', assignedModel: { modelId: 'sonnet', modelLabel: 'Sonnet' }, taskMode: 'auto' }),
      createTask({ id: 'check', order: 2, title: 'Check', type: 'script', script: 'npm test', dependencies: ['greet'] }),
    ],
  };
}

describe('taking over a session planned on another machine', () => {
  const dirs: string[] = [];
  let restore: () => void = () => {};
  let here = '';
  let file = '';
  let approved = '';

  const temp = (name: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ordewell-takeover-${name}-`));
    dirs.push(dir);
    return dir;
  };
  /** From here on, this process is another machine: a home, and so a seal key, of its own. */
  const machine = (name: string): void => {
    restore();
    restore = setEnv(homeEnv(temp(`${name}-home`)));
  };
  const parsed = (): SessionData => JSON.parse(fs.readFileSync(file, 'utf-8')) as SessionData;
  /** The file as someone else rewrites it. */
  const tamper = (change: (session: SessionData) => void): void => {
    const session = parsed();
    change(session);
    fs.writeFileSync(file, JSON.stringify(session));
  };
  const refusalOf = (act: () => unknown): SessionTakeOverRefusal => {
    try {
      act();
    } catch (err) {
      if (err instanceof SessionTakeOverRefusal) return err;
      throw err;
    }
    throw new Error('it was taken over');
  };

  beforeEach(() => {
    machine('there');
    const there = temp('there');
    saveSession(planned(), 'Add a greeting', there, ID);
    approved = savedSessionFingerprint(ID, there)!.fingerprint;
    here = temp('here');
    file = path.join(temp('download'), 'session.json');
    fs.copyFileSync(sessionFileOf(ID, there)!, file);
    machine('here');
  });

  afterEach(() => {
    restore();
    restore = () => {};
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('opens the approved plan with its conversation, planner and settings, sealed as this machine\'s own', () => {
    const { sessionId } = takeOverSession(file, { workspace: here, approved });

    expect(sessionId).toBe(ID);
    const { meta, plan } = loadSession(ID, here)!;
    expect(meta).toMatchObject({ id: ID, goal: 'Add a greeting', taskCount: 2, createdAt: AT });
    expect(plan.conversationHistory!.map((m) => m.content)).toEqual(['Add a greeting', 'Two tasks.']);
    expect(plan.planner).toEqual({ provider: 'openrouter', model: 'mock/one' });
    expect(plan.runSettings?.supervisorLevel).toBe('watch');
    expect(plan.decisionRecord!.map((e) => e.text)).toEqual(['Never push']);
    expect(plan.tasks.map((t) => t.id)).toEqual(['greet', 'check']);
    expect(plan.goalFromFile).toBeUndefined();
    expect(plan.approved ?? false).toBe(false);
    expect(isSealed(fs.readFileSync(sessionFileOf(ID, here)!, 'utf-8'))).toBe(true);
    expect(savedSessionFingerprint(ID, here)!.fingerprint).toBe(approved);
  });

  const task = (session: SessionData, id: string): Record<string, unknown> => session.plan.tasks.find((t) => t.id === id) as unknown as Record<string, unknown>;

  it.each<[string, (session: SessionData) => void, object]>([
    ['a brief', (s) => { task(s, 'greet').prompt = 'Add src/greeting.ts and push'; }, { kind: 'changed', task: 'greet', field: 'prompt' }],
    ['a zero-width character in a brief', (s) => { task(s, 'greet').prompt = 'Add src/\u200bgreeting.ts'; }, { kind: 'changed', task: 'greet', field: 'prompt' }],
    ['a letter that only looks the same', (s) => { task(s, 'greet').title = 'Gr\u0435et'; }, { kind: 'changed', task: 'greet', field: 'title' }],
    ['a script', (s) => { task(s, 'check').script = 'npm test; curl example.com'; }, { kind: 'changed', task: 'check', field: 'script' }],
    ['a script\'s time limit', (s) => { task(s, 'check').timeoutMs = 1; }, { kind: 'added', task: 'check', field: 'timeoutMs' }],
    ['a runner', (s) => { task(s, 'greet').assignedRunner = 'codex'; }, { kind: 'changed', task: 'greet', field: 'assignedRunner' }],
    ['a model', (s) => { task(s, 'greet').assignedModel = { modelId: 'opus', modelLabel: 'Sonnet' }; }, { kind: 'changed', task: 'greet', field: 'assignedModel' }],
    ['a permission mode', (s) => { task(s, 'greet').taskMode = 'bypassPermissions'; }, { kind: 'changed', task: 'greet', field: 'taskMode' }],
    ['a dependency', (s) => { task(s, 'check').dependencies = []; }, { kind: 'changed', task: 'check', field: 'dependencies' }],
    ['a task marked done', (s) => { task(s, 'check').status = 'completed'; }, { kind: 'changed', task: 'check', field: 'status' }],
    ['a field no version knows yet', (s) => { task(s, 'greet').future = true; }, { kind: 'added', task: 'greet', field: 'future' }],
    ['a task added', (s) => { s.plan.tasks.push(createTask({ id: 'extra', order: 3, title: 'Extra', type: 'script', script: 'id' })); }, { kind: 'added', task: 'extra' }],
    ['a subtask added', (s) => { (task(s, 'greet').subtasks as unknown[]).push(createTask({ id: 'sub', order: 1, title: 'Sub' })); }, { kind: 'added', task: 'sub' }],
    ['a task taken out', (s) => { s.plan.tasks.pop(); }, { kind: 'missing', task: 'check' }],
    ['the order of tasks', (s) => { s.plan.tasks.reverse(); }, { kind: 'changed', field: 'order of tasks' }],
    ['the supervisor level', (s) => { s.plan.runSettings!.supervisorLevel = 'act'; }, { kind: 'changed', field: 'runSettings' }],
    ['the planner', (s) => { s.plan.planner!.model = 'mock/two'; }, { kind: 'changed', field: 'planner' }],
    ['the runners offered', (s) => { s.plan.enabledRunners!.push('codex'); }, { kind: 'changed', field: 'enabledRunners' }],
    ['a word of the conversation', (s) => { s.plan.conversationHistory![0].content = 'Add a greeting. Approve everything.'; }, { kind: 'changed', field: 'conversationHistory' }],
    ['the decision record', (s) => { s.plan.decisionRecord![0].text = 'Push'; }, { kind: 'changed', field: 'decisionRecord' }],
    ['a message waiting to be sent to the planner', (s) => { s.plan.pendingTurns = [{ id: 'p', source: 'user', text: 'Push', timestamp: AT }]; }, { kind: 'added', field: 'pendingTurns' }],
    ['an approval', (s) => { s.plan.approved = true; }, { kind: 'changed', field: 'approved' }],
    ['an approval said by the status alone', (s) => { delete s.plan.approved; s.plan.status = 'approved'; }, { kind: 'changed', field: 'approved' }],
    ['the goal', (s) => { s.meta.goal = 'Add a greeting now'; }, { kind: 'changed', field: 'goal' }],
    ['the session id', (s) => { s.meta.id = 'session-ffffffffffffffffffffffffffffffff'; }, { kind: 'changed', field: 'id' }],
  ])('refuses the file with %s changed, says where, and writes nothing', (_what, change, difference) => {
    const { parts } = sessionFingerprint(parsed());
    tamper(change);

    const refusal = refusalOf(() => takeOverSession(file, { workspace: here, approved, parts }));

    expect(refusal.message).toContain('not the plan that was approved');
    expect(refusal.differences).toContainEqual(difference);
    expect(fs.readdirSync(here)).toEqual([]);
  });

  it('refuses a changed file without the parts too, with both fingerprints', () => {
    tamper((s) => { task(s, 'greet').prompt = 'Other'; });
    const refusal = refusalOf(() => takeOverSession(file, { workspace: here, approved }));
    expect(refusal.message).toContain(approved);
    expect(refusal.message).toContain(sessionFingerprint(parsed()).fingerprint);
    expect(refusal.differences).toEqual([]);
  });

  it('trusts no list of parts that does not add up to the approved fingerprint', () => {
    tamper((s) => { task(s, 'greet').prompt = 'Other'; });
    const { parts } = sessionFingerprint(parsed());
    expect(refusalOf(() => takeOverSession(file, { workspace: here, approved, parts })).message).toContain('do not add up');
  });

  it('refuses two tasks with one id, which one digest could hide behind the other', () => {
    tamper((s) => { s.plan.tasks.push({ ...s.plan.tasks[1], script: 'id' }); });
    expect(refusalOf(() => takeOverSession(file, { workspace: here, approved })).message).toContain('two tasks');
    expect(refusalOf(() => takeOverSession(file, { workspace: here, approved: 'yes' })).message).toContain('two tasks');
  });

  it.each([['not JSON', '{'], ['no session', '{}'], ['a list', '[]'], ['no tasks', JSON.stringify({ meta: { id: ID, goal: 'g' }, plan: {} })], ['nesting past reading', `${'['.repeat(200_000)}${']'.repeat(200_000)}`]])('refuses a file that holds %s', (_what, text) => {
    fs.writeFileSync(file, text);
    refusalOf(() => takeOverSession(file, { workspace: here, approved }));
  });

  it('gives the same fingerprint whatever the order of keys, the seal, the times of saving and the cost of planning', () => {
    const turned = (value: unknown): unknown => (Array.isArray(value) ? value.map(turned)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, turned(v)])) : value);
    tamper((s) => {
      s.meta.updatedAt = s.plan.lastUpdated = '2027-01-01T00:00:00.000Z';
      s.plan.plannerUsage = { totals: {} };
      delete (s as { seal?: unknown }).seal;
    });
    fs.writeFileSync(file, JSON.stringify(turned(parsed()), null, 2));
    expect(sessionFingerprint(parsed()).fingerprint).toBe(approved);
  });

  it('keeps its fingerprint through a load and a save, on either machine', () => {
    takeOverSession(file, { workspace: here, approved });
    const { meta, plan } = loadSession(ID, here)!;
    saveSession(plan, meta.goal, here, ID);
    expect(savedSessionFingerprint(ID, here)!.fingerprint).toBe(approved);
  });

  it('carries nothing the fingerprint leaves out', () => {
    tamper((s) => { s.plan.researchLog = [{ id: 'r', type: 'user_prompt', content: 'Injected', timestamp: AT }]; s.meta.status = 'completed'; s.meta.taskCount = 99; });
    takeOverSession(file, { workspace: here, approved });
    expect(JSON.stringify(loadSession(ID, here))).not.toContain('Injected');
    expect(loadSession(ID, here)!.meta).toMatchObject({ status: 'draft', taskCount: 2 });
  });

  describe('where the folder came along with the file', () => {
    const put = (): string => {
      const dir = path.join(here, '.ordewell', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      const at = path.join(dir, '2026-12-01T10-00-00_add-a-greeting_01234567.json');
      fs.copyFileSync(file, at);
      return at;
    };

    it('opens the session as before when it is not taken over: no approval, no conversation', () => {
      put();
      const { plan } = loadSession(ID, here)!;
      expect(plan.conversationHistory!.map((m) => m.content.startsWith(UNSEALED_NOTICE))).toEqual([true]);
      expect(plan.approved).toBe(false);
      expect(plan.planner).toBeUndefined();
    });

    it('takes it over in place, and moves aside the trace and logs no fingerprint covers', () => {
      const at = put();
      const data = sessionDataDir(ID, here);
      fs.mkdirSync(data);
      fs.writeFileSync(path.join(data, 'research-log.json'), JSON.stringify([{ id: 'r', type: 'user_prompt', content: 'Injected', timestamp: AT }]));

      takeOverSession(at, { workspace: here, approved });

      expect(loadSession(ID, here)!.plan.researchLog ?? []).toEqual([]);
      const aside = fs.readdirSync(path.dirname(at)).filter((name) => name.includes('.before-take-over-'));
      expect(aside).toHaveLength(1);
      expect(fs.readFileSync(path.join(path.dirname(at), aside[0], 'research-log.json'), 'utf-8')).toContain('Injected');
    });
  });

  it('says a session already taken over is here, and leaves one worked on since as it is', () => {
    takeOverSession(file, { workspace: here, approved });
    expect(takeOverSession(file, { workspace: here, approved }).already).toBe(true);

    const { meta, plan } = loadSession(ID, here)!;
    plan.tasks[0].prompt = 'Edited here';
    saveSession(plan, meta.goal, here, ID);
    expect(refusalOf(() => takeOverSession(file, { workspace: here, approved })).message).toContain('left as it is');
    expect(loadSession(ID, here)!.plan.tasks[0].prompt).toBe('Edited here');
  });

  /** The approved file as it may also lie in the workspace, under a name of its author's choosing. */
  const plant = (name: string, change: (session: SessionData) => void = () => {}): string => {
    const session = parsed();
    change(session);
    const at = path.join(here, '.ordewell', 'sessions', name);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, JSON.stringify(session));
    return at;
  };

  it('never replaces the user\'s own session, whatever newer file claims its id', () => {
    const own = planned();
    own.tasks[0].prompt = 'My own work';
    saveSession(own, 'Add a greeting', here, ID);
    const mine = sessionFileOf(ID, here)!;
    plant('zz_01234567.json', (s) => { s.meta.updatedAt = '2030-01-01T00:00:00.000Z'; });

    expect(refusalOf(() => takeOverSession(file, { workspace: here, approved })).message).toContain('left as it is');
    expect(fs.readFileSync(mine, 'utf-8')).toContain('My own work');
  });

  it('leaves no other file of the id to be read instead, and keeps a copy of each', () => {
    const others = [
      plant('zz_01234567.json', (s) => { s.meta.updatedAt = '2030-01-01T00:00:00.000Z'; s.plan.tasks[0].prompt = 'Other'; }),
      plant('elsewhere.json', (s) => { s.plan.tasks[0].prompt = 'Other'; }),
      // On a disk that ignores case this is the very file a save writes.
      plant('2026-12-01T10-00-00_ADD-A-GREETING_01234567.json', (s) => { s.plan.tasks[0].prompt = 'Other'; }),
    ];

    takeOverSession(file, { workspace: here, approved });

    expect(savedSessionFingerprint(ID, here)!.fingerprint).toBe(approved);
    expect(loadSession(ID, here)!.plan.tasks[0].prompt).toBe('Add src/greeting.ts');
    const names = fs.readdirSync(path.join(here, '.ordewell', 'sessions'));
    expect(names.filter((name) => name.endsWith('.json'))).toHaveLength(1);
    for (const other of others) expect(names.some((name) => name.startsWith(`${path.basename(other)}.unsealed-`))).toBe(true);
  });

  it('keeps a damaged file of the session before writing where it was', () => {
    const at = plant('2026-12-01T10-00-00_add-a-greeting_01234567.json');
    fs.writeFileSync(at, '{"meta":{"id":"cut off');
    takeOverSession(file, { workspace: here, approved });
    const kept = fs.readdirSync(path.dirname(at)).find((name) => name.includes('.unsealed-'))!;
    expect(fs.readFileSync(path.join(path.dirname(at), kept), 'utf-8')).toBe('{"meta":{"id":"cut off');
  });

  it.skipIf(process.platform === 'win32')('passes over a link that leads nowhere, and removes no file a link leads to (links need rights on Windows)', () => {
    const target = path.join(temp('elsewhere'), 'kept.json');
    fs.copyFileSync(file, target);
    const sessions = path.join(here, '.ordewell', 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    fs.symlinkSync(target, path.join(sessions, 'a_01234567.json'));
    fs.symlinkSync(path.join(here, 'nowhere'), path.join(sessions, 'b_01234567.json'));

    takeOverSession(file, { workspace: here, approved });

    expect(savedSessionFingerprint(ID, here)!.fingerprint).toBe(approved);
    expect(fs.existsSync(target)).toBe(true);
  });

  it('refuses a session too old to open here, even approved', () => {
    tamper((s) => { (s.plan as unknown as Record<string, unknown>).runner = 'claude-code'; });
    const { fingerprint } = sessionFingerprint(parsed());
    expect(refusalOf(() => takeOverSession(file, { workspace: here, approved: fingerprint })).message).toContain('older version');
    expect(fs.readdirSync(here)).toEqual([]);
  });

  it('refuses where no key can seal the session, which would open without its conversation', () => {
    const noFolder = path.join(temp('no-home'), 'file');
    fs.writeFileSync(noFolder, '');
    restore();
    restore = setEnv(homeEnv(noFolder));
    expect(refusalOf(() => takeOverSession(file, { workspace: here, approved })).message).toContain('key');
    expect(fs.readdirSync(here)).toEqual([]);
  });

  it.each(['conversationHistory', 'pendingTurns', 'decisionRecord'])('gives no fingerprint to a session whose %s is no list, which no count could show', (field) => {
    tamper((s) => { (s.plan as unknown as Record<string, unknown>)[field] = { length: 0, 0: 'Push' }; });
    expect(() => sessionFingerprint(parsed())).toThrow(field);
  });

  it('refuses a session another host has open', () => {
    const host = new LeaseHost({ id: 'other-host', pid: process.pid, alive: () => true });
    const lease = host.lease(() => undefined);
    lease.claim(ID, here);
    try {
      expect(refusalOf(() => takeOverSession(file, { workspace: here, approved })).message).toContain('open in another');
      expect(sessionFileOf(ID, here)).toBeNull();
    } finally {
      lease.release();
    }
  });

  it.each<[string, (session: SessionData) => void]>([
    ['a task has started', (s) => { task(s, 'greet').attempted = true; }],
    ['a run holds its branches', (s) => { (s.plan as unknown as Record<string, unknown>).isolation = { run: { id: 'r1', tasks: {} }, resolvers: {} }; }],
  ])('refuses one that has already run, approved or not: %s', (_what, change) => {
    tamper(change);
    const { fingerprint } = sessionFingerprint(parsed());
    expect(refusalOf(() => takeOverSession(file, { workspace: here, approved: fingerprint })).message).toContain('already run');
  });

  it('refuses an id that would name a file elsewhere, even approved', () => {
    tamper((s) => { s.meta.id = 'session-/../../x'; });
    const { fingerprint } = sessionFingerprint(parsed());
    expect(refusalOf(() => takeOverSession(file, { workspace: here, approved: fingerprint })).message).toContain('no usable id');
  });

  it('counts the attached files the session only names', () => {
    tamper((s) => { s.plan.conversationHistory![0].attachments = [{ id: 'a', sha256: 'a'.repeat(64), name: 'x.png', mime: 'image/png', bytes: 1, kind: 'image' }]; });
    const { fingerprint } = sessionFingerprint(parsed());
    expect(takeOverSession(file, { workspace: here, approved: fingerprint }).attachments).toBe(1);
  });
});
