import { describe, expect, it } from 'vitest';
import { needsYou } from '../../plan-utils';
import type { EscalationKind } from '../../services/escalations';

const waits = (...kinds: EscalationKind[]) => kinds.map((kind) => ({ kind }));

describe('needsYou', () => {
  it('counts every escalation, a task\'s and the run\'s own', () => {
    expect(needsYou(waits('approval', 'merge-all', 'planner'))).toEqual({ count: 3 });
  });

  it.each(['failed', 'out-of-rounds', 'blocked-run'] as const)('says so when one of them is a failure (%s)', (kind) => {
    expect(needsYou(waits('input', kind))).toEqual({ count: 2, failed: true });
  });

  it('is nothing when nothing waits, or when an older daemon sends no list', () => {
    expect(needsYou([])).toBeNull();
    expect(needsYou(undefined)).toBeNull();
  });
});
