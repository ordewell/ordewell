import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ErrorBody, ResumeRunResponse } from '@ordewell/core';
import { daemonHarness, task } from './daemonHarness';

/**
 * POST /api/plans/:id/resume-run (ADR-0081): the user's Resume run, as the
 * seam's `resume_run` answers it, with what it did in a shape a surface shows
 * without parsing the line.
 */

type Harness = ReturnType<typeof daemonHarness>;

let harness: Harness;
afterEach(() => harness?.session.destroy());

describe('POST /resume-run', () => {
  it('runs resume_run as the user and answers its line and result', async () => {
    harness = daemonHarness();
    harness.load([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })]);
    const execute = vi.spyOn(harness.session, 'execute');

    const res = await harness.post('resume-run');

    expect(res.status).toBe(200);
    expect(execute).toHaveBeenCalledWith({ command: 'resume_run' }, { kind: 'user' });
    expect(await res.json()).toEqual({
      message: expect.stringContaining('The run started'),
      result: { landed: [], continued: [], started: [{ id: 't1', ref: '#1', title: 'Task t1' }, { id: 't2', ref: '#2', title: 'Task t2' }], left: [] },
    } satisfies ResumeRunResponse);
    await vi.waitFor(() => expect(harness.runners.map((r) => r.taskId)).toEqual(['t1']));
  });

  it('answers no_plan for a session with no plan, as Execute does', async () => {
    harness = daemonHarness();

    const res = await harness.post('resume-run');

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'no_plan' } satisfies Partial<ErrorBody>);
  });
});
