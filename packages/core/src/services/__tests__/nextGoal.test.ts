import { describe, expect, it } from 'vitest';
import { createTask, type ConversationMessage, type Task } from '../../models/Task';
import type { HandoffFinding } from '../../models/Handoff';
import type { SubtreeReport } from '../../models/Handoff';
import { skillTokens } from '../../conversation/skillTokens';
import { nextGoal } from '../nextGoal';

/** Which finding a merged run offers to go on with, read from the saved plan and its transcript alone. */

const at = (minute: number): string => new Date(Date.UTC(2026, 11, 27, 10, minute)).toISOString();

/** A task that ran from `from` to `to` (minutes) and handed over `findings`, each a severity and a title. */
function ran(id: string, order: number, [from, to]: [number, number], findings: [HandoffFinding['severity'], string][] = [], over: Partial<Task> = {}): Task {
  return createTask({
    id, order, title: id, prompt: id, status: 'completed',
    verdict: { outcome: 'pass', reason: '', checks: [], decidedAt: at(to) },
    attemptUsage: [{ attempt: 1, runner: 'claude-code', startedAt: at(from), wallTimeMs: 0, totals: {}, byModel: [] }],
    handoff: { summary: 'done', findings: findings.map(([severity, title], i) => ({ id: `F${i + 1}`, severity, title })), findingCount: findings.length, attempt: 1 },
    ...over,
  });
}

const merged = (minute: number): ConversationMessage => ({
  role: 'assistant', kind: 'execution', content: 'You merged the run.', timestamp: at(minute),
  execution: { command: 'merge_all', actor: 'user', outcome: 'done', at: at(minute) },
});
const wrote = (minute: number): ConversationMessage => ({ role: 'user', content: 'Now add a dark theme', timestamp: at(minute) });

describe('which finding is offered', () => {
  it('the most severe, whichever task left it', () => {
    const tasks = [ran('a', 1, [0, 10], [['minor', 'A typo in the help']]), ran('b', 2, [0, 11], [['minor', 'Slow on big files'], ['major', 'Dates before 1970 are lost']])];
    expect(nextGoal(tasks, [merged(20)])).toBe('Take care of #2/F2: Dates before 1970 are lost');
  });

  it('none where a task handed over nothing but information', () => {
    expect(nextGoal([ran('a', 1, [0, 10], [['info', 'Used the existing parser']])], [merged(20)])).toBeUndefined();
  });

  it('none that work begun after it could have taken up, for nobody can say it is still open', () => {
    const tasks = [ran('a', 1, [0, 10], [['major', 'The parser drops comments']]), ran('b', 2, [11, 20])];
    expect(nextGoal(tasks, [merged(30)])).toBeUndefined();
  });

  it('but one that only a script or the person followed, which fix nothing', () => {
    const tasks = [ran('a', 1, [0, 10], [['major', 'The parser drops comments']]), ran('ship', 2, [11, 20], [], { type: 'script' }), ran('look', 3, [21, 22], [], { type: 'user' })];
    expect(nextGoal(tasks, [merged(30)])).toBe('Take care of #1/F1: The parser drops comments');
  });

  it('none while a task of the plan is still to run', () => {
    const tasks = [ran('a', 1, [0, 10], [['major', 'The parser drops comments']]), createTask({ id: 'b', order: 2, title: 'b', prompt: 'b' })];
    expect(nextGoal(tasks, [merged(20)])).toBeUndefined();
  });

  it('what a delegated plan left for the plan above to decide, by the name that plan reads it by', () => {
    const subtree: SubtreeReport = {
      node: 'root/1', counts: { done: 1, failed: 0, blocked: 0, skipped: 0, commits: 1, tokens: 1 }, findings: { blocker: 0, major: 1, minor: 0, info: 0 },
      open: [{ ref: { kind: 'task', node: 'root/1', task: 'x', attempt: 1, finding: 'F1', label: '#4' }, finding: { id: 'F1', severity: 'major', title: 'No test covers the importer' } }],
      promoted: [],
    };
    const delegated = ran('a', 1, [0, 10], [], { type: 'delegated' });
    delegated.handoff = { ...delegated.handoff!, subtree };
    expect(nextGoal([delegated], [merged(20)])).toBe('Take care of 1:#4@1/F1: No test covers the importer');
  });
});

describe('when it is offered', () => {
  const left = [ran('a', 1, [0, 10], [['major', 'The parser drops comments']])];

  it('not before a merge', () => {
    expect(nextGoal(left, [])).toBeUndefined();
  });

  it('not after a merge that was refused', () => {
    const refused = merged(20);
    expect(nextGoal(left, [{ ...refused, execution: { ...refused.execution!, outcome: 'refused' } }])).toBeUndefined();
  });

  it('after a merge Ordewell made by itself, as the setting asks', () => {
    const auto: ConversationMessage = { role: 'assistant', kind: 'system', actor: 'Ordewell setting', content: 'Ordewell setting: auto-merged at the end of the run', timestamp: at(20) };
    expect(nextGoal(left, [auto])).toBe('Take care of #1/F1: The parser drops comments');
  });

  it('until the person writes something, and a message before the merge is not that', () => {
    expect(nextGoal(left, [wrote(15), merged(20)])).toBeDefined();
    expect(nextGoal(left, [merged(20), wrote(21)])).toBeUndefined();
  });

  it('and what a wake-up told the planner is not the person writing', () => {
    expect(nextGoal(left, [merged(20), { role: 'user', kind: 'wake_up', content: 'Run update', timestamp: at(21) }])).toBeDefined();
  });

  it('once: after the next run\'s merge only what that run left is new', () => {
    const history = [merged(20), wrote(21), merged(40)];
    expect(nextGoal(left, history)).toBeUndefined();
    const next = ran('b', 2, [22, 30], [['minor', 'The Windows installer was not tested']]);
    expect(nextGoal([...left, next], history)).toBe('Take care of #2/F1: The Windows installer was not tested');
  });
});

describe('how it is worded, from words a repository can put in a task\'s mouth', () => {
  const offer = (title: string): string => nextGoal([ran('a', 1, [0, 10], [['major', title]])], [merged(20)])!;

  it('on one short line, with nothing that hides or reorders text', () => {
    expect(offer('First\nsecond \u202Eline\u0007')).toBe('Take care of #1/F1: First second line');
    expect(offer('x'.repeat(300))).toBe(`Take care of #1/F1: ${'x'.repeat(99)}…`);
  });

  it('never as an invocation: a /name in it loads no skill when sent', () => {
    const goal = offer('Run /deploy, then /deploy again. /etc/hosts stays');
    expect(goal).toBe('Take care of #1/F1: Run "/deploy", then "/deploy" again. /etc/hosts stays');
    expect(skillTokens(goal)).toEqual([]);
  });
});
