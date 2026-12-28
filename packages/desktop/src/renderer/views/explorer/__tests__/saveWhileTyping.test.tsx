import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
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
/** Content reads are answered at once, or held while `on`. */
const gate: { on: boolean; held: Array<() => void> } = { on: false, held: [] };
beforeEach(() => { offs = []; editors.length = 0; gate.on = false; gate.held = []; });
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
    'files.content': () => {
      const read = () => ({ kind: 'text', text: disk.text, hash: disk.hash, size: disk.text.length });
      return gate.on ? new Promise((resolve) => { gate.held.push(() => resolve(read())); }) : read();
    },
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
  // A closed tab keeps its draft, and the next test's tab has the same key.
  offs.push(() => clearDraft(file.key));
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

const titles = () => store.getSnapshot().layout.groups.flatMap((g) => g.tabs.map((t) => t.title));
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

  it('is kept when it undoes back to the text from before the save, through a window focus too', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    type('one');
    gate.on = true;
    await file.answer();
    // The file on disk is the save's already, and the save has not read it back yet.
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await act(async () => { gate.held[1]!(); });
    await act(async () => { gate.held[0]!(); });

    expect(editors.at(-1)!.getText()).toBe('one');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(titles()).toContain('\u25cf a.ts');
    expect(getDraft(file.key)).toEqual({ text: 'one', baseHash: 'h2' });
  });

  it('is kept when the tab is left before the answer, and saves without a conflict on return', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    type('one two three');
    await file.leave();
    await file.answer();
    expect(getDraft(file.key)).toEqual({ text: 'one two three', baseHash: 'h2' });

    await file.back();
    expect(editors.at(-1)!.getText()).toBe('one two three');
    expect(screen.queryByRole('alert')).toBeNull();
    await save();
    await file.answer();
    expect(file.disk.text).toBe('one two three');
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('is there when the tab is come back to before the answer, once that has come', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    type('one two three');
    await file.leave();
    await act(async () => { store.dispatch({ type: 'activate', group: 0, key: file.key }); });
    expect(editors).toHaveLength(0);
    await file.answer();
    await waitFor(() => expect(editors).toHaveLength(1));

    expect(editors[0]!.getText()).toBe('one two three');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    type('one two three four');
    await save();
    await file.answer();
    expect(file.disk.text).toBe('one two three four');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is kept when it is an undo in a tab then left, which is not raised, and is marked on return', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    type('one');
    await file.leave();
    await file.answer();
    expect(store.getSnapshot().layout.groups[0]!.active).not.toBe(file.key);

    await file.back();
    expect(editors.at(-1)!.getText()).toBe('one');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(titles()).toContain('\u25cf a.ts');
  });

  it('is kept when the tab is closed before the answer, which does not reopen it', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    type('one two three');
    await act(async () => { store.dispatch({ type: 'close', group: 0, key: file.key }); });
    await file.answer();
    expect(titles().join()).not.toContain('a.ts');
    expect(getDraft(file.key)).toEqual({ text: 'one two three', baseHash: 'h2' });
  });

  it('stays an edit of the old file when the save is refused', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    type('one two three');
    await file.leave();
    file.disk.text = 'theirs';
    file.disk.hash = 'hx';
    await act(async () => { store.dispatch({ type: 'activate', group: 0, key: file.key }); });
    expect(editors).toHaveLength(0);
    await file.answer();
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(editors[0]!.getText()).toBe('one two three');
    expect(screen.getByRole('alert')).toHaveTextContent('changed on disk while you have unsaved changes');
    expect(file.disk.text).toBe('theirs');
  });

  it('is refused, not written over a change another program made between the save and its read-back', async () => {
    const file = await openSlowFile();
    type('one two');
    await save();
    type('one two three');
    gate.on = true;
    await file.answer();
    file.disk.text = 'theirs';
    file.disk.hash = 'hx';
    // The read-back was held before it looked at the disk, so it finds the other program's text.
    await act(async () => { gate.held[0]!(); });
    gate.on = false;

    await save();
    await file.answer();
    expect(file.disk.text).toBe('theirs');
    expect(editors.at(-1)!.getText()).toBe('one two three');
    expect(screen.getByRole('alert')).toHaveTextContent('it was not saved');
  });

  // The two panes share one draft: a save that moved the other one's base would let it write over this one's words.
  it.each(['before the save', 'while the save is out'])('is kept in one pane, and not in a file split %s, where the other pane is still refused', async (when) => {
    const split = async (): Promise<void> => {
      await act(async () => { store.dispatch({ type: 'split' }); });
      await waitFor(() => expect(editors).toHaveLength(2));
    };
    const file = await openSlowFile();
    type('zero');
    await save();
    type('one');
    await file.answer();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await save();
    await file.answer();
    expect(file.disk).toEqual({ text: 'one', hash: 'h3' });

    if (when === 'before the save') await split();
    const left = editors[0]!;
    act(() => left.type('one two'));
    await act(async () => { left.save(); });
    if (when !== 'before the save') await split();
    const right = editors[1]!;
    act(() => right.type('one, other'));
    act(() => left.type('one two three'));
    await file.answer();
    // As before: the pane that saved takes itself for saved.
    expect(screen.getAllByText('Unsaved changes')).toHaveLength(1);
    expect(getDraft(file.key)).toBeUndefined();

    await act(async () => { right.save(); });
    await file.answer();
    expect(file.disk.text).toBe('one two');
    expect(screen.getByRole('alert')).toHaveTextContent('it was not saved');
  });
});
