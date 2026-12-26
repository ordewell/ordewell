import { act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Attachment } from '@ordewell/core';
import type { ComposerFile, HostToWebview } from '@ordewell/ui/protocol';
import type { ConfirmationRequest } from '@ordewell/ui/host';
import { DaemonHost, type Confirm } from '../DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from './fakeDaemon';

/*
 * The desktop app sends the composer's files through the daemon: each is
 * uploaded to the session first, and the message names what the upload
 * answered. Remove attachments asks first, then redraws the chat from the
 * transcript the daemon answers.
 */
const WORKSPACE = '/work/acme';
const TASKS = [surfaceTask({ id: 't1', order: 1, title: 'Parse the config' })];
const SHOT: ComposerFile = { name: 'shot.png', mime: 'image/png', data: 'AAAA' };
const KEPT: Attachment = { id: 'att-1', sha256: 'a'.repeat(64), name: 'shot.png', mime: 'image/png', bytes: 73, width: 3, height: 2, kind: 'image' };

let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; });

async function opened(answers: Parameters<typeof fakeDaemon>[0], answer: (request: ConfirmationRequest<string>) => string | null = () => null) {
  const daemon = fakeDaemon({ 'sessions.load': () => ok({ ok: true, plan: surfacePlan(TASKS), goal: 'Ship the parser' }), ...answers });
  const asked: ConfirmationRequest<string>[] = [];
  const ask: Confirm = async <C extends string>(request: ConfirmationRequest<C>) => {
    asked.push(request);
    return answer(request) as C | null;
  };
  const host = new DaemonHost(WORKSPACE, ask, {});
  hosts.push(host);
  const seen: HostToWebview[] = [];
  host.port('conversation').subscribe((msg) => seen.push(msg));
  await act(() => host.open('s1'));
  await act(async () => {
    daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'run_snapshot', sessionId: 's1', view: { tasks: TASKS, runMerge: null, handoff: null, mergeResult: null }, stream: 'd1', seq: 0 });
  });
  /** The user's messages as the chat was last told them, with the files each names. */
  const drawn = () => {
    const blocks = new Map<string, { role?: string; text?: string; attachments?: unknown }>();
    let order: readonly string[] = [];
    for (const msg of seen) {
      if (msg.type !== 'conversationPatch') continue;
      if (msg.replaced) blocks.clear();
      for (const block of msg.changed) blocks.set(block.id, block as never);
      order = msg.order;
    }
    return order.map((id) => blocks.get(id)!).filter((b) => b?.role === 'user').map(({ text, attachments }) => ({ text, attachments }));
  };
  return { daemon, host, asked, drawn };
}

describe('DaemonHost attachments', () => {
  it('uploads each file to the session, then sends the message naming what the daemon kept', async () => {
    const { daemon, host } = await opened({
      'sessions.uploadAttachment': () => ok(KEPT),
      'plans.converseMessage': () => ok({ plan: surfacePlan(TASKS) }),
    });

    await act(async () => { await host.handle({ type: 'sendMessage', text: 'this breaks', typed: true, attachments: [SHOT] }); });

    expect(daemon.calls('sessions.uploadAttachment')).toEqual([[{ id: 's1', workspace: WORKSPACE }, SHOT]]);
    expect(daemon.calls('plans.converseMessage').map(([, body]) => body)).toEqual([
      { message: 'this breaks', surface: 'desktop', client: expect.any(String), attachments: [KEPT] },
    ]);
  });

  it('sends nothing when the daemon refuses a file, and gives the words back', async () => {
    const { daemon, host } = await opened({
      'sessions.uploadAttachment': { ok: false, status: 400, error: 'Bad Request', data: { error: 'The file\'s contents are not image/png.', code: 'attachment_mismatch' } },
    });
    const seen: HostToWebview[] = [];
    host.port('conversation').subscribe((msg) => seen.push(msg));

    await act(async () => { await host.handle({ type: 'sendMessage', text: 'this breaks', typed: true, attachments: [SHOT] }); });

    expect(daemon.calls('plans.converseMessage')).toEqual([]);
    expect(seen).toContainEqual({ type: 'promptUnsent', text: 'this breaks' });
  });

  it('removes the session\'s attachments once asked, and redraws the chat from what the daemon answers', async () => {
    const after = {
      ...surfacePlan(TASKS),
      conversationHistory: [{ role: 'user' as const, content: 'this breaks\n[image removed: shot.png]', timestamp: '2026-12-11T10:00:00.000Z' }],
    };
    const { daemon, host, asked, drawn } = await opened({ 'sessions.removeAttachments': () => ok({ plan: after }) }, () => 'remove');

    await act(async () => { await host.handle({ type: 'removeAttachments' }); });

    expect(asked.map((r) => r.kind)).toEqual(['remove_attachments']);
    expect(daemon.calls('sessions.removeAttachments')).toEqual([[{ id: 's1', workspace: WORKSPACE }, undefined]]);
    expect(drawn()).toEqual([{ text: 'this breaks\n[image removed: shot.png]', attachments: undefined }]);
  });

  it('puts a rewound message back in the composer with the files it was sent with, which the fork keeps', async () => {
    const { daemon, host } = await opened({
      'plans.rewind': () => ok({ sessionId: 'r1', goal: 'Ship the parser', plan: surfacePlan(TASKS), rewoundMessage: 'this breaks', rewoundAttachments: [KEPT] }),
    });
    const seen: HostToWebview[] = [];
    host.port('conversation').subscribe((msg) => seen.push(msg));

    await act(async () => { await host.handle({ type: 'sendMessage', text: '/rewind 2', typed: true }); });

    expect(daemon.calls('plans.rewind')).toEqual([[{ sessionId: 's1' }, { index: 2 }]]);
    expect(host.sessionId).toBe('r1');
    expect(seen).toContainEqual({ type: 'promptUnsent', text: 'this breaks', attachments: [KEPT] });
  });

  it('gives a rewound message\'s files to a planner chat that mounts after the rewind', async () => {
    const daemon = fakeDaemon({
      'sessions.load': () => ok({ ok: true, plan: surfacePlan(TASKS), goal: 'Ship the parser' }),
      'plans.rewind': () => ok({ sessionId: 'r1', goal: 'Ship the parser', plan: surfacePlan(TASKS), rewoundMessage: 'this breaks', rewoundAttachments: [KEPT] }),
    });
    const host = new DaemonHost(WORKSPACE, async () => null, {});
    hosts.push(host);
    await act(() => host.open('s1'));

    await act(async () => { await host.handle({ type: 'sendMessage', text: '/rewind 2', typed: true }); });
    const seen: HostToWebview[] = [];
    const port = host.port('conversation');
    port.subscribe((msg) => seen.push(msg));
    port.post({ type: 'ready' });

    expect(daemon.calls('plans.rewind')).toHaveLength(1);
    expect(seen).toContainEqual({ type: 'promptUnsent', text: 'this breaks', attachments: [KEPT] });
  });

  it('gives a message taken out of the shared queue back with its files', async () => {
    const { daemon, host } = await opened({ 'plans.unqueueMessage': () => ok({ removed: true, text: 'look at this', attachments: [KEPT] }) });
    const seen: HostToWebview[] = [];
    host.port('conversation').subscribe((msg) => seen.push(msg));

    await act(async () => { await host.handle({ type: 'unqueuePrompt', id: 'q1', toComposer: true }); });

    expect(daemon.calls('plans.unqueueMessage')).toEqual([[{ sessionId: 's1', queueId: 'q1' }, undefined]]);
    expect(seen).toContainEqual({ type: 'promptUnsent', text: 'look at this', attachments: [KEPT] });
  });

  it('gives what this window had queued back on Stop, with the files it was sent with', async () => {
    const { host } = await opened({ 'plans.stopPlanning': () => ok({ cancelled: true, returned: ['look at this', 'and this'], returnedAttachments: [KEPT] }) });
    const seen: HostToWebview[] = [];
    host.port('conversation').subscribe((msg) => seen.push(msg));

    await act(async () => { await host.handle({ type: 'stopResearch' }); });

    expect(seen).toContainEqual({ type: 'promptUnsent', text: 'look at this\nand this', attachments: [KEPT] });
  });

  it('reads a picture small from the open session, and has the frame open a file of it', async () => {
    const { daemon, host } = await opened({ 'sessions.attachment': () => ok({ name: 'shot.png', kind: 'image', mime: 'image/jpeg', bytes: 3, width: 1, height: 1, data: 'AAAA' }) });
    const seen: HostToWebview[] = [];
    host.port('conversation').subscribe((msg) => seen.push(msg));
    const openAttachment = vi.fn();
    host.setNavigator({ openTask: vi.fn(), openFile: vi.fn(), showPlan: vi.fn(), openAttachment });
    const file = { name: 'shot.png', kind: 'image' as const, sha256: KEPT.sha256 };

    await act(async () => { await host.handle({ type: 'lookAtAttachment', sha256: KEPT.sha256 }); await host.handle({ type: 'openAttachment', file }); });

    expect(daemon.calls('sessions.attachment').map(([params]) => params)).toEqual([{ id: 's1', workspace: WORKSPACE, hash: KEPT.sha256, preview: '1' }]);
    expect(seen).toContainEqual({ type: 'attachmentPicture', sha256: KEPT.sha256, picture: { mime: 'image/jpeg', data: 'AAAA' } });
    expect(openAttachment.mock.calls).toEqual([['s1', file]]);
  });

  it('removes nothing when the person says no', async () => {
    const { daemon, host } = await opened({}, () => null);

    await act(async () => { await host.handle({ type: 'removeAttachments' }); });

    expect(daemon.calls('sessions.removeAttachments')).toEqual([]);
  });
});
