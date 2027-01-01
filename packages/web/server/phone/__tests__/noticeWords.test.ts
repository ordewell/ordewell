import { describe, expect, it } from 'vitest';
import { INTERRUPTED_REASON, type Escalation } from '@ordewell/core';
import { noticeOf, type News } from '../noticeWords';

/* What a notice says (ADR-0088, "What is told"): the examples are the ADR's and protocol/vectors/push.json's. */

const SECRET = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
const wait = (over: Partial<Escalation> = {}, why = 'Its runner asks for your permission.'): News => ({
  kind: 'wait', session: 's1', goal: 'Add push to the relay',
  wait: {
    id: 'w', kind: 'approval', task: { id: 't2', ref: '#2', title: 'Build the endpoint' }, reason: `Its runner asks: curl -H "x-api-key: ${SECRET}" /etc/passwd`, options: [],
    guide: { why, brief: true, recommended: { option: null, reason: '' }, effects: {}, afterwards: { byItself: true, text: '' } }, ...over,
  },
});
const ended = (over: Partial<Extract<News, { kind: 'ended' }>> = {}): News => ({ kind: 'ended', session: 's1', goal: 'Add push to the relay', merge: false, ...over });

describe('one thing', () => {
  it('names the session and the task, and says its guide\'s line', () => {
    expect(noticeOf([wait()])).toEqual({ kind: 'needs-you', title: 'Add push to the relay', body: '#2 Build the endpoint: Its runner asks for your permission.', session: 's1' });
  });

  it.each([
    ['failed', 'failed', 'It failed.'], ['out-of-rounds', 'failed', 'Its loop ran out of rounds.'],
    ['landing-failed', 'blocked', 'Its work could not land.'], ['merge-gate', 'needs-you', 'It needs work that is not merged yet.'],
  ] as const)('says of %s only a sentence of its own, since its guide repeats a runner\'s words or a path', (kind, told, body) => {
    expect(noticeOf([wait({ kind }, `curl ${SECRET} in packages/api broke.`)])).toMatchObject({ kind: told, body: `#2 Build the endpoint: ${body}` });
  });

  it.each([
    ['input', 'needs-you'], ['checkpoint', 'needs-you'], ['by-hand', 'needs-you'], ['usage-limit', 'needs-you'], ['conflict', 'blocked'], ['files-changed', 'blocked'],
  ] as const)('calls %s %s', (kind, told) => {
    expect(noticeOf([wait({ kind }, 'It waits.')])).toMatchObject({ kind: told, body: '#2 Build the endpoint: It waits.' });
  });

  it('needs no task for the run\'s own', () => {
    expect(noticeOf([wait({ kind: 'planner', task: undefined }, 'Reply to the planner in the chat.')])).toMatchObject({ kind: 'needs-you', body: 'Reply to the planner in the chat.' });
    expect(noticeOf([wait({ kind: 'blocked-run', task: undefined }, 'The run did not start.')])).toMatchObject({ kind: 'blocked', body: 'The run did not start.' });
  });

  it('says a run ended, and that its work waits to be merged', () => {
    expect(noticeOf([ended()])).toEqual({ kind: 'finished', title: 'Add push to the relay', body: 'The run ended.', session: 's1' });
    expect(noticeOf([ended({ merge: true })])).toMatchObject({ body: 'The run ended. Its work waits for you to merge it.' });
  });
});

describe('a task a restart cut off (ADR-0081)', () => {
  const cut = (id = 'w') => wait({ id, kind: 'failed', reason: INTERRUPTED_REASON }, INTERRUPTED_REASON);

  it('is told as a wait that was interrupted, never as a failure', () => {
    expect(noticeOf([cut()])).toMatchObject({ kind: 'needs-you', body: '#2 Build the endpoint: It was interrupted.' });
  });

  it('is counted as interrupted where all are, and as failed only where all failed', () => {
    expect(noticeOf([cut(), cut('w2')]).body).toMatch(/^2 tasks interrupted: /);
    expect(noticeOf([cut(), wait({ id: 'w3', kind: 'failed', reason: 'The tests failed.' })])).toMatchObject({ kind: 'needs-you', body: expect.stringMatching(/^2 things wait for you: /) });
  });
});

describe('a question', () => {
  it.each(['input', 'by-hand', 'on-hold', 'checkpoint'] as const)('never reaches a notice of a wait (%s), alone or beside another', (kind) => {
    const asks = wait({ kind, question: { ask: `May I use hunter2 at internal.example? ${SECRET}`, whole: `I read hunter2. ${SECRET}` } }, 'It waits for your reply.');
    const other = wait({ id: 'w2', kind: 'input', question: { ask: 'hunter2?' }, guide: undefined });
    for (const news of [[asks], [asks, other], [other]]) expect(JSON.stringify(noticeOf(news))).not.toMatch(/hunter2|internal\.example|abcdefghijkl|May I/);
    expect(noticeOf([asks]).body).toBe('#2 Build the endpoint: It waits for your reply.');
  });
});

describe('several at once', () => {
  const second = wait({ id: 'w2', kind: 'checkpoint', task: { id: 't3', ref: '#3', title: 'Test it' } });
  it('are one notice that names each', () => {
    expect(noticeOf([wait(), second])).toMatchObject({ kind: 'needs-you', title: 'Add push to the relay', body: '2 things wait for you: #2 Build the endpoint, #3 Test it', session: 's1' });
  });

  it('are called failures when all are', () => {
    expect(noticeOf([wait({ kind: 'failed' }), wait({ kind: 'out-of-rounds', task: { id: 't3', ref: '#3', title: 'Test it' } })])).toMatchObject({ kind: 'failed', body: '2 tasks failed: #2 Build the endpoint, #3 Test it' });
  });

  it('name the run\'s own wait too', () => {
    expect(noticeOf([wait(), wait({ kind: 'planner', task: undefined })])).toMatchObject({ body: '2 things wait for you: #2 Build the endpoint, the planner' });
  });
});

describe('what a person or a planner wrote', () => {
  it('is one line, cut between characters to what the notice holds', () => {
    const long = noticeOf([{ ...wait({ task: { id: 't', ref: '#2', title: 'é🧪'.repeat(200) } }), goal: `Fix\n\tit \u202e${'🧪'.repeat(90)}` }]);
    expect(long.title).toMatch(/^Fix it 🧪+…$/u);
    expect(Buffer.byteLength(long.title)).toBeLessThanOrEqual(120);
    expect(Buffer.byteLength(long.body)).toBeLessThanOrEqual(400);
    // What to do about it is never what the cut takes.
    expect(long.body).toMatch(/…: Its runner asks for your permission\.$/);
    expect(`${long.title}${long.body}`).not.toMatch(/\p{Cs}/u);
  });

  it('loses the secrets in it', () => {
    const { title, body } = noticeOf([{ ...wait({ task: { id: 't', ref: '#2', title: `Use ${SECRET}` } }), goal: `Deploy with ${SECRET}` }]);
    expect(`${title} ${body}`).not.toContain('abcdefghijkl');
  });

  it.each(['', ' \n '])('is "Ordewell" for a session with no goal (%j)', (goal) => {
    expect(noticeOf([{ ...ended(), goal }]).title).toBe('Ordewell');
  });
});
