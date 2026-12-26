import { describe, it, expect } from 'vitest';
import type { ConversationMessage } from '../../models/Task';
import type { Attachment } from '../../models/Attachment';
import { fromTranscript } from '../transcript';
import { EMPTY_CONVERSATION, reduceConversation } from '../reduce';

const image: Attachment = { id: 'att-1', sha256: 'a'.repeat(64), name: 'shot.png', mime: 'image/png', bytes: 73, width: 3, height: 2, kind: 'image' };
const pdf: Attachment = { id: 'att-2', sha256: 'b'.repeat(64), name: 'spec.pdf', mime: 'application/pdf', bytes: 3939, kind: 'pdf' };

describe('a message sent with attachments, in the conversation a surface draws', () => {
  it('names each one under the message, reloaded from the transcript', () => {
    const history: ConversationMessage[] = [
      { role: 'user', content: 'this screen breaks', timestamp: '2026-12-11T10:00:00.000Z', attachments: [image, pdf] },
      { role: 'assistant', content: 'Seen.', timestamp: '2026-12-11T10:00:01.000Z' },
    ];

    const [sent] = fromTranscript(history, []).blocks;

    expect(sent).toMatchObject({ type: 'message', role: 'user', text: 'this screen breaks', attachments: [{ name: 'shot.png', kind: 'image', sha256: 'a'.repeat(64) }, { name: 'spec.pdf', kind: 'pdf', sha256: 'b'.repeat(64) }] });
  });

  it.each([
    ['saved before a hash was kept', undefined],
    ['whose hash is no hash', '../../../etc/passwd'],
    ['whose hash is not text', 7],
  ])('names a file %s without one', (_, sha256) => {
    const saved = [{ role: 'user', content: 'look', timestamp: '2026-12-11T10:00:00.000Z', attachments: [{ name: 'shot.png', kind: 'image', sha256 }] }] as unknown as ConversationMessage[];

    const [sent] = fromTranscript(saved, []).blocks;

    expect(sent).toMatchObject({ text: 'look', attachments: [{ name: 'shot.png', kind: 'image' }] });
    expect((sent as unknown as { attachments: object[] }).attachments[0]).not.toHaveProperty('sha256');
  });

  it('names each one under the message a surface drew as it sent it', () => {
    const view = reduceConversation(EMPTY_CONVERSATION, { type: 'local_entry', role: 'user', text: '', attachments: [{ name: 'shot.png', kind: 'image' }] });

    expect(view.blocks[0]).toMatchObject({ type: 'message', role: 'user', text: '', attachments: [{ name: 'shot.png', kind: 'image' }] });
  });

  it.each([['this breaks'], ['']])('keeps naming them once the turn that answers the message %j adopts its line', (text) => {
    const sent = reduceConversation(EMPTY_CONVERSATION, { type: 'local_entry', role: 'user', text, attachments: [{ name: 'shot.png', kind: 'image' }] });

    const view = reduceConversation(sent, { type: 'planner_turn_started', turnId: 'turn-1', prompt: text });

    const users = view.blocks.filter((b) => b.type === 'message' && b.role === 'user');
    expect(users).toEqual([expect.objectContaining({ text, turnId: 'turn-1', attachments: [{ name: 'shot.png', kind: 'image' }] })]);
  });

  it('names them under a message no surface drew, from the turn that answers it', () => {
    // Queued while a turn ran, or sent from another client: only the turn draws the line.
    const view = reduceConversation(EMPTY_CONVERSATION, {
      type: 'planner_turn_started', turnId: 'turn-2', prompt: 'look at this', queued: true, attachments: [{ name: 'shot.png', kind: 'image' }],
    });

    const users = view.blocks.filter((b) => b.type === 'message' && b.role === 'user');
    expect(users).toEqual([expect.objectContaining({ text: 'look at this', turnId: 'turn-2', attachments: [{ name: 'shot.png', kind: 'image' }] })]);
  });

  it('names a wake-up turn\'s message its files too', () => {
    const view = reduceConversation(EMPTY_CONVERSATION, {
      type: 'planner_turn_started', turnId: 'turn-3', prompt: 'and this', wakeUps: ['Task 1 finished.'], attachments: [{ name: 'spec.pdf', kind: 'pdf' }],
    });

    const users = view.blocks.filter((b) => b.type === 'message' && b.role === 'user');
    expect(users).toEqual([expect.objectContaining({ text: 'and this', attachments: [{ name: 'spec.pdf', kind: 'pdf' }] })]);
  });

  it('names none for a message sent with none', () => {
    const [sent] = fromTranscript([{ role: 'user', content: 'plain', timestamp: '2026-12-11T10:00:00.000Z' }], []).blocks;

    expect(sent).not.toHaveProperty('attachments');
  });
});
