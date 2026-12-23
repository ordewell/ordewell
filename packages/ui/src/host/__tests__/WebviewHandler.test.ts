import { describe, expect, it } from 'vitest';
import type { CommandOutcome, IsolationMergeBlock } from '@ordewell/core';
import type { HostToWebview, WebviewToHost } from '../../protocol';
import { WebviewHandler, type WebviewSession } from '../WebviewHandler';

const DONE: CommandOutcome = { ok: true, message: 'Done.' };
const NOT_WAITING = 'The task is not waiting at a checkpoint: it was answered already, withdrawn, or has no runner left to hear it.';

/** A session that answers what the test says, behind the port both hosts supply. */
function harness(answers: { waits?: boolean; outcome?: CommandOutcome | Error } = {}) {
  const calls: unknown[][] = [];
  const posts: HostToWebview[] = [];
  const refusals: string[] = [];
  const answer = async (...call: unknown[]): Promise<CommandOutcome> => {
    calls.push(call);
    const outcome = answers.outcome ?? DONE;
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  const session: WebviewSession = {
    awaitsCheckpoint: () => ('waits' in answers ? answers.waits : true),
    execute: (command) => answer('execute', command),
    answerEscalation: (...given) => answer('answerEscalation', ...given),
  };
  const handler = new WebviewHandler({ session, post: (message) => posts.push(message), refused: (message) => refusals.push(message) });
  return { handler, calls, posts, refusals };
}

type Checkpoint = Extract<WebviewToHost, { type: 'answerCheckpoint' }>;
type Escalation = Extract<WebviewToHost, { type: 'answerEscalation' }>;
const checkpoint = (fields: Partial<Checkpoint> = {}): Checkpoint => ({ type: 'answerCheckpoint', answerId: 'a1', taskId: 't1', approved: true, ...fields });
const escalation = (fields: Partial<Escalation> = {}): Escalation => ({ type: 'answerEscalation', requestId: 'r1', id: 'failed:t1:2', option: 'retry', ...fields });

describe('WebviewHandler: a checkpoint answer', () => {
  it.each<[string, Partial<Checkpoint>, object]>([
    ['an approval', {}, { answer: 'approve' }],
    ['an approval with words and a raise', { reason: 'Round half up.', raiseTokens: 700_000 }, { answer: 'approve', reason: 'Round half up.', raiseTokens: 700_000 }],
    ['a rejection with its reason', { approved: false, reason: 'wrong approach' }, { answer: 'reject', reason: 'wrong approach' }],
    ['a rejection with no words', { approved: false, reason: '' }, { answer: 'reject' }],
  ])('sends %s as one command, and says it landed', async (_what, fields, sent) => {
    const h = harness();
    await h.handler.answerCheckpoint(checkpoint(fields));
    expect(h.calls).toEqual([['execute', { command: 'answer_checkpoint', task: 't1', ...sent }]]);
    expect(h.posts).toEqual([{ type: 'checkpointResult', answerId: 'a1' }]);
    expect(h.refusals).toEqual([]);
  });

  it('refuses a checkpoint nobody waits at in the daemon\'s words, and sends nothing', async () => {
    const h = harness({ waits: false });
    await h.handler.answerCheckpoint(checkpoint());
    expect(h.calls).toEqual([]);
    expect(h.posts).toEqual([{ type: 'checkpointResult', answerId: 'a1', error: NOT_WAITING }]);
    expect(h.refusals).toEqual([NOT_WAITING]);
  });

  it('sends the answer where only the session\'s host can say whether anyone waits', async () => {
    const h = harness({ waits: undefined });
    await h.handler.answerCheckpoint(checkpoint());
    expect(h.calls).toHaveLength(1);
  });

  it.each<[string, CommandOutcome | Error]>([
    ['the session refuses it', { ok: false, outcome: 'refused', message: 'The budget is spent.' }],
    ['the call fails', new Error('The budget is spent.')],
  ])('names the answer and why when %s', async (_what, outcome) => {
    const h = harness({ outcome });
    await h.handler.answerCheckpoint(checkpoint());
    expect(h.posts).toEqual([{ type: 'checkpointResult', answerId: 'a1', error: 'The budget is spent.' }]);
    expect(h.refusals).toEqual(['The budget is spent.']);
  });
});

describe('WebviewHandler: an escalation answer', () => {
  it('sends the option with its note and the user\'s yes, and says it landed', async () => {
    const h = harness();
    await h.handler.answerEscalation(escalation({ option: 'complete', note: 'by hand', confirmed: true }));
    expect(h.calls).toEqual([['answerEscalation', 'failed:t1:2', 'complete', 'by hand', true]]);
    expect(h.posts).toEqual([{ type: 'escalationAnswered', requestId: 'r1', id: 'failed:t1:2', ok: true }]);
  });

  it.each<[string, CommandOutcome | Error]>([
    ['the session refuses it', { ok: false, outcome: 'refused', message: 'That is no longer waiting on you.' }],
    ['the call fails', new Error('That is no longer waiting on you.')],
  ])('gives the inbox alone the reason when %s', async (_what, outcome) => {
    const h = harness({ outcome });
    await h.handler.answerEscalation(escalation());
    expect(h.posts).toEqual([{ type: 'escalationAnswered', requestId: 'r1', id: 'failed:t1:2', ok: false, message: 'That is no longer waiting on you.' }]);
    expect(h.refusals).toEqual([]);
  });

  const BLOCKED: IsolationMergeBlock[] = [{ repo: '.', reason: 'uncommitted-changes', files: ['src/login.tsx'] }];
  it('names what in the user\'s checkout held a Merge all it stopped', async () => {
    const h = harness({ outcome: { ok: false, outcome: 'refused', message: 'Merge all stopped.', payload: { kind: 'merge', result: { outcome: 'blocked', blocked: BLOCKED } } } });
    await h.handler.answerEscalation(escalation({ option: 'merge' }));
    expect(h.posts).toEqual([{ type: 'escalationAnswered', requestId: 'r1', id: 'failed:t1:2', ok: false, message: 'Merge all stopped.', heldBy: BLOCKED }]);
  });

  it('names no hold for a Merge all git stopped', async () => {
    const h = harness({ outcome: { ok: false, outcome: 'refused', message: 'It conflicts.', payload: { kind: 'merge', result: { outcome: 'conflict', files: ['a.ts'], branch: 'b' } } } });
    await h.handler.answerEscalation(escalation({ option: 'merge' }));
    expect(h.posts).toEqual([{ type: 'escalationAnswered', requestId: 'r1', id: 'failed:t1:2', ok: false, message: 'It conflicts.' }]);
  });
});
