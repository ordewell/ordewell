import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN } from '@ordewell/core/plan-utils';
import type { PhoneBridge, PhoneCallAnswer, PhoneSessionStart } from '../bridge';
import { PhoneDrafts } from '../drafts';
import { PhoneNavigation } from '../navigation';
import { PhoneRoot } from '../PhoneRoot';
import type { PhoneSessionHost } from '../phoneSessionHost';
import { PhoneTransport } from '../phoneTransport';

/*
 * A message whose page ended before its answer came: the session's next page
 * asks the computer for it, and gives back only what is not there.
 */

const PHOTO = { id: 'at-beach.jpg', sha256: 'a'.repeat(64), name: 'beach.jpg', mime: 'image/jpeg', bytes: 9, kind: 'image' };
const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });
const position = { stream: 'd1', seq: 0 };
const PLAN = { status: 'approved', runners: [], generatedAt: '', lastUpdated: '' };
const said = (content: string, minute = 2) => ({ role: 'user', content, timestamp: `2026-01-01T00:0${minute}:00.000Z` });
const at = (minute: number) => `2026-01-01T00:0${minute}:00.000Z`;
const STARTED = { type: 'planner_turn_started', turnId: 't1', prompt: 'Do not touch' };
const PLANNER = { role: 'assistant', content: 'Here is the plan.', timestamp: '2026-01-01T00:01:00.000Z' };

/** `older`: the pages before the newest part, by the moment each is asked with. */
interface Has { history?: unknown[]; pendingTurns?: unknown[]; plannerTurn?: unknown; earlier?: string; older?: Record<string, { history: unknown[]; earlier?: string }> }

/** One page of the session. Sends hang until `answer`; loads are answered with what the computer `has`. */
function page(has: Has = {}, start: Partial<PhoneSessionStart> = {}) {
  const kit = { drafts: start.drafts ?? '', sends: [] as string[], answer: (_answer: PhoneCallAnswer): void => undefined, host: undefined as PhoneSessionHost | undefined };
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route, params, text) => {
      if (route === 'plans.converseMessage' || route === 'plans.queueMessage') {
        kit.sends.push((JSON.parse(text!) as { message: string }).message);
        return new Promise((resolve) => { kit.answer = resolve; });
      }
      if (route !== 'sessions.load') return ok({ ok: true });
      if (params?.part === 'plan') return ok({ ok: true, part: 'plan', position, reading: 'd1.1', order: [], rows: [], plan: PLAN, run: { escalations: [] } });
      const older = params?.before === undefined ? undefined : has.older?.[params.before];
      if (older) return ok({ ok: true, part: 'chat', goal: 'Ship it', position, before: params!.before, conversation: { conversationHistory: older.history, researchLog: [] }, ...(older.earlier ? { earlier: older.earlier } : {}) });
      return ok({
        ok: true, part: 'chat', goal: 'Ship it', position, approvals: [], run: { activity: EMPTY_RUN.activity, escalations: [] }, progress: { done: 0, total: 0 },
        conversation: { conversationHistory: [PLANNER, ...has.history ?? []], researchLog: [], pendingTurns: has.pendingTurns },
        ...(has.plannerTurn ? { plannerTurn: has.plannerTurn } : {}),
        ...(has.earlier ? { earlier: has.earlier } : {}),
      });
    }),
    follow: vi.fn<PhoneBridge['follow']>(async (stream) => { transport.events.frame(stream, JSON.stringify({ type: 'connected', sessionId: 's1', ...position })); }),
    unfollow: vi.fn(async () => undefined), ask: vi.fn(async () => null), openLink: vi.fn(async () => undefined), screen: vi.fn(async () => undefined),
    drafts: vi.fn(async (text: string) => { kit.drafts = text; }),
    pickFiles: vi.fn(async () => [{ id: 'beach.jpg', name: 'beach.jpg' }]),
    takeFile: vi.fn(async () => ({ name: 'beach.jpg', kind: 'image' as const })),
    uploadFile: vi.fn(async () => ok(PHOTO)),
    stopFile: vi.fn(async () => undefined), dropFile: vi.fn(async () => undefined), keepFiles: vi.fn(async () => undefined),
    lookAtFile: vi.fn(async () => null),
  };
  const session: PhoneSessionStart = { sessionId: 's1', workspace: '/w', connected: true, scale: 1, ...start };
  const transport: PhoneTransport = new PhoneTransport(bridge as unknown as PhoneBridge, session);
  const show = async () => {
    render(<PhoneRoot start={session} bridge={bridge as unknown as PhoneBridge} transport={transport} navigation={new PhoneNavigation(bridge as unknown as PhoneBridge)} onHost={(host) => { kit.host = host; }} />);
    await settle();
    await settle();
  };
  /** The person goes back to the list: what the app has for the next page. */
  const leave = (): Partial<PhoneSessionStart> => {
    const memory = kit.host!.remember()?.text;
    const { drafts } = kit;
    cleanup();
    kit.host!.release();
    return { drafts, ...(memory ? { memory } : {}) };
  };
  return { bridge, transport, kit, show, leave };
}

const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
const chat = () => within(document.querySelector<HTMLElement>('#view-chat')!);
const composer = () => chat().getByRole('textbox') as HTMLTextAreaElement;
const type = (text: string) => { fireEvent.change(composer(), { target: { value: text } }); };
const send = async (text: string) => { type(text); await act(async () => { fireEvent.click(chat().getByTitle(/^(Send|Queue)/)); }); await settle(); };

/** A page that was left while `text` was on its way, over a conversation with `history`. */
async function leftSending(text: string, history: unknown[] = [], has: Has = {}): Promise<Partial<PhoneSessionStart>> {
  const first = page({ history, ...has });
  await first.show();
  await send(text);
  expect(first.kit.sends).toEqual([text]);
  return first.leave();
}

async function next(start: Partial<PhoneSessionStart>, has: Has = {}) {
  const pc = page(has, start);
  await pc.show();
  await settle();
  return pc;
}

describe('a message whose page ended before its answer', () => {
  beforeEach(() => { window.HTMLElement.prototype.scrollIntoView = vi.fn(); });
  afterEach(() => cleanup());

  it('comes back once the conversation is read, not while only the page\'s memory is on screen, and is not sent by itself', async () => {
    const pc = await next({ ...await leftSending('Do not touch'), connected: false });
    expect(chat().getByText('Here is the plan.')).toBeTruthy();
    expect(composer().value).toBe('');
    await act(async () => { pc.transport.events.status(true); });
    await waitFor(() => expect(composer().value).toBe('Do not touch'));
    expect(pc.kit.sends).toEqual([]);
    // It is the composer's now, and no longer kept as sent.
    expect(JSON.parse(pc.kit.drafts)).toEqual({ chat: 'Do not touch' });
  });

  it.each<[string, Has]>([
    ['in the conversation', { history: [said('Do not touch')] }],
    ['waiting in the queue', { pendingTurns: [{ id: 'q1', source: 'user', queued: true, text: 'Do not touch', timestamp: '2026-01-01T00:02:00.000Z' }] }],
    ['sent as one with another', { history: [said('First\nDo not touch')] }],
    // As a part has it: the turn's own message is only in its frames, and no word of where the transcript was cut.
    ['in the turn that runs', { plannerTurn: { turnId: 't1', frames: [STARTED] } }],
    ['in the turn that runs, which still has it waiting', { plannerTurn: { turnId: 't1', frames: [STARTED] }, pendingTurns: [{ id: 'q1', source: 'user', text: 'Do not touch', timestamp: '2026-01-01T00:02:00.000Z' }] }],
    ['in the turn that runs and has changed the plan', { plannerTurn: { turnId: 't1', frames: [STARTED, { type: 'transcript_written', entries: [said('Do not touch')] }] } }],
    ['older than the part that is read', { history: [said('a later one', 6)], earlier: at(6), older: { [at(6)]: { history: [said('another', 5)], earlier: at(5) }, [at(5)]: { history: [said('Do not touch')] } } }],
  ])('stays out of the composer when it is %s', async (_where, has) => {
    const pc = await next(await leftSending('Do not touch'), has);
    expect(composer().value).toBe('');
    expect(pc.kit.drafts).toBe('');
  });

  it('is told from the same words said before', async () => {
    const left = await leftSending('yes', [said('yes')]);
    await next(left, { history: [said('yes')] });
    expect(composer().value).toBe('yes');
    cleanup();
    await next(left, { history: [said('yes'), said('yes', 3)] });
    expect(composer().value).toBe('');
  });

  it('is told from the same words in the turn that runs', async () => {
    const left = await leftSending('yes', [said('yes')]);
    const turn = (entries: unknown[]) => ({ turnId: 't1', frames: [{ ...STARTED, prompt: 'yes' }, { type: 'transcript_written', entries }] });
    // The turn answers the older one: it is counted once, however many frames tell it.
    await next(left, { plannerTurn: turn([said('yes')]) });
    expect(composer().value).toBe('yes');
    cleanup();
    await next(left, { history: [said('yes')], plannerTurn: turn([said('yes', 3)]) });
    expect(composer().value).toBe('');
  });

  it('is told from the same words that are older than the part that is read', async () => {
    const left = await leftSending('yes', [said('yes')]);
    const older = { [at(3)]: { history: [PLANNER, said('yes')] } };
    await next(left, { history: [said('yes', 3)], earlier: at(3), older });
    expect(composer().value).toBe('');
    cleanup();
    await next(left, { history: [said('no', 3)], earlier: at(3), older });
    expect(composer().value).toBe('yes');
  });

  it('is looked for no further back than the screen it was sent from went', async () => {
    // The first page did not show the oldest 'yes', so it is not counted against this one.
    const left = await leftSending('yes', [said('no', 3)], { earlier: at(1) });
    const pc = await next(left, { history: [said('no', 5)], earlier: at(5), older: { [at(5)]: { history: [said('no', 3)], earlier: at(1) }, [at(1)]: { history: [said('yes', 0)] } } });
    expect(composer().value).toBe('yes');
    expect(pc.bridge.call.mock.calls.flatMap(([, params]) => params?.before ?? [])).toEqual([at(5)]);
  });

  it('stays kept when the computer cannot say what is older', async () => {
    const pc = await next(await leftSending('Do not touch'), { earlier: at(6), history: [said('a later one', 6)] });
    expect(composer().value).toBe('');
    expect(pc.kit.drafts).toContain('Do not touch');
  });

  it('comes back when it was sent with no way to the computer, where the same was said unseen since', async () => {
    const memory = page();
    await memory.show();
    const pc = page({}, { ...memory.leave(), connected: false });
    await pc.show();
    await send('yes');
    await next(pc.leave(), { history: [said('yes', 1)] });
    expect(composer().value).toBe('yes');
  });

  it('counts as sent once there was a way to the computer', async () => {
    const memory = page();
    await memory.show();
    const pc = page({}, { ...memory.leave(), connected: false });
    await pc.show();
    await send('Do not touch');
    await act(async () => { pc.transport.events.status(true); });
    await settle();
    await next(pc.leave(), { history: [said('Do not touch')] });
    expect(composer().value).toBe('');
  });

  describe('that waited behind another on the phone', () => {
    const begin = (pc: ReturnType<typeof page>, prompt: string) => act(async () => { pc.transport.events.frame(1, JSON.stringify({ type: 'planner_turn_started', sessionId: 's1', turnId: 't2', prompt, stream: 'd1', seq: 1 })); });
    const refused = async () => {
      const pc = page();
      await pc.show();
      await send('One');
      await send('Two');
      await begin(pc, 'One');
      await settle();
      expect(pc.kit.sends).toEqual(['One', 'Two']);
      await act(async () => { pc.kit.answer({ lost: 'not-made', error: 'x' }); });
      await waitFor(() => expect(composer().value).toBe('Two'));
      return pc;
    };

    it('is a draft alone once the page gave it back', async () => {
      const pc = await refused();
      await next(pc.leave(), { history: [said('One')] });
      expect(composer().value).toBe('Two');
    });

    it('is gone once the person deleted it', async () => {
      const pc = await refused();
      type('');
      await settle();
      await next(pc.leave(), { history: [said('One')] });
      expect(composer().value).toBe('');
    });

    it.each([['taken back', /Take back/], ['stopped', /^Stop/]])('is a draft alone once it was %s, and the first is still kept', async (_how, button) => {
      const pc = page();
      await pc.show();
      await send('One');
      await send('Two');
      await act(async () => { fireEvent.click(chat().getByTitle(button)); });
      await waitFor(() => expect(composer().value).toBe('Two'));
      const left = pc.leave();
      await next(left, { history: [said('One')] });
      expect(composer().value).toBe('Two');
      cleanup();
      await next(left);
      expect(composer().value).toBe('One\nTwo');
    });

    it('is gone once it was taken back over a draft, which drops it', async () => {
      const pc = page();
      await pc.show();
      await send('One');
      await send('Two');
      type('Three');
      await act(async () => { fireEvent.click(chat().getByTitle(/Take back/)); });
      await settle();
      expect(composer().value).toBe('Three');
      await next(pc.leave(), { history: [said('One')] });
      expect(composer().value).toBe('Three');
    });
  });

  it('goes above what the person typed since, and is found after a page that was left before it could ask', async () => {
    const second = await next({ ...await leftSending('Do not touch'), connected: false });
    type('Something new');
    await settle();
    await next(second.leave());
    expect(composer().value).toBe('Do not touch\nSomething new');
  });

  it('comes back with its files, which are not uploaded again', async () => {
    const first = page();
    await first.show();
    await act(async () => { fireEvent.click(chat().getByRole('button', { name: 'Add photos or files' })); });
    await settle();
    await send('like this');
    const pc = await next(first.leave());
    expect(composer().value).toBe('like this');
    expect(chat().getByRole('listitem').textContent).toContain('beach.jpg');
    await act(async () => { fireEvent.click(chat().getByTitle('Send')); });
    await settle();
    expect(pc.bridge.uploadFile).not.toHaveBeenCalled();
    expect(pc.bridge.call.mock.calls.find(([route]) => route === 'plans.converseMessage')![2]).toContain(PHOTO.id);
  });

  it('comes back with one that waited behind it on the phone', async () => {
    const first = page();
    await first.show();
    await send('One');
    await send('Two');
    expect(first.kit.sends).toEqual(['One']);
    await next(first.leave());
    expect(composer().value).toBe('One\nTwo');
  });

  it('is let go of once the page itself gave it back, was answered, or saw its turn begin', async () => {
    const pc = page();
    await pc.show();
    await send('One');
    expect(pc.kit.drafts).toContain('sending/chat');
    await act(async () => { pc.kit.answer({ lost: 'not-made', error: 'x' }); });
    await waitFor(() => expect(composer().value).toBe('One'));
    expect(JSON.parse(pc.kit.drafts)).toEqual({ chat: 'One' });
    await send('One');
    await act(async () => { pc.kit.answer(ok({ plan: { ...PLAN, tasks: [] } })); });
    await waitFor(() => expect(pc.kit.drafts).toBe(''));
    await send('Two');
    expect(pc.kit.drafts).toContain('Two');
    await act(async () => { pc.transport.events.frame(1, JSON.stringify({ type: 'planner_turn_started', sessionId: 's1', turnId: 't2', prompt: 'Two', stream: 'd1', seq: 1 })); });
    await waitFor(() => expect(pc.kit.drafts).toBe(''));
  });

  it('is asked for again with the next connection when that answer is lost', async () => {
    const left = await leftSending('Do not touch');
    const pc = page({}, { ...left, connected: false });
    const answer = pc.bridge.call.getMockImplementation()!;
    let lost = true;
    pc.bridge.call.mockImplementation(async (...asked) => (lost && asked[0] === 'sessions.load' ? { lost: 'unanswered', error: 'x' } : answer(...asked)));
    await pc.show();
    await act(async () => { pc.transport.events.status(true); });
    await settle();
    expect(composer().value).toBe('');
    lost = false;
    await act(async () => { pc.transport.events.status(false); });
    await act(async () => { pc.transport.events.status(true); });
    await waitFor(() => expect(composer().value).toBe('Do not touch'));
  });

  it('is kept beside drafts of a page that knew nothing of it, and passes through one', () => {
    const keep = vi.fn();
    const drafts = new PhoneDrafts(keep, '{"chat":"Half a thought"}');
    expect(drafts.sending('chat').read()).toEqual([]);
    drafts.sending('chat').write([{ text: 'Sent', said: 0 }]);
    const kept = JSON.parse(keep.mock.lastCall![0] as string) as Record<string, unknown>;
    expect(kept.chat).toBe('Half a thought');
    // Such a page keeps every entry that is text, and nothing else.
    expect(Object.values(kept).every((entry) => typeof entry === 'string')).toBe(true);
  });
});
