import { describe, expect, it } from 'vitest';
import { createTask, type Verdict } from '../../models/Task';
import { runHeldDetail, runHolds, runHoldsKey, standingBlock, standingWords } from '../runHolds';

/**
 * A task that passed but whose work Ordewell stopped before landing waits as a
 * landing git refused does, and the supervisor's line for the run it holds
 * idle says Ordewell stopped, not that git refused (the review of #31, F2).
 */
const PASSED: Verdict = { outcome: 'pass', reason: 'done', checks: [], decidedAt: '2026-12-01T00:00:00Z' };
const waiting = (verdict: Verdict) => [{ ...createTask({ id: 't1', order: 1, title: 'Parser', status: 'awaiting_user', verdict }), awaitingReason: 'landing-failed' as const }];
const detail = (verdict: Verdict) => runHeldDetail(runHolds(waiting(verdict), new Map()), (id) => `#1 "${id}"`, () => 'Ordewell');

describe('a run idle behind a landing', () => {
  it('says Ordewell stopped before a crash-owed landing, not that git refused it', () => {
    const line = detail({ ...PASSED, landingCutShort: true });
    expect(line).not.toContain('git refused');
    expect(line).toContain('Ordewell stopped before');
  });

  it('still says git refused a landing it refused', () => {
    expect(detail(PASSED)).toContain('waiting on a landing git refused');
  });

  it('tells the two apart in the key that decides whether the supervisor is told again', () => {
    expect(runHoldsKey(runHolds(waiting({ ...PASSED, landingCutShort: true }), new Map()))).not.toBe(runHoldsKey(runHolds(waiting(PASSED), new Map())));
  });

  it('names the repo a landing stopped on for not declaring it, not that git refused it (ADR-0014)', () => {
    const line = detail({ ...PASSED, undeclaredWrites: ['web'] });
    expect(line).not.toContain('git refused');
    expect(line).toContain('waiting on its kept work, which did not land: it wrote web, which is not among its repos');
    expect(standingWords(standingBlock(waiting({ ...PASSED, undeclaredWrites: ['web'] }), new Map(), 't1')!.block)).toContain('it wrote web');
    expect(runHoldsKey(runHolds(waiting({ ...PASSED, undeclaredWrites: ['web'] }), new Map()))).not.toBe(runHoldsKey(runHolds(waiting(PASSED), new Map())));
  });
});
