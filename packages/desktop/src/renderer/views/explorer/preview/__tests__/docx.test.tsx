import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as docxPreview from 'docx-preview';
import type { FileBytes } from '../../../../files/api';
import type { ViewerProps } from '../types';
import DocxViewer from '../viewers/docx';
import { docx, image, link, paragraph, table, zip } from './docxFixture';

/**
 * The Word viewer (docs/adr/surfaces/0064, Previews), drawn through its props
 * as the shell draws it, on documents made in the test (docxFixture.ts).
 */

// The real library, with its layout step one test can make fail.
vi.mock('docx-preview', async (actual) => {
  const real = await actual<typeof import('docx-preview')>();
  return { ...real, renderDocument: vi.fn(real.renderDocument) };
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const openExternal = vi.fn(async (): Promise<{ ok: boolean; message?: string }> => ({ ok: true }));
let created: string[];
const revoked = vi.fn();

beforeEach(() => {
  created = [];
  // jsdom has no object URLs; the page's own memory is stood in for by names the test can follow.
  Object.assign(URL, {
    createObjectURL: (_blob: Blob) => { const url = `blob:app://renderer/${created.length + 1}`; created.push(url); return url; },
    revokeObjectURL: revoked,
  });
  vi.stubGlobal('ordewell', { shell: { openExternal } });
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  delete (window as { pwned?: unknown }).pwned;
});

interface Drawn {
  onError: ReturnType<typeof vi.fn>;
  unmount(): void;
  /** The document's own tree, behind the shadow boundary. */
  root(): ShadowRoot;
}

type ReadBytes = (path: string) => Promise<FileBytes>;

function draw(data: Uint8Array<ArrayBuffer>, readBytes: ReadBytes = vi.fn<ReadBytes>()): Drawn {
  const onError = vi.fn();
  const props: ViewerProps = {
    path: 'docs/letter.docx',
    file: { kind: 'bytes', data, contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    readBytes,
    onError,
    fallback: <p>fallback</p>,
  };
  const { unmount } = render(<DocxViewer {...props} />);
  const root = (): ShadowRoot => {
    const host = document.querySelector<HTMLElement>('.preview-foreign');
    if (!host?.shadowRoot) throw new Error('no document drawn');
    return host.shadowRoot;
  };
  return { onError, unmount, root };
}

/** Waits for the document's text to be drawn, and returns its tree. */
async function drawn(view: Drawn, text: string): Promise<ShadowRoot> {
  await waitFor(() => expect(view.root().textContent).toContain(text));
  return view.root();
}

const bytes = (data: Uint8Array<ArrayBuffer>): FileBytes => ({ kind: 'bytes', data, contentType: 'application/octet-stream', size: data.length });

describe('the Word viewer', () => {
  it('draws headings as headings, inside a shadow root the app\'s styles do not reach', async () => {
    const view = draw(docx({ body: paragraph('Quarterly report', 'Heading1') + paragraph('Findings', 'Heading2') + paragraph('All good.') }));
    const root = await drawn(view, 'All good.');
    const h1 = [...root.querySelectorAll('p')].find((p) => p.textContent === 'Quarterly report');
    expect(h1?.className).toMatch(/heading1/i);
    expect([...root.querySelectorAll('p')].find((p) => p.textContent === 'Findings')?.className).toMatch(/heading2/i);
    // The document is one labelled, focusable region, so it scrolls from the keyboard.
    expect(screen.getByRole('document', { name: 'letter.docx' })).toHaveAttribute('tabindex', '0');
    expect(view.onError).not.toHaveBeenCalled();
  });

  it('draws a table as a table, a row per row', async () => {
    const view = draw(docx({ body: table([['Kind', 'Count'], ['Tasks', '3']]) }));
    const root = await drawn(view, 'Tasks');
    const rows = [...root.querySelectorAll('table tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent));
    expect(rows).toEqual([['Kind', 'Count'], ['Tasks', '3']]);
  });

  it('draws an embedded image from the page\'s memory, and lets it go when the tab closes', async () => {
    const view = draw(docx({
      body: paragraph('Bands') + image('rIdImage'),
      relationships: [{ id: 'rIdImage', type: 'image', target: 'media/bands.png' }],
      media: [['bands.png', PNG]],
    }));
    await waitFor(() => expect(view.root().querySelector('img')?.getAttribute('src')).toBe('blob:app://renderer/1'));
    expect(revoked).not.toHaveBeenCalled();
    view.unmount();
    expect(revoked).toHaveBeenCalledWith('blob:app://renderer/1');
  });

  it('shows text that looks like HTML as text, and runs none of it', async () => {
    const injected = '<script>window.pwned = 1</script><img src="x" onerror="window.pwned = 2"><iframe src="https://example.com"></iframe>';
    const view = draw(docx({ body: paragraph(injected) }));
    const root = await drawn(view, '<script>');
    expect(root.textContent).toContain(injected);
    expect(root.querySelector('script, img, iframe')).toBeNull();
    expect((window as { pwned?: unknown }).pwned).toBeUndefined();
  });

  it('opens a web link through main, and leaves any other link inert', async () => {
    const view = draw(docx({
      body: link('rIdWeb', 'Ordewell') + link('rIdScript', 'Run me') + link('rIdFile', 'Passwords'),
      relationships: [
        { id: 'rIdWeb', type: 'hyperlink', target: 'https://ordewell.dev/docs', external: true },
        { id: 'rIdScript', type: 'hyperlink', target: 'javascript:window.pwned=1', external: true },
        { id: 'rIdFile', type: 'hyperlink', target: 'file:///etc/passwd', external: true },
      ],
    }));
    const root = await drawn(view, 'Passwords');
    const anchor = (text: string): HTMLAnchorElement => [...root.querySelectorAll('a')].find((a) => a.textContent === text) as HTMLAnchorElement;

    expect(anchor('Ordewell').getAttribute('href')).toBe('https://ordewell.dev/docs');
    expect(fireEvent.click(anchor('Ordewell'))).toBe(false);
    expect(openExternal).toHaveBeenCalledWith('https://ordewell.dev/docs');

    for (const text of ['Run me', 'Passwords']) {
      expect(anchor(text).hasAttribute('href')).toBe(false);
      fireEvent.click(anchor(text));
    }
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect((window as { pwned?: unknown }).pwned).toBeUndefined();
  });

  it('says why a web link did not open, in main\'s words', async () => {
    openExternal.mockResolvedValueOnce({ ok: false, message: 'Only https pages open from here.' });
    const view = draw(docx({
      body: link('rIdWeb', 'Plain web'),
      relationships: [{ id: 'rIdWeb', type: 'hyperlink', target: 'http://example.com', external: true }],
    }));
    const root = await drawn(view, 'Plain web');
    fireEvent.click([...root.querySelectorAll('a')].find((a) => a.textContent === 'Plain web') as HTMLAnchorElement);
    expect(openExternal).toHaveBeenCalledWith('http://example.com/');
    expect(await screen.findByRole('alert')).toHaveTextContent('Only https pages open from here.');
  });

  it('shows a corrupt file as the error state, without drawing anything', async () => {
    const view = draw(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5]));
    await waitFor(() => expect(view.onError).toHaveBeenCalledWith('This file is not a Word document the preview can read.'));
    expect(view.root().childNodes).toHaveLength(0);
  });

  it('shows a zip that holds no document as the error state', async () => {
    const view = draw(zip([['notes.txt', 'hello']]));
    await waitFor(() => expect(view.onError).toHaveBeenCalledWith('This file is not a Word document the preview can read.'));
  });

  it('says an empty file is empty', async () => {
    const view = draw(new Uint8Array(0));
    expect(await screen.findByText('This document is empty')).toBeInTheDocument();
    expect(view.onError).not.toHaveBeenCalled();
  });

  it('falls back to the document\'s text when it cannot be laid out', async () => {
    vi.mocked(docxPreview.renderDocument).mockRejectedValueOnce(new Error('unsupported construct'));
    const view = draw(docx({ body: paragraph('Intro', 'Heading1') + table([['Kind', 'Count'], ['Tasks', '3']]) + paragraph('The end.') }));
    expect(await screen.findByText('Part of this document could not be laid out, so it is shown as plain text.')).toBeInTheDocument();
    expect(view.root().querySelector('.docx-plain')?.textContent).toBe('Intro\nKind\tCount\t\nTasks\t3\t\nThe end.');
    expect(view.onError).not.toHaveBeenCalled();
  });

  it('draws the file again when the window regains focus and it changed, and only then', async () => {
    const second = docx({ body: paragraph('Second draft') });
    const readBytes = vi.fn<ReadBytes>()
      .mockResolvedValueOnce(bytes(docx({ body: paragraph('First draft') })))
      .mockResolvedValueOnce(bytes(second));
    const view = draw(docx({ body: paragraph('First draft') }), readBytes);
    await drawn(view, 'First draft');

    await act(async () => { window.dispatchEvent(new Event('focus')); });
    // Asked with the hash of what is drawn (live.ts).
    expect(readBytes).toHaveBeenCalledWith('docs/letter.docx', expect.stringMatching(/^[0-9a-f]{64}$/));
    expect(view.root().textContent).toContain('First draft');
    expect(vi.mocked(docxPreview.renderDocument)).toHaveBeenCalledTimes(1);

    act(() => { window.dispatchEvent(new Event('focus')); });
    await drawn(view, 'Second draft');
    expect(view.root().textContent).not.toContain('First draft');
  });
});
