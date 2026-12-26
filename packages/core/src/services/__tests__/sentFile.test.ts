import { describe, expect, it, vi } from 'vitest';
import type { Attachment } from '../../models/Attachment';
import type { ConversationMessage, LegacyPlanState } from '../../models/Task';
import type { ConversationTurn } from '../AiService';
import { sentFile } from '../sentFile';
import { makeSession } from './sessionTestKit';

const SHA = 'a'.repeat(64);
const image: Attachment = { id: 'att-1', sha256: SHA, name: 'shot.png', mime: 'image/png', bytes: 73, width: 3, height: 2, kind: 'image' };

const said = (attachments: unknown): Pick<LegacyPlanState, 'conversationHistory'> => ({
  conversationHistory: [{ role: 'user', content: 'look', timestamp: '2026-12-11T10:00:00.000Z', attachments } as ConversationMessage],
});

describe('the file a session\'s message was sent with', () => {
  it('is found by its hash, with the name and type it was sent as', () => {
    expect(sentFile(said([image]), SHA)).toEqual({ sha256: SHA, name: 'shot.png', mime: 'image/png' });
  });

  it.each([
    ['a hash no message holds', said([image]), 'b'.repeat(64)],
    ['a session with no messages', {}, SHA],
    ['a message saved before hashes', said([{ name: 'shot.png', kind: 'image' }]), SHA],
    ['a path in place of a hash', said([{ ...image, sha256: '../../../secret' }]), '../../../secret'],
    ['the hash in capitals', said([image]), SHA.toUpperCase()],
    ['a type that is not an attachment\'s', said([{ ...image, mime: 'text/html' }]), SHA],
    ['a transcript whose list of files is no list', said('shot.png'), SHA],
    ['one whose file is nothing', said([null]), SHA],
  ])('is none for %s', (_, session, sha256) => {
    expect(sentFile(session, sha256)).toBeUndefined();
  });

  it('is none once only a task names it: its message was taken back', () => {
    const plan = { ...said([]), tasks: [{ id: 't1', attachments: [image] }] };
    expect(sentFile(plan as Partial<LegacyPlanState>, SHA)).toBeUndefined();
  });

  it('has no folder in its name, whatever the transcript says', () => {
    expect(sentFile(said([{ ...image, name: '/etc/../x/shot.png' }]), SHA)?.name).toBe('shot.png');
  });

  it('is there while the planner answers the goal it came with, and for a message queued behind that', async () => {
    let finish: (turn: ConversationTurn) => void = () => {};
    const answer = new Promise<ConversationTurn>((resolve) => { finish = resolve; });
    const startConversation = vi.fn(() => answer);
    const session = makeSession({ aiService: { startConversation, continueConversation: vi.fn(async (): Promise<ConversationTurn> => ({ kind: 'message', text: 'Seen.', researchLog: [] })) } });

    const planning = session.startPlanning('Fix this screen', ['claude-code'], { attachments: [image] });
    await vi.waitFor(() => expect(startConversation).toHaveBeenCalled());
    expect(sentFile(session.planState!, SHA)?.name).toBe('shot.png');

    const later = { ...image, sha256: 'c'.repeat(64), name: 'later.png' };
    session.queuePrompt('and this', { attachments: [later] });
    expect(sentFile(session.planState!, later.sha256)?.name).toBe('later.png');

    finish({ kind: 'message', text: 'Looking.', researchLog: [] });
    await planning;
    expect(sentFile(session.planState!, SHA)?.name).toBe('shot.png');
  });
});
