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
});
