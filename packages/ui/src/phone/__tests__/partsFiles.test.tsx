import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN } from '@ordewell/core/plan-utils';
import type { PhoneBridge, PhoneCallAnswer, PhoneSessionStart } from '../bridge';
import { PhoneNavigation } from '../navigation';
import { PhoneRoot } from '../PhoneRoot';
import type { PhoneSessionHost } from '../phoneSessionHost';
import { PhoneTransport } from '../phoneTransport';

/*
 * Files on a session that is read in parts, where older messages are still on
 * the computer, and on one drawn from what the app kept of it.
 */

const KEPT = { id: 'at-beach.jpg', sha256: 'a'.repeat(64), name: 'beach.jpg', mime: 'image/jpeg', bytes: 9, kind: 'image' };
const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });
const position = { stream: 'd1', seq: 0 };
const PLAN = { status: 'approved', runners: [], generatedAt: '', lastUpdated: '' };

function computer(start: Partial<PhoneSessionStart> = {}) {
  const asked: { route: string; params?: Record<string, string>; body?: unknown }[] = [];
  const kit = { drafts: start.drafts ?? '' };
  /** What the computer has of the conversation from `earlier` on. */
  const history: Record<string, unknown>[] = [{ role: 'assistant', content: 'Here is the plan.', timestamp: '2026-01-01T00:01:00.000Z' }];
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route, params, text) => {
      const body = text ? JSON.parse(text) as { message?: string; attachments?: unknown } : undefined;
      asked.push({ route, params, ...(body ? { body } : {}) });
      if (route === 'plans.converseMessage') {
        history.push({ role: 'user', content: body!.message, attachments: body!.attachments, timestamp: new Date().toISOString() });
        return ok({ plan: { ...PLAN, tasks: [], conversationHistory: history } });
      }
      if (route !== 'sessions.load') return ok({ ok: true });
      if (params?.part === 'plan') return ok({ ok: true, part: 'plan', position, reading: 'd1.1', order: [], rows: [], plan: PLAN, run: { escalations: [] } });
      return ok({
        ok: true, part: 'chat', goal: 'Ship it', position, earlier: '2026-01-01T00:01:00.000Z', approvals: [], run: { activity: EMPTY_RUN.activity, escalations: [] }, progress: { done: 0, total: 0 },
        conversation: { conversationHistory: history, researchLog: [] },
      });
    }),
    follow: vi.fn<PhoneBridge['follow']>(async (stream) => { transport.events.frame(stream, JSON.stringify({ type: 'connected', sessionId: 's1', ...position })); }),
    unfollow: vi.fn(async () => undefined), ask: vi.fn(async () => null), openLink: vi.fn(async () => undefined), screen: vi.fn(async () => undefined),
    drafts: vi.fn(async (text: string) => { kit.drafts = text; }),
    project: vi.fn(async () => undefined), started: vi.fn(async () => undefined),
    pickFiles: vi.fn(async () => [{ id: 'beach.jpg', name: 'beach.jpg' }]),
    takeFile: vi.fn(async () => ({ name: 'beach.jpg', kind: 'image' as const })),
    uploadFile: vi.fn(async () => ok(KEPT)),
    stopFile: vi.fn(async () => undefined), dropFile: vi.fn(async () => undefined), keepFiles: vi.fn(async () => undefined),
  };
  const session: PhoneSessionStart = { sessionId: 's1', workspace: '/w', connected: true, scale: 1, ...start };
  const transport: PhoneTransport = new PhoneTransport(bridge as unknown as PhoneBridge, session);
  const page: { host?: PhoneSessionHost } = {};
  const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 5); }); });
  const show = async () => {
    render(<PhoneRoot start={session} bridge={bridge as unknown as PhoneBridge} transport={transport} navigation={new PhoneNavigation(bridge as unknown as PhoneBridge)} onHost={(host) => { page.host = host; }} />);
    await settle();
    await settle();
  };
  const sent = () => asked.filter(({ route }) => route === 'plans.converseMessage').map(({ body }) => body);
  return { asked, bridge, transport, page, kit, show, settle, sent };
}

const chat = () => within(document.querySelector<HTMLElement>('#view-chat')!);
const attach = async (pc: ReturnType<typeof computer>, words: string) => {
  await act(async () => { fireEvent.click(chat().getByRole('button', { name: 'Add photos or files' })); });
  await pc.settle();
  fireEvent.change(chat().getByRole('textbox'), { target: { value: words } });
};
const send = async (pc: ReturnType<typeof computer>) => { await act(async () => { fireEvent.click(chat().getByTitle('Send')); }); await pc.settle(); };
const EARLIER = 'Earlier messages are on the computer.';

describe('files on a session read in parts', () => {
  beforeEach(() => { window.HTMLElement.prototype.scrollIntoView = vi.fn(); });
  afterEach(() => cleanup());

  it('sends one while older messages are still on the computer', async () => {
    const pc = computer();
    await pc.show();
    expect(screen.getByText(EARLIER)).toBeInTheDocument();
    await attach(pc, 'like this');
    await send(pc);
    await waitFor(() => expect(pc.sent()).toMatchObject([{ message: 'like this', attachments: [KEPT] }]));
    // The chat is drawn a moment later, in one patch with what else changed.
    expect(await chat().findByText('beach.jpg')).toBeInTheDocument();
    expect(chat().getByText('like this')).toBeInTheDocument();
    expect(screen.getByText(EARLIER)).toBeInTheDocument();
    expect(pc.page.host!.remember()).not.toBeNull();
  });

  it('gives a page drawn from memory the file that was held, and sends it once when the connection is back', async () => {
    const first = computer();
    await first.show();
    await attach(first, 'half a thought');
    const memory = first.page.host!.remember()!;
    cleanup();
    first.page.host!.release();

    const back = computer({ memory: memory.text, drafts: first.kit.drafts, connected: false });
    await back.show();
    expect(screen.getByText('Here is the plan.')).toBeInTheDocument();
    expect((chat().getByRole('textbox') as HTMLTextAreaElement).value).toBe('half a thought');
    expect(chat().getByRole('listitem')).toHaveTextContent('beach.jpg');
    await send(back);
    expect(back.bridge.uploadFile).not.toHaveBeenCalled();
    await act(async () => { back.transport.events.status(true); });
    await waitFor(() => expect(back.sent()).toMatchObject([{ message: 'half a thought', attachments: [KEPT] }]), { timeout: 3000 });
    await back.settle();
    expect(back.sent()).toHaveLength(1);
    expect(back.bridge.uploadFile).toHaveBeenCalledTimes(1);
    expect(back.asked.find(({ route }) => route === 'sessions.load')?.params).toMatchObject(memory.ask);
  });
});
