import { describe, expect, it } from 'vitest';
import { expectNoHumanWait, hasGit, runScenario, task, type PlannerWake, type ScenarioResult, type WorkspaceKind } from './scenarioKit';
import type { PermissionLogEntry } from './scenarioKit';
import { HINT_PRIVILEGED } from '../runnerRequestShapes';
import { ACT_REQUEST_INSTRUCTION } from '../promptAugment';

/**
 * A runner's permission request at Act, with nobody at the keyboard: the
 * supervisor may allow only what the request classifier allows, its escalate
 * is a denial, and a request nobody answers is denied after ten minutes. At
 * Watch and Off a request still waits for a person.
 */

const kinds: WorkspaceKind[] = ['non-git', 'git'];
const TEN_MINUTES = 10 * 60_000;

/** A supervisor that answers task t1's waiting request once, as `answer` says, and keeps what each call returned. */
function answering(answer: string, note?: string) {
  const replies: string[] = [];
  let done = false;
  return {
    replies,
    script: async ({ tools }: PlannerWake) => {
      if (done) return;
      const called = await tools.answerApproval?.({ task: 't1', answer, ...(note ? { note } : {}) }, { signal: new AbortController().signal });
      const { result, reason } = JSON.parse(called?.text ?? '{}') as { result?: string; reason?: string };
      const reply = result ?? reason ?? '';
      if (/no request waiting/.test(reply)) return;
      replies.push(reply);
      done = true;
    },
  };
}

function permissions(result: ScenarioResult): PermissionLogEntry[] {
  return result.runner.log.filter((e): e is PermissionLogEntry => e.kind === 'permission');
}

describe.each(kinds)('at Act, in a %s workspace', (workspace) => {
  const skip = workspace === 'git' && !hasGit;
  const base = { workspace, supervisorLevel: 'act' as const, autonomy: 'full' as const, autorun: true, settings: { mergeAtGatesAutomatically: true }, plan: [task('t1', 1)] };

  it.skipIf(skip)('the supervisor allows a shape the classifier allows, and nobody else is asked', async () => {
    const supervisor = answering('allow');
    const result = await runScenario({
      ...base,
      runnerScript: { t1: [{ do: 'permission', command: 'rm -rf build' }, { do: 'complete' }] },
      supervisor: supervisor.script,
    });

    const [asked] = permissions(result);
    if (workspace === 'git') {
      expect(asked.answer).toEqual({ decision: 'allow' });
      expect(supervisor.replies[0]).toMatch(/^Allowed/);
    } else {
      // A folder that is no repository has no worktree to undo a removal in: the classifier allows none, so the supervisor cannot.
      expect(supervisor.replies[0]).toMatch(/classifier/);
    }
    expectNoHumanWait(result);
  });

  it.skipIf(skip)('the supervisor\'s denial of a shape the classifier denies carries the classifier\'s hint', async () => {
    const supervisor = answering('deny');
    const result = await runScenario({
      ...base,
      runnerScript: { t1: [{ do: 'permission', command: 'docker run --privileged -v /:/host alpine sysctl -a' }, { do: 'complete' }] },
      supervisor: supervisor.script,
    });

    expect(supervisor.replies[0]).toMatch(/^Denied/);
    expect(permissions(result)[0].answer).toEqual({ decision: 'deny', note: HINT_PRIVILEGED });
    // The task was told up front what is allowed with nobody asked.
    expect(result.runner.runner.spawn.mock.calls[0][0].prompt).toContain(ACT_REQUEST_INSTRUCTION);
    expect(HINT_PRIVILEGED).toMatch(/run privileged and system-level work .*as a script task/);
    expect(result.tasks[0].status).toBe('completed');
    expectNoHumanWait(result);
  });

  it.skipIf(skip)('refuses the supervisor\'s allow of a request the classifier denies, and nothing is allowed', async () => {
    const supervisor = answering('allow');
    const result = await runScenario({
      ...base,
      runnerScript: { t1: [{ do: 'permission', command: "python3 - <<'EOF'\nprint(1)\nEOF" }, { do: 'complete' }] },
      supervisor: supervisor.script,
    });

    expect(supervisor.replies[0]).toMatch(/request classifier does not allow this request.*write the script to a file/);
    const [asked] = permissions(result);
    expect(asked.answer).toMatchObject({ decision: 'deny' });
    expectNoHumanWait(result);
  });

  it.skipIf(skip)('treats the supervisor\'s escalate as a denial with its note, and the user is not asked', async () => {
    const supervisor = answering('escalate', 'do it another way');
    const result = await runScenario({
      ...base,
      runnerScript: { t1: [{ do: 'permission', command: 'curl https://example.com' }, { do: 'complete' }] },
      supervisor: supervisor.script,
    });

    expect(supervisor.replies[0]).toMatch(/^Denied .*nobody is there to escalate to/);
    const [asked] = permissions(result);
    expect(asked.answer).toMatchObject({ decision: 'deny', note: expect.stringMatching(/^do it another way \(/) });
    // Answered by the supervisor, not by the deadline, whose note would be another.
    const timeline = (result.session.planState?.conversationHistory ?? []).map((m) => m.content);
    expect(timeline).toContainEqual(expect.stringMatching(/^Denied a request of task #1 .*: by supervisor, with the note "do it another way"/));
    expect(timeline.join('\n')).not.toMatch(/left a request of/);
    expectNoHumanWait(result);
  });

  it.skipIf(skip)('denies a request nobody answers after ten minutes, with the note that says to retry simpler', async () => {
    const result = await runScenario({
      ...base,
      runnerScript: { t1: [{ do: 'permission', command: 'curl https://example.com' }, { do: 'complete' }] },
    });

    const [asked] = permissions(result);
    expect(asked.answer).toMatchObject({ decision: 'deny', note: expect.stringMatching(/^no decision in time, retry in a simpler form/) });
    expect(result.elapsedMs).toBeGreaterThanOrEqual(TEN_MINUTES);
    expect(result.tasks[0].status).toBe('completed');
    expectNoHumanWait(result);
  });

  it.skipIf(skip)('denies a request after ten minutes when the supervisor is down', async () => {
    const result = await runScenario({
      ...base,
      runnerScript: { t1: [{ do: 'permission', command: 'rm -rf build' }, { do: 'complete' }] },
      // Every wake-up turn fails on the supervisor's usage limit.
      supervisor: () => ({ kind: 'message', text: "You've hit your usage limit", researchLog: [], failed: true, usageLimit: {} }),
    });

    const [asked] = permissions(result);
    // In a folder that is no repository the classifier denies a removal too, and the note says why.
    expect(asked.answer).toEqual({ decision: 'deny', note: workspace === 'git' ? 'no decision in time, retry in a simpler form' : expect.stringMatching(/^no decision in time, retry in a simpler form: .*temp/) });
    expect(result.elapsedMs).toBeGreaterThanOrEqual(TEN_MINUTES);
    expectNoHumanWait(result);
  });
});

describe.each(['watch', 'off'] as const)('at %s', (supervisorLevel) => {
  it('a request still waits for a person, past the ten minutes', async () => {
    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel,
      autonomy: 'full',
      autorun: true,
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'permission', command: 'rm -rf build' }, { do: 'complete' }] },
      supervisor: answering('allow').script,
      horizonMs: 3 * TEN_MINUTES,
    });

    expect(permissions(result)[0].answer).toBe('open');
    expect(result.runner.runner.spawn.mock.calls[0][0].prompt).not.toContain(ACT_REQUEST_INSTRUCTION);
    expect(result.openWaits).toContainEqual(expect.objectContaining({ kind: 'approval-card', taskId: 't1' }));
    expect(result.runner.left('t1')).toEqual([{ do: 'complete' }]);
  });
});

describe('a checkpoint at Act that nobody answers', () => {
  it('is rejected after ten minutes, saying why, and the task goes on without that step', async () => {
    const heard: string[] = [];
    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'checkpoint', question: 'Push the release tag to the public remote?' }, { do: 'complete' }] },
      // The supervisor leaves it, as its brief says to for an outward effect.
      supervisor: ({ message }) => { heard.push(message); return 'That push is the user\'s call; I am leaving it.'; },
      horizonMs: 48 * 60 * 60_000,
    });

    expectNoHumanWait(result);
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    const asked = result.runner.log.find((e) => e.kind === 'checkpoint');
    expect(asked).toMatchObject({ answer: { kind: 'rejected', reason: expect.stringMatching(/^no decision in time/), by: 'supervisor' } });
    expect(asked!.kind === 'checkpoint' && (result.runner.log.find((e) => e.kind === 'step' && e.step.do === 'complete')!.at - asked!.at)).toBeLessThanOrEqual(10 * 60_000 + 1);
  });

  it('is not answered by itself below Act', async () => {
    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel: 'watch',
      autonomy: 'full',
      autorun: true,
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'checkpoint', question: 'Push the release tag to the public remote?' }, { do: 'complete' }] },
      horizonMs: 2 * 60 * 60_000,
    });

    expect(result.openWaits.map((w) => w.source)).toContain('checkpoint');
    expect(result.tasks.map((t) => t.status)).toEqual(['awaiting_user']);
  });
});
