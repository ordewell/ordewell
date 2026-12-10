import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerFrameCommands } from '../../../../frame/commands';
import { Frame } from '../../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../../frame/store';
import { CONNECTED, installBridge, type Call, type Harness } from '../../../../test/explorerHarness';
import { editors } from '../../../../test/monacoMock';
import { registerViews } from '../../../index';
import { openFile } from '../../fileTabs';

/**
 * The file tab's preview path (docs/adr/surfaces/0064, Previews) with every
 * viewer still a stub: the registry picks the read, the shell draws the
 * states, and Mod+Shift+V flips a text kind's view where nothing else takes
 * the chord. A viewer's own drawing is tested in its own file.
 */

vi.mock('../../../../monaco', async () => (await import('../../../../test/monacoMock')).fakeMonacoModule());
// A viewer that throws while it draws, whatever the PDF viewer becomes.
vi.mock('../viewers/pdf', () => ({ default: () => { throw new Error('The PDF has no pages.'); } }));
// A stub that draws the fallback, as every viewer did before its own landed (image.test.tsx tests the real one).
vi.mock('../viewers/image', () => ({ default: ({ fallback }: { fallback: unknown }) => fallback }));

const CHECKOUT = { kind: 'checkout' } as const;
// 00 ff fe 80: "AP/+gA==" in base64, worked by hand.
const PNG_ANSWER = { kind: 'bytes', base64: 'AP/+gA==', contentType: 'image/png', size: 4 };

let store: FrameStore;
let offs: Array<() => void> = [];
beforeEach(() => { offs = []; editors.length = 0; });
afterEach(() => {
  for (const off of offs) off();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function workspace(content: (call: Call) => unknown): Harness {
  return installBridge({
    'git.repos': () => ({ repos: [{ repo: '.', branch: 'main', detached: false }] }),
    'sessions.list': () => [],
    'files.tree': () => ({ at: {}, dir: '', entries: [] }),
    'files.content': content,
  });
}

async function mount(platform = 'linux'): Promise<void> {
  store = new FrameStore({ workspace: '/work/acme', platform });
  offs.push(registerFrameCommands(store), registerViews(store.api));
  render(<FrameProvider value={store}><Frame daemon={CONNECTED} /></FrameProvider>);
}

const open = (path: string): void => act(() => openFile(store.api, '.', path, CHECKOUT, { preview: false }));
const tabArea = (): HTMLElement => document.querySelector<HTMLElement>('.ft') as HTMLElement;
const chord = { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true };
const toggleEnabled = (): boolean => store.enabledCommands().some((command) => command.id === 'preview.toggle');

describe('a file the registry names', () => {
  it('opens Markdown on its source, with the toggle, and flips to the preview and back', async () => {
    workspace(() => ({ kind: 'text', text: '# Notes\n', hash: 'h', size: 8 }));
    await mount();
    open('docs/notes.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    const source = within(tabArea()).getByRole('button', { name: 'Source' });
    expect(source).toHaveAttribute('aria-pressed', 'true');
    expect(source).toHaveAttribute('title', 'Source (Ctrl+Shift+V)');

    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Preview' }));
    // The rendered document, in place of Monaco (markdown.test.tsx has what it draws).
    expect(await within(tabArea()).findByRole('heading', { level: 1, name: 'Notes' })).toBeInTheDocument();
    expect(editors).toHaveLength(0);
    expect(document.querySelector('[data-preview-kind="markdown"]')).not.toBeNull();
    expect(within(tabArea()).getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Source' }));
    await waitFor(() => expect(editors.at(-1)?.readOnly).toBe(false));
    expect(document.querySelector('[data-preview-kind]')).toBeNull();
  });

  it('reads an image\'s bytes, never its text, and shows the stub\'s fallback', async () => {
    const harness = workspace(({ params }) => (params.encoding === 'base64' ? PNG_ANSWER : { kind: 'binary', size: 4 }));
    await mount();
    open('img/logo.png');
    expect(await screen.findByText('This is a binary file (4 B), so it is not shown.')).toBeInTheDocument();
    expect(document.querySelector('[data-preview-kind="image"]')).not.toBeNull();
    expect(harness.callsTo('files.content')[0]?.params).toMatchObject({ path: 'img/logo.png', encoding: 'base64', scope: 'checkout' });
    expect(within(tabArea()).queryByRole('button', { name: 'Source' })).toBeNull();
  });

  it('shows the tab as before against a daemon too old for bytes, the rest of the window untouched', async () => {
    // A 0.16.0 daemon ignores `encoding` and answers a plain read.
    const harness = workspace(() => ({ kind: 'binary', size: 2048 }));
    await mount();
    open('img/logo.png');
    expect(await screen.findByText('This is a binary file (2.0 KB), so it is not shown.')).toBeInTheDocument();
    expect(document.querySelector('[data-preview-kind]')).toBeNull();
    fireEvent.click(within(document.querySelector<HTMLElement>('.fv-state') as HTMLElement).getByRole('button', { name: 'Open in editor' }));
    expect(harness.shell.openInEditor).toHaveBeenCalledWith({ repo: '.', path: 'img/logo.png' });
  });

  it('shows the too-large state over the daemon\'s cap, with the ways to the file', async () => {
    const harness = workspace(({ params }) => (params.path === 'clip.mp4'
      ? { kind: 'too-large', size: 60 * 1024 * 1024, limit: 50 * 1024 * 1024 }
      : { kind: 'binary', size: 0 }));
    await mount();
    open('clip.mp4');
    expect(await screen.findByText('This file is 60.0 MB, over the 50.0 MB the preview opens.')).toBeInTheDocument();
    fireEvent.click(within(document.querySelector<HTMLElement>('.fv-state') as HTMLElement).getByRole('button', { name: 'Open in editor' }));
    expect(harness.shell.openInEditor).toHaveBeenCalledWith({ repo: '.', path: 'clip.mp4' });
  });

  it('shows a read that failed as the error state, not a blank tab', async () => {
    workspace(() => ({ ok: false, status: 500, error: 'disk on fire', data: { error: 'disk on fire' } }));
    await mount();
    open('report.docx');
    expect(await screen.findByText('disk on fire')).toBeInTheDocument();
    expect(screen.getByText('The file could not be read')).toBeInTheDocument();
  });

  it('shows a viewer that throws as the error state, with Open in editor', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = workspace(() => ({ kind: 'bytes', base64: 'JVBERg==', contentType: 'application/pdf', size: 4 }));
    await mount();
    open('report.pdf');
    expect(await screen.findByText('The PDF has no pages.')).toBeInTheDocument();
    expect(screen.getByText('The preview could not be shown')).toBeInTheDocument();
    fireEvent.click(within(document.querySelector<HTMLElement>('.fv-state') as HTMLElement).getByRole('button', { name: 'Open in editor' }));
    expect(harness.shell.openInEditor).toHaveBeenCalledWith({ repo: '.', path: 'report.pdf' });
  });

  it('offers a text kind\'s source when its preview fails', async () => {
    workspace(() => ({ kind: 'too-large', size: 2 * 1024 * 1024, limit: 1024 * 1024 }));
    await mount();
    open('big.md');
    // Too large for the source too, so the source says so in its own words.
    expect(await screen.findByText('This file is 2.0 MB, over the 1.0 MB the viewer opens.')).toBeInTheDocument();
    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText('This file is 2.0 MB, over the 1.0 MB the preview opens.')).toBeInTheDocument();
    fireEvent.click(within(document.querySelector<HTMLElement>('.fv-state') as HTMLElement).getByRole('button', { name: 'Show source' }));
    expect(await screen.findByText('This file is 2.0 MB, over the 1.0 MB the viewer opens.')).toBeInTheDocument();
  });
});

describe('Mod+Shift+V', () => {
  it('flips the active CSV tab, from the frame and from inside Monaco', async () => {
    workspace(() => ({ kind: 'text', text: 'a,b\n1,2\n', hash: 'h', size: 8 }));
    await mount();
    open('data.csv');
    // Delimited text opens on its grid.
    expect(await screen.findByRole('grid', { name: 'data.csv' })).toBeInTheDocument();
    expect(within(tabArea()).getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');
    expect(toggleEnabled()).toBe(true);
    // The chord lands on the page where nothing has the keyboard.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(fireEvent.keyDown(document.body, chord)).toBe(false);
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(editors.at(-1)?.readOnly).toBe(false);
    expect(within(tabArea()).getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
    // Monaco has the keyboard in the source: its own binding flips the view (monaco/index.ts).
    act(() => editors.at(-1)?.togglePreview?.());
    await waitFor(() => expect(within(tabArea()).getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true'));
  });

  it('binds nothing in Monaco for a file with no toggle, and is off for such a tab', async () => {
    workspace(() => ({ kind: 'text', text: 'const a = 1;\n', hash: 'h', size: 13 }));
    await mount();
    open('src/a.ts');
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(editors[0]?.togglePreview).toBeUndefined();
    expect(toggleEnabled()).toBe(false);
    expect(fireEvent.keyDown(document.body, chord)).toBe(true);
  });

  it('follows the focused group\'s active tab, not any tab drawn', async () => {
    workspace(({ params }) => ({ kind: 'text', text: params.path === 'notes.md' ? '# Notes\n' : 'const a = 1;\n', hash: 'h', size: 8 }));
    await mount();
    open('notes.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    act(() => store.dispatch({ type: 'split' }));
    open('src/a.ts');
    const { layout } = store.getSnapshot();
    const active = layout.groups.map((group) => group.tabs.find((tab) => tab.key === group.active)?.id);
    expect(active[layout.focusedGroup]).toBe('src/a.ts');
    expect(toggleEnabled()).toBe(false);
    act(() => store.dispatch({ type: 'focusGroup', group: active.indexOf('notes.md') }));
    expect(toggleEnabled()).toBe(true);
  });

  it('is off for an image, which has only its preview', async () => {
    workspace(({ params }) => (params.encoding === 'base64' ? PNG_ANSWER : { kind: 'binary', size: 4 }));
    await mount();
    open('img/logo.png');
    await screen.findByText('This is a binary file (4 B), so it is not shown.');
    expect(toggleEnabled()).toBe(false);
  });

  it('leaves the chord to the terminal and to a text field, whose paste it is', async () => {
    workspace(() => ({ kind: 'text', text: '# Notes\n', hash: 'h', size: 8 }));
    await mount();
    open('notes.md');
    await waitFor(() => expect(editors).toHaveLength(1));

    const terminal = document.createElement('section');
    terminal.dataset.region = 'terminal';
    terminal.innerHTML = '<div class="xterm"><textarea class="xterm-helper-textarea" aria-label="Terminal input"></textarea></div>';
    const field = document.createElement('input');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    editable.tabIndex = 0;
    document.body.append(terminal, field, editable);

    for (const target of [terminal.querySelector('textarea') as HTMLElement, field, editable]) {
      target.focus();
      expect(document.activeElement).toBe(target);
      expect(toggleEnabled()).toBe(false);
      // Not prevented: Chromium and xterm go on to paste.
      expect(fireEvent.keyDown(target, chord)).toBe(true);
    }
    expect(within(tabArea()).getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('is ⌘⇧V on macOS and does nothing with Ctrl there', async () => {
    workspace(() => ({ kind: 'text', text: '# Notes\n', hash: 'h', size: 8 }));
    await mount('darwin');
    open('notes.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(within(tabArea()).getByRole('button', { name: 'Source' })).toHaveAttribute('title', 'Source (⇧⌘V)');
    (document.activeElement as HTMLElement | null)?.blur();
    expect(fireEvent.keyDown(document.body, chord)).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'V', code: 'KeyV', metaKey: true, shiftKey: true })).toBe(false);
    await waitFor(() => expect(within(tabArea()).getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true'));
  });
});
