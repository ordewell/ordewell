import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS, type DaemonRouteId } from '@ordewell/core';
import type { HostToWebview } from '../../protocol';
import { DaemonSessionHost } from '../DaemonSessionHost';
import type { DaemonCallResult, DaemonRouteParams, DaemonTransport, StreamEvent } from '../daemonTransport';
import type { HostEnv } from '../hostEnv';

/*
 * A session that finishes opening while a question or an upload of the one
 * before it is pending: what the person said there is never taken for the
 * session now on screen.
 */

const PLAN = { tasks: [], generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'] };
const LOADED: DaemonCallResult = { ok: true, status: 200, data: { ok: true, goal: 'Goal of B', plan: PLAN } };
const KEPT = { id: 'f1', name: 'shot.png', kind: 'image', mime: 'image/png', bytes: 1, sha256: 'aa' };
const UPLOADED: DaemonCallResult = { ok: true, status: 200, data: KEPT };
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

const hosts: DaemonSessionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.release(); });

function openWindow() {
  const calls: { route: DaemonRouteId; params?: DaemonRouteParams; body?: unknown }[] = [];
  /** Calls that wait for the test to answer them, as `route session`. */
  const slow = new Set<string>();
  const waiting = new Map<string, (answer: DaemonCallResult) => void>();
  const sockets = new Map<string, (event: StreamEvent) => void>();
  const transport: DaemonTransport = {
    call: async (route, params, body) => {
      calls.push({ route, params, body });
      const key = `${route} ${params?.id ?? params?.sessionId ?? ''}`;
      if (slow.has(key)) return new Promise((resolve) => { waiting.set(key, resolve); });
      if (route === 'settings.get') return { ok: true, status: 200, data: { run: RUN_SETTINGS_DEFAULTS } };
      return { ok: true, status: 200, data: { ok: true, goal: 'A goal', plan: PLAN } };
    },
    subscribe: (id, listener) => { sockets.set(id, listener); return () => { if (sockets.get(id) === listener) sockets.delete(id); }; },
    status: async () => ({ state: 'connected' }),
    onStatus: () => () => undefined,
    join: async () => ({ ok: false, reason: 'no-host', message: '' }),
    leave: async () => undefined,
  };
  const asked: string[] = [];
  let choose: ((choice: string | null) => void) | undefined;
  const env: HostEnv = {
    surface: 'desktop', appName: 'the test host', askForKey: async () => null,
    confirm: ((request: { kind: string }) => { asked.push(request.kind); return new Promise((resolve) => { choose = resolve; }); }) as HostEnv['confirm'],
    openLogin: async () => { throw new Error('none'); }, openExternal: vi.fn(), storage: { get: () => null, set: () => undefined }, onFocus: () => () => undefined,
  };
  const host = new DaemonSessionHost('/work', transport, env);
  hosts.push(host);
  const seen: HostToWebview[] = [];
  host.port('conversation').subscribe((msg) => seen.push(msg));
  const frame = (id: string, sent: Record<string, unknown>) => sockets.get(id)?.({ kind: 'frame', frame: sent });
  const open = async (id: string): Promise<void> => {
    await host.open(id);
    frame(id, { type: 'connected', sessionId: id });
    frame(id, { type: 'run_snapshot', sessionId: id, view: { tasks: [], runMerge: null, handoff: null, mergeResult: null }, stream: 'd', seq: 0 });
    await settle();
  };
  return {
    host, seen, asked, slow, frame, open,
    answer: async (key: string, result: DaemonCallResult) => { waiting.get(key)!(result); await settle(); },
    choose: async (choice: string) => { choose!(choice); await settle(); },
    /** The sessions a route was called for. */
    calledFor: (route: DaemonRouteId) => calls.filter((c) => c.route === route).map((c) => c.params?.sessionId ?? c.params?.id),
    composer: () => seen.flatMap((m) => (m.type === 'promptUnsent' ? [{ text: m.text, files: (m.attachments ?? []).map((a) => a.id) }] : [])),
    errors: () => seen.flatMap((m) => (m.type === 'showError' ? [m.error] : [])),
  };
}

const withFile = (type: 'sendMessage' | 'holdPrompt' | 'sendMessageNow') =>
  ({ type, text: 'Fix what this shows', typed: true, attachments: [{ name: 'shot.png', mime: 'image/png', data: 'AA==' }] }) as never;

describe('a question answered after another session came on screen', () => {
  async function askedInA() {
    const w = openWindow();
    await w.open('A');
    w.slow.add('sessions.load B');
    const opening = w.host.open('B');
    await settle();
    return { ...w, landB: async () => { await w.answer('sessions.load B', LOADED); await opening; expect(w.host.sessionId).toBe('B'); } };
  }

  it('does not merge the session on screen with a yes to Merge all of the one before', async () => {
    const w = await askedInA();
    const merging = w.host.handle({ type: 'isolationAction', action: 'merge' });
    await settle();
    expect(w.asked).toEqual(['merge_all']);

    await w.landB();
    await w.choose('merge');
    await merging;

    expect(w.calledFor('plans.isolationMerge')).toEqual([]);
  });

  it.each([
    ['stash', 'plans.isolationStash'],
    ['last_commit', 'plans.isolationFromLastCommit'],
    ['shared_root', 'plans.isolationRunWithout'],
  ] as const)('continues the run the uncommitted changes blocked, not the one on screen (%s)', async (choice, route) => {
    const w = await askedInA();
    w.frame('A', { type: 'isolation_blocked', message: 'Uncommitted changes', stream: 'd', seq: 1 });
    await settle();
    expect(w.asked).toEqual(['isolation_blocked']);

    await w.landB();
    await w.choose(choice);

    expect(w.calledFor(route)).toEqual(['A']);
  });
});

describe('a message whose file was still uploading when another session came on screen', () => {
  const said = ['plans.converseStart', 'plans.converseMessage', 'plans.converseMessageNow', 'plans.queueMessage'] as const;

  it.each(['sendMessage', 'holdPrompt', 'sendMessageNow'] as const)('is neither drawn in nor sent to that session, and waits in its own (%s)', async (type) => {
    const w = openWindow();
    await w.open('A');
    if (type === 'holdPrompt') w.frame('A', { type: 'planner_turn_started', turnId: 't1', prompt: 'Before', stream: 'd', seq: 1 });
    w.slow.add('sessions.uploadAttachment A');
    const sending = w.host.handle(withFile(type));
    await settle();
    await w.open('B');
    w.seen.length = 0;

    await w.answer('sessions.uploadAttachment A', UPLOADED);
    await sending;

    expect(said.flatMap((route) => w.calledFor(route))).toEqual([]);
    expect(JSON.stringify(w.seen)).not.toContain('Fix what this shows');

    await w.open('A');
    expect(w.composer()).toEqual([{ text: 'Fix what this shows', files: ['f1'] }]);
    await w.open('B');
    await w.open('A');
    expect(w.composer()).toHaveLength(1);
  });

  it('gives the words of a failed upload back to its own session, and says nothing in the other', async () => {
    const w = openWindow();
    await w.open('A');
    w.slow.add('sessions.uploadAttachment A');
    const sending = w.host.handle(withFile('sendMessage'));
    await settle();
    await w.open('B');

    await w.answer('sessions.uploadAttachment A', { ok: false, status: 413, error: 'Too large.' });
    await sending;
    expect(w.composer()).toEqual([]);
    expect(w.errors()).toEqual([]);

    await w.open('A');
    expect(w.composer()).toEqual([{ text: 'Fix what this shows', files: [] }]);
  });

  it('offers the first message of a session never started in the next new session', async () => {
    const w = openWindow();
    const unsent = w.host.sessionId;
    w.slow.add(`sessions.uploadAttachment ${unsent}`);
    const sending = w.host.handle(withFile('sendMessage'));
    await settle();
    await w.open('B');
    await w.answer(`sessions.uploadAttachment ${unsent}`, UPLOADED);
    await sending;
    expect(said.flatMap((route) => w.calledFor(route))).toEqual([]);
    expect(w.composer()).toEqual([]);

    w.host.newSession();
    // The daemon keeps the file under that session's id.
    expect(w.host.sessionId).toBe(unsent);
    expect(w.composer()).toEqual([{ text: 'Fix what this shows', files: ['f1'] }]);

    w.host.newSession();
    expect(w.host.sessionId).not.toBe(unsent);
  });
});
