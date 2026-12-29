import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { patient } from '@ordewell/core/testing';
import { aiTask, cue, Headless, submits } from './headlessKit';

let ordewell: Headless;
beforeAll(async () => {
  ordewell = await Headless.start();
  await ordewell.run(ordewell.root, ['supervisor', 'act']);
}, patient(90_000));
afterAll(() => ordewell?.stop(), patient(30_000));

const SOON = { timeout: patient(25_000) };

describe('ordewell run --unattended --stop-on-limit at Act', () => {
  it('ends on a limit with no reset time, which Act would try again for ever, says that nobody knows it, and goes on later', async () => {
    const cwd = ordewell.workspace('unknown');
    const goal = ordewell.goal('unknown', [submits([aiTask('half', 1, { prompt: `Write. ${cue({ limit: "You've hit your session limit." })}` })])]);
    expect(await ordewell.run(cwd, ['plan', '--goal', goal])).toMatchObject({ code: 0 });

    const stopped = await ordewell.run(cwd, ['run', '--unattended', '--stop-on-limit', '--json'], SOON);
    expect(stopped, stopped.stderr).toMatchObject({ code: 4 });
    expect(JSON.parse(stopped.stdout)).toMatchObject({ outcome: 'limit', limit: { resetsAt: null, runners: [{ runner: 'claude-code', name: 'Claude Code', resetsAt: null }] }, stopped: [] });
    expect(stopped.stderr).toContain('Claude Code\'s usage limit is used up, and it did not say until when.');

    await ordewell.resumeToTheEnd(cwd);
    expect(JSON.parse((await ordewell.run(cwd, ['plan', '--json'])).stdout)).toMatchObject({ tasks: [{ status: 'completed' }] });
  }, patient(120_000));
});
