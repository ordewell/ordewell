import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LegacyPlanState } from '../../models/Task';
import type { Session } from '../createSession';
import { removeDir } from '../../testing';
import { basename, join } from 'path';
import { change, harness, mergeAll, roots, settledRun, tempDir, USER, write, type Work } from './checkoutMergeKit';
import { git, hasGit, initRepo } from './gitWorktreeIsolationKit';

/**
 * What a planner is told, with its next turn, of landed work that left the
 * waiting state (ADR-0013), against real git: one line, however it left, for a
 * planner that stays live and one started again from the transcript.
 */

afterEach(async () => { while (roots.length) await removeDir(roots.pop()!); });

const adds = (file: string): Work => (cwd) => write(cwd, { [file]: 'by the run\n' });

/** A planner that answers every turn, and the text it was sent in each. */
function planner() {
  const heard: string[] = [];
  let live = true;
  const answer = { kind: 'message' as const, text: 'ok', researchLog: [] };
  return {
    heard,
    /** Its context goes, as an app that quit leaves it: the next turn replays the transcript. */
    restart: () => { live = false; },
    aiService: {
      startConversation: vi.fn(async ({ initialMessage = '' }: { initialMessage?: string }) => { live = true; heard.push(initialMessage); return answer; }),
      continueConversation: vi.fn(async (message: string) => { heard.push(message); return answer; }),
      hasActiveConversation: () => live,
      reset: () => { live = false; },
    },
  };
}

/** {@link planner}, live from the start, as the session takes it. */
function planned() {
  const { aiService, heard } = planner();
  return { aiService, heard };
}

const linesOf = (heard: readonly string[]) => heard.map((text) => text.split('\n').filter((line) => line.startsWith('Landed work:')));

async function landed(files: Record<string, string> = { t1: 'a.txt', t2: 'b.txt' }, settings: Parameters<typeof harness>[4] = {}, root = initRepo(tempDir())) {
  const ai = planner();
  const tasks = Object.keys(files).map((id, i) => change(id, i + 1));
  const run = harness(root, tasks, Object.fromEntries(Object.entries(files).map(([id, file]) => [id, adds(file)])), {}, settings, { aiService: ai.aiService });
  await run.session.continueConversation('Hello');
  await run.session.execute({ command: 'run_plan' }, USER);
  for (const id of Object.keys(files)) await settledRun(run.session, id);
  // A task reads as completed while its run still closes, and handing it over takes the integration worktree down.
  await vi.waitFor(() => expect(run.messages.map((m) => m.type)).toContain('isolation_handoff'));
  return { root, ai, ...run };
}

const integration = (session: Session): string => (session.planState as LegacyPlanState).isolation!.run.repos[0].integrationBranch;

const MERGED = "Landed work: 2 tasks merged into the user's branch; none waits to be merged.";
const DISCARDED = 'Landed work: 2 tasks discarded (work gone); none waits to be merged.';

const UNDONE = "Landed work: 2 tasks no longer in the user's branch as merged (taken out or rewritten); none waits to be merged.";

const ways: [string, (at: { root: string; session: Session }) => Promise<unknown>, string][] = [
  ['Merge all', ({ session }) => mergeAll(session), MERGED],
  ['a merge by hand with git', async ({ root, session }) => { git(root, 'merge', '-q', '--no-edit', integration(session)); }, MERGED],
  ['Discard', ({ session }) => session.discardRun(), DISCARDED],
  ['a revert of one task', async ({ session }) => { const { ok, message } = await session.execute({ command: 'revert_task', task: 't2', confirmed: true }, USER); expect({ ok, message }).toMatchObject({ ok: true }); }, 'Landed work: 1 task reverted; 1 still waits to be merged.'],
];

describe.skipIf(!hasGit)('landed work that left the waiting state', () => {
  it.each(ways)('by %s is told once to a planner that stays live', async (_way, leave, line) => {
    const at = await landed();
    await at.session.continueConversation('How did it go?');
    await leave(at);
    await at.session.continueConversation('A second goal');
    await at.session.continueConversation('And a third');
    expect(linesOf(at.ai.heard)).toEqual([[], [], [line], []]);
  });

  it.each(ways)('by %s is told once to a planner started again', async (_way, leave, line) => {
    const at = await landed();
    await leave(at);
    at.ai.restart();
    await at.session.continueConversation('A second goal');
    await at.session.continueConversation('And a third');
    expect(linesOf(at.ai.heard)).toEqual([[], [line], []]);
  });

  it('by automatic merging, at a merge gate and at the end, is told once for all it merged since', async () => {
    const ai = planned();
    const at = harness(initRepo(tempDir()), [change('t1', 1), change('o2', 2, { ops: true, dependencies: ['t1'] }), change('t3', 3, { dependencies: ['o2'] })], { t1: adds('a.txt'), t3: adds('b.txt') }, {}, { mergeAtGatesAutomatically: true }, ai);
    await at.session.execute({ command: 'run_plan' }, USER);
    await settledRun(at.session, 't3');
    await vi.waitFor(() => expect(at.session.runMergeView()).toBeNull());
    await at.session.continueConversation('How did it go?');
    await at.session.continueConversation('A second goal');
    expect(linesOf(ai.heard)).toEqual([[MERGED], []]);
  });

  it('by hand in one repository of several counts the tasks whose every repository holds it', async () => {
    const root = tempDir();
    initRepo(join(root, 'api'));
    initRepo(join(root, 'web'));
    const both: Work = (cwd) => write(cwd, { 'api/b.txt': 'b\n', 'web/b.txt': 'b\n' });
    const ai = planned();
    const at = harness(root, [change('t1', 1), change('t2', 2)], { t1: adds('api/a.txt'), t2: both }, {}, {}, ai);
    await at.session.execute({ command: 'run_plan' }, USER);
    for (const id of ['t1', 't2']) await settledRun(at.session, id);
    const branch = integration(at.session);
    git(join(root, 'api'), 'merge', '-q', '--no-edit', branch);
    await at.session.continueConversation('Merged api');
    git(join(root, 'web'), 'merge', '-q', '--no-edit', branch);
    await at.session.continueConversation('Merged web');
    expect(linesOf(ai.heard)).toEqual([["Landed work: 1 task merged into the user's branch; 1 still waits to be merged."], ["Landed work: 1 task merged into the user's branch; none waits to be merged."]]);
  });

  it.each([['merged by hand', MERGED], ['discarded', DISCARDED]])('while no process held the session, %s, is told by the one that opens it', async (how, line) => {
    const at = await landed();
    if (how === 'discarded') await at.session.discardRun();
    else git(at.root, 'merge', '-q', '--no-edit', integration(at.session));
    const saved = structuredClone(at.session.planState as LegacyPlanState);
    at.session.destroy();
    const ai = planned();
    const { session } = harness(at.root, saved.tasks, {}, saved, {}, ai);
    await session.continueConversation('A second goal');
    await session.continueConversation('And a third');
    expect(linesOf(ai.heard)).toEqual([[line], []]);
  });

  it('taken back out after Merge all cleared the run is never called merged, and is again once it is back', async () => {
    const at = await landed();
    const before = git(at.root, 'rev-parse', 'HEAD').trim();
    await mergeAll(at.session);
    const merged = git(at.root, 'rev-parse', 'HEAD').trim();
    git(at.root, 'reset', '-q', '--hard', before);
    await at.session.continueConversation('I undid that merge');
    await at.session.continueConversation('Go on');
    git(at.root, 'reset', '-q', '--hard', merged);
    await at.session.continueConversation('It is back');
    await at.session.continueConversation('Go on');
    expect(linesOf(at.ai.heard)).toEqual([[], [UNDONE], [], [MERGED], []]);
  });

  it('is not looked for task by task because the user committed, and a merge into their branch while another is checked out is told', async () => {
    const at = await landed();
    await at.session.continueConversation('How did it go?');
    const look = vi.spyOn((at.session as unknown as { orchestrator: { lookAtLanded(): Promise<void> } }).orchestrator, 'lookAtLanded');
    git(at.root, 'commit', '-q', '--allow-empty', '-m', 'mine');
    await at.session.continueConversation('I committed');
    expect(look).not.toHaveBeenCalled();
    look.mockRestore();
    const main = git(at.root, 'symbolic-ref', '--short', 'HEAD').trim();
    git(at.root, 'checkout', '-q', '-b', 'aside');
    git(at.root, 'fetch', '-q', '.', `${integration(at.session)}:refs/heads/trial`);
    git(at.root, 'worktree', 'add', '-q', join(at.root, '..', `${basename(at.root)}-main`), main);
    git(join(at.root, '..', `${basename(at.root)}-main`), 'merge', '-q', '--no-edit', 'trial');
    roots.push(join(at.root, '..', `${basename(at.root)}-main`));
    await at.session.continueConversation('Merged beside');
    expect(linesOf(at.ai.heard)).toEqual([[], [], [], [MERGED]]);
  });

  it('taken out is told of an earlier run though a later one is merged', async () => {
    const ai = planned();
    const at = harness(initRepo(tempDir()), [change('t1', 1), change('t2', 2)], { t1: adds('a.txt'), t2: adds('b.txt') }, {}, {}, ai);
    const only = async (id: string) => {
      expect(await at.session.execute({ command: 'run_task', task: id }, USER)).toMatchObject({ ok: true });
      await settledRun(at.session, id);
      await mergeAll(at.session);
    };
    const root = at.session.workspaceRoot!;
    const before = git(root, 'rev-parse', 'HEAD').trim();
    await only('t1');
    git(root, 'reset', '-q', '--hard', before);
    await only('t2');
    await at.session.continueConversation('A second goal');
    expect(linesOf(ai.heard)).toEqual([["Landed work: 1 task merged into the user's branch, 1 no longer in the user's branch as merged (taken out or rewritten); none waits to be merged."]]);
  });

  it.each([['with the session open', false], ['while no process held the session', true]])('says nothing of work whose integration branch was deleted by hand %s: it may be lost, or squash-merged', async (_when, closed) => {
    const at = await landed();
    const branch = integration(at.session);
    const saved = structuredClone(at.session.planState as LegacyPlanState);
    if (closed) at.session.destroy();
    git(at.root, 'branch', '-D', branch);
    git(at.root, 'commit', '-q', '--allow-empty', '-m', 'mine');
    const ai = closed ? planned() : at.ai;
    const { session } = closed ? harness(at.root, saved.tasks, {}, saved, {}, ai) : at;
    await session.continueConversation('A second goal');
    await session.continueConversation('And a third');
    expect(linesOf(ai.heard).flat()).toEqual([]);
  });

  it('says nothing while work only waits, and a read of the tasks says where each one\'s is', async () => {
    const at = await landed();
    await at.session.continueConversation('How did it go?');
    expect(linesOf(at.ai.heard)).toEqual([[], []]);
    await mergeAll(at.session);
    at.ai.aiService.continueConversation.mockImplementationOnce(async (message) => { at.ai.heard.push(message); return { kind: 'task_query', query: { tasks: ['#1'], fields: ['description'], catalog: false }, researchLog: [] } as never; });
    await at.session.continueConversation('Is #1 merged?');
    expect(at.ai.heard.at(-1)).toContain('[completed] type:AI landed:merged');
  });
});
