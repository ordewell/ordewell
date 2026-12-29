import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { patient } from '@ordewell/core/testing';
import { aiTask, Headless, submits } from './headlessKit';

let ordewell: Headless;
beforeAll(async () => { ordewell = await Headless.start(); }, patient(60_000));
afterAll(() => ordewell?.stop(), patient(30_000));

describe('a planner that asks, with no terminal', () => {
  const asks = { text: 'Which database: SQLite or Postgres?' };

  it('ends with a status of its own, and takes the answer later, after a restart, saying what the planner replied', async () => {
    const cwd = ordewell.workspace('asked');
    const later = [{ text: 'And which port?' }, submits([aiTask('store', 1)], 'SQLite on 5432 it is.')];
    const goal = ordewell.goal('asked', [asks, ...later]);

    const asked = await ordewell.run(cwd, ['plan', '--goal', goal]);
    expect(asked, asked.stderr).toMatchObject({ code: 3 });
    expect(asked.stdout).toContain(asks.text);
    expect(asked.stderr).toMatch(/ordewell plan --reply "<answer>" --session-id \S+`/);

    await ordewell.restart();
    // A planner started again reads the goal again, where the stand-in finds its turns.
    ordewell.goal('asked', later);
    const again = await ordewell.run(cwd, ['plan', '--reply', 'SQLite', '--json']);
    expect(again, again.stderr).toMatchObject({ code: 3 });
    expect(JSON.parse(again.stdout)).toMatchObject({ awaitsAnswer: true, message: 'And which port?', tasks: [] });

    const planned = await ordewell.run(cwd, ['plan', '--reply', '5432']);
    expect(planned, planned.stderr).toMatchObject({ code: 0 });
    expect(planned.stdout).toContain('SQLite on 5432 it is.');
    expect(planned.stdout).toContain('Write store');
  }, patient(120_000));

  it('still takes piped answers, in the first command and in a reply', async () => {
    const cwd = ordewell.workspace('piped');
    const goal = ordewell.goal('piped', [asks, { text: 'And which port?' }, submits([aiTask('store', 1)])]);
    const planned = await ordewell.run(cwd, ['plan', '--goal', goal], { input: 'SQLite\n5432\n' });
    expect(planned, planned.stderr).toMatchObject({ code: 0 });
    expect(planned.stdout).toContain('Write store');
  }, patient(60_000));
});
