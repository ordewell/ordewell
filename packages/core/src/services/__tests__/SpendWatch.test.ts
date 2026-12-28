import { describe, expect, it } from 'vitest';
import type { ChildTaskCounts } from '../../models/Delegation';
import { SpendWatch } from '../SpendWatch';

const M = 1_000_000;
const counts = (completed: number, pending: number, over: Partial<ChildTaskCounts> = {}): ChildTaskCounts => ({ completed, pending, running: 0, waiting: 0, failed: 0, skipped: 0, ...over });

describe('what a delegated task\'s spending says of it (ADR-0057 R4)', () => {
  it('tells once of a subplanner that spent 164M of 200M tokens with 2 of 12 tasks finished', () => {
    const watch = new SpendWatch();
    expect(watch.trouble('d', { spent: 164 * M, limit: 200 * M, estimated: false }, counts(2, 6, { running: 4 }))).toBe('164M of its 200M tokens are spent with 2 of 12 tasks finished');
    expect(watch.trouble('d', { spent: 170 * M, limit: 200 * M, estimated: false }, counts(2, 6, { running: 4 }))).toBeUndefined();
  });

  it('says nothing while its tasks keep up with its spending, or before half is spent', () => {
    const watch = new SpendWatch();
    expect(watch.trouble('d', { spent: 90 * M, limit: 200 * M, estimated: false }, counts(0, 12))).toBeUndefined();
    expect(watch.trouble('d', { spent: 120 * M, limit: 200 * M, estimated: false }, counts(4, 8))).toBeUndefined();
  });

  it('tells of one far ahead of its tasks from half on, and again as it comes close to its limit', () => {
    const watch = new SpendWatch();
    expect(watch.trouble('d', { spent: 100 * M, limit: 200 * M, estimated: false }, counts(2, 8))).toContain('100M of its 200M');
    expect(watch.trouble('d', { spent: 159 * M, limit: 200 * M, estimated: false }, counts(2, 8))).toBeUndefined();
    expect(watch.trouble('d', { spent: 160 * M, limit: 200 * M, estimated: false }, counts(8, 2))).toContain('160M of its 200M');
  });

  it('counts a plan with no tasks yet as none finished, and leaves skipped tasks out', () => {
    expect(new SpendWatch().trouble('d', { spent: 5 * M, limit: 10 * M, estimated: true }, undefined)).toBe('≈5M of its 10M tokens are spent and it has no tasks yet');
    expect(new SpendWatch().trouble('d', { spent: 9 * M, limit: 10 * M, estimated: false }, counts(3, 0, { skipped: 5 }))).toBeUndefined();
  });

  it('measures afresh against a raised limit, and says nothing without one', () => {
    const watch = new SpendWatch();
    watch.trouble('d', { spent: 9 * M, limit: 10 * M, estimated: false }, counts(1, 9));
    expect(watch.trouble('d', { spent: 9 * M, limit: 30 * M, estimated: false }, counts(1, 9))).toBeUndefined();
    expect(watch.trouble('d', { spent: 15 * M, limit: 30 * M, estimated: false }, counts(1, 9))).toContain('15M of its 30M');
    expect(watch.trouble('e', { spent: 15 * M, limit: 0, estimated: false }, counts(1, 9))).toBeUndefined();
    expect(watch.trouble('f', undefined, counts(1, 9))).toBeUndefined();
  });
});
