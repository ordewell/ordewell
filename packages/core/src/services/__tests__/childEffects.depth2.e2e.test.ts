/* What a child plan's scripts may do outside the repository two levels down, at every level of autonomy (ADR-0056 M9). */

import { afterEach, describe, expect, it } from 'vitest';
import { PUSH, childPush } from './childEffectsKit';
import { removeRepos } from './delegationTestKit';

afterEach(removeRepos);

describe('a push by a child at depth 2, with no grants written and no rules', () => {
  it('runs as the root\'s would under Full with autorun, and nobody is asked', async () => {
    const { sealed, cards, effects } = await childPush({ level: 'Full with autorun', depth: 2 });
    expect(sealed).toEqual([false]);
    expect(cards).toEqual([]);
    expect(effects).toMatchObject([{ node: 'root/1/1', depth: 2, title: 'Push', body: { commands: PUSH } }]);
  });

  it.each(['Guarded', 'Guarded with autorun', 'Full'] as const)('runs sealed under %s, and nobody is asked', async (level) => {
    expect(await childPush({ level, depth: 2 })).toEqual({ sealed: [true], cards: [], effects: [] });
  });
});
