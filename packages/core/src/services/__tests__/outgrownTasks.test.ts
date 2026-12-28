import { describe, expect, it } from 'vitest';
import { createTask, type Task } from '../../models/Task';
import { outgrownTasks } from '../outgrownTasks';

const MODES = { 'claude-code': [{ id: 'auto', label: 'Auto', description: '' }, { id: 'plan', label: 'Read-only', description: '', readOnly: true }] };
const t = (over: Partial<Task> = {}): Task => createTask({ id: 'a', order: 1, title: 'A', prompt: 'do it', assignedRunner: 'claude-code', taskMode: 'auto', ...over });
const outgrown = (was: Partial<Task>, now: Partial<Task>): boolean => outgrownTasks([t(was)], [t(now)], MODES).includes('a');

describe('a task an edit lets do more than what was approved (ADR-0035)', () => {
  it.each<[string, Partial<Task>, Partial<Task>]>([
    ['leaves read-only', { taskMode: 'plan' }, {}],
    ['becomes an ops task', {}, { ops: true }],
    ['stops being an ops task, and so changes repository files', { ops: true }, {}],
    ['may write one more repo', { repos: ['app'] }, { repos: ['app', 'site'] }],
    ['may write another repo', { repos: ['app'] }, { repos: ['site'] }],
    ['may write every repo', { repos: ['app'] }, {}],
    ['was a person\'s step', { type: 'user' }, {}],
    ['was a person\'s step, and is read-only', { type: 'user' }, { taskMode: 'plan' }],
  ])('%s', (_what, was, now) => {
    expect(outgrown(was, now)).toBe(true);
  });

  it.each<[string, Partial<Task>, Partial<Task>]>([
    ['is as it was', { repos: ['app'] }, { repos: ['app'] }],
    ['has another title and prompt', {}, { title: 'B', prompt: 'do it well' }],
    ['becomes read-only', {}, { taskMode: 'plan' }],
    ['was an ops task and becomes read-only', { ops: true }, { taskMode: 'plan' }],
    ['may write fewer repos', { repos: ['app', 'site'] }, { repos: ['site'] }],
    ['is held to a list where it had none', {}, { repos: ['app'] }],
    ['is read-only and names no repo any longer', { repos: ['app'] }, { taskMode: 'plan' }],
    ['becomes a person\'s step', {}, { type: 'user' }],
  ])('keeps its approval when it %s', (_what, was, now) => {
    expect(outgrown(was, now)).toBe(false);
  });

  const handed = (over: Partial<Task> = {}): Partial<Task> => ({ type: 'delegated', prompt: undefined, taskMode: undefined, goal: 'ship it', grants: ['research'], protectedPaths: ['test', 'ci/check.sh'], ...over });

  it.each<[string, Partial<Task>, Partial<Task>]>([
    ['was an AI task', {}, handed()],
    ['was a read-only AI task', { taskMode: 'plan' }, handed({ readOnly: true })],
    ['was a person\'s step', { type: 'user' }, handed()],
    ['is granted more', handed(), handed({ grants: ['research', 'effect'] })],
    ['is granted what no list grants', handed(), handed({ grants: undefined })],
    ['has its scripts back with its list gone', handed({ grants: ['delegate', 'research'] }), handed({ grants: undefined })],
    ['may land work', handed({ readOnly: true }), handed()],
    ['may change a path it could not', handed(), handed({ protectedPaths: ['test'] })],
    ['may change a folder but for a part of it', handed(), handed({ protectedPaths: ['test/unit', 'ci/check.sh'] })],
  ])('delegated: %s', (_what, was, now) => {
    expect(outgrown(was, now)).toBe(true);
  });

  it.each<[string, Partial<Task>, Partial<Task>]>([
    ['is as it was', handed(), handed()],
    ['has another goal', handed(), handed({ goal: 'ship it well' })],
    ['is granted less', handed({ grants: ['research', 'effect'] }), handed({ grants: [] })],
    ['is granted by name what no list granted', handed({ grants: undefined }), handed({ grants: ['delegate', 'research'] })],
    ['becomes read-only and names no path any longer', handed(), handed({ readOnly: true, protectedPaths: undefined })],
    ['may not change one more path', handed(), handed({ protectedPaths: ['test', 'ci/check.sh', 'docs'] })],
    ['may not change the folder of a path it named', handed(), handed({ protectedPaths: ['test/', 'ci'] })],
    ['becomes a person\'s step', handed(), { type: 'user' }],
  ])('delegated: keeps its approval when it %s', (_what, was, now) => {
    expect(outgrown(was, now)).toBe(false);
  });

  it('reads subtasks too, and leaves out a task new to the plan', () => {
    const parent = (sub: Partial<Task>): Task => t({ id: 'p', subtasks: [t(sub)] });
    expect(outgrownTasks([parent({ taskMode: 'plan' })], [parent({}), t({ id: 'new' })], MODES)).toEqual(['a']);
  });
});
