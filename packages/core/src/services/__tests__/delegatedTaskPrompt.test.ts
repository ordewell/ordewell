import { describe, expect, it } from 'vitest';
import { cardEditPatch } from '../CardEdit';
import { makeSession } from './sessionTestKit';
import { plan, task } from './supervisorTestKit';

/*
 * A delegated task's brief is its goal, which its child is started on (ADR-0055
 * D1). A prompt written to it would read as an edit and change nothing.
 */
function session() {
  const made = makeSession();
  made.loadPlan(plan([
    task('d', 1, { title: 'Import ledger', type: 'delegated', prompt: undefined, goal: 'Move the importer', budget: { tokens: 5_000_000 } }),
  ]), 'build it', process.cwd());
  return made;
}

const refusal = /"Import ledger" is a delegated task, which holds a goal for a child plan: leave out "prompt"/;

describe('a prompt on a delegated task', () => {
  it.each([
    ['a direct edit', { prompt: 'Do it another way' }],
    ['a card\'s prompt edit', cardEditPatch({ kind: 'prompt', prompt: 'Do it another way' })],
    ['an emptied prompt', { prompt: '' }],
  ])('is refused from %s, leaving the task as it was', async (_route, changes) => {
    const s = session();
    const before = structuredClone(s.planTasks[0]);
    await expect(s.updateTask('d', changes)).rejects.toThrow(refusal);
    expect(s.planTasks[0]).toEqual(before);
  });

  it('leaves the rest of the task editable', async () => {
    const s = session();
    await s.updateTask('d', { title: 'Import the ledger' });
    expect(s.planTasks[0].title).toBe('Import the ledger');
  });
});
