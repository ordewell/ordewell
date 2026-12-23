import { describe, it, expect } from 'vitest';
import { PlanChangeCheck } from '../PlanChangeCheck';
import { delegationStance, narrow, rootMandate, type Grant, type Mandate } from '../Mandate';

/**
 * Whether a node may delegate, which its planner is taught, its plan is held
 * to and its parent's carve decides (ADR-0055 D19, D21, ADR-0056 M2, M4): the
 * three hold together in every row, or a planner is taught what is refused.
 */

const runners = ['claude-code'];
const BUDGET = 5_000_000;
const TREE = 100_000_000;
const ASKED: readonly (readonly Grant[] | undefined)[] = [undefined, [], ['delegate'], ['research'], ['delegate', 'research'], ['effect']];
const DEPTHS = [0, 1, 2, 3, 4];

/** `depth` is set past what the settings allow, so the root has a row with none left too. */
const rootAt = (tokens: number, depth: number): Mandate => {
  const mandate = rootMandate({ level: 'watch', autorun: false, autonomous: true, delegationTokens: tokens, runners, models: {} });
  return { ...mandate, limits: { ...mandate.limits, depth } };
};

function childOf(parent: Mandate, grants: readonly Grant[] | undefined): Mandate {
  const narrowed = narrow(parent, { level: 0, tokens: 50_000_000, ...(grants ? { grants } : {}) });
  if (!narrowed.ok) throw new Error(`expected a mandate, refused ${narrowed.refusal.field}`);
  return narrowed.mandate;
}

/** A plan with one delegated task and its check, as the node's planner submits it. */
function submitted(mandate: Mandate, level: number, offered: boolean) {
  return new PlanChangeCheck({
    tasks: () => [],
    runners: () => runners,
    catalog: () => ({ modelsByRunner: {}, runnerModes: { 'claude-code': [{ id: 'plan', label: 'Plan', description: '', readOnly: true }] } }),
    node: () => ({ mandate, level, offered }),
  }).checkNow({
    kind: 'plan',
    tasks: [
      { id: 'd', order: 1, title: 'Task d', description: 'd', type: 'delegated', goal: 'reach d', sliceType: 'AFK', dependencies: [], budget: { tokens: BUDGET }, protectedPaths: ['tests/'] },
      { id: 'c', order: 2, title: 'Task c', description: 'c', type: 'ai', prompt: 'check d', sliceType: 'AFK', autonomy: 'AFK', readOnly: true, dependencies: ['d'] },
    ],
  }, 'submit');
}

const said = (outcome: ReturnType<typeof submitted>) => (outcome.ok ? [] : outcome.errors.map((e) => e.message));

describe('whether a node may delegate', () => {
  for (const offered of [true, false]) {
    for (const depth of DEPTHS) {
      for (const tokens of [0, TREE]) {
        it(`at the root, ${offered ? 'offered' : 'switched off'}, ${tokens} tokens, ${depth} levels left`, () => {
          const mandate = rootAt(tokens, depth);
          const may = offered && tokens > 0 && depth > 0;

          expect(delegationStance(mandate, { offered, level: 0 }).taught).toBe(may);
          expect(submitted(mandate, 0, offered).ok).toBe(may);
        });
      }

      for (const grants of ASKED) {
        it(`in a child given ${grants ? `[${grants.join(', ')}]` : 'no grants'}, ${offered ? 'offered' : 'switched off'}, ${depth} levels left`, () => {
          const mandate = childOf(rootAt(TREE, depth + 1), grants);
          const handed = depth > 0 && (grants === undefined || grants.includes('delegate'));

          expect(mandate.grants.has('delegate')).toBe(handed);
          expect(delegationStance(mandate, { offered, level: 1 }).taught).toBe(offered && handed);
          expect(submitted(mandate, 1, offered).ok).toBe(offered && handed);
        });
      }
    }
  }
});

describe('what a delegated task of a node can ask for past the floor', () => {
  it.each(DEPTHS.slice(1))('names `delegate` only where its child would be handed it, %i levels left', (depth) => {
    const mandate = rootAt(TREE, depth);

    expect(delegationStance(mandate, { offered: true, level: 0 }).grantable).toEqual(depth > 1 ? ['research', 'delegate'] : ['research']);
    expect(childOf(mandate, ['delegate']).grants.has('delegate')).toBe(depth > 1);
  });
});

describe('what a node that may not is told', () => {
  const stance = (mandate: Mandate, level: number, offered = true) => delegationStance(mandate, { offered, level }).refusal;

  it('names the level and what it lacks, below the root', () => {
    expect(stance(childOf(rootAt(TREE, 1), undefined), 1)).toBe('Level 1 refused limits.depth: asked a child, and there is no depth left.');
    expect(stance(childOf(rootAt(TREE, 3), ['research']), 1)).toMatch(/^Level 1 refused this: it needs the delegate grant/);
  });

  it('gives no words of its own to a flat root, or where delegation is switched off, whose planner was never taught the grant', () => {
    expect(stance(rootAt(0, 2), 0)).toBeUndefined();
    expect(stance(rootAt(TREE, 2), 0, false)).toBeUndefined();
    expect(said(submitted(rootAt(0, 2), 0, true))[0]).toBe('Task "Task d" is a delegated task, and delegation is not available in this session.');
    expect(said(submitted(rootAt(TREE, 2), 0, false))[0]).toBe('Task "Task d" is a delegated task, and delegation is not available in this session.');
  });

  it('refuses nothing to a node that may', () => {
    expect(stance(rootAt(TREE, 2), 0)).toBeNull();
  });
});
