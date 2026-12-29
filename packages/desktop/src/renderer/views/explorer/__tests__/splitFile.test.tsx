import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerFrameCommands } from '../../../frame/commands';
import { Frame } from '../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../frame/store';
import type { Tab } from '../../../frame/api';
import { CONNECTED, installBridge, refusal } from '../../../test/explorerHarness';
import { editors, type FakeEditor } from '../../../test/monacoMock';
import { resetDaemonHosts } from '../../../session/DaemonHost';
import { registerViews } from '../../index';
import { clearDraft, getDraft } from '../drafts';
import { fileBufferFor } from '../fileBuffer';
import { openFile } from '../fileTabs';

vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

/** Enough to meet each pair of steps many times; more by hand after a change here. */
const ROUNDS = Number(process.env.SPLIT_ROUNDS ?? 40);
const KEY = 'file:checkout:a.ts';
let offs: Array<() => void> = [];
let store: FrameStore;
beforeEach(() => { offs = []; editors.length = 0; });
const end = (): void => {
  cleanup();
  for (const off of offs.splice(0)) off();
  clearDraft(KEY);
  resetDaemonHosts();
};
afterEach(end);

interface File { text: string; hash: string; as?: 'too-large' }

/** A file on a disk of its own, whose saves are answered when the test says so, and refused as the daemon refuses them. */
class Disk {
  file: File | undefined = { text: 'one', hash: 'h1' };
  readonly saves: Array<() => void> = [];
  /** Each version a save replaced. */
  readonly replaced: string[] = [];
  /** Each version a save made. */
  readonly written: string[] = [];
  /** How long a read's answer takes to arrive, by when the file may be another. */
  delay = (): number => 0;
  hold: (() => Promise<void>) | undefined;
  private versions = 1;

  write(text: string, as?: 'too-large'): void { this.file = { text, hash: `h${++this.versions}`, ...(as ? { as } : {}) }; }

  open(): void {
    installBridge({
      'git.repos': () => ({ repos: [{ repo: '.', branch: 'main', detached: false }] }),
      'sessions.list': () => [],
      'files.tree': ({ params }) => ({ at: {}, dir: params.dir, entries: [] }),
      'files.content': async ({ params }) => {
        const { file } = this;
        await this.hold?.();
        const delay = this.delay();
        if (delay) await new Promise((resolve) => { setTimeout(resolve, delay); });
        if (!file) return refusal('path_not_found', 'No such file.', 404);
        const size = file.text.length;
        if (params.encoding === 'base64') return { kind: 'bytes', base64: btoa(file.text), contentType: 'text/plain', size, hash: file.hash };
        return file.as ? { kind: 'too-large', size, limit: 1 } : { kind: 'text', text: file.text, hash: file.hash, size };
      },
      'files.save': ({ body }) => new Promise((resolve) => {
        this.saves.push(() => {
          const { text, baseHash } = body as { text: string; baseHash: string | null };
          if (baseHash !== (this.file?.hash ?? null)) { resolve(refusal('stale', 'The file changed.', 409)); return; }
          if (this.file) this.replaced.push(this.file.text);
          this.write(text, this.file?.as);
          this.written.push(text);
          resolve({ ok: true, status: 200, data: { ok: true } });
        });
      }),
    });
    store = new FrameStore({ workspace: '/work/acme', platform: 'linux' });
    offs.push(registerFrameCommands(store), registerViews(store.api));
    // As the app draws it: an effect that runs twice must not part the two panes.
    render(<StrictMode><FrameProvider value={store}><Frame daemon={CONNECTED} /></FrameProvider></StrictMode>);
  }
}

const groups = () => store.getSnapshot().layout.groups;
const half = (index: number) => within(document.querySelectorAll<HTMLElement>('.frame-group')[index]!);
const shown = (index: number) => half(index).queryByTestId('monaco-host')?.textContent;
const fileTab = (): Tab => groups().flatMap((g) => g.tabs).find((t) => t.key === KEY)!;
const answer = (disk: Disk) => act(async () => { disk.saves.shift()!(); });
const type = (editor: FakeEditor, text: string) => act(async () => { editor.type(text); });
const save = (editor: FakeEditor) => act(async () => { editor.save(); });
const close = (group: number) => act(async () => { store.dispatch({ type: 'close', group, key: KEY }); });
const focusWindow = () => act(async () => { window.dispatchEvent(new Event('focus')); });

async function split(): Promise<{ disk: Disk; left: FakeEditor; right: FakeEditor }> {
  const disk = new Disk();
  disk.open();
  act(() => openFile(store.api, '.', 'a.ts', { kind: 'checkout' }, { preview: false }));
  await waitFor(() => expect(editors).toHaveLength(1));
  await act(async () => { store.dispatch({ type: 'split' }); });
  await waitFor(() => expect(editors).toHaveLength(2));
  return { disk, left: editors[0]!, right: editors[1]! };
}

describe('a file open in both split panes', () => {
  it('is one file: typed in one, it is in the other, and both tabs are marked while the keyboard stays', async () => {
    const { right } = await split();
    expect([shown(0), shown(1)]).toEqual(['one', 'one']);
    await type(right, 'one two');
    expect([shown(0), shown(1)]).toEqual(['one two', 'one two']);
    expect(groups().map((g) => g.tabs.at(-1)!.title)).toEqual(['● a.ts', '● a.ts']);
    expect(store.getSnapshot().layout.focusedGroup).toBe(1);
    expect(screen.getAllByText('Unsaved changes')).toHaveLength(2);
  });

  it('writes the words of both with one save, and what either adds meanwhile with the next', async () => {
    const { disk, left, right } = await split();
    await type(left, 'one two');
    await save(left);
    await type(right, 'one two three');
    await answer(disk);
    expect(disk.file!.text).toBe('one two');
    expect([shown(0), shown(1)]).toEqual(['one two three', 'one two three']);
    expect(screen.getAllByText('Unsaved changes')).toHaveLength(2);
    await save(right);
    await answer(disk);
    expect(disk.file!.text).toBe('one two three');
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(groups().map((g) => g.tabs.at(-1)!.title)).toEqual(['a.ts', 'a.ts']);
  });

  it('opens the second pane on what was typed in the first', async () => {
    const { left } = await split();
    await close(1);
    await type(left, 'one two');
    await act(async () => { store.dispatch({ type: 'split' }); });
    await waitFor(() => expect(editors).toHaveLength(2));
    expect([shown(0), shown(1)]).toEqual(['one two', 'one two']);
  });

  it('says in both that another program changed it, writes over nothing, and reloads both', async () => {
    const { disk, left, right } = await split();
    await type(left, 'one two');
    disk.write('theirs');
    await focusWindow();
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    await save(right);
    await answer(disk);
    expect(disk.file!.text).toBe('theirs');
    expect([shown(0), shown(1)]).toEqual(['one two', 'one two']);
    fireEvent.click(half(1).getByRole('button', { name: 'Reload from disk' }));
    await waitFor(() => expect([shown(0), shown(1)]).toEqual(['theirs', 'theirs']));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is not taken back to the text from before a save by a look at the disk that began before it', async () => {
    const { disk, left } = await split();
    const looks: Array<() => void> = [];
    disk.write('from before');
    disk.hold = () => new Promise((resolve) => { looks.push(resolve); });
    await focusWindow();
    expect(looks).toHaveLength(1);
    disk.hold = undefined;
    disk.file = { text: 'one', hash: 'h1' };
    await type(left, 'one two');
    await save(left);
    await answer(disk);
    await act(async () => { looks[0]!(); });
    expect(disk.file.text).toBe('one two');
    expect([shown(0), shown(1)]).toEqual(['one two', 'one two']);
  });

  it('is not taken back by a look at the disk that is answered after a later one', async () => {
    const { disk } = await split();
    const looks: Array<() => void> = [];
    disk.hold = () => new Promise((resolve) => { looks.push(resolve); });
    disk.write('older');
    await focusWindow();
    disk.write('newer');
    await focusWindow();
    await act(async () => { looks[1]!(); });
    await act(async () => { looks[0]!(); });
    expect([shown(0), shown(1)]).toEqual(['newer', 'newer']);
  });

  it('is clean, with no draft and no warning, once the disk has what was typed', async () => {
    const { disk, left } = await split();
    await type(left, 'one two');
    disk.write('theirs');
    await focusWindow();
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    await type(left, 'one');
    await focusWindow();
    await waitFor(() => expect([shown(0), shown(1)]).toEqual(['theirs', 'theirs']));
    expect(screen.queryByRole('alert')).toBeNull();
    await type(left, 'same');
    disk.write('same');
    await close(1);
    await act(async () => { store.dispatch({ type: 'activate', group: 0, key: groups()[0]!.tabs[0]!.key }); });
    await act(async () => { store.dispatch({ type: 'activate', group: 0, key: KEY }); });
    await waitFor(() => expect(editors).toHaveLength(1));
    await focusWindow();
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getDraft(KEY)).toBeUndefined();
  });

  it('keeps words typed in the pane that closes, also with a save out', async () => {
    const { disk, left } = await split();
    await type(left, 'one two');
    await save(left);
    await type(left, 'one two three');
    await close(0);
    await answer(disk);
    expect(editors).toHaveLength(1);
    expect(shown(1)).toBe('one two three');
    await save(editors[0]!);
    await answer(disk);
    expect(disk.file!.text).toBe('one two three');
  });

  it('holds nothing of the file once the last pane with it closes, but a draft', async () => {
    await split();
    const held = fileBufferFor(store.api, fileTab());
    const tab = fileTab();
    await close(0);
    expect(fileBufferFor(store.api, tab)).toBe(held);
    await close(1);
    expect(editors).toHaveLength(0);
    expect(fileBufferFor(store.api, tab)).not.toBe(held);
    expect(getDraft(KEY)).toBeUndefined();
  });

  it.each([
    ['deleted or renamed', (disk: Disk) => { disk.file = undefined; }],
    ['grown past what the viewer opens', (disk: Disk) => { disk.write('theirs, large', 'too-large'); }],
  ])('shows what was typed in a file since %s, in a tab come back to as well, and can write it', async (_what, change) => {
    const { disk, left } = await split();
    await type(left, 'one two');
    change(disk);
    await close(1);
    await close(0);
    act(() => openFile(store.api, '.', 'a.ts', { kind: 'checkout' }, { preview: false }));
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(shown(0)).toBe('one two');
    expect(screen.getByRole('alert')).toHaveTextContent('changed on disk while you have unsaved changes');
    fireEvent.click(screen.getByRole('button', { name: 'Overwrite the file' }));
    await waitFor(() => expect(disk.saves).toHaveLength(1));
    await answer(disk);
    expect(disk.file!.text).toBe('one two');
    expect(screen.queryByRole('alert')).toBeNull();
    await type(editors[0]!, 'one two three');
    await save(editors[0]!);
    await answer(disk);
    expect(disk.file!.text).toBe('one two three');
  });

  it('loses no word and writes over nothing unseen, in random orders of what both panes and the disk do', async () => {
    let seed = Number(process.env.SPLIT_SEED ?? 7);
    const pick = (below: number): number => { seed = (seed * 48271) % 2147483647; return seed % below; };
    for (let round = 0; round < ROUNDS; round++) {
      const { disk } = await split();
      disk.delay = () => pick(4);
      const steps: string[] = [];
      const seen = new Set(['one']);
      const typed: string[] = [];
      const any = (): FakeEditor | undefined => editors[pick(Math.max(1, editors.length))];
      const actions: Array<[string, () => Promise<void> | void]> = [
        ['type', async () => { const editor = any(); if (editor) { typed.push(`w${round}-${typed.length};`); await type(editor, editor.getText() + typed.at(-1)!); } }],
        ['save', async () => { const editor = any(); if (editor) await save(editor); }],
        ['answer', async () => { if (disk.saves.length) await answer(disk); }],
        ['theirs', () => { disk.write(`${disk.file?.text ?? ''}t${steps.length};`); }],
        ['delete', () => { disk.file = undefined; }],
        ['focus', focusWindow],
        ['close', () => close(pick(groups().length))],
        ['open', () => act(async () => { openFile(store.api, '.', 'a.ts', { kind: 'checkout' }, { preview: false }); })],
        ['split', () => act(async () => { if (fileTab() && groups().length === 1) store.dispatch({ type: 'split' }); })],
        ['leave', () => act(async () => { store.dispatch({ type: 'activate', group: 0, key: groups()[0]!.tabs.find((t) => t.kind === 'planner')!.key }); })],
      ];
      // Typing and saving are most of what is done.
      const odds = [0, 0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 4, 5, 5, 6, 7, 7, 8, 8, 9];
      for (let step = 0; step < 25; step++) {
        const [name, run] = actions[odds[pick(odds.length)]!]!;
        steps.push(name);
        await run();
        if (pick(2)) await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
        for (const editor of editors) seen.add(editor.getText());
        expect(new Set(editors.map((editor) => editor.getText())).size, `one text in both: ${steps.join(' ')}`).toBeLessThanOrEqual(1);
      }
      while (disk.saves.length) await answer(disk);
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 15); }); });
      for (const group of [1, 0]) await close(group);
      await act(async () => { openFile(store.api, '.', 'a.ts', { kind: 'checkout' }, { preview: false }); });
      if (disk.file || getDraft(KEY)) await waitFor(() => expect(editors.length).toBeGreaterThan(0));
      const now = editors[0]?.getText() ?? '';
      // A word is in the editor, or was saved: in the file, or in a version that something else then replaced.
      const kept = [now, disk.file?.text ?? '', ...disk.written].join();
      expect(typed.filter((word) => !kept.includes(word)), steps.join(' ')).toEqual([]);
      if (getDraft(KEY)) expect(now, steps.join(' ')).toBe(getDraft(KEY)!.text);
      expect(disk.replaced.filter((text) => !seen.has(text) && !disk.written.includes(text)), `written over unseen: ${steps.join(' ')}`).toEqual([]);
      end();
      editors.length = 0;
    }
  });
});
