import { describe, it, expect } from 'vitest';
import type { ExecutionActor, SupervisorLevel } from '../../models/Execution';
import { actsForUser, asksToApprove, mandateActsForUser, startsUnattended } from '../delegation';
import { rootMandate } from '../Mandate';

const mandateAt = (level: SupervisorLevel, settings: { autorun?: boolean; autonomous?: boolean } = {}) =>
  rootMandate({ level, autorun: settings.autorun ?? false, autonomous: settings.autonomous ?? true, delegationTokens: 0, runners: [], models: {} });

describe('actsForUser', () => {
  it.each([['off', false], ['watch', false], ['act', true]] as const)('%s -> %s', (level, acts) => {
    expect(actsForUser(level)).toBe(acts);
  });

  it('agrees with the root mandate at every level, whatever autorun and autonomy say', () => {
    for (const level of ['off', 'watch', 'act'] as const) {
      for (const autorun of [true, false]) {
        for (const autonomous of [true, false]) {
          expect(mandateActsForUser(mandateAt(level, { autorun, autonomous }))).toBe(actsForUser(level));
        }
      }
    }
  });
});

describe('startsUnattended', () => {
  const SUPERVISOR = (level: SupervisorLevel): ExecutionActor => ({ kind: 'supervisor', level });

  it('is autorun and Full, for a planner turn and a supervisor that acts', () => {
    expect(startsUnattended({ kind: 'planner-turn' }, mandateAt('off', { autorun: true, autonomous: true }))).toBe(true);
    expect(startsUnattended({ kind: 'planner-turn' }, mandateAt('off', { autorun: true, autonomous: false }))).toBe(false);
    expect(startsUnattended({ kind: 'planner-turn' }, mandateAt('off', { autorun: false, autonomous: true }))).toBe(false);
    expect(startsUnattended(SUPERVISOR('act'), mandateAt('act', { autorun: true, autonomous: true }))).toBe(true);
    expect(startsUnattended(SUPERVISOR('act'), mandateAt('act', { autorun: true, autonomous: false }))).toBe(false);
  });

  it('never holds below Act, or for the user and autorun', () => {
    expect(startsUnattended(SUPERVISOR('watch'), mandateAt('watch', { autorun: true }))).toBe(false);
    expect(startsUnattended(SUPERVISOR('off'), mandateAt('off', { autorun: true }))).toBe(false);
    expect(startsUnattended({ kind: 'user' }, mandateAt('act', { autorun: true }))).toBe(false);
    expect(startsUnattended({ kind: 'autorun' }, mandateAt('act', { autorun: true }))).toBe(false);
  });

  it('is a subplanner\'s approve grant alone', () => {
    expect(startsUnattended({ kind: 'subplanner', depth: 1 }, mandateAt('act', { autorun: true, autonomous: false }))).toBe(true);
    expect(startsUnattended({ kind: 'subplanner', depth: 1 }, mandateAt('act', { autorun: false, autonomous: true }))).toBe(false);
  });
});

describe('asksToApprove', () => {
  it('is a planner turn the seam answers with a question, and reads the answer for no one else', () => {
    expect(asksToApprove({ kind: 'planner-turn' }, () => ({ kind: 'ask' }))).toBe(true);
    expect(asksToApprove({ kind: 'planner-turn' }, () => ({ kind: 'allow' }))).toBe(false);
    expect(asksToApprove({ kind: 'supervisor', level: 'act' }, () => { throw new Error('read'); })).toBe(false);
  });
});
