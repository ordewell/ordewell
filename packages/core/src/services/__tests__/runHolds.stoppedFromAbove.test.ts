import { describe, expect, it } from 'vitest';
import type { ExecutionRecord } from '../../models/Execution';
import { createTask, type ConversationMessage } from '../../models/Task';
import { heldBy, personHolds, stoppedFromAbove } from '../runHolds';

/* Who holds a child plan's task, by the plan's own record of calls (ADR-0055 D20). */

const AT = '2026-11-01T10:00:00.000Z';
const task = createTask({ id: 'a', order: 1, title: 'Write a', status: 'pending' });
const call = (over: Partial<ExecutionRecord>): ConversationMessage => ({
  role: 'assistant', content: '', timestamp: AT, kind: 'execution',
  execution: { command: 'stop_task', actor: 'subplanner', task: { id: 'a', ref: '#1', title: 'Write a' }, outcome: 'done', at: AT, ...over },
});
const stopped = Date.parse(AT);

describe('who holds a child plan\'s task', () => {
  it('is the subplanner for its own stop, and nobody above', () => {
    expect(heldBy([call({})], 'a')).toBe('the subplanner');
    expect(stoppedFromAbove([call({})], task)).toBeUndefined();
    expect(personHolds([call({})], 'a', stopped - 1)).toBe(false);
  });

  it('is no longer who stopped it once a start of it went through, though it still waits to run', () => {
    const history = [call({ person: true }), call({ command: 'retry_task' })];
    expect(stoppedFromAbove(history, task)).toBeUndefined();
    expect(personHolds(history, 'a', stopped - 1)).toBe(false);
    // A start that was refused changed nothing.
    expect(stoppedFromAbove([call({ person: true }), call({ command: 'retry_task', outcome: 'refused' })], task)).toBe('a person');
  });

  it('is a person until someone speaks to its subplanner, and a plan above holds nothing back', () => {
    expect(personHolds([call({ person: true })], 'a', stopped - 1)).toBe(true);
    expect(personHolds([call({ person: true })], 'a', stopped + 1)).toBe(false);
    expect(personHolds([call({ above: true })], 'a', stopped - 1)).toBe(false);
  });
});
