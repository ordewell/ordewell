import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileLink } from '../../../files/api';
import { registerFrameCommands } from '../../../frame/commands';
import { Frame } from '../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../frame/store';
import { CONNECTED, installBridge, type Call, type Harness } from '../../../test/explorerHarness';
import { editors } from '../../../test/monacoMock';
import { readCheckoutDiff } from '../../checkout/checkoutData';
import { scopeStoreFor } from '../../scope/scopeStore';
import { registerViews } from '../../index';
import { clearDraft } from '../drafts';
import { openFile } from '../fileTabs';
import { revealRequests } from '../reveal';

vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

/**
 * The owner's workspace: a folder of repositories whose AGENTS.md and
 * CLAUDE.md are links. Every row answers a click, and an open link says it is one.
 */

const file = (path: string, extra: object = {}) => ({ name: path.split('/').at(-1), path, kind: 'file', ignored: false, ...extra });
const link = (path: string, to?: FileLink) => file(path, { kind: 'symlink', ...(to ? { link: to } : {}) });
const folder = (path: string, kind = 'directory') => file(path, { kind });

const TO_AGENTS: FileLink = { to: 'file', text: 'guide/AGENTS.md', repo: 'guide', path: 'AGENTS.md' };
const OUT = 'secret.txt is a link that leads out of the workspace, to /etc/passwd, so it is not opened.';
const TREES: Record<string, object[]> = {
  '.|': [
    folder('guide', 'repository'), folder('hidden', 'repository'), folder('plain'), file('notes.md'),
    link('AGENTS.md', TO_AGENTS), link('manual', { to: 'directory', text: 'guide/docs/deep', repo: 'guide', path: 'docs/deep' }),
    link('loose', { to: 'directory', text: 'plain', repo: '.', path: 'plain' }),
    link('secret.txt', { to: 'outside', text: '/etc/passwd', why: OUT }), link('old-daemon.md'),
  ],
  '.|plain': [file('plain/inner.md')],
  'guide|': [folder('docs'), folder('vendor', 'repository'), file('AGENTS.md'), link('shared.txt', { to: 'file', text: '../web/y.txt', repo: 'web', path: 'y.txt' })],
  'guide|docs': [folder('docs/deep')],
  'guide|docs/deep': [file('docs/deep/a.md')],
  'web|': [file('y.txt')],
};

let store: FrameStore;
let offs: Array<() => void> = [];

function bridge(extra: Partial<Record<string, (call: Call) => unknown>> = {}): Harness {
  return installBridge({
    'git.repos': () => ({ repos: ['guide', 'web'].map((repo) => ({ repo, branch: 'main', detached: false })) }),
    'sessions.list': () => [],
    'files.tree': ({ params }) => ({ at: {}, dir: params.dir, entries: TREES[`${params.repo}|${params.dir}`] }),
    'files.content': ({ params }) => (params.path === 'secret.txt'
      ? { ok: false, status: 403, error: OUT, data: { error: OUT, code: 'path_refused', link: { to: 'outside', text: '/etc/passwd', why: OUT } } }
      : { kind: 'text', text: '# Guide\n', hash: 'h1', size: 8, ...(params.path === 'AGENTS.md' && params.repo === '.' ? { link: TO_AGENTS } : {}) }),
    'files.find': () => ({ matches: [{ path: 'AGENTS.md', link: TO_AGENTS }, { path: 'secret.txt', link: { to: 'outside', text: '/etc/passwd', why: OUT } }], truncated: false }),
    'files.save': () => ({ ok: true }),
    ...extra,
  });
}

async function mount(host?: string): Promise<void> {
  store = new FrameStore({ workspace: '/work/acme', platform: 'linux', ...(host ? { host } : {}) });
  offs.push(registerFrameCommands(store), registerViews(store.api));
  render(<FrameProvider value={store}><Frame daemon={CONNECTED} /></FrameProvider>);
  act(() => store.api.showActivity('explorer'));
  await screen.findByRole('treeitem', { name: 'AGENTS.md' });
  await waitFor(() => expect(scopeStoreFor(store.api).getSnapshot().repos).toHaveLength(2));
}

const tabs = () => store.getSnapshot().layout.groups.flatMap((g) => g.tabs).filter((t) => t.kind === 'file');
const row = (name: string) => within(screen.getByRole('tree')).getByRole('treeitem', { name });
const said = () => scopeStoreFor(store.api).getSnapshot().notice;
const noteOf = async () => {
  const note = await waitFor(() => { const el = document.querySelector<HTMLElement>('.fv-link'); if (!el) throw new Error('no link note'); return el; });
  return { note, text: note.textContent };
};

beforeEach(() => { offs = []; editors.length = 0; });
afterEach(() => {
  for (const off of offs) off();
  revealRequests.done();
  clearDraft('file:checkout:AGENTS.md');
  vi.restoreAllMocks();
});

describe('a link in the Explorer', () => {
  it('opens its file under its own name, and the header says it is a link and what an edit changes', async () => {
    const harness = bridge();
    await mount();
    expect(row('AGENTS.md').title).toBe('AGENTS.md → guide/AGENTS.md');
    fireEvent.click(row('AGENTS.md'));
    await waitFor(() => expect(tabs().map((t) => [t.title, t.id, t.preview])).toEqual([['AGENTS.md', 'AGENTS.md', true]]));
    expect((await noteOf()).text).toBe('Link to guide/AGENTS.md. Edits change that file.');
    fireEvent.click(within(row('AGENTS.md')).getByRole('button', { name: 'Open in editor: AGENTS.md' }));
    expect(harness.shell.openInEditor).toHaveBeenCalledWith({ repo: '.', path: 'AGENTS.md' });
    expect(within(row('AGENTS.md')).getByRole('button', { name: /file manager/ })).toBeInTheDocument();
  });

  it('shows the real file in the tree from the header, selected', async () => {
    bridge();
    await mount();
    fireEvent.click(row('AGENTS.md'));
    const { note } = await noteOf();
    fireEvent.click(within(note).getByRole('button', { name: 'guide/AGENTS.md' }));
    await screen.findByRole('treeitem', { name: 'docs' });
    expect(scopeStoreFor(store.api).getSnapshot().repo).toBe('guide');
    await waitFor(() => expect(row('AGENTS.md')).toHaveAttribute('aria-selected', 'true'));
    await waitFor(() => expect(row('AGENTS.md')).toHaveFocus());
  });

  it('opens and selects the real folder of a link to one, a level at a time', async () => {
    bridge();
    await mount();
    fireEvent.click(row('manual'));
    await screen.findByRole('treeitem', { name: 'a.md' });
    // Selected in an effect after the commit that draws the folder's files, so a loaded machine shows them first.
    await waitFor(() => expect(row('deep')).toHaveAttribute('aria-selected', 'true'));
    expect(row('deep')).toHaveAttribute('aria-expanded', 'true');
    expect(tabs()).toEqual([]);
  });

  it('shows a folder of the same tree where it stands, and never opens the link in place', async () => {
    bridge();
    await mount();
    fireEvent.click(row('loose'));
    await screen.findByRole('treeitem', { name: 'inner.md' });
    await waitFor(() => expect(row('plain')).toHaveAttribute('aria-selected', 'true'));
    expect(row('loose')).not.toHaveAttribute('aria-expanded');
  });

  it('says why one that is not followed does not open, on a click and on Enter', async () => {
    bridge();
    await mount();
    fireEvent.click(row('secret.txt'));
    expect(await screen.findByText(OUT)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    fireEvent.focus(row('secret.txt'));
    fireEvent.keyDown(screen.getByRole('tree'), { key: 'Enter' });
    expect(await screen.findByText(OUT)).toBeInTheDocument();
    expect(tabs()).toEqual([]);
    expect(within(row('secret.txt')).queryByRole('button')).not.toBeInTheDocument();
  });

  it('opens one from a daemon that does not say where it leads', async () => {
    bridge();
    await mount('devbox');
    fireEvent.click(row('old-daemon.md'));
    await waitFor(() => expect(tabs().map((t) => t.id)).toEqual(['old-daemon.md']));
  });

  it('opens the file of another repository there, and says which link led to it', async () => {
    bridge();
    await mount();
    act(() => scopeStoreFor(store.api).select('guide', { kind: 'checkout' }));
    fireEvent.click(await screen.findByRole('treeitem', { name: 'shared.txt' }));
    await waitFor(() => expect(tabs().map((t) => t.id)).toEqual(['web//y.txt']));
    expect((await noteOf()).text).toBe('guide/shared.txt is a link to web/y.txt. Edits change that file.');
    act(() => openFile(store.api, 'web', 'y.txt', { kind: 'checkout' }));
    await waitFor(() => expect(document.querySelector('.fv-link')).toBeNull());
  });
});

describe('a repository row that does not open', () => {
  const why = (name: string) => `${name} is a repository of its own, so its files are not shown here. Open its folder as a workspace to see them.`;

  it('says so inside a repository, and for one the workspace does not list', async () => {
    bridge();
    await mount();
    fireEvent.click(row('hidden'));
    await waitFor(() => expect(said()).toBe(why('hidden')));
    act(() => scopeStoreFor(store.api).select('guide', { kind: 'checkout' }));
    fireEvent.click(await screen.findByRole('treeitem', { name: 'vendor' }));
    expect(await screen.findByText(why('vendor'))).toBeInTheDocument();
  });
});

describe('a link met elsewhere', () => {
  it('opens from Go to file, or says why not', async () => {
    bridge();
    await mount();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'e' } });
    fireEvent.click(await screen.findByRole('button', { name: /secret\.txt/ }));
    expect(await screen.findByText(OUT)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^AGENTS\.md/ }));
    expect((await noteOf()).text).toMatch(/^Link to guide\/AGENTS\.md/);
  });

  it('says why in the tab, where a path is opened by name as the chat opens one', async () => {
    bridge();
    await mount();
    act(() => openFile(store.api, '.', 'secret.txt', { kind: 'checkout' }));
    expect(await screen.findByText(OUT)).toBeInTheDocument();
  });

  it('is its own text in the changes list, not the file it leads to', async () => {
    bridge({ 'git.diff': () => ({ patch: '' }) });
    expect(await readCheckoutDiff('/work/acme', '.', 'AGENTS.md', 'unstaged')).toMatchObject({ kind: 'text', untracked: true, sides: { modified: 'guide/AGENTS.md' } });
    expect(await readCheckoutDiff('/work/acme', '.', 'secret.txt', 'unstaged')).toMatchObject({ kind: 'text', sides: { modified: '/etc/passwd' } });
  });
});
