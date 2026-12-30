import { writeFileSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { patient } from '@ordewell/core/testing';
import { aiTask, cue, Headless, limitInThreeHours, submits } from './headlessKit';

let ordewell: Headless;
beforeAll(async () => { ordewell = await Headless.start(); }, patient(60_000));
afterAll(() => ordewell?.stop(), patient(30_000));

const SOON = { timeout: patient(25_000) };
const RUN = ['run', '--unattended', '--stop-on-limit', '--json'];

describe('ordewell run --unattended --stop-on-limit with a subplanner', () => {
  it('ends when the subplanner\'s own plan stands still on the limit, though its task reads as running, and names what continues it', async () => {
    const { says, resetsAt } = limitInThreeHours();
    const cwd = ordewell.workspace('below');
    const reset = join(ordewell.root, 'reset');
    const inside = ordewell.goal('below-inside', [
      submits([aiTask('deep', 1, { prompt: `Write. ${cue({ limit: says, limitUntil: reset })}` })]),
      // Told of the limit, then continued twice: its task goes on by itself.
      { text: 'It waits for the reset.' }, { text: 'Going on.' }, { text: 'Going on.' },
      { calls: [['task_complete', { status: 'done', summary: 'Written.', commit: { subject: 'Write it' } }]] },
    ]);
    const goal = ordewell.goal('below', [submits([
      { id: 'part', order: 1, title: 'The part', description: 'The part', type: 'delegated', goal: inside, protectedPaths: ['tests/'], sliceType: 'AFK', dependencies: [] },
      aiTask('check', 2, { title: 'Check it', dependencies: ['part'], readOnly: true }),
    ])]);
    const planned = await ordewell.run(cwd, ['plan', '--goal', goal]);
    expect(planned, planned.stderr).toMatchObject({ code: 0 });

    const stopped = await ordewell.run(cwd, RUN, SOON);
    expect(stopped, stopped.stderr).toMatchObject({ code: 4 });
    expect(JSON.parse(stopped.stdout)).toMatchObject({ outcome: 'limit', limit: { resetsAt }, stopped: ['1'] });
    expect(stopped.stderr).toContain('`ordewell continue 1 "<message>"` carries it on.');

    // Continued before the reset, its task never starts and is paused on nothing: the limit alone still keeps the run standing.
    expect(await ordewell.run(cwd, ['continue', '1', 'Go on.'], SOON)).toMatchObject({ code: 0 });
    const early = await ordewell.run(cwd, RUN, SOON);
    expect(early, early.stderr).toMatchObject({ code: 4 });
    expect(JSON.parse(early.stdout)).toMatchObject({ limit: { resetsAt }, stopped: ['1'] });

    // The limit resets, and a later job goes on with the same files.
    writeFileSync(reset, '');
    await ordewell.restart();
    expect(await ordewell.run(cwd, ['continue', '1', 'The limit has reset: go on.'], SOON)).toMatchObject({ code: 0 });
    const done = await ordewell.run(cwd, RUN, SOON);
    expect(done, done.stderr).toMatchObject({ code: 0 });
    expect(JSON.parse(done.stdout)).toMatchObject({ outcome: 'done', summary: { total: 2, completed: 2 } });
  }, patient(180_000));
});
