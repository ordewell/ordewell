import { act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PhoneBridge, PhoneCallAnswer, PhoneSessionStart } from '../bridge';
import { PhoneSessionHost } from '../phoneSessionHost';
import { PhoneTransport } from '../phoneTransport';

const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });
const at = (commit: string, dirty: boolean) => ({ status: dirty ? 'dirty' : 'ready', repos: [{ path: '.', head: { kind: 'branch', branch: 'main', commit }, dirty }], shared: [] });

let host: PhoneSessionHost | undefined;
afterEach(() => { host?.release(); host = undefined; vi.restoreAllMocks(); });

/** The page of a session whose plan waits to be run, its notice read once. */
async function draft() {
  let checkout = at('ae063b1', true);
  const plan = { tasks: [{ id: 't1', order: 1, title: 'Limit', type: 'ai', status: 'pending', description: '', dependencies: [], subtasks: [] }], generatedAt: '', lastUpdated: '', status: 'draft', runners: [] };
  const bridge = {
    call: async (route: string) => {
      if (route === 'workspaces.isolationPreview') return ok({ preview: checkout });
      return route === 'sessions.load' ? ok({ ok: true, goal: 'Ship it', plan }) : ok({ ok: true });
    },
    follow: async () => undefined, unfollow: async () => undefined, ask: async () => null, openLink: async () => undefined,
  } as unknown as PhoneBridge;
  const start = { sessionId: 's1', workspace: '/w', connected: true, scale: 1 } as PhoneSessionStart;
  const transport = new PhoneTransport(bridge, start);
  host = new PhoneSessionHost(start, transport, bridge);
  const shown: unknown[] = [];
  host.port('conversation').subscribe((msg) => { if (msg.type === 'isolationPreview') shown.push(msg.preview); });
  await act(async () => { await host!.show(); await host!.handle({ type: 'ready' }); });
  await vi.waitFor(() => expect(shown.at(-1)).toEqual(at('ae063b1', true)));
  shown.length = 0;
  return { transport, shown, commit: () => { checkout = at('8039f1a', false); } };
}

const comesToTheFront = (state: 'visible' | 'hidden') => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('what the phone says of the checkout a run would start from', () => {
  it('is of now once the app is back in front, and is not asked for as it leaves', async () => {
    const { shown, commit } = await draft();
    commit();
    comesToTheFront('hidden');
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(shown).toEqual([]);
    comesToTheFront('visible');
    await vi.waitFor(() => expect(shown).toEqual([at('8039f1a', false)]));
  });

  it('is of now once the computer is connected again', async () => {
    const { transport, shown, commit } = await draft();
    transport.events.status(false);
    commit();
    comesToTheFront('visible');
    transport.events.status(true);
    await vi.waitFor(() => expect(shown.at(-1)).toEqual(at('8039f1a', false)));
    expect(shown.filter((preview) => (preview as { status: string }).status === 'failed')).toEqual([]);
  });
});
