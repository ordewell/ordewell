import { describe, expect, it } from 'vitest';
import { createTask, type ResumeRunResult } from '@ordewell/core';
import { owesResume, resumeRunLines } from '../resumeRunView';

const none: ResumeRunResult = { landed: [], continued: [], started: [], left: [] };
const task = (ref: string, title: string) => ({ id: `id-${ref}`, ref, title });
const commands = { retry: (ref: string) => `ordewell retry ${ref}`, resume: 'ordewell resume-run' };

describe('resumeRunLines', () => {
  it('says plainly that there was nothing to resume', () => {
    expect(resumeRunLines(none, commands)).toEqual(['Nothing was left to resume.']);
  });

  it('lists the landed work, saying it was not run again', () => {
    const lines = resumeRunLines({ ...none, landed: [task('#2', 'Add login'), task('#3', 'Add logout')] }, commands);
    expect(lines).toEqual(['Landed the kept work of 2 tasks, without running them again:', '  #2 "Add login"', '  #3 "Add logout"']);
  });

  it('names one task in the singular', () => {
    expect(resumeRunLines({ ...none, landed: [task('#2', 'Add login')] }, commands)[0]).toBe('Landed the kept work of 1 task, without running it again:');
  });

  it('lists the tasks continued in their saved sessions', () => {
    expect(resumeRunLines({ ...none, continued: [task('#4', 'Fix tests')] }, commands)).toEqual(['Continuing 1 task in its saved session:', '  #4 "Fix tests"']);
    expect(resumeRunLines({ ...none, continued: [task('#4', 'A'), task('#5', 'B')] }, commands)[0]).toBe('Continuing 2 tasks in their saved sessions:');
  });

  it('lists what the restart cut that waits for a place, and goes on by itself', () => {
    expect(resumeRunLines({ ...none, queued: [task('#5', 'Docs')] }, commands)).toEqual(['As many tasks as the limit allows are running. Next, once one ends, this one continues:', '  #5 "Docs"']);
  });

  it('lists the tasks the run started, as their dependencies finish', () => {
    expect(resumeRunLines({ ...none, started: [task('#6', 'Build')] }, commands)).toEqual(['Started the run: 1 task starts as its dependencies finish:', '  #6 "Build"']);
    expect(resumeRunLines({ ...none, started: [task('#6', 'A'), task('#7', 'B')] }, commands)[0]).toBe('Started the run: 2 tasks start as their dependencies finish:');
  });

  it('gives each task left alone its reason and the command to run it again, without the hash a shell reads as a comment', () => {
    const left = [
      { ...task('#5', 'Migrate'), kind: 'script' as const, reason: 'It was cut off when Ordewell stopped.' },
      { ...task('#8.1', 'Land it'), kind: 'landing' as const, reason: 'Git refused it again.' },
    ];
    expect(resumeRunLines({ ...none, left }, commands)).toEqual([
      'Nothing was left to resume by itself.',
      'Not run again (2), for you to decide:',
      '  #5 "Migrate" (script)',
      '    It was cut off when Ordewell stopped.',
      '    To run it again: ordewell retry 5',
      '  #8.1 "Land it" (landing)',
      '    Git refused it again.',
      '    To land it again, without running it: ordewell resume-run',
      '    To run it fresh instead: ordewell retry 8.1',
    ]);
  });

  it('offers only a fresh retry for a landing whose write was lost, since landing it again would complete it without that write', () => {
    const reason = 'Its kept work still did not land: it wrote api, a read-only snapshot. That write is gone, and landing again brings none of it back: retry it fresh.';
    const lines = resumeRunLines({ ...none, left: [{ ...task('#3', 'Seed'), kind: 'landing', reason, retryOnly: true }] }, commands);
    expect(lines).toEqual([
      'Nothing was left to resume by itself.',
      'Not run again (1), for you to decide:',
      '  #3 "Seed" (landing)',
      `    ${reason}`,
      '    To run it fresh: ordewell retry 3',
    ]);
    expect(lines.join('\n')).not.toContain('resume-run');
  });

  it('says nothing started when a dirty checkout held the run, after what it landed and before what it left', () => {
    const blocked = 'Nothing started: your checkout has uncommitted changes. Commit or stash them and run again, or run without isolation.';
    const lines = resumeRunLines({ ...none, landed: [task('#1', 'A')], blocked, left: [{ ...task('#2', 'B'), kind: 'ops', reason: 'Cut.' }] }, commands);
    expect(lines.slice(0, 3)).toEqual(['Landed the kept work of 1 task, without running it again:', '  #1 "A"', blocked]);
    expect(lines.join('\n')).not.toMatch(/Started the run|Nothing was left/);
    expect(resumeRunLines({ ...none, blocked }, commands)).toEqual([blocked]);
  });

  it('puts what was done before what was left, and says nothing of an empty part', () => {
    const lines = resumeRunLines({ ...none, landed: [task('#1', 'A')], left: [{ ...task('#2', 'B'), kind: 'ops', reason: 'Cut.' }] }, commands);
    expect(lines.indexOf('  #1 "A"')).toBeLessThan(lines.findIndex((l) => l.startsWith('Not run again')));
    expect(lines.join('\n')).not.toMatch(/Continuing|Started the run/);
  });

  it('says nothing was left to resume by itself when only tasks are left for the user', () => {
    expect(resumeRunLines({ ...none, left: [{ ...task('#2', 'B'), kind: 'script', reason: 'Cut.' }] }, commands)[0]).toBe('Nothing was left to resume by itself.');
  });

  it('never uses an em dash', () => {
    const all = resumeRunLines({ landed: [task('#1', 'A')], continued: [task('#2', 'B')], started: [task('#3', 'C')], left: [{ ...task('#4', 'D'), kind: 'continue', reason: 'No.' }] }, commands);
    expect(all.join('\n')).not.toContain('\u2014');
  });

  it('owes for a cut task with no saved session, and not for one the user stopped or was asked by', () => {
    const cut = { ...createTask({ id: 'a', order: 1, title: 'A', prompt: 'a' }), status: 'failed', verdict: { outcome: 'fail', reason: 'It was interrupted when Ordewell stopped, and nothing is running it now.', checks: [], decidedAt: '' } };
    const asked = { ...createTask({ id: 'b', order: 2, title: 'B', prompt: 'b' }), status: 'awaiting_user', awaitingReason: 'input' };
    const stopped = { ...createTask({ id: 'c', order: 3, title: 'C', type: 'script', commands: [['make']] }), status: 'pending', scriptAttempt: 1 };

    expect(owesResume({ tasks: [cut, asked, stopped] })).toBe(true);
    expect(owesResume({ tasks: [asked, stopped] })).toBe(false);
  });
});
