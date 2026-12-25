/* What a child plan's scripts may do outside the repository one level down, at every level of autonomy (ADR-0056 M9). */

import { afterEach, describe, expect, it } from 'vitest';
import { PUSH, childPush, type Asked } from './childEffectsKit';
import { removeRepos } from './delegationTestKit';

afterEach(removeRepos);

describe('a push by a child at depth 1, with no grants written and no rules', () => {
  it('runs as its parent\'s would under Full with autorun, and nobody is asked', async () => {
    const { sealed, cards, effects } = await childPush({ level: 'Full with autorun' });
    expect(sealed).toEqual([false]);
    expect(cards).toEqual([]);
    // The tree's log says which plan asked, at which depth, and for what.
    expect(effects).toMatchObject([{ node: 'root/1', depth: 1, title: 'Push', body: { commands: PUSH } }]);
  });

  it.each(['Guarded', 'Guarded with autorun', 'Full'] as const)('runs sealed under %s, and nobody is asked', async (level) => {
    expect(await childPush({ level })).toEqual({ sealed: [true], cards: [], effects: [] });
  });
});

describe('what keeps a child\'s push sealed under Full with autorun', () => {
  it.each([
    ['a list its parent wrote without `effect`', { task: { grants: ['research'] } }],
    ['an exclusion the user wrote', { allow: ['!git push'] }],
  ] as [string, Partial<Asked>][])('%s', async (_what, asked) => {
    expect(await childPush({ level: 'Full with autorun', ...asked })).toEqual({ sealed: [true], cards: [], effects: [] });
  });
});
