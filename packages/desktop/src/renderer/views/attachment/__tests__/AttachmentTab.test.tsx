import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrameApi } from '../../../frame/api';
import type { Tab, TabRef } from '../../../frame/layout';
import { fakeDaemon, ok } from '../../../session/__tests__/fakeDaemon';
import { openAttachment, register } from '../AttachmentTab';

const SHA = 'a'.repeat(64);
// 3x2.png, as core's attachment fixtures hold it.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNwaDgAQQxwFgBXFAkBu3uNvAAAAABJRU5ErkJggg==';
const SHOT = { name: 'shot.png', kind: 'image' as const, sha256: SHA };

describe('the tab of an attached file', () => {
  let api: FrameApi & { openTab: ReturnType<typeof vi.fn> };
  let draw: (tab: Tab) => React.ReactNode;
  beforeEach(() => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:here'), revokeObjectURL: vi.fn() }));
    api = { workspace: '/work/acme', openTab: vi.fn(), registerTabKind: vi.fn(({ render }) => { draw = render; return () => undefined; }) } as never;
    register(api);
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  const show = (file: Parameters<typeof openAttachment>[2], sessionId = 's1') => {
    openAttachment(api, sessionId, file);
    const ref = api.openTab.mock.calls.at(-1)![0] as TabRef;
    render(<>{draw({ ...ref, key: 'k', preview: false, fixed: false })}</>);
    return ref;
  };

  it('shows a picture of a message in the file preview, read from its session by its hash', async () => {
    const daemon = fakeDaemon({ 'sessions.attachment': () => ok({ name: 'shot.png', kind: 'image', mime: 'image/png', bytes: 73, width: 3, height: 2, data: PNG }) });
    const ref = show(SHOT);

    const picture = await screen.findByRole('img', { name: 'shot.png' });
    expect(picture.getAttribute('src')).toBe('blob:here');
    expect(ref.title).toBe('shot.png');
    expect(daemon.calls('sessions.attachment').map(([params]) => params)).toEqual([{ id: 's1', hash: SHA, workspace: '/work/acme' }]);
    // Coming back to the window reads it no second time: what was sent does not change.
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    expect(daemon.calls('sessions.attachment')).toHaveLength(1);
  });

  it('is one tab a file and a session', () => {
    fakeDaemon({});
    for (const [session, file] of [['s1', SHOT], ['s1', SHOT], ['s2', SHOT]] as const) openAttachment(api, session, file);
    const [first, again, other] = api.openTab.mock.calls.map(([ref]) => (ref as TabRef).id);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });

  it('shows a file still on the composer from its own bytes', async () => {
    const daemon = fakeDaemon({});
    show({ name: 'draft.png', mime: 'image/png', data: PNG });
    expect(await screen.findByRole('img', { name: 'draft.png' })).toBeTruthy();
    expect(daemon.calls('sessions.attachment')).toEqual([]);
  });

  it.each([
    ['one that is gone or damaged', { ok: false as const, status: 404, error: 'Not Found', data: { error: '"shot.png" is missing or damaged on the computer.', code: 'attachment_missing' } }, '"shot.png" is missing or damaged on the computer.'],
    ['one asked of an older daemon', { ok: false as const, status: 404, error: 'Not Found', data: undefined }, 'The Ordewell that holds this session is older and cannot open attached files. Update it there.'],
  ])('says in one sentence what is wrong with %s', async (_, answer, sentence) => {
    fakeDaemon({ 'sessions.attachment': () => answer });
    show(SHOT);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(sentence));
  });

  it('says that a tab kept from before the app was closed has nothing of a file never sent', async () => {
    fakeDaemon({});
    render(<>{draw({ kind: 'attachment', id: 'unsent//99//draft.png', title: 'draft.png', key: 'k', preview: false, fixed: false })}</>);
    expect((await screen.findByRole('alert')).textContent).toBe('This file was not sent. Add it to a message again to see it.');
  });
});
