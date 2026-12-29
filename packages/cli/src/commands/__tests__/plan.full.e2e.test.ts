import { readdirSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { patient } from '@ordewell/core/testing';
import { aiTask, Headless, submits } from './headlessKit';

let ordewell: Headless;
beforeAll(async () => { ordewell = await Headless.start(); }, patient(60_000));
afterAll(() => ordewell?.stop(), patient(30_000));

const BRIEF = 'Read the parser first.\n\nThen write the notes, one line for each rule.';
const SCRIPT = 'set -e\necho one\necho two';

describe('ordewell plan --full and --json, with no terminal', () => {
  it('prints what a person approves: every brief, agent, model, dependency and script, whole', async () => {
    const cwd = ordewell.workspace('full');
    const goal = ordewell.goal('full', [submits([
      aiTask('notes', 1, { title: 'Write the notes', prompt: BRIEF }),
      { id: 'check', order: 2, title: 'Check them', description: 'Check them', type: 'script', script: SCRIPT, dependencies: ['notes'], sliceType: 'AFK' },
    ])]);

    const planned = await ordewell.run(cwd, ['plan', '--goal', goal, '--full']);

    expect(planned, planned.stderr).toMatchObject({ code: 0 });
    for (const line of [...BRIEF.split('\n'), ...SCRIPT.split('\n')].filter(Boolean)) expect(planned.stdout).toContain(line);
    expect(planned.stdout).toMatch(/Agent: +Claude Code/);
    expect(planned.stdout).toMatch(/Waits for: +1\b/);

    expect(planned.stdout).toMatch(/Planner: +Claude Code/);
    expect(planned.stdout).toMatch(/Conversation: +[1-9]\d* messages/);

    // Later, or in another job on the same files: the saved plan, whole, as text and as the one JSON document on stdout.
    const [again, json] = await Promise.all([ordewell.run(cwd, ['plan', '--full']), ordewell.run(cwd, ['plan', '--json'])]);
    expect(again, again.stderr).toMatchObject({ code: 0 });
    expect(planned.stdout).toContain(again.stdout.trim());
    expect(json, json.stderr).toMatchObject({ code: 0 });
    expect(JSON.parse(json.stdout)).toMatchObject({ approved: false, tasks: [{ number: '1', prompt: BRIEF, assignedRunner: 'claude-code' }, { number: '2', script: SCRIPT, waitsFor: ['1'] }] });
  }, patient(90_000));

  it('gives the fingerprint a take-over asks for, right after planning and after a reply', async () => {
    const cwd = ordewell.workspace('approved');
    const goal = ordewell.goal('approved', [submits([aiTask('notes', 1)]), { text: 'One task is enough.' }]);
    const fingerprintIn = (printed: string) => /^Fingerprint: (ow1-[0-9a-f]{64})$/m.exec(printed)?.[1];

    const planned = await ordewell.run(cwd, ['plan', '--goal', goal, '--full']);
    const id = /^Session: (\S+)$/m.exec(planned.stdout)?.[1] ?? '';
    const first = await ordewell.run(cwd, ['sessions', 'fingerprint', id]);
    expect(fingerprintIn(planned.stdout), planned.stderr).toBe(first.stdout.trim());

    const replied = await ordewell.run(cwd, ['plan', '--reply', 'Is one enough?', '--session-id', id, '--json']);
    const second = await ordewell.run(cwd, ['sessions', 'fingerprint', id]);
    const { fingerprint, carries } = JSON.parse(replied.stdout);
    expect(fingerprint).toBe(second.stdout.trim());
    expect(fingerprint).not.toBe(first.stdout.trim());
    expect(JSON.stringify(carries.session.conversationHistory)).toContain('Is one enough?');
    expect((await ordewell.run(cwd, ['plan', '--full'])).stdout).toContain('| Is one enough?');

    const sessions = join(cwd, '.ordewell', 'sessions');
    const file = join(sessions, readdirSync(sessions).find((name) => name.endsWith('.json')) ?? '');
    const taken = await ordewell.run(ordewell.workspace('elsewhere'), ['sessions', 'take-over', file, '--approved', fingerprint]);
    expect(taken, taken.stderr).toMatchObject({ code: 0 });
  }, patient(120_000));
});
