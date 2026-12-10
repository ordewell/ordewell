import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerFrameCommands } from '../../../../frame/commands';
import { Frame } from '../../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../../frame/store';
import { CONNECTED, installBridge, type Call, type Harness } from '../../../../test/explorerHarness';
import { editors } from '../../../../test/monacoMock';
import { registerViews } from '../../../index';
import { openFile, type OpenFileOptions } from '../../fileTabs';
import { decodeDelimited } from '../sheet/delimited';

/**
 * Which view a file tab shows and where the keyboard goes (FileTab.tsx): an
 * SVG keeps its source, a line asked for is shown in the source, focus
 * follows a flip, and a CSV that is not UTF-8 still reaches its grid. The
 * image and sheet viewers are stubs here; their own files test what they draw.
 */

vi.mock('../../../../monaco', async () => (await import('../../../../test/monacoMock')).fakeMonacoModule());
vi.mock('../viewers/image', () => ({ default: ({ file }: { file: { kind: string } }) => <p>image drawn from {file.kind}</p> }));
vi.mock('../viewers/sheet', () => ({ default: ({ file }: { file: { kind: string } }) => <p>grid drawn from {file.kind}</p> }));

const CHECKOUT = { kind: 'checkout' } as const;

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

async function mount(): Promise<void> {
  store = new FrameStore({ workspace: '/work/acme', platform: 'linux' });
  offs.push(registerFrameCommands(store), registerViews(store.api));
  render(<FrameProvider value={store}><Frame daemon={CONNECTED} /></FrameProvider>);
}

const open = (path: string, options: OpenFileOptions = {}): void => act(() => openFile(store.api, '.', path, CHECKOUT, { preview: false, ...options }));
const tabArea = (): HTMLElement => document.querySelector<HTMLElement>('.ft') as HTMLElement;
const toggleEnabled = (): boolean => store.enabledCommands().some((command) => command.id === 'preview.toggle');
const chord = { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true };
const text = (t: string) => ({ kind: 'text', text: t, hash: 'h', size: t.length });
const bytes = (t: string, contentType: string) => ({ kind: 'bytes', base64: btoa(t), contentType, hash: 'h', size: t.length });

describe('an SVG', () => {
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>\n';

  it('opens on its image and keeps its source, editable, a toggle or the chord away', async () => {
    workspace(({ params }) => (params.encoding === 'base64' ? bytes(SVG, 'image/svg+xml') : text(SVG)));
    await mount();
    open('icons/dot.svg');
    expect(await screen.findByText('image drawn from bytes')).toBeInTheDocument();
    expect(toggleEnabled()).toBe(true);

    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Source' }));
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(editors[0]?.readOnly).toBe(false);
    expect(within(tabArea()).getByRole('button', { name: 'Save' })).toBeInTheDocument();
    // Monaco binds the chord for it, as for any file with a toggle.
    expect(editors[0]?.togglePreview).toBeDefined();
  });

  it('draws its unsaved edits in the preview, as Markdown does', async () => {
    workspace(({ params }) => (params.encoding === 'base64' ? bytes(SVG, 'image/svg+xml') : text(SVG)));
    await mount();
    open('icons/edit.svg');
    await screen.findByText('image drawn from bytes');
    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Source' }));
    await waitFor(() => expect(editors).toHaveLength(1));
    act(() => editors[0]?.type(SVG.replace('width="4" height="4"/>', 'width="2" height="2"/>')));
    fireEvent.click(within(tabArea()).getByRole('button', { name: 'Preview' }));
    // Its text, not the bytes on disk: the image viewer draws it as image/svg+xml (image.test.tsx).
    expect(await screen.findByText('image drawn from text')).toBeInTheDocument();
  });
});

describe('a line asked for', () => {
  it('opens a CSV on its source, where the line is, rather than its grid', async () => {
    const csv = Array.from({ length: 60 }, (_, i) => `row${i + 1},${i}`).join('\n');
    workspace(() => text(csv));
    await mount();
    open('data/rows.csv', { line: 40 });
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(editors[0]?.revealLine).toHaveBeenCalledWith(40);
    expect(within(tabArea()).getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('flips a tab already open on its preview to the source', async () => {
    workspace(() => text('a,b\n1,2\n3,4\n'));
    await mount();
    open('data/open.csv');
    expect(await screen.findByText('grid drawn from text')).toBeInTheDocument();
    open('data/open.csv', { line: 3 });
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(editors[0]?.revealLine).toHaveBeenCalledWith(3);
  });
});

describe('the keyboard', () => {
  it('moves into the preview when the chord flips to it from Monaco', async () => {
    workspace(() => text('# Guide\n\nText.\n'));
    await mount();
    open('docs/guide.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    act(() => editors[0]?.togglePreview?.());
    const preview = await screen.findByRole('document', { name: 'Markdown preview' });
    await waitFor(() => expect(preview.contains(document.activeElement)).toBe(true));
  });

  it('moves into Monaco when the chord flips back to the source', async () => {
    workspace(() => text('# Other\n'));
    await mount();
    open('docs/other.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    act(() => editors[0]?.togglePreview?.());
    const preview = await screen.findByRole('document', { name: 'Markdown preview' });
    await waitFor(() => expect(preview.contains(document.activeElement)).toBe(true));
    expect(fireEvent.keyDown(preview, chord)).toBe(false);
    await waitFor(() => expect(editors).toHaveLength(1));
    await waitFor(() => expect(editors[0]?.focus).toHaveBeenCalled());
  });

  it('is left where it is when a tab opens', async () => {
    workspace(() => text('# Opened\n'));
    await mount();
    open('docs/opened.md');
    await waitFor(() => expect(editors).toHaveLength(1));
    expect(editors[0]?.focus).not.toHaveBeenCalled();
  });
});

describe('a CSV that is not UTF-8', () => {
  // "Name;Price\r\nCafé;3,50 €\r\n" as Excel on Windows saves it, in Windows-1252.
  const CP1252 = String.fromCharCode(...[0x4e, 0x61, 0x6d, 0x65, 0x3b, 0x50, 0x72, 0x69, 0x63, 0x65, 0x0d, 0x0a, 0x43, 0x61, 0x66, 0xe9, 0x3b, 0x33, 0x2c, 0x35, 0x30, 0x20, 0x80, 0x0d, 0x0a]);

  it('reads its bytes for the grid when the text read calls it binary', async () => {
    const harness = workspace(({ params }) => (params.encoding === 'base64' ? bytes(CP1252, 'text/csv') : { kind: 'binary', size: CP1252.length }));
    await mount();
    open('prices.csv');
    expect(await screen.findByText('grid drawn from bytes')).toBeInTheDocument();
    expect(screen.queryByText(/This is a binary file/)).toBeNull();
    expect(harness.callsTo('files.content').map((call) => call.params.encoding)).toEqual([undefined, 'base64']);
  });

  it('decodes as Windows-1252 bytes that are not UTF-8, and UTF-16 by its byte order mark', () => {
    const latin = Uint8Array.from(CP1252, (ch) => ch.charCodeAt(0));
    expect(decodeDelimited(latin)).toBe('Name;Price\r\nCafé;3,50 €\r\n');
    expect(decodeDelimited(new TextEncoder().encode('﻿a,é\n'))).toBe('a,é\n');
    expect(decodeDelimited(Uint8Array.from([0xff, 0xfe, 0x61, 0x00, 0x2c, 0x00, 0xe9, 0x00]))).toBe('a,é');
    expect(decodeDelimited(Uint8Array.from([0xfe, 0xff, 0x00, 0x61, 0x00, 0x2c, 0x00, 0xe9]))).toBe('a,é');
  });

  it('keeps UTF-8 with one invalid byte as UTF-8, and calls bytes with a NUL binary', () => {
    const cut = Uint8Array.from([...new TextEncoder().encode('Zoë,Köln\n'), 0xe2]);
    expect(decodeDelimited(cut)).toBe('Zoë,Köln\n\uFFFD');
    expect(decodeDelimited(Uint8Array.from([0x61, 0x2c, 0xe9, 0xff, 0x0a]))).toBe('a,éÿ\n');
    expect(decodeDelimited(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]))).toBeUndefined();
    expect(decodeDelimited(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]))).toBeUndefined();
  });

  it('keeps Windows-1252 as Windows-1252 when a few of its bytes happen to be valid UTF-8', () => {
    const cp1252 = (text: string): Uint8Array => Uint8Array.from([...text].map((ch) => ({ '„': 0x84, '“': 0x93, '®': 0xae, '«': 0xab, '»': 0xbb } as Record<string, number>)[ch] ?? ch.charCodeAt(0)));
    for (const text of ['Name;Kommentar\nMüller;„Viel Spaß“\nKöln;schön\n', 'NESCAFÉ®,Genève,3\nCafé crème,Zürich\n', '«\u00a0Le café\u00a0»,très bien\nÉté\n']) {
      expect(decodeDelimited(cp1252(text))).toBe(text);
    }
  });

  it('shows the binary notice for a zip named .csv, not its grid', async () => {
    const zip = String.fromCharCode(0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00, 0x00, 0x00);
    const harness = workspace(({ params }) => (params.encoding === 'base64' ? bytes(zip, 'application/zip') : { kind: 'binary', size: zip.length }));
    await mount();
    open('export.csv');
    expect(await screen.findByText('This is a binary file (12 B), so it is not shown.')).toBeInTheDocument();
    expect(screen.queryByText(/grid drawn/)).toBeNull();
    expect(harness.callsTo('files.content').map((call) => call.params.encoding)).toContain('base64');
  });

  it('keeps the source\'s binary notice for a Markdown file that is not UTF-8, as before', async () => {
    const harness = workspace(() => ({ kind: 'binary', size: 5 }));
    await mount();
    open('notes.md');
    expect(await screen.findByText('This is a binary file (5 B), so it is not shown.')).toBeInTheDocument();
    expect(harness.callsTo('files.content').every((call) => call.params.encoding === undefined)).toBe(true);
  });
});
