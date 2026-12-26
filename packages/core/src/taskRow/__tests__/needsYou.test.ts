import { describe, expect, it } from 'vitest';
import { needsYou, onPerson, waitWords } from '../../plan-utils';
import type { EscalationKind } from '../../services/escalations';

const waits = (...kinds: EscalationKind[]) => kinds.map((kind) => ({ kind }));

describe('needsYou', () => {
  it('counts every escalation, a task\'s and the run\'s own', () => {
    expect(needsYou(waits('approval', 'merge-all', 'planner'))).toEqual({ count: 3 });
  });

  it.each(['failed', 'out-of-rounds', 'blocked-run'] as const)('says so when one of them is a failure (%s)', (kind) => {
    expect(needsYou(waits('input', kind))).toEqual({ count: 2, failed: true });
  });

  it('leaves out a failure the planner is on, which asks for nothing', () => {
    expect(needsYou([{ kind: 'failed', withPlanner: true }, { kind: 'input' }])).toEqual({ count: 1 });
    expect(needsYou([{ kind: 'failed', withPlanner: true }])).toBeNull();
    expect(onPerson([{ withPlanner: true }, {}])).toEqual([{}]);
    expect(onPerson(undefined)).toEqual([]);
  });

  it('is nothing when nothing waits, or when an older daemon sends no list', () => {
    expect(needsYou([])).toBeNull();
    expect(needsYou(undefined)).toBeNull();
  });
});

describe('waitWords', () => {
  const guide = (why: string) => ({ why, brief: true as const, recommended: { option: null, reason: 'x' }, effects: {}, afterwards: { byItself: true, text: 'y' } });

  it('says a failure in its guide\'s line, and keeps for the details what that leaves out', () => {
    const reason = 'The script failed: it exited with code 1.\n\nThe end of its error output:\nboom';
    expect(waitWords({ kind: 'failed', options: [], reason, guide: guide('The script failed: it exited with code 1. 2 tasks wait on it.') }))
      .toEqual({ line: 'The script failed: it exited with code 1. 2 tasks wait on it.', more: 'The end of its error output:\nboom' });
    expect(waitWords({ kind: 'failed', options: [], reason: 'It broke.', guide: guide('It broke. 1 task waits on it.') })).toEqual({ line: 'It broke. 1 task waits on it.' });
    expect(waitWords({ kind: 'failed', options: [], reason: 'It broke here first', guide: guide('It broke here…') }).more).toBe('It broke here first');
  });

  it('shows what a runner asks to do, and a question, whole and never behind the details', () => {
    const reason = 'Its runner asks: rm -rf build. Then more.';
    expect(waitWords({ kind: 'approval', options: [{ id: 'allow', label: 'Allow' }], reason, guide: guide('Its runner asks for your permission.') })).toEqual({ line: reason });
    expect(waitWords({ kind: 'checkpoint', options: [], reason, guide: guide('It asks.') })).toEqual({ line: reason });
    expect(waitWords({ kind: 'input', options: [{ id: 'reply', label: 'Reply' }], reason, guide: guide('It waits.') })).toEqual({ line: reason });
  });

  it('says a question, or a person\'s first step, in place of the sentence that says there is one', () => {
    const reply = [{ id: 'reply' as const, label: 'Reply' }];
    expect(waitWords({ kind: 'input', options: reply, reason: 'Waiting for your input.', guide: guide('It waits.'), question: { ask: 'A or B?' } })).toEqual({ line: 'A or B?' });
    expect(waitWords({ kind: 'by-hand', options: [], reason: 'A manual task.', guide: guide('This task is yours to do.'), question: { ask: 'Open it', whole: '1. Open it\n2. Close it' } }))
      .toEqual({ line: 'Open it', more: '1. Open it\n2. Close it' });
    expect(waitWords({ kind: 'input', options: reply, reason: 'Waiting for your input.', guide: guide('It waits.') })).toEqual({ line: 'Waiting for your input.' });
  });

  it('says an older daemon\'s reason, whose guide does not stand for it or which sends none', () => {
    const older = { ...guide('#1 "Add" did not pass, so the tasks that need it cannot start.'), brief: undefined };
    expect(waitWords({ kind: 'failed', options: [], reason: 'Three tests fail.', guide: older })).toEqual({ line: 'Three tests fail.' });
    expect(waitWords({ kind: 'failed', options: [], reason: 'It broke.' })).toEqual({ line: 'It broke.' });
  });
});
