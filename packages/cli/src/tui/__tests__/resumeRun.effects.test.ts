import { describe, expect, it, vi } from 'vitest';
import type { ResumeRunResult, SurfacePlan } from '@ordewell/core';
import type { SessionSocket } from '../../apiClient';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import type { Action } from '../reducer';

/*
 * Resume run in the TUI (ADR-0081): `/resume-run` asks the daemon and says,
 * as one notice, what it landed, continued and started and what it left, with
 * the command to retry each; a session opened from disk says it owes work.
 */

const PLAN = { tasks: [], conversationHistory: [] } as unknown as SurfacePlan;
const task = (ref: string, title: string) => ({ id: `id-${ref}`, ref, title });
const none: ResumeRunResult = { landed: [], continued: [], started: [], left: [] };

function harness(resume: ResumeRunResult | Error = none, adopted: { plan: unknown } = { plan: PLAN }) {
  const actions: Action[] = [];
  const api = {
    resumeRun: vi.fn(async () => { if (resume instanceof Error) throw resume; return { message: 'x', result: resume }; }),
    getSession: vi.fn(async () => ({ meta: { id: 's1', goal: 'g' }, plan: PLAN })),
    adoptSession: vi.fn(async () => ({ ...adopted, goal: 'Plan B' })),
    recordSessionOpen: vi.fn(async () => ({ lastOpenedAt: '2026-12-11T09:00:00.000Z' })),
    getSettings: vi.fn(async () => ({})),
    getRunners: vi.fn(async () => ({ runners: [] })),
    followSession: vi.fn(() => ({ ready: Promise.resolve(true), ended: new Promise(() => {}), close: () => {} }) as SessionSocket),
  } as unknown as OrdewellApi & { resumeRun: ReturnType<typeof vi.fn> };
  const deps = {
    api, workspace: '/ws', port: 3742, dispatch: (action: Action) => { actions.push(action); }, newSessionId: () => 'session-new',
    setEnvVar: () => {}, saveAutonomy: () => ({ overridden: false }), setMouseCapture: () => {}, hasBin: () => true,
    pipeToClipboard: () => {}, writeTerminal: () => {}, reviveDaemon: vi.fn().mockResolvedValue(true),
    login: async () => ({ kind: 'exited' as const, code: 0 }), exit: () => {},
  } as unknown as EffectDeps;
  const notices = () => actions.flatMap((a) => (a.type === 'notice' ? [a.message] : []));
  return { api, deps, actions, notices };
}

describe('the resumeRun effect', () => {
  it('asks the daemon to resume the session', async () => {
    const h = harness();
    await runEffect({ type: 'resumeRun', sessionId: 's1' }, h.deps);
    expect(h.api.resumeRun).toHaveBeenCalledWith('s1');
  });

  it('says each part it did, and the tasks it left with the slash command to retry each', async () => {
    const h = harness({
      landed: [task('#2', 'Add login')],
      continued: [task('#3', 'Fix tests')],
      started: [task('#4', 'Build')],
      left: [{ ...task('#5', 'Migrate'), kind: 'script', reason: 'It was cut off when Ordewell stopped.' }],
    });
    await runEffect({ type: 'resumeRun', sessionId: 's1' }, h.deps);
    expect(h.notices()).toEqual([[
      'Landed the kept work of 1 task, without running it again:',
      '  #2 "Add login"',
      'Continuing 1 task in its saved session:',
      '  #3 "Fix tests"',
      'Started the run: 1 task starts as its dependencies finish:',
      '  #4 "Build"',
      'Not run again (1), for you to decide:',
      '  #5 "Migrate" (script)',
      '    It was cut off when Ordewell stopped.',
      '    To run it again: /retry 5',
    ].join('\n')]);
  });

  it('says nothing started when a dirty checkout held the run, and names /resume-run to land a landing again', async () => {
    const blocked = 'Nothing started: your checkout has uncommitted changes. Commit or stash them and run again, or run without isolation.';
    const h = harness({ ...none, blocked, left: [{ ...task('#1', 'Add parser'), kind: 'landing', reason: 'Git refused it again.' }] });
    await runEffect({ type: 'resumeRun', sessionId: 's1' }, h.deps);
    expect(h.notices()).toEqual([[
      blocked,
      'Not run again (1), for you to decide:',
      '  #1 "Add parser" (landing)',
      '    Git refused it again.',
      '    To land it again, without running it: /resume-run',
      '    To run it fresh instead: /retry 1',
    ].join('\n')]);
  });

  it('says there was nothing to resume', async () => {
    const h = harness();
    await runEffect({ type: 'resumeRun', sessionId: 's1' }, h.deps);
    expect(h.notices()).toEqual(['Nothing was left to resume.']);
  });

  it('reports a refusal in the daemon\'s words and says nothing was resumed', async () => {
    const h = harness(new Error('This session has no plan to resume.'));
    await runEffect({ type: 'resumeRun', sessionId: 's1' }, h.deps);
    expect(h.actions).toContainEqual(expect.objectContaining({ type: 'failed', message: expect.stringContaining('This session has no plan to resume.') }));
    expect(h.notices()).toEqual([]);
  });
});

describe('opening a session that owes work', () => {
  const landingFailed = { id: 't1', order: 1, title: 'Add login', type: 'ai', status: 'awaiting_user', awaitingReason: 'landing-failed', subtasks: [] };
  const interruptedScript = { id: 't2', order: 2, title: 'Migrate', type: 'script', status: 'failed', subtasks: [], verdict: { outcome: 'fail', reason: 'It was interrupted when Ordewell stopped, and nothing is running it now.', checks: [], decidedAt: '2026-12-11T09:00:00.000Z' } };
  const done = { id: 't3', order: 3, title: 'Docs', type: 'ai', status: 'completed', subtasks: [] };

  it('names /resume-run in the notice that it loaded', async () => {
    const h = harness(none, { plan: { tasks: [landingFailed, done], conversationHistory: [] } });
    await runEffect({ type: 'loadSession', sessionId: 'B' }, h.deps);
    expect(h.notices()).toEqual(['Loaded "Plan B". Work was left owed when it stopped: /resume-run lands it, picks up what was cut off and lists what is left for you.']);
  });

  it('names it for a cut script task too', async () => {
    const h = harness(none, { plan: { tasks: [interruptedScript], conversationHistory: [] } });
    await runEffect({ type: 'loadSession', sessionId: 'B' }, h.deps);
    expect(h.notices()[0]).toContain('/resume-run');
  });

  it('says nothing of work left owed when it rejoins a session the daemon kept running', async () => {
    const running = { id: 't2', order: 2, title: 'Build', type: 'ai', status: 'in_progress', subtasks: [] };
    const h = harness(none, { plan: { tasks: [landingFailed, running], conversationHistory: [] } });
    await runEffect({ type: 'loadSession', sessionId: 'B', rejoined: true }, h.deps);
    expect(h.notices()).toEqual(['Rejoined "Plan B" on the daemon an earlier TUI left running.']);
  });

  it('says nothing of it for a session that owes nothing', async () => {
    const h = harness(none, { plan: { tasks: [done], conversationHistory: [] } });
    await runEffect({ type: 'loadSession', sessionId: 'B' }, h.deps);
    expect(h.notices()).toEqual(['Loaded "Plan B".']);
  });
});
