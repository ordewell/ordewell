import { describe, expect, it } from 'vitest';
import { createTask, EMPTY_RUN, type ChildPlanEntry, type RunTask, type RunView, type Task } from '@ordewell/core';
import { planList } from '@ordewell/core/plan-utils';
import { planRowLine, planRowLook, rowWords } from '../planFilter';

const NOW = Date.now();
const read = (over: object, run: Partial<RunView> = {}, child?: ChildPlanEntry) => {
  const task = { ...createTask({ id: 'a', order: 1, title: 'a' }), subtasks: [], ...over } as unknown as Task;
  const row = planList<Task>({ tasks: [task], run: { ...EMPTY_RUN, tasks: [task as unknown as RunTask], escalations: undefined, ...run }, ...(child ? { child } : {}) }).groups.flatMap(({ rows }) => rows)[0]!;
  const look = planRowLook(row);
  return [look.id, planRowLine(row, look, (over as { idleSince?: string }).idleSince)];
};

describe('a row\'s mark and words agree with its group', () => {
  it.each([
    ['a quiet task runs on, calmly', { status: 'in_progress', idleSince: new Date(NOW - 12.5 * 60_000).toISOString() }, ['stalled', 'Running · quiet for 12 min']],
    ['one that waits for an answer', { status: 'awaiting_user', awaitingReason: 'checkpoint' }, ['needs-you', 'Needs you · Checkpoint']],
    ['a failure', { status: 'failed' }, ['failed', 'Failed']],
  ])('%s', (_name, over, said) => { expect(read(over)).toEqual(said); });

  it('says finished work waits for its merge', () => {
    expect(read({ status: 'completed', isolation: { state: 'integrated' } }, { runMerge: { landed: ['a'] } as unknown as RunView['runMerge'] })).toEqual(['waiting-for-merge', 'Waiting for merge']);
  });

  it('says of a plan that is over what failed, what was not finished and what never ran', () => {
    const over = { sessionId: 'c', node: 'root/1', parent: 'root', title: 'c', depth: 1, state: 'ended' } as ChildPlanEntry;
    expect(read({}, {}, over)).toEqual(['not-started', 'Not run']);
    expect(read({ status: 'awaiting_user' }, {}, over)).toEqual(['not-started', 'Not finished']);
    expect(read({ status: 'failed' }, {}, over)).toEqual(['failed', 'Failed']);
    expect(read({ status: 'failed' }, {}, { ...over, state: 'working' })).toEqual(['failed', 'Failed, its planner is on it']);
  });

  it('says of a question a planner has that its planner answers it, and until when that one is paused', () => {
    const question = { type: 'delegated', status: 'awaiting_user', awaitingReason: 'checkpoint' };
    const until = new Date();
    until.setHours(23, 58, 0, 0);
    expect(read(question, { escalations: [] })).toEqual(['running', 'Its planner answers']);
    expect(read(question, { escalations: [], runSettings: { mergeAtGatesAutomatically: false, pausedUntil: until.getTime() } })).toEqual(['running', 'Its planner answers, paused until 11:58pm']);
  });

  it('says who is on a conflict that asks nobody', () => {
    expect(read({ status: 'awaiting_user', awaitingReason: 'conflict', isolation: { state: 'conflict', branch: 'b', worktree: 'w', resolver: 'a' } }, { escalations: [] })).toEqual(['blocked', 'Merge conflict, #1 is on it']);
  });

  it('leaves out only the word a heading or the mark has said', () => {
    expect(['Running', 'Running · quiet for 12 min', 'Needs you · in Card form', 'Needs you · Checkpoint', 'Not started', 'Passed', 'Failed', 'Waits for #2'].map(rowWords)).toEqual(['', 'quiet for 12 min', 'in Card form', '', '', '', 'Failed', 'Waits for #2']);
  });
});
