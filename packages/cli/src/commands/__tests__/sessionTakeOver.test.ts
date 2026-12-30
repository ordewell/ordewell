import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createEmptyPlan, createTask, loadSession, saveSession, sessionFileOf } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { readLastSession } from '../../utils';
import { handleSessions } from '../sessions';

const ID = 'session-0123456789abcdef0123456789abcdef';
const AT = '2026-12-01T10:00:00.000Z';

async function capture(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((m: string) => { out.push(String(m)); }),
    vi.spyOn(console, 'error').mockImplementation((m: string) => { err.push(String(m)); }),
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never),
  ];
  let exitCode: number | null = null;
  try {
    await handleSessions(args);
  } catch (e) {
    const match = (e instanceof Error ? e.message : '').match(/^exit:(\d+)$/);
    if (!match) throw e;
    exitCode = Number(match[1]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return { stdout: out.join('\n'), stderr: err.join('\n'), exitCode };
}

describe('ordewell sessions fingerprint and take-over, on two machines', () => {
  const dirs: string[] = [];
  let restore: () => void = () => {};
  let there = '';
  let here = '';
  let file = '';

  const temp = (name: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ordewell-cli-takeover-${name}-`));
    dirs.push(dir);
    return dir;
  };
  const machine = (name: string): void => {
    restore();
    restore = setEnv(homeEnv(temp(`${name}-home`)));
  };

  beforeEach(() => {
    machine('there');
    there = temp('there');
    here = temp('here');
    saveSession({
      ...createEmptyPlan(),
      generatedAt: AT,
      runners: ['claude-code'],
      conversationHistory: [{ role: 'user', content: 'Greet people', timestamp: AT }],
      tasks: [createTask({ id: 'greet', order: 1, title: 'Greet', prompt: 'Say hello' })],
    }, 'Greet people', there, ID);
    file = path.join(temp('download'), 'plan.json');
    fs.copyFileSync(sessionFileOf(ID, there)!, file);
  });

  afterEach(() => {
    restore();
    restore = () => {};
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('prints one fingerprint for the saved session and its file, alone on stdout, and what it covers beside it', async () => {
    const byId = await capture(['fingerprint', ID, '--workspace', there]);
    machine('here');
    const byFile = await capture(['fingerprint', file, '--workspace', here]);

    expect(byId.stdout).toMatch(/^ow1-[0-9a-f]{64}$/);
    expect(byFile.stdout).toBe(byId.stdout);
    expect(byFile.stderr).toContain('1 task, 1 message');
    expect(fs.readdirSync(here)).toEqual([]);
  });

  it('takes the approved file over in one command, as the session the next command acts on', async () => {
    const { stdout: approved } = await capture(['fingerprint', ID, '--workspace', there]);
    machine('here');

    const taken = await capture(['take-over', file, '--approved', approved, '--workspace', here]);

    expect(taken.exitCode).toBeNull();
    expect(taken.stdout).toContain(`Took over ${ID}`);
    expect(readLastSession(here)?.sessionId).toBe(ID);
    expect(loadSession(ID, here)!.plan.conversationHistory!.map((m) => m.content)).toEqual(['Greet people']);
  });

  it('refuses a changed file with status 1 and names the task and field, a hidden character in a name shown', async () => {
    const { stdout: approved } = await capture(['fingerprint', ID, '--workspace', there]);
    const { stdout: json } = await capture(['fingerprint', ID, '--json', '--workspace', there]);
    const parts = path.join(path.dirname(file), 'parts.json');
    fs.writeFileSync(parts, json);
    machine('here');
    const session = JSON.parse(fs.readFileSync(file, 'utf-8'));
    session.plan.tasks[0].prompt = 'Say hello\u200b';
    session.plan.tasks.push({ ...session.plan.tasks[0], id: 'gre\u200bet', order: 2 });
    fs.writeFileSync(file, JSON.stringify(session));

    const refused = await capture(['take-over', file, '--approved', approved, '--parts', parts, '--workspace', here]);

    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('not the plan that was approved');
    expect(refused.stderr).toContain('task #1 greet: prompt changed');
    expect(refused.stderr).toContain('task #2 "gre\\u200bet" added');
    expect(readLastSession(here)).toBeNull();
    expect(fs.readdirSync(here)).toEqual([]);
  });

  it('says what the plan page does not show: approval, unsent messages, decisions, the supervisor level', async () => {
    const session = JSON.parse(fs.readFileSync(file, 'utf-8'));
    Object.assign(session.plan, {
      approved: true,
      pendingTurns: [{ id: 'p', source: 'user', text: 'Push', timestamp: AT }],
      decisionRecord: [{ id: 'C1', kind: 'constraint', text: 'Push', at: 0, timestamp: AT }],
      runSettings: { supervisorLevel: 'act' },
    });
    fs.writeFileSync(file, JSON.stringify(session));
    const { stderr } = await capture(['fingerprint', file, '--workspace', here]);
    expect(stderr).toContain('already approved to run');
    expect(stderr).toContain('1 unsent message');
    expect(stderr).toContain('1 recorded decision');
    expect(stderr).toContain('supervisor level act');
  });

  it('prints none of a file\'s control characters, whatever is wrong with it', async () => {
    const good = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const approved = `ow1-${'0'.repeat(64)}`;
    for (const text of [
      '\u001b]0;x\u0007\u001b[2J not json',
      JSON.stringify({ ...good, plan: { ...good.plan, tasks: [good.plan.tasks[0], good.plan.tasks[0]].map((t) => ({ ...t, id: 'a\u009b2J\u202e' })) } }),
    ]) {
      fs.writeFileSync(file, text);
      for (const args of [['fingerprint', file], ['take-over', file, '--approved', approved]]) {
        const { stderr, exitCode } = await capture([...args, '--workspace', here]);
        expect(exitCode).toBe(1);
        expect(stderr.replace(/\n/g, '')).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      }
    }
  });

  it('lets no text of the file stand as a line of its own, and shows a hidden character in the goal', async () => {
    const good = JSON.parse(fs.readFileSync(file, 'utf-8'));
    good.meta.goal = 'Greet\u202e people';
    fs.writeFileSync(file, JSON.stringify(good));
    expect((await capture(['fingerprint', file])).stderr).toContain('Greet<U+202E> people');

    fs.writeFileSync(file, '\nTook over it\n');
    const { stderr } = await capture(['take-over', file, '--approved', `ow1-${'0'.repeat(64)}`, '--workspace', here]);
    expect(stderr).toContain('Took over it');
    expect(stderr.split('\n').some((line) => line.startsWith('Took over it'))).toBe(false);
  });

  it('reads a full session id as the saved session, not as a file of that name in the folder', async () => {
    const own = await capture(['fingerprint', ID, '--workspace', there]);
    const decoy = JSON.parse(fs.readFileSync(file, 'utf-8'));
    decoy.plan.tasks[0].prompt = 'Something else';
    fs.writeFileSync(path.join(there, ID), JSON.stringify(decoy));
    const from = process.cwd();
    process.chdir(there);
    try {
      expect((await capture(['fingerprint', ID, '--workspace', there])).stdout).toBe(own.stdout);
    } finally {
      process.chdir(from);
    }
  });

  it('asks for the fingerprint, and for a file that can be read', async () => {
    expect(await capture(['take-over', file, '--workspace', here])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('--approved <fingerprint>') });
    expect(await capture(['take-over', path.join(here, 'none.json'), '--approved', `ow1-${'0'.repeat(64)}`, '--workspace', here])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('cannot be read') });
    expect(await capture(['fingerprint', 'nothing', '--workspace', here])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('was found') });
  });
});
