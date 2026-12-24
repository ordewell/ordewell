import { describe, expect, it, vi } from 'vitest';
import type { HeldPrompt } from '@ordewell/core';
import { ChatSessionHost, type SessionPort, type SharedQueuePort } from '../ChatSessionHost';
import { ConversationViewHost } from '../ConversationViewHost';
import type { HostToWebview } from '../../protocol';

/*
 * Two clients on one session (ADR-0084 M8): where the surface's session has a
 * queue every client shares, a prompt typed behind a turn goes into it, and
 * the chat's remove and send-now controls act on it.
 */
function harness() {
  const posts: HostToWebview[] = [];
  const conversation = new ConversationViewHost((msg) => posts.push(msg));
  const state = { busy: true, ready: true };
  const queue = {
    ready: () => state.ready,
    add: vi.fn(async (_text: string) => {}),
    remove: vi.fn(async (id: string): Promise<HeldPrompt | undefined> => ({ text: id === 'mine' ? 'use sqlite' : 'add a cache' })),
  } satisfies SharedQueuePort;
  const converse = vi.fn(async () => ({ ok: true as const }));
  const port = { generating: () => state.busy, answering: () => false, converse, queue } as unknown as SessionPort;
  const chat = new ChatSessionHost(conversation, port);
  const posted = <T extends HostToWebview['type']>(type: T) => posts.filter((m): m is Extract<HostToWebview, { type: T }> => m.type === type);
  return { chat, conversation, queue, converse, state, posted };
}

const both = [{ id: 'mine', text: 'use sqlite', own: true }, { id: 'theirs', text: 'add a cache', own: false }];

describe('the shared queue behind the chat', () => {
  it('takes a prompt typed behind a turn, and holds nothing here', async () => {
    const { chat, queue, posted } = harness();
    await chat.send('use sqlite', true);
    expect(queue.add).toHaveBeenCalledWith('use sqlite');
    expect(posted('heldPrompts')).toEqual([]);
  });

  it('gives the words back when the daemon would not take them', async () => {
    const { chat, queue, posted } = harness();
    queue.add.mockRejectedValue(new Error('daemon away'));
    await expect(chat.send('use sqlite', true)).rejects.toThrow('daemon away');
    expect(posted('promptUnsent')).toEqual([{ type: 'promptUnsent', text: 'use sqlite' }]);
  });

  it('shows another client\'s prompts as well as its own', () => {
    const { conversation, posted } = harness();
    conversation.showQueue(both);
    expect(posted('sharedQueue').at(-1)).toEqual({ type: 'sharedQueue', queue: both });
  });

  it('removes any of them, into an empty composer', async () => {
    const { chat, conversation, queue, posted } = harness();
    conversation.showQueue(both);
    await chat.unqueue('theirs', true);
    expect(queue.remove).toHaveBeenCalledWith('theirs');
    expect(posted('promptUnsent')).toEqual([{ type: 'promptUnsent', text: 'add a cache' }]);
  });

  it('takes back only this client\'s newest on Esc', async () => {
    const { chat, conversation, queue } = harness();
    conversation.showQueue(both);
    await chat.unsend(true);
    expect(queue.remove.mock.calls).toEqual([['mine']]);
  });

  it('sends everything queued now, with the draft', async () => {
    const { chat, conversation, converse } = harness();
    conversation.showQueue(both);
    await chat.sendNow('and now');
    expect(converse).toHaveBeenCalledWith('and now', { now: true, queued: true });
  });

  it('leaves the queue with a daemon a Send now never reached, and gives back the draft alone', async () => {
    const { chat, conversation, converse, posted } = harness();
    conversation.showQueue(both);
    converse.mockResolvedValue({ ok: false, unsent: true } as never);
    await chat.sendNow('and now');
    expect(posted('promptUnsent')).toEqual([{ type: 'promptUnsent', text: 'and now' }]);
    expect(posted('sharedQueue').at(-1)).toEqual({ type: 'sharedQueue', queue: both });
    expect(conversation.blocks).toEqual([]);
  });

  it('believes the daemon on its queue once it has said how that stands, after a Send now that was lost', async () => {
    const { chat, conversation, converse, posted } = harness();
    conversation.showQueue(both);
    // Read again before the outcome is known: the queue went with the turn that ended meanwhile.
    converse.mockImplementation((async () => { conversation.showQueue([]); return { ok: false, unsent: true }; }) as never);
    await chat.sendNow('');
    expect(posted('promptUnsent')).toEqual([]);
    expect(posted('sharedQueue').at(-1)).toEqual({ type: 'sharedQueue', queue: [] });
  });

  it('sends a queue another client\'s Stop left, with no turn running', async () => {
    const { chat, conversation, converse, state } = harness();
    state.busy = false;
    conversation.showQueue(both);
    await chat.sendNow('');
    expect(converse).toHaveBeenCalledWith('', { now: true, queued: true });
  });

  it('shares what it held before the daemon\'s turn was seen', async () => {
    const { chat, queue, state, posted } = harness();
    state.ready = false;
    await chat.send('use sqlite', true);
    expect(posted('heldPrompts').at(-1)).toEqual({ type: 'heldPrompts', prompts: [{ text: 'use sqlite' }] });

    state.ready = true;
    await chat.shareHeld();

    expect(queue.add).toHaveBeenCalledWith('use sqlite');
    expect(posted('heldPrompts').at(-1)).toEqual({ type: 'heldPrompts', prompts: [] });
  });

  it('gives back, in the order typed, everything it held from the first prompt the daemon would not take', async () => {
    const { chat, queue, state, posted } = harness();
    state.ready = false;
    for (const text of ['one', 'two', 'three']) await chat.send(text, true);
    state.ready = true;
    queue.add.mockImplementation(async (text: string) => {
      if (text === 'two') throw new Error('daemon away');
    });

    await expect(chat.shareHeld()).rejects.toThrow('daemon away');

    expect(queue.add.mock.calls).toEqual([['one'], ['two']]);
    expect(posted('promptUnsent')).toEqual([{ type: 'promptUnsent', text: 'two\nthree' }]);
  });

  it('drops the queue with the session it belonged to', () => {
    const { conversation, posted } = harness();
    conversation.showQueue(both);
    conversation.reset();
    expect(posted('sharedQueue').at(-1)).toEqual({ type: 'sharedQueue', queue: [] });
  });
});
