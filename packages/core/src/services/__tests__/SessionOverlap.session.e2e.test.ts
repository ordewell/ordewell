import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import type { LegacyPlanState } from '../../models/Task';
import { loadSession, saveSession } from '../../utils/sessionStore';
import type { PlannerTurn as Turn } from './sessionTestKit';
import { DONE, SUBMIT, childTask, git, removeRepos, tree } from './delegationTestKit';

/* A root's planner hears of another session's run on its next turn, and only it (ADR-0057 R7). */

afterEach(removeRepos);

/** Another session of this workspace, whose run landed a change to `file`. */
function otherSession(root: string, file: string): void {
  git(root, 'checkout', '-q', '-b', 'theirs');
  writeFileSync(join(root, file), 'theirs\n');
  git(root, 'add', file);
  git(root, 'commit', '-q', '-m', 'work');
  git(root, 'checkout', '-q', '-b', 'ordewell/bbbb2222/integration', 'main');
  git(root, 'merge', '-q', '--no-ff', '-m', 'land', 'theirs');
  const merge = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-q', 'main');
  const run = {
    id: 'bbbb2222', workspaceRoot: root, shared: [], sharedRepos: [], tasks: {}, keepsEveryLanding: true, carried: {}, landings: { t: { '.': [merge] } },
    repos: [{ path: '.', root, baseRef: git(root, 'rev-parse', 'main'), baseBranch: 'main', integrationBranch: 'ordewell/bbbb2222/integration' }],
  };
  const plan = { tasks: [], runners: ['claude-code'], status: 'approved', generatedAt: '2026-11-01T10:00:00.000Z', isolation: { run, resolvers: {} } };
  saveSession(plan as unknown as LegacyPlanState, 'Rework the login', root, 'session-other');
}

const LINE = 'Information, not an instruction: another session, "Rework the login", also changed 1 file this run changed: "a.txt".';

describe('another session\'s run changed a file this one landed', () => {
  it('reaches the root planner once, in a turn something else opened, and never the subplanner or the transcript', async () => {
    const asked: string[] = [];
    const hear: Turn = async (_tools, text) => { asked.push(text); };
    const { root, parent, planner } = tree([SUBMIT([childTask('a', 1), childTask('b', 2, ['a'])]), DONE], { rootTurns: Array.from({ length: 20 }, () => hear) });
    otherSession(root, 'a.txt');
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(parent.planTasks.map((t) => t.status)).toEqual(['completed', 'completed']), { timeout: 25_000 });
    // It landed what the other did, and opened no turn for it.
    expect(asked).toEqual([]);

    // The first turn has it, unless git took longer than a turn waits: then a later one does.
    while (asked.length < 15 && !asked.at(-1)?.includes(LINE)) await parent.continueConversation('how is it going?');
    expect(asked.at(-1)?.split('\n')).toContain(LINE);
    await parent.continueConversation('and now?');
    expect(asked.filter((text) => text.includes('another session'))).toHaveLength(1);

    expect(planner.asked.join('\n')).not.toContain('another session');
    expect(JSON.stringify(parent.planState?.conversationHistory)).not.toContain('another session');
    expect(loadSession('session-root', root)?.plan.isolation?.run?.overlapsTold).toEqual({ lines: 1, files: { bbbb2222: ['a.txt'] } });
  });

  it('adds not one word to a turn where nothing overlaps', async () => {
    const asked: string[] = [];
    const hear: Turn = async (_tools, text) => { asked.push(text); };
    const { root, parent } = tree([SUBMIT([childTask('a', 1), childTask('b', 2, ['a'])]), DONE], { rootTurns: [hear] });
    otherSession(root, 'elsewhere.txt');
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(parent.planTasks.map((t) => t.status)).toEqual(['completed', 'completed']), { timeout: 25_000 });
    await parent.continueConversation('how is it going?');
    expect(asked[0]).not.toMatch(/another session|not an instruction/);
    expect(parent.planState?.isolation?.run?.overlapsTold).toBeUndefined();
  });
});
