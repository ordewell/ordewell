import { describe, it, expect, vi } from 'vitest';
import type { Attachment } from '@ordewell/core';
import { ChatSessionHost, type ChatTurn, type SessionPort, type SharedQueuePort } from '../ChatSessionHost';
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
  const state = { busy: false, refuseUpload: undefined as string | undefined };
  const attach = vi.fn(async (files: readonly ComposerFile[]) => {
    if (state.refuseUpload) throw new Error(state.refuseUpload);
    return files.map((f) => kept(f.name));
  });
  const port = {
    generating: () => state.busy,
    answering: () => false,
    converse: async (text: string, turn: ChatTurn) => {
      turns.push({ text, turn });
      return { ok: true as const };
    },
    attach,
    ...(queue ? { queue } : {}),
  } as unknown as SessionPort;
  const chat = new ChatSessionHost(conversation, port);
  return {
    chat, conversation, state, turns, attach,
    held: () => posts.filter((m): m is Extract<HostToWebview, { type: 'heldPrompts' }> => m.type === 'heldPrompts').at(-1)?.prompts ?? [],
    unsent: () => posts.flatMap((m) => (m.type === 'promptUnsent' ? [m.text] : [])),
  };
}

describe('ChatSessionHost attachments', () => {
  it('uploads the files, then asks the turn with what the upload answered and draws the message with their names', async () => {
    const h = harness();

    await h.chat.send('this breaks', true, undefined, [file('shot.png')]);

    expect(h.attach).toHaveBeenCalledWith([file('shot.png')]);
    expect(h.turns).toEqual([{ text: 'this breaks', turn: { now: false, attachments: [kept('shot.png')] } }]);
    expect(h.conversation.blocks).toEqual([expect.objectContaining({ role: 'user', text: 'this breaks', attachments: [{ name: 'shot.png', kind: 'image' }] })]);
  });

  it.each([['this breaks'], ['']])('keeps naming the files under the message %j once the turn that answers it opens', async (text) => {
    const h = harness();
    await h.chat.send(text, true, undefined, [file('shot.png')]);

    h.conversation.receive({ type: 'planner_turn_started', turnId: 'turn-1', prompt: text });

    expect(h.conversation.blocks).toEqual([expect.objectContaining({ role: 'user', text, turnId: 'turn-1', attachments: [{ name: 'shot.png', kind: 'image' }] })]);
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
