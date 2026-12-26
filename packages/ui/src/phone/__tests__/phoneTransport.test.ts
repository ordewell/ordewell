import { describe, expect, it, vi } from 'vitest';
import type { PhoneBridge, PhoneCallAnswer } from '../bridge';
import { PhoneTransport } from '../phoneTransport';

/** The app's half of the bridge, as SessionWebView.swift answers. */
function app(answer: PhoneCallAnswer | Error = { status: 200, body: '{"ok":true}' }) {
  return {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async () => { if (answer instanceof Error) throw answer; return answer; }),
    follow: vi.fn<PhoneBridge['follow']>(async () => undefined),
    unfollow: vi.fn<PhoneBridge['unfollow']>(async () => undefined),
    ask: vi.fn<PhoneBridge['ask']>(async () => null),
    openLink: vi.fn<PhoneBridge['openLink']>(async () => undefined),
    lookAtFile: vi.fn(async () => null), showFile: vi.fn(async () => undefined),
  } satisfies PhoneBridge;
}
const over = (bridge: PhoneBridge, connected = true) => new PhoneTransport(bridge, { sessionId: 's1', workspace: '/w', connected, scale: 1 });

describe('the session host\'s daemon, through the app', () => {
  it('asks by the route\'s id, with its body as text', async () => {
    const bridge = app();
    await expect(over(bridge).call('plans.converseMessage', { sessionId: 's1' }, { message: 'hi' })).resolves.toEqual({ ok: true, status: 200, data: { ok: true } });
    expect(bridge.call.mock.calls).toEqual([['plans.converseMessage', { sessionId: 's1' }, '{"message":"hi"}']]);
  });

  it('never asks the app for what a phone has no use for', async () => {
    const bridge = app();
    expect(await over(bridge).call('sessions.remove', { id: 's1' })).toMatchObject({ ok: false });
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('passes on the daemon\'s own refusal, and one with no words of its own', async () => {
    expect(await over(app({ status: 409, body: '{"error":"Already running","code":"run_live"}' })).call('plans.execute', { sessionId: 's1' }))
      .toEqual({ ok: false, status: 409, error: 'Already running', data: { error: 'Already running', code: 'run_live' } });
    expect(await over(app({ status: 502, body: '<html>' })).call('plans.execute', { sessionId: 's1' })).toEqual({ ok: false, status: 502, error: 'The computer answered 502.' });
  });

  it('says what is known of a call that got no answer', async () => {
    const lost = { lost: 'unanswered', error: 'The connection ended.' } as const;
    expect(await over(app(lost)).call('plans.execute', { sessionId: 's1' })).toEqual({ ok: false, ...lost });
  });

  it('follows the page\'s session alone, and hears a stream until it is let go', () => {
    const bridge = app();
    const transport = over(bridge);
    transport.subscribe('another', vi.fn());
    expect(bridge.follow).not.toHaveBeenCalled();

    const heard = vi.fn();
    const stop = transport.subscribe('s1', heard);
    const [stream] = bridge.follow.mock.calls[0]!;
    transport.events.frame(stream, '{"type":"connected"}');
    transport.events.frame(stream, 'not json');
    transport.events.frame(stream + 1, '{"type":"connected"}');
    expect(heard.mock.calls).toEqual([[{ kind: 'frame', frame: { type: 'connected' } }]]);

    stop();
    transport.events.frame(stream, '{"type":"connected"}');
    transport.events.closed(stream, 1006, 'gone');
    expect(heard).toHaveBeenCalledTimes(1);
    expect(bridge.unfollow.mock.calls).toEqual([[stream]]);
  });

  it('closes a stream the app refused, so its host asks again', async () => {
    const bridge = app();
    bridge.follow.mockRejectedValue(new Error('refused'));
    const heard = vi.fn();
    over(bridge).subscribe('s1', heard);
    await vi.waitFor(() => expect(heard).toHaveBeenCalledWith({ kind: 'closed', code: 1006, reason: 'refused' }));
  });

  it('tells a change of the connection once', async () => {
    const transport = over(app(), false);
    const heard = vi.fn();
    transport.onStatus(heard);
    transport.events.status(false);
    transport.events.status(true);
    transport.events.status(true);
    expect(heard.mock.calls).toEqual([[{ state: 'connected' }]]);
    expect(await transport.status()).toEqual({ state: 'connected' });
  });
});
