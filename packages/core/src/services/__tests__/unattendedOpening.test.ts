import { describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, IApproval } from '../../interfaces/IApproval';
import type { SessionMessage } from '../SessionMessage';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { makeSession } from './sessionTestKit';

/**
 * Planning that nobody watches (ADR-0083): `ordewell mcp`'s start_plan opens a
 * session whose first turn has nobody at a surface to answer a card, so its
 * approval prompts are denied at once, as `ordewell plan --no-chat` denies
 * them, and the caller hears that the goal was admitted before the turn ends.
 */

const OUTSIDE: ApprovalRequest = { kind: 'external_path', subject: '/etc/hosts', scope: '/etc' };

function planner() {
  const asked: boolean[] = [];
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const ask = async (opening: { approval?: IApproval }) => {
    asked.push(await opening.approval!.request(OUTSIDE));
    return { kind: 'message' as const, text: asked.at(-1) ? 'Read it.' : 'Could not read it.', researchLog: [] };
  };
  const startConversation = vi.fn(async (opening: { approval?: IApproval }) => {
    await held;
    return ask(opening);
  });
  return { asked, release, startConversation };
}

describe('an unattended opening', () => {
  it('denies its approval prompts at once, raising no card, and says when the goal was admitted', async () => {
    const sent: SessionMessage[] = [];
    const { asked, release, startConversation } = planner();
    const session = makeSession({
      broadcast: (m: SessionMessage) => { sent.push(m); },
      aiService: { startConversation, hasActiveConversation: () => false, reset: vi.fn() },
    });
    const admitted = vi.fn();
    const planning = session.startPlanning('Add a CSV export', ['claude-code'], { unattended: true, admitted });
    await vi.waitFor(() => expect(admitted).toHaveBeenCalledTimes(1));
    expect(startConversation).toHaveBeenCalled();
    release();
    await planning;

    expect(asked).toEqual([false]);
    expect(sent.some((m) => m.type === 'approval_request')).toBe(false);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'approval_decided', subject: '/etc/hosts', granted: false, source: 'unattended' }));
    const history = session.planState?.conversationHistory ?? [];
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: 'Could not read it.' });
  });

  it('leaves the next turn, the person\'s, to ask as before', async () => {
    const sent: SessionMessage[] = [];
    const { release, startConversation } = planner();
    release();
    // The policy the opening was handed is the session's, which every later turn asks through.
    const approval = (): IApproval => startConversation.mock.calls[0][0].approval!;
    const continueConversation = vi.fn(async () => {
      const granted = await approval().request(OUTSIDE);
      return { kind: 'message' as const, text: granted ? 'Read it.' : 'Could not read it.', researchLog: [] };
    });
    const session = makeSession({
      broadcast: (m: SessionMessage) => { sent.push(m); },
      aiService: { startConversation, continueConversation, hasActiveConversation: () => true, reset: vi.fn() },
    });
    await session.startPlanning('Add a CSV export', ['claude-code'], { unattended: true });

    const reply = session.continueConversation('Use the dates as they are');
    await vi.waitFor(() => expect(sent.some((m) => m.type === 'approval_request')).toBe(true));
    const card = sent.find((m): m is Extract<SessionMessage, { type: 'approval_request' }> => m.type === 'approval_request')!;
    session.resolveApproval(card.id, { decision: 'allow' });
    await reply;
    expect(session.planState?.conversationHistory?.at(-1)).toMatchObject({ role: 'assistant', content: 'Read it.' });
  });

  it('tells its planner that autorun is off, whatever the setting: no tool there may run a plan', async () => {
    const startConversation = vi.fn(async (_opening: { autorun?: boolean }) => ({ kind: 'message' as const, text: 'Which format?', researchLog: [] }));
    const settings = () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' as const, autorun: true } });
    const unattended = makeSession({ settings, aiService: { startConversation, hasActiveConversation: () => false, reset: vi.fn() } });
    await unattended.startPlanning('Add a CSV export', ['claude-code'], { unattended: true });
    const attended = makeSession({ settings, aiService: { startConversation, hasActiveConversation: () => false, reset: vi.fn() } });
    await attended.startPlanning('Add a CSV export', ['claude-code']);
    expect(startConversation.mock.calls.map(([opening]) => opening.autorun)).toEqual([false, true]);
  });
});
