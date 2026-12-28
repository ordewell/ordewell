import { describe, it, expect } from 'vitest';
import { createTask } from '@ordewell/core';
import { DELEGATION_RISK, manualOverrideConfirmation, pastGateConfirmation } from '@ordewell/core/plan-utils';
import {
  discardRunConfirmation, forkStopsRunConfirmation, mergeAllConfirmation, mergeBesideOpsQuestion, mergePastChecksQuestion, overrideConfirmation,
  removalPrompt, runSettingRiskConfirmations, startPastGateConfirmation, switchLosesAnswerConfirmation, switchStopsRunConfirmation,
} from '../confirmations';

describe('confirmations as data', () => {
  it('asks each risky run setting once, in order, and Subplanners only where the host offers them', () => {
    const changes = { supervisorLevel: 'act' as const, autorun: true, delegationTokens: 50_000 };
    expect(runSettingRiskConfirmations(changes, 0, true).map((c) => c.message)).toEqual([
      'Let the supervisor act?', 'Start plans without review?', 'Turn Subplanners on?',
    ]);
    expect(runSettingRiskConfirmations(changes, 0, false).map((c) => c.message)).toEqual(['Let the supervisor act?', 'Start plans without review?']);
    // A limit already on asks nothing new.
    expect(runSettingRiskConfirmations({ delegationTokens: 90_000 }, 50_000, true)).toEqual([]);
    expect(runSettingRiskConfirmations({ autorun: false }, 0, true)).toEqual([]);
  });

  it('asks before no limit turns Subplanners on too, and names no number for it', () => {
    const [asked, ...more] = runSettingRiskConfirmations({ delegationUnlimited: true }, 0, true);
    expect(asked.message).toBe('Turn Subplanners on?');
    expect(asked.detail).toContain('Limit for each subplanner: none. With a paid API key, this can get expensive.');
    expect(asked.detail).toContain(DELEGATION_RISK);
    expect(asked.detail).not.toMatch(/\dM? tokens/);
    expect(more).toEqual([]);
    expect(runSettingRiskConfirmations({ delegationUnlimited: true }, 50_000, true)).toEqual([]);
    expect(runSettingRiskConfirmations({ delegationUnlimited: true }, 0, false)).toEqual([]);
  });

  it('says once that no person reads a subplanner\'s plan, beside the limit and the network risk', () => {
    const [asked] = runSettingRiskConfirmations({ delegationTokens: 200_000_000 }, 0, true);
    expect(asked.detail).toContain("Limit for each subplanner: 200M tokens. Covers it and everything it starts. When it's reached, work pauses and Ordewell asks you.");
    expect(asked.detail).toContain(DELEGATION_RISK);
    expect(asked.detail?.match(/approves and runs its own plan, and no person reads it/g)).toHaveLength(1);
  });

  it('keeps core\'s wording and gives each yes the button it always had', () => {
    expect(startPastGateConfirmation(['#2 Build'])).toEqual({
      kind: 'start_past_gate', message: pastGateConfirmation(['#2 Build']), choices: [{ id: 'start', label: 'Start anyway' }],
    });
    expect(overrideConfirmation('complete', 'Mark complete').choices).toEqual([{ id: 'override', label: 'Mark complete' }]);
    expect(overrideConfirmation('complete', 'x').message).toBe(manualOverrideConfirmation('complete', 'x'));
    expect(mergeAllConfirmation('main', '', true).message).toMatch(/^Merge what the run has landed so far into main\. .*The run goes on/);
    expect(mergeAllConfirmation('main', '', false).message).toMatch(/^Merge the isolated run into main\. This cannot be undone from Ordewell\. .*removed, unless a task still has work that has not landed\.$/);
    expect(mergePastChecksQuestion('No check passed on #3.', 'main')).toMatchObject({ message: 'No check passed on #3. Merge main anyway?', choices: [{ label: 'Merge anyway' }] });
    expect(mergeBesideOpsQuestion('Ops task #3 is running in your checkout.', 'main')).toEqual({ kind: 'merge_beside_ops', message: 'Ops task #3 is running in your checkout. Merge main anyway?', choices: [{ id: 'merge', label: 'Merge anyway' }] });
    expect(discardRunConfirmation().choices).toEqual([{ id: 'discard', label: 'Discard' }]);
    expect(forkStopsRunConfirmation().choices).toEqual([{ id: 'fork', label: 'Fork and stop the run' }]);
    expect(switchStopsRunConfirmation()).toEqual({
      kind: 'switch_stops_run', message: 'A run is executing. Switching to another session stops it; this session is kept as it is.', choices: [{ id: 'switch', label: 'Switch and stop the run' }],
    });
    expect(switchStopsRunConfirmation(true).detail).toBe('The planner is still answering, and that answer is lost.');
    expect(switchLosesAnswerConfirmation()).toMatchObject({ message: expect.stringMatching(/^The planner is still answering\. .*loses that answer/), choices: [{ id: 'switch', label: 'Switch and stop the planner' }] });
  });
});

describe('mergeAllConfirmation trailer disclosure', () => {
  it('adds the line it is given, and nothing without one', () => {
    const said = mergeAllConfirmation('main', '', false, 'This commit will end with Planned-with: Ordewell. `ordewell trailer off` removes it.');
    expect(said.message).toContain('Planned-with: Ordewell');
    expect(mergeAllConfirmation('main', '', false).message).not.toContain('Planned-with');
  });
});

describe('removalPrompt', () => {
  const chain = () => [
    createTask({ id: 'a', order: 1, title: 'Setup', subtasks: [createTask({ id: 'a1', order: 1, title: 'Nested' })] }),
    createTask({ id: 'b', order: 2, title: 'Build', dependencies: ['a'] }),
    createTask({ id: 'c', order: 3, title: 'Test', dependencies: ['a', 'b'] }),
  ];

  it('names the task, a subtask too, and the dependents that would lose the edge', () => {
    expect(removalPrompt(chain(), 'c')).toBe('Remove "Test"?');
    expect(removalPrompt(chain(), 'a1')).toBe('Remove "Nested"?');
    expect(removalPrompt(chain(), 'b')).toContain('1 task depends on it');
    expect(removalPrompt(chain(), 'a')).toMatch(/2 tasks depend on it.*#2 Build.*#3 Test/);
  });

  it('stays answerable when the id is already gone', () => {
    expect(removalPrompt(chain(), 'ghost')).toBe('Remove this task?');
  });

  it('says a body task leaves its loop, and that the loop goes with its last one (ADR-0045 L8)', () => {
    const loop = (body: string[]) => [
      createTask({ id: 'c', order: 1, title: 'Review', loop: { body, maxRounds: 3 } }),
      createTask({ id: 'f', order: 2, title: 'Fix', dependencies: ['c'] }),
      createTask({ id: 'g', order: 3, title: 'Polish', dependencies: ['c'] }),
    ];
    expect(removalPrompt(loop(['f', 'g']), 'f')).toBe('Remove "Fix"?\n\nIt is in the body of #1 Review\'s loop, and leaves it.');
    expect(removalPrompt(loop(['f']), 'f')).toBe('Remove "Fix"?\n\nIt is the whole body of #1 Review\'s loop, so the loop is dropped with it.');
  });
});
