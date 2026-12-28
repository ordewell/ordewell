import { describe, expect, it } from 'vitest';
import type { Task, Verdict } from '../Task';
import { landingStop } from '../LandingStop';

const verdict = (marks: Partial<Verdict> = {}): Verdict => ({ outcome: 'pass', reason: 'done', checks: [], decidedAt: '', ...marks });
const waiting = (marks: Partial<Verdict> = {}): Pick<Task, 'status' | 'awaitingReason' | 'verdict'> => ({ status: 'awaiting_user', awaitingReason: 'landing-failed', verdict: verdict(marks) });

describe('landingStop', () => {
  it.each([
    [{}, { cause: 'git-refused' }],
    [{ undeclaredWrites: [], lostSnapshotWrites: [] }, { cause: 'git-refused' }],
    [{ landingCutShort: true }, { cause: 'cut-short' }],
    [{ undeclaredWrites: ['web'] }, { cause: 'undeclared', repos: ['web'] }],
    [{ lostSnapshotWrites: ['web'] }, { cause: 'lost-write', repos: ['web'] }],
    [{ landingCutShort: true, lostSnapshotWrites: ['web'] }, { cause: 'cut-short', later: { cause: 'lost-write', repos: ['web'] } }],
  ] as const)('reads %j', (marks, stop) => {
    expect(landingStop(waiting(marks as Partial<Verdict>))).toEqual(stop);
  });

  it('is nothing for a task whose landing does not wait, whatever its verdict still says', () => {
    const marks = { landingCutShort: true, undeclaredWrites: ['web'] } as const;
    expect(landingStop({ ...waiting(marks as unknown as Partial<Verdict>), awaitingReason: 'conflict' })).toBeUndefined();
    expect(landingStop({ ...waiting(marks as unknown as Partial<Verdict>), status: 'in_progress' })).toBeUndefined();
  });

  it('is git\'s refusal for a wait with no verdict kept', () => {
    expect(landingStop({ status: 'awaiting_user', awaitingReason: 'landing-failed', verdict: undefined })).toEqual({ cause: 'git-refused' });
  });
});
