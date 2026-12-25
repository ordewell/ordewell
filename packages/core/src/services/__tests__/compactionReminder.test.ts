import { describe, expect, it } from 'vitest';
import { createTask } from '../../models/Task';
import { bindingOf, composeCompactionReminder, situationOf, withoutStanding, type AttemptBinding } from '../compactionReminder';
import { classifyAttempt, standingRules } from '../attemptKind';
import { taskCompletionContract } from '../mcp';

const task = createTask({ id: 'a', order: 1, title: 'Parse JSON', prompt: 'Parse arrays.' });
const binding = (overrides: Partial<Omit<AttemptBinding, 'title' | 'check'>> = {}) =>
  bindingOf(task, { job: { kind: 'brief' }, brief: 'Parse arrays.', lands: true, situation: [], rules: 'RULES', skills: [], priorTasks: [], pinned: false, ...overrides });
const reminder = (b: AttemptBinding, told: string[] = []) => composeCompactionReminder(b, told, { withRules: false });

describe('what binds an attempt, said again after its runner compacted (ADR-0018 C3)', () => {
  it('names a continue\'s own message as the job, with the brief for its limits', () => {
    const text = reminder(binding({ job: { kind: 'continued', message: 'Only fix the typo in the docs.', earlier: ['Never touch the lexer.'] } }));
    expect(text.indexOf('Never touch the lexer.')).toBeGreaterThan(text.indexOf('Only fix the typo in the docs.'));
    expect(text.indexOf('Only fix the typo in the docs.')).toBeLessThan(text.indexOf('Parse arrays.'));
    expect(text).toContain('this is what you were asked');
    expect(text).toContain('If the job above is done');
  });

  it('names a repair\'s merge as the job and says the task is not to be done', () => {
    const text = reminder(binding({ job: { kind: 'repair', prompt: 'Resolve the markers in src/a.ts.' }, lands: false }));
    expect(text).toContain('Resolve the markers in src/a.ts.');
    expect(text).toContain('not doing that task');
    expect(text).not.toContain('Parse arrays.');
    expect(text).not.toContain('commit and call');
  });

  it('names skills, earlier handoffs and the board with where to read them, never their bodies', () => {
    const text = reminder(binding({ skills: [{ name: 'tdd', path: '/repo/skills/tdd/SKILL.md' }], priorTasks: ['1', '2.1'], pinned: true }));
    expect(text).toContain('tdd (`/repo/skills/tdd/SKILL.md`)');
    expect(text).toContain('`read` with task "#1", "#2.1"');
    expect(text).toContain('`read` with task "board"');
  });

  it('keeps what the first message said of earlier attempts, and points a check\'s later round at its findings', () => {
    const parts = [
      { kind: 'previousAttempt' as const, title: '', text: 'This task ran before: do not repeat a step.' },
      { kind: 'sinceLastRound' as const, title: '', text: '## Since your last round\n\nF1 is long\n\nYou are the check, round 2 of 3. Answer each previous finding by its F number.' },
      { kind: 'priorOutputs' as const, title: '', text: 'a long handoff' },
    ];
    const text = reminder(binding({ situation: situationOf(parts, '4') }));
    expect(text).toContain('do not repeat a step.');
    expect(text).toContain('round 2 of 3. Answer each previous finding by its F number. Your previous findings: `read` with task "#4".');
    expect(text).not.toContain('F1 is long');
    expect(text).not.toContain('a long handoff');
  });

  it('never lets a brief that opens with a slash become a command', () => {
    const parts = [{ kind: 'unattended' as const, title: '', text: 'Nobody is watching.' }, { kind: 'brief' as const, title: '', text: '/health returns 500; fix it.' }];
    expect(withoutStanding(parts)).toBe('## Your task\n\n/health returns 500; fix it.');
  });

  it('keeps the newest of many later messages and counts those it leaves out', () => {
    const text = reminder(binding(), ['oldest '.repeat(700), 'middle '.repeat(700), 'Use tabs.']);
    expect(text).toContain('Use tabs.');
    expect(text).toContain('middle');
    expect(text).not.toContain('oldest oldest');
    expect(text).toContain('(1 older message is not repeated here.)');
  });
});

describe('an attempt\'s standing rules (ADR-0018 C2)', () => {
  const src = { task, actsForUser: true };

  it('go in the instructions after the contract, and to a continue too, whose process is new', () => {
    const fresh = standingRules(classifyAttempt('change'), src);
    expect(fresh).toContain('Nobody is watching this task as it runs');
    expect(standingRules(classifyAttempt('change', { continuation: { message: 'go on', resumeSessionId: 's' } }), src)).toBe(fresh);
    expect(taskCompletionContract({ rules: fresh }).endsWith(fresh)).toBe(true);
  });

  it('say read-only of a read-only attempt, continued or not, and nothing to a child plan', () => {
    expect(standingRules(classifyAttempt('readOnly', { continuation: { message: 'go on', resumeSessionId: 's' } }), src)).toContain('This task is read-only');
    expect(standingRules(classifyAttempt('change'), src)).not.toContain('This task is read-only');
    expect(standingRules(classifyAttempt('delegated'), src)).toBe('');
  });
});
