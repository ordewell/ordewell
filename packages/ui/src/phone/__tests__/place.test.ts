import { describe, expect, it } from 'vitest';
import type { ChildPlanEntry } from '@ordewell/core';
import { above, keptText, pathTo, readKept, subplannersOf } from '../place';

const entry = (sessionId: string, parent: string, depth: number, over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({ sessionId, parent, depth, node: sessionId, taskId: `task-${sessionId}`, title: sessionId, state: 'working', ...over });
const tree = [entry('a', 'root', 1), entry('b', 'a', 2), entry('c', 'b', 3)];

describe('where a person is in a session', () => {
  it('leads up one level at a time, from a task three subplanners down to the main planner', () => {
    const way = [{ childId: 'c', taskId: 't' }];
    while (way.at(-1)!.childId !== undefined || way.at(-1)!.taskId !== undefined) way.push(above(way.at(-1)!, tree) as { childId: string; taskId: string });
    expect(way).toEqual([{ childId: 'c', taskId: 't' }, { childId: 'c' }, { childId: 'b' }, { childId: 'a' }, {}]);
    expect(above({ taskId: 't' }, tree)).toEqual({});
  });

  it('leads out of a subplanner the tree does not name, and never round in a circle', () => {
    expect(above({ childId: 'gone' }, tree)).toEqual({});
    expect(pathTo('x', [entry('x', 'y', 2), entry('y', 'x', 2)])).toEqual(['y', 'x']);
  });

  it('opens the subplanner that works on a task, or else its last', () => {
    const tried = [entry('one', 'root', 1, { taskId: 'd', state: 'ended' }), entry('two', 'root', 1, { taskId: 'd' })];
    expect(subplannersOf('root', 'd', tried)).toEqual({ all: tried, current: tried[1] });
    expect(subplannersOf('root', 'd', tried.map((one) => ({ ...one, state: 'ended' as const }))).current?.sessionId).toBe('two');
    expect(subplannersOf('root', 'other', tried)).toEqual({ all: [] });
  });

  it('is kept as text with the way to it alone, and read back; anything else is no place', () => {
    const kept = { place: { childId: 'b', taskId: 't' }, looks: { '': { view: 'plan' as const, filter: 'running' as const }, b: { view: 'chat' as const }, elsewhere: { view: 'plan' as const } } };
    const text = keptText(kept, tree)!;
    expect(readKept(text)).toEqual({ place: kept.place, looks: { '': kept.looks[''], b: kept.looks.b } });
    expect(keptText({ place: { taskId: 'x'.repeat(3000) }, looks: {} }, tree)).toBeUndefined();
    expect(readKept('not json')).toBeUndefined();
    expect(readKept('{"place":{"childId":7},"looks":{"":{"view":"root","filter":"<b>"}}}')).toEqual({ place: {}, looks: { '': {} } });
  });
});
