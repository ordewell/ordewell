import { act, cleanup, render,screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerFrameCommands } from '../../../frame/commands';
import { Frame } from '../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../frame/store';
import { CONNECTED, installBridge, refusal } from '../../../test/explorerHarness';
import { editors } from '../../../test/monacoMock';
import { resetDaemonHosts } from '../../../session/DaemonHost';
import { registerViews } from '../../index';
import { clearDraft, getDraft } from '../drafts';
import { openFile } from '../fileTabs';

vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

let offs: Array<() => void> = [];
let store: FrameStore;
beforeEach(() => { offs = []; editors.length = 0; });
afterEach(() => {
  // Unmounting writes a dirty tab's draft, so it goes first or the next test would open with it.
  cleanup();
  for (const off of offs) off();
  for (const tab of store.getSnapshot().layout.groups.flatMap((g) => g.tabs)) clearDraft(tab.key);
  resetDaemonHosts();
});

/** A file whose saves are answered only when the test says so, refused like the daemon's when the base is not what is on disk. */
async function openSlowFile() {
  const disk = { text: 'one', hash: 'h1' };
  const held: Array<() => void> = [];
  let writes = 1;
  const harness = installBridge({
    'git.repos': () => ({ repos: [{ repo: '.', branch: 'main', detached: false }] }),
    'sessions.list': () => [],
    'files.tree': ({ params }) => ({ at: {}, dir: params.dir, entries: [] }),
    'files.content': () => ({ kind: 'text', text: disk.text, hash: disk.hash, size: disk.text.length }),
    'files.save': ({ body }) => new Promise((resolve) => {
      held.push(() => {
        const { text, baseHash } = body as { text: string; baseHash: string };
        if (baseHash !== disk.hash) { resolve(refusal('stale', 'The file changed.', 409)); return; }
        disk.text = text;
        disk.hash = `h${++writes}`;
        resolve({ ok: true, status: 200, data: { ok: true } });
      });
    }),
  });
  store = new FrameStore({ workspace: '/work/acme', platform: 'linux' });
  offs.push(registerFrameCommands(store), registerViews(store.api));
  render(<FrameProvider value={store}><Frame daemon={CONNECTED} /></FrameProvider>);
  act(() => openFile(store.api, '.', 'a.ts', { kind: 'checkout' }, { preview: false }));
  await waitFor(() => expect(editors).toHaveLength(1));
  const { tabs } = store.getSnapshot().layout.groups[0]!;
  const file = tabs.find((t) => t.kind === 'file')!;
  return {
    disk,
    harness,
    key: file.key,
    answer: () => act(async () => { held.shift()!(); }),
    leave: () => act(async () => { store.dispatch({ type: 'activate', group: 0, key: tabs.find((t) => t.kind === 'planner')!.key }); }),
    back: async () => {
      const before = editors.length;
      await act(async () => { store.dispatch({ type: 'activate', group: 0, key: file.key }); });
      await waitFor(() => expect(editors.length).toBeGreaterThan(before));
    },
  };
}

const type = (text: string) => act(() => editors.at(-1)!.type(text));
const save = () => act(async () => { editors.at(-1)!.save(); });

describe('typing while a save is on its way', () => {
  it('stays unsaved, and the next save writes it without a conflict', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    type('one two three');
    await file.answer();

    expect(file.disk.text).toBe('one two');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(getDraft(file.key)).toEqual({ text: 'one two three', baseHash: 'h2' });

    await save();
    await file.answer();
    expect(file.disk.text).toBe('one two three');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    expect(getDraft(file.key)).toBeUndefined();
  });

  it('keeps it when it undoes back to the text from before the save', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    type('one');
    await file.answer();

    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(getDraft(file.key)).toEqual({ text: 'one', baseHash: 'h2' });
  });

  it('keeps it when the tab is left before the save answers', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    type('one two three');
    await file.leave();
    await file.answer();

    expect(getDraft(file.key)).toEqual({ text: 'one two three', baseHash: 'h2' });
  });

  it('keeps what is typed after coming back to the tab, on the new base', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    await file.leave();
    await file.back();
    type('one two three');
    await file.answer();

    expect(getDraft(file.key)).toEqual({ text: 'one two three', baseHash: 'h2' });
    await save();
    await file.answer();
    expect(file.disk.text).toBe('one two three');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });
});
