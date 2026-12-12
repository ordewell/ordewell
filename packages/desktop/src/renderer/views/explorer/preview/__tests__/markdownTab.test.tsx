import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerFrameCommands } from '../../../../frame/commands';
import { Frame } from '../../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../../frame/store';
import { CONNECTED, installBridge, type Call } from '../../../../test/explorerHarness';
import { editors } from '../../../../test/monacoMock';
import { registerViews } from '../../../index';
import { tabKey } from '../../../../frame/layout';
import { clearDraft } from '../../drafts';
import { openFile } from '../../fileTabs';

/**
 * A Markdown file's tab (docs/adr/surfaces/0064, Previews): the source first,
 * as in VS Code, the rendered document a toggle or Mod+Shift+V away, the
 * unsaved buffer in it, and its relative links opening tabs of the same
 * repository and scope. What the document draws is markdown.test.tsx's.
 */

vi.mock('../../../../monaco', async () => (await import('../../../../test/monacoMock')).fakeMonacoModule());

const CHECKOUT = { kind: 'checkout' } as const;
const chord = { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true };

let store: FrameStore;
let offs: Array<() => void> = [];
beforeEach(() => { offs = []; editors.length = 0; });
afterEach(() => {
  for (const off of offs) off();
  clearDraft(tabKey({ kind: 'file', id: 'docs/draft.md', scope: CHECKOUT }));
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function workspace(files: Record<string, string>): void {
  installBridge({
    'git.repos': () => ({ repos: [{ repo: '.', branch: 'main', detached: false }, { repo: 'lib', branch: 'main', detached: false }] }),
    'sessions.list': () => [],
    'files.tree': () => ({ at: {}, dir: '', entries: [] }),
    'files.content': ({ params }: Call) => {
      const text = files[`${params.repo ?? '.'}:${params.path ?? ''}`];
      if (text === undefined) return { ok: false, status: 404, error: 'That file does not exist.', data: { error: 'That file does not exist.' } };
      if (params.encoding === 'base64') return { kind: 'bytes', base64: btoa(text), contentType: 'text/markdown', size: text.length };
      return { kind: 'text', text, hash: `h${text.length}`, size: text.length };
    },
  });
}

async function mount(): Promise<void> {
  store = new FrameStore({ workspace: '/work/acme', platform: 'linux' });
  offs.push(registerFrameCommands(store), registerViews(store.api));
  render(<FrameProvider value={store}><Frame daemon={CONNECTED} /></FrameProvider>);
}

const open = (repo: string, path: string): void => act(() => openFile(store.api, repo, path, CHECKOUT, { preview: false }));
const tabArea = (): HTMLElement => document.querySelector<HTMLElement>('.ft') as HTMLElement;
const pressed = (name: 'Source' | 'Preview'): string | null => within(tabArea()).getByRole('button', { name }).getAttribute('aria-pressed');
const rendered = (): HTMLElement | null => tabArea().querySelector('[role="document"][aria-label="Markdown preview"]');
const openTabIds = (): string[] => store.getSnapshot().layout.groups.flatMap((group) => group.tabs.map((tab) => tab.id));

describe('the source and the preview', () => {
  it('opens on the source, and Mod+Shift+V renders it and goes back', async () => {
    workspace({ '.:docs/guide.md': '# Guide\n\n| a | b |\n| - | - |\n| 1 | 2 |\n' });
    await mount();
    open('.', 'docs/guide.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(pressed('Source')).toBe('true');
    expect(rendered()).toBeNull();

    (document.activeElement as HTMLElement | null)?.blur();
    expect(fireEvent.keyDown(document.body, chord)).toBe(false);
    expect(await within(tabArea()).findByRole('heading', { level: 1, name: 'Guide' })).toBeInTheDocument();
    expect(within(tabArea()).getByRole('table')).toBeInTheDocument();
    expect(pressed('Preview')).toBe('true');

    // From inside the rendered document too: it is no text field.
    (rendered() as HTMLElement).focus();
    expect(fireEvent.keyDown(rendered() as HTMLElement, chord)).toBe(false);
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(rendered()).toBeNull();
    expect(pressed('Source')).toBe('true');
  });

  it('remembers the view per open tab', async () => {
    workspace({ '.:docs/kept.md': '# Kept\n', '.:notes.md': '# Notes\n' });
    await mount();
    open('.', 'docs/kept.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Preview' }));
    await within(tabArea()).findByRole('heading', { name: 'Kept' });

    open('.', 'notes.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(pressed('Source')).toBe('true');

    open('.', 'docs/kept.md');
    expect(await within(tabArea()).findByRole('heading', { name: 'Kept' })).toBeInTheDocument();
    expect(pressed('Preview')).toBe('true');
  });

  it('renders the unsaved buffer, not the file on disk', async () => {
    workspace({ '.:docs/draft.md': '# On disk\n' });
    await mount();
    open('.', 'docs/draft.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    act(() => editors[0]?.type('# Typed, not saved\n\nNew [link](other.md).\n'));
    expect(await screen.findByText('Unsaved changes')).toBeInTheDocument();

    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Preview' }));
    expect(await within(tabArea()).findByRole('heading', { name: 'Typed, not saved' })).toBeInTheDocument();
    expect(within(tabArea()).queryByRole('heading', { name: 'On disk' })).toBeNull();
    // And back in the source, the edits are still there to save.
    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Source' }));
    await waitFor(() => expect(editors.at(-1)?.getText()).toBe('# Typed, not saved\n\nNew [link](other.md).\n'));
  });

  it('leaves the chord to the terminal and the chat composer, which paste with it', async () => {
    workspace({ '.:docs/keys.md': '# Keys\n' });
    await mount();
    open('.', 'docs/keys.md');
    await waitFor(() => expect(editors).toHaveLength(1));

    const terminal = document.createElement('section');
    terminal.dataset.region = 'terminal';
    terminal.innerHTML = '<div class="xterm"><textarea class="xterm-helper-textarea" aria-label="Terminal input"></textarea></div>';
    const composer = document.createElement('textarea');
    composer.setAttribute('aria-label', 'Message the planner');
    document.body.append(terminal, composer);

    for (const target of [terminal.querySelector('textarea') as HTMLElement, composer]) {
      target.focus();
      expect(fireEvent.keyDown(target, chord)).toBe(true);
    }
    expect(pressed('Source')).toBe('true');
    expect(rendered()).toBeNull();
  });
});

describe('links in the preview', () => {
  it('open a relative file in a tab of the same repository and scope', async () => {
    workspace({ 'lib:docs/guide.md': '# Guide\n\nSee [the setup](../setup.md).\n', 'lib:setup.md': '# Setup\n' });
    await mount();
    open('lib', 'docs/guide.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Preview' }));
    fireEvent.click(await within(tabArea()).findByRole('link', { name: 'the setup' }));
    await waitFor(() => expect(openTabIds()).toContain('lib//setup.md'));
    const opened = store.getSnapshot().layout.groups.flatMap((group) => group.tabs).find((tab) => tab.id === 'lib//setup.md');
    expect(opened?.scope).toEqual(CHECKOUT);
  });

  it('open another Markdown file in its preview, scrolled to the heading the link names, even when its tab shows its source', async () => {
    workspace({
      '.:docs/guide.md': '# Guide\n\nSee [part two](setup.md#part-two) and [the top](setup.md).\n',
      '.:docs/setup.md': '# Setup\n\n## Part one\n\n## Part two\n',
    });
    const scrolled: string[] = [];
    // The frame scrolls its own tabs into view too: only the document's scrolls count here.
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { if (this.closest('.md-body')) scrolled.push(this.textContent ?? ''); });
    await mount();
    // setup.md is open already, on its source.
    open('.', 'docs/setup.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    open('.', 'docs/guide.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Preview' }));
    fireEvent.click(await within(tabArea()).findByRole('link', { name: 'part two' }));

    expect(await within(tabArea()).findByRole('heading', { level: 1, name: 'Setup' })).toBeInTheDocument();
    expect(pressed('Preview')).toBe('true');
    await waitFor(() => expect(scrolled).toEqual(['Part two']));
    expect(document.activeElement).toBe(within(tabArea()).getByRole('heading', { name: 'Part two' }));
  });
});

