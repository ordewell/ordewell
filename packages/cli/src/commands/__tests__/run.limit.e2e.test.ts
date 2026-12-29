import { existsSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { patient } from '@ordewell/core/testing';
import { aiTask, cue, Headless, limitInThreeHours, submits } from './headlessKit';

let ordewell: Headless;
beforeAll(async () => { ordewell = await Headless.start(); }, patient(60_000));
afterAll(() => ordewell?.stop(), patient(30_000));

/** Far less than any wait for a reset: a run still followed by then is one that idles. */
const SOON = { timeout: patient(20_000) };

describe('ordewell run --unattended --stop-on-limit', () => {
  it('ends on a limit whose reset is known with a status of its own and the reset time, and the run goes on later where it stood', async () => {
    const { says, resetsAt } = limitInThreeHours();
    const cwd = ordewell.workspace('known');
    const goal = ordewell.goal('known', [submits([
      aiTask('half', 1, { prompt: `Write both halves. ${cue({ write: { 'half.txt': 'the first half\n' }, limit: says })}` }),
      aiTask('after', 2, { dependencies: ['half'], prompt: `Write the rest. ${cue({ write: { 'after.txt': 'the rest\n' } })}` }),
      aiTask('beside', 3, { prompt: `Write beside them. ${cue({ write: { 'beside.txt': 'done beside\n' } })}` }),
    ])]);
    expect(await ordewell.run(cwd, ['plan', '--goal', goal])).toMatchObject({ code: 0 });

    const stopped = await ordewell.run(cwd, ['run', '--unattended', '--stop-on-limit', '--json'], SOON);
    expect(stopped, stopped.stderr).toMatchObject({ code: 4 });
    expect(JSON.parse(stopped.stdout)).toMatchObject({ outcome: 'limit', limit: { resetsAt, runners: [{ runner: 'claude-code', resetsAt }] } });
    expect(stopped.stderr).toMatch(/Claude Code's usage limit is used up until .*\d/);

    // What the cut attempt wrote is kept, and continues in its own session, here after a restart.
    await ordewell.restart();
    await ordewell.resumeToTheEnd(cwd);
    const merged = await ordewell.run(cwd, ['merge', '--yes'], SOON);
    expect(merged, merged.stderr).toMatchObject({ code: 0 });
    expect(['half.txt', 'after.txt', 'beside.txt'].filter((file) => !existsSync(join(cwd, file)))).toEqual([]);
  }, patient(150_000));
});
