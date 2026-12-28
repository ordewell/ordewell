import { describe, it, expect, vi } from 'vitest';
import type { Attachment } from '@ordewell/core';
import { ChatSessionHost, type ChatTurn, type SessionPort, type SharedQueuePort, type TurnOutcome } from '../ChatSessionHost';
import { ConversationViewHost } from '../ConversationViewHost';
import type { ComposerFile, HostToWebview } from '../../shared/protocol';

/*
 * Files the composer attached go to the session first (the host's upload),
 * and the message names what the upload answered, whether it is sent at once,
 * held behind a turn, queued for every client, or sent now.
 */

const file = (name: string): ComposerFile => ({ name, mime: 'image/png', data: 'AAAA' });
const kept = (name: string): Attachment => ({ id: `att-${name}`, sha256: 'a'.repeat(64), name, mime: 'image/png', bytes: 3, width: 3, height: 2, kind: 'image' });

function harness({ queue }: { queue?: SharedQueuePort } = {}) {
  const posts: HostToWebview[] = [];
  const conversation = new ConversationViewHost((msg) => posts.push(msg));
  const turns: { text: string; turn: ChatTurn }[] = [];
  const state = { busy: false, refuseUpload: undefined as string | undefined, outcome: { ok: true } as TurnOutcome };
  const attach = vi.fn(async (files: readonly ComposerFile[]) => {
    if (state.refuseUpload) throw new Error(state.refuseUpload);
    return files.map((f) => kept(f.name));
  });
  const port = {
    sessionId: () => 's1',
    generating: () => state.busy,
    answering: () => false,
    converse: async (text: string, turn: ChatTurn) => {
      turns.push({ text, turn });
      return state.outcome;
    },
    attach,
    ...(queue ? { queue } : {}),
  } as unknown as SessionPort;
  const chat = new ChatSessionHost(conversation, port);
  return {
    chat, conversation, state, turns, attach,
    held: () => posts.filter((m): m is Extract<HostToWebview, { type: 'heldPrompts' }> => m.type === 'heldPrompts').at(-1)?.prompts ?? [],
    unsent: () => posts.flatMap((m) => (m.type === 'promptUnsent' ? [m.text] : [])),
    /** What came back to the composer, words and files. */
    givenBack: () => posts.flatMap((m) => (m.type === 'promptUnsent' ? [{ text: m.text, attachments: m.attachments ?? [] }] : [])),
  };
}

describe('ChatSessionHost attachments', () => {
  it('uploads the files, then asks the turn with what the upload answered and draws the message with their names', async () => {
    const h = harness();

    await h.chat.send('this breaks', true, undefined, [file('shot.png')]);

    expect(h.attach).toHaveBeenCalledWith([file('shot.png')]);
    expect(h.turns).toEqual([{ text: 'this breaks', turn: { now: false, attachments: [kept('shot.png')] } }]);
    expect(h.conversation.blocks).toEqual([expect.objectContaining({ role: 'user', text: 'this breaks', attachments: [{ name: 'shot.png', kind: 'image', sha256: 'a'.repeat(64) }] })]);
  });

  it.each([['this breaks'], ['']])('keeps naming the files under the message %j once the turn that answers it opens', async (text) => {
    const h = harness();
    await h.chat.send(text, true, undefined, [file('shot.png')]);

    h.conversation.receive({ type: 'planner_turn_started', turnId: 'turn-1', prompt: text });

    expect(h.conversation.blocks).toEqual([expect.objectContaining({ role: 'user', text, turnId: 'turn-1', attachments: [{ name: 'shot.png', kind: 'image', sha256: 'a'.repeat(64) }] })]);
  });

  it('gives a message back with its files when the session refuses one of them', async () => {
    const h = harness();
    h.state.outcome = { ok: false, code: 'attachment_missing' };
    await h.chat.send('this breaks', true, undefined, [{ kept: kept('shot.png') }]);
    expect(h.givenBack()).toEqual([{ text: 'this breaks', attachments: [kept('shot.png')] }]);
    expect(h.conversation.blocks).toEqual([]);
  });

  it('tries a failed message again with the files it was sent with', async () => {
    const h = harness();
    h.state.outcome = { ok: false };
    await h.chat.send('this breaks', true, undefined, [file('shot.png')]);
    await h.chat.sendAgain('this breaks');
    expect(h.turns[1]).toEqual({ text: 'this breaks', turn: { now: false, attachments: [kept('shot.png')] } });
    await h.chat.send('and this', true);
    await h.chat.sendAgain('and this');
    expect(h.turns[3]).toEqual({ text: 'and this', turn: { now: false } });
  });

  it('gives the words back to the composer when the upload is refused, sending nothing', async () => {
    const h = harness();
    h.state.refuseUpload = 'The file is not image/png.';

    await expect(h.chat.send('this breaks', true, undefined, [file('shot.png')])).rejects.toThrow('The file is not image/png.');

    expect(h.turns).toEqual([]);
    expect(h.unsent()).toEqual(['this breaks']);
  });

  it('holds a message typed during a turn with its files, and sends them with it once the turn is over', async () => {
    const h = harness();
    h.state.busy = true;

    await h.chat.send('and this', true, undefined, [file('b.png')]);
    expect(h.held()).toEqual([{ text: 'and this', attachments: [kept('b.png')] }]);

    h.state.busy = false;
    await h.chat.release();
    expect(h.turns).toEqual([{ text: 'and this', turn: { now: false, attachments: [kept('b.png')] } }]);
  });

  it('queues a message for every client with its files', async () => {
    const add = vi.fn(async () => undefined);
    const h = harness({ queue: { ready: () => true, add, remove: async () => undefined } });
    h.state.busy = true;

    await h.chat.send('later', true, undefined, [file('c.png')]);

    expect(add).toHaveBeenCalledWith('later', [kept('c.png')]);
  });

  it('names the files of a message queued for every client once the turn that takes it opens', async () => {
    const h = harness({ queue: { ready: () => true, add: async () => undefined, remove: async () => undefined } });
    h.state.busy = true;
    await h.chat.send('look at this', true, undefined, [file('shot.png')]);
    h.conversation.showQueue([{ id: 'q1', text: 'look at this', own: true, attachments: [{ name: 'shot.png', kind: 'image' }] }]);

    // No line was drawn for it as it was queued: the turn's own start names its files.
    h.conversation.receive({ type: 'planner_turn_started', turnId: 'turn-2', prompt: 'look at this', queued: true, attachments: [{ name: 'shot.png', kind: 'image' }] });

    const users = h.conversation.blocks.filter((b) => b.type === 'message' && b.role === 'user');
    expect(users).toEqual([expect.objectContaining({ text: 'look at this', turnId: 'turn-2', attachments: [{ name: 'shot.png', kind: 'image' }] })]);
  });

  it('sends what was held behind a turn as one message only as far as the cap on a message\'s files, and the rest after it', async () => {
    const h = harness();
    h.state.busy = true;
    const six = (tag: string) => Array.from({ length: 6 }, (_, n) => file(`${tag}${n}.png`));
    await h.chat.send('first', true, undefined, six('a'));
    await h.chat.send('second', true, undefined, six('b'));

    h.state.busy = false;
    await h.chat.release();

    expect(h.turns.map(({ text, turn }) => [text, turn.attachments?.length])).toEqual([['first', 6], ['second', 6]]);
    expect(h.held()).toEqual([]);
  });

  it('sends now the draft\'s files without what was held when both would pass the cap, which follows it', async () => {
    const h = harness();
    h.state.busy = true;
    const six = (tag: string) => Array.from({ length: 6 }, (_, n) => file(`${tag}${n}.png`));
    await h.chat.send('held', true, undefined, six('a'));

    await h.chat.sendNow('now', six('b'));

    expect(h.turns.map(({ text, turn }) => [text, turn.now, turn.attachments?.length])).toEqual([['now', true, 6], ['held', false, 6]]);
  });

  it('sends now what was held with its files, then the draft\'s', async () => {
    const h = harness();
    h.state.busy = true;
    await h.chat.send('held', true, undefined, [file('a.png')]);

    await h.chat.sendNow('now', [file('b.png')]);

    expect(h.turns).toEqual([{ text: 'held\nnow', turn: { now: true, attachments: [kept('a.png'), kept('b.png')] } }]);
  });
});

/*
 * Whatever gives a message back to the composer gives its files back with its
 * words: the session keeps them already, so they go again by reference.
 */
describe('ChatSessionHost giving files back', () => {
  it('gives a held prompt its files back with its words when Esc takes it back', async () => {
    const h = harness();
    h.state.busy = true;
    await h.chat.send('first', true, undefined, [file('a.png')]);
    await h.chat.send('look at this', true, undefined, [file('shot.png')]);

    await h.chat.unsend(true);

    expect(h.givenBack()).toEqual([{ text: 'look at this', attachments: [kept('shot.png')] }]);
    expect(h.held()).toEqual([{ text: 'first', attachments: [kept('a.png')] }]);
  });

  it('gives a held prompt of files alone back too', async () => {
    const h = harness();
    h.state.busy = true;
    await h.chat.send('', true, undefined, [file('shot.png')]);

    await h.chat.unsend(true);

    expect(h.givenBack()).toEqual([{ text: '', attachments: [kept('shot.png')] }]);
  });

  it('gives every held prompt its files back on Stop', async () => {
    const h = harness();
    h.state.busy = true;
    await h.chat.send('one', true, undefined, [file('a.png')]);
    await h.chat.send('two', true, undefined, [file('b.png')]);

    h.conversation.stop();

    expect(h.givenBack()).toEqual([{ text: 'one\ntwo', attachments: [kept('a.png'), kept('b.png')] }]);
    expect(h.held()).toEqual([]);
  });

  it('gives a message taken out of the shared queue its files back', async () => {
    const remove = vi.fn(async () => ({ text: 'look at this', attachments: [kept('shot.png')] }));
    const h = harness({ queue: { ready: () => true, add: async () => undefined, remove } });

    await h.chat.unqueue('q1', true);

    expect(remove).toHaveBeenCalledWith('q1');
    expect(h.givenBack()).toEqual([{ text: 'look at this', attachments: [kept('shot.png')] }]);
  });

  it('gives back the files of a message the shared queue refused, and of those taken behind it', async () => {
    const queue = { ready: () => false, add: vi.fn(async () => { throw new Error('The session was closed.'); }), remove: async () => undefined };
    const h = harness({ queue });
    h.state.busy = true;
    await h.chat.send('one', true, undefined, [file('a.png')]);
    await h.chat.send('two', true, undefined, [file('b.png')]);
    queue.ready = () => true;

    await expect(h.chat.shareHeld()).rejects.toThrow('The session was closed.');

    expect(h.givenBack()).toEqual([{ text: 'one\ntwo', attachments: [kept('a.png'), kept('b.png')] }]);
  });

  it('gives a refused Send now its files back: the queued messages\', the held ones\' and its own', async () => {
    const h = harness({ queue: { ready: () => true, add: async () => undefined, remove: async () => undefined } });
    h.conversation.holdPrompt('held', [kept('a.png')]);
    h.conversation.showQueue([{ id: 'q1', text: 'queued', own: false, attachments: [{ name: 'q.png', kind: 'image' }], files: [kept('q.png')] }]);
    h.state.busy = true;
    h.state.outcome = { ok: false, code: 'planner_not_ready' };

    await h.chat.sendNow('now', [file('b.png')]);

    expect(h.givenBack()).toEqual([{ text: 'queued\nheld\nnow', attachments: [kept('q.png'), kept('a.png'), kept('b.png')] }]);
  });

  it('gives a message the planner refused before its turn its files back', async () => {
    const h = harness();
    h.state.outcome = { ok: false, code: 'planner_not_ready' };

    await h.chat.send('this breaks', true, undefined, [file('shot.png')]);

    expect(h.givenBack()).toEqual([{ text: 'this breaks', attachments: [kept('shot.png')] }]);
  });

  it('sends a file given back as the session keeps it, uploading only the new ones', async () => {
    const h = harness();

    await h.chat.send('again', true, undefined, [{ kept: kept('shot.png') }, file('b.png')]);

    expect(h.attach).toHaveBeenCalledWith([file('b.png')]);
    expect(h.turns).toEqual([{ text: 'again', turn: { now: false, attachments: [kept('shot.png'), kept('b.png')] } }]);
  });

  it('gives the files the session keeps back when an upload beside them is refused', async () => {
    const h = harness();
    h.state.refuseUpload = 'The file is not image/png.';

    await expect(h.chat.send('again', true, undefined, [{ kept: kept('shot.png') }, file('b.png')])).rejects.toThrow('The file is not image/png.');

    expect(h.givenBack()).toEqual([{ text: 'again', attachments: [kept('shot.png')] }]);
  });
});
