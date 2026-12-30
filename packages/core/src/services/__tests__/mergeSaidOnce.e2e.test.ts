import { afterEach, describe, expect, it } from 'vitest';
import { EMPTY_CONVERSATION, fromTranscript, reduceConversation } from '../../conversation';
import { removeDir } from '../../testing';
import type { Session } from '../createSession';
import type { SessionMessage, SessionNotice } from '../SessionMessage';
import { change, harness, mergeAll, roots, settledRun, tempDir, USER, write } from './checkoutMergeKit';
import { git, hasGit, initRepo } from './gitWorktreeIsolationKit';
import { closeSessions } from './sessionTestKit';

/*
 * What a person reads of a merge and of a run with nothing left: one line for
 * each, whichever surface draws it. The reply of a call is the surface's to
 * show as well, so a refusal it brings is no line of the conversation.
 */


afterEach(async () => {
  await closeSessions();
  for (const root of roots.splice(0)) await removeDir(root);
});

/** Every line a surface draws of what came since: the stream as it folds it, and the notices beside it. */
function drawnSince(messages: SessionMessage[], notices: SessionNotice[]) {
  const [m, n] = [messages.length, notices.length];
  return (): string[] => {
    const view = messages.slice(m).filter((msg) => msg.type === 'execution_action').reduce((v, msg) => reduceConversation(v, msg as never), EMPTY_CONVERSATION);
    return [...view.blocks.flatMap((block) => (block.type === 'message' ? [block.text] : [])), ...notices.slice(n).map((notice) => notice.message)];
  };
}

/** The lines a reload draws, and those a planner reads. */
const reloaded = (session: Session) => fromTranscript(session.planState!.conversationHistory as never, []).blocks.flatMap((block) => (block.type === 'message' ? [block.text] : []));
const kept = (session: Session) => session.planState!.conversationHistory!.map((entry) => entry.content);

async function landed(run: Record<string, string> = { 'app.js': 'by the run\n' }) {
  const root = initRepo(tempDir(), { 'app.js': 'app\n' });
  const env = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, run) });
  await env.session.execute({ command: 'run_plan' }, USER);
  await settledRun(env.session, 't1');
  return { root, ...env };
}

describe.skipIf(!hasGit)('a merge the user asked for is said once', () => {
  it('that went through', async () => {
    const { session, messages, notices } = await landed();
    const drawn = drawnSince(messages, notices);

    expect(await mergeAll(session)).toMatchObject({ outcome: 'merged' });

    expect(drawn().filter((line) => /merged/i.test(line))).toEqual(['You merged the run\'s work into your branch.']);
    expect(reloaded(session)).toContain('You merged the run\'s work into your branch.');
  });

  it('that their own uncommitted changes stopped, with what to do next, and the same after a reload', async () => {
    const { root, session, messages, notices } = await landed();
    write(root, { 'app.js': 'mine\n' });
    const drawn = drawnSince(messages, notices);

    const { message } = await session.execute({ command: 'merge_all' }, USER);

    const line = 'You asked to merge all. Merged nothing: your checkout has uncommitted changes to app.js. Commit or stash them, then merge again.';
    expect(drawn()).toEqual([line]);
    expect(reloaded(session).filter((text) => text.includes('app.js'))).toEqual([line]);
    expect(message).toBe('Merged nothing: your checkout has uncommitted changes to app.js. Commit or stash them, then merge again.');
  });

  it('that conflicted with a commit of theirs, with what to do next', async () => {
    const { root, session, messages, notices } = await landed();
    write(root, { 'app.js': 'mine\n' });
    git(root, 'commit', '-qam', 'mine');
    const drawn = drawnSince(messages, notices);

    await session.execute({ command: 'merge_all' }, USER);

    const said = drawn().filter((line) => /conflict/i.test(line));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^You asked to merge all\. Merging ordewell\/\S+ conflicted in app\.js, so nothing changed\. Merge it with git and resolve the conflict\.$/);
    expect(said[0]).not.toContain('the user');
  });
});

describe.skipIf(!hasGit)('a run with nothing left', () => {
  it('is answered in the reply alone, and the planner still finds that it was asked', async () => {
    const { session, messages, notices } = await landed();
    const drawn = drawnSince(messages, notices);

    const outcome = await session.execute({ command: 'run_plan' }, USER);

    expect(outcome).toMatchObject({ ok: false, message: 'Every task has already completed: there is nothing left to run.' });
    expect(drawn()).toEqual([]);
    expect(reloaded(session)).not.toContainEqual(expect.stringContaining('nothing left to run'));
    expect(kept(session)).toContain('You asked to run the plan; refused: Every task has already completed: there is nothing left to run.');
  });
});
