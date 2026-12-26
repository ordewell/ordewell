import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { E2eStore, fromBase64url, pushCollapse, toBase64url } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { sendNotice } from '../sendNotice';
import { NoticePhone, TestPush } from './testPush';

/* One notice from this computer to the push endpoint, and its answer (ADR-0088, "Push"). */

let dir: string;
let store: E2eStore;
let push: TestPush;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ordewell-notice-'));
  store = new E2eStore(join(dir, 'e2e'));
  push = await TestPush.start();
});
afterEach(async () => { await push.stop(); await removeDir(dir); });

const WORDS = { kind: 'needs-you' as const, title: 'Add push to the relay', body: '#2 Build the endpoint: It asks you a question.', session: 'sess-1' };
const send = (phone: NoticePhone, over: { words?: typeof WORDS; workspace?: string; timeoutMs?: number } = {}) => sendNotice({
  endpoint: push.url, identity: store.identity(), phone: { ...store.phones().find(({ id }) => id === phone.id)!, push: phone.credential },
  words: over.words ?? WORDS, workspace: over.workspace ?? '/Users/ada/relay', about: { session: 'sess-1', wait: 'checkpoint:t2:1' }, ...(over.timeoutMs ? { timeoutMs: over.timeoutMs } : {}),
});

it('arrives signed and sealed, opens with that phone\'s key alone, and tells the endpoint nothing of what it says', async () => {
  const phone = new NoticePhone(store, 'one');
  const other = new NoticePhone(store, 'two');
  expect(await send(phone)).toEqual({ kind: 'told' });

  const [{ message, text }] = push.sent;
  expect(phone.open(message.ciphertext)).toEqual({
    v: 1, id: expect.stringMatching(/^[\w-]{22}$/), ts: expect.any(Number), ...WORDS, workspace: '/Users/ada/relay',
  });
  expect(() => other.open(message.ciphertext)).toThrow();
  expect(message.credential).toBe(phone.credential);
  // Words too long for a ciphertext to spell by chance.
  expect(text).not.toMatch(/Users\/ada|sess-1|endpoint|question|needs-you|checkpoint/i);
});

it('is as long as any other, and new each time, under the same id for the same wait', async () => {
  const phone = new NoticePhone(store, 'one');
  await send(phone);
  await send(phone, { words: { ...WORDS, body: 'x'.repeat(400) } });
  const [first, second] = push.sent.map(({ message }) => message);
  expect(first.ciphertext).toHaveLength(second.ciphertext.length);
  expect(phone.open(first.ciphertext).id).not.toBe(phone.open(second.ciphertext).id);
  expect(second.collapse).toBe(first.collapse);
  expect(first.collapse).toBe(pushCollapse(fromBase64url(store.identity().noise.private) as Uint8Array, { phone: toBase64url(phone.relay.publicKey), session: 'sess-1', wait: 'checkpoint:t2:1' }));
});

it.each([['too long a folder', `/${'w'.repeat(600)}`], ['a folder with a line break', '/a\nb'], ['one whose escapes take it past its size', '\\'.repeat(500)]])('leaves out %s', async (_what, workspace) => {
  const phone = new NoticePhone(store, 'one');
  expect(await send(phone, { workspace, words: { ...WORDS, body: '"'.repeat(400) } })).toEqual({ kind: 'told' });
  expect(phone.open(push.sent[0].message.ciphertext)).not.toHaveProperty('workspace');
});

it.each([
  [410, undefined, { kind: 'gone' }], [429, '120', { kind: 'wait', ms: 120_000 }], [503, '3600', { kind: 'wait', ms: 3_600_000 }],
  [503, '86400', { kind: 'wait', ms: 3_600_000 }], [429, undefined, { kind: 'wait', ms: 60_000 }], [429, 'soon', { kind: 'wait', ms: 60_000 }],
  [500, '7', { kind: 'failed', why: 'it answered 500' }], [401, undefined, { kind: 'failed', why: 'it answered 401' }],
  [200, undefined, { kind: 'failed', why: 'it answered 200' }], [307, undefined, { kind: 'failed', why: 'it answered 307' }],
] as const)('hears a %s with Retry-After %s', async (status, retryAfter, said) => {
  push.answers = [[status, retryAfter]];
  expect(await send(new NoticePhone(store, 'one'))).toEqual(said);
  expect(push.asked).toBe(1);
});

it('gives up on an endpoint that does not answer', async () => {
  push.answers = [[0]];
  expect(await send(new NoticePhone(store, 'one'), { timeoutMs: 50 })).toEqual({ kind: 'failed', why: 'it did not answer' });
});
