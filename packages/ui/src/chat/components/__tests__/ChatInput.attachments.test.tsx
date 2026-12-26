import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { Attachment } from '@ordewell/core';
import ChatInput, { MAY_NOT_BE_READABLE } from '../ChatInput';
import { SentFilesContext } from '../../sentFiles';

/*
 * Files pasted or dropped on the composer: attached as the file itself (an
 * image or a PDF), never its path, held to the caps the daemon holds them to,
 * and shown as a chip each until sent.
 */

// 3x2.png, as core's attachment fixtures hold it.
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNwaDgAQQxwFgBXFAkBu3uNvAAAAABJRU5ErkJggg==';
// 2001x1.png and 3x2-lossy.webp, likewise.
const PNG_2001x1 = 'iVBORw0KGgoAAAANSUhEUgAAB9EAAAABCAIAAADmXckUAAAAIklEQVR42u3CQREAAAgDIKMtmtGMZoh94Zjsqaqqqqqq/QeEg7om3fhJewAAAABJRU5ErkJggg==';
const WEBP_3x2 = 'UklGRjgAAABXRUJQVlA4ICwAAADQAQCdASoDAAIAAUAmJaACdLoB+AADsAD+4uC/8zRMcx+1f/5SrwWNzfAAAA==';
const PDF_TEXT = '%PDF-1.3\n%%EOF\n';

const png = (name = 'shot.png') => new File([Uint8Array.from(atob(PNG_BASE64), (c) => c.charCodeAt(0))], name, { type: 'image/png' });
const pdf = (name = 'spec.pdf') => new File([PDF_TEXT], name, { type: 'application/pdf' });
/** A file the session keeps already, as a rewind or a prompt taken back gives it back. */
const kept = (name: string): Attachment => name.endsWith('.pdf')
  ? { id: `att-${name}`, sha256: 'b'.repeat(64), name, mime: 'application/pdf', bytes: 15, kind: 'pdf' }
  : { id: `att-${name}`, sha256: 'a'.repeat(64), name, mime: 'image/png', bytes: 69, width: 3, height: 2, kind: 'image' };

function renderInput(props: Partial<React.ComponentProps<typeof ChatInput>> = {}) {
  const onSend = vi.fn();
  render(<ChatInput onSend={onSend} disabled={false} {...props} />);
  return { onSend, textarea: screen.getByRole('textbox') as HTMLTextAreaElement };
}

/** A paste whose clipboard holds `files`, and the path text a file manager puts beside them. */
function paste(target: HTMLElement, files: File[]) {
  return fireEvent.paste(target, {
    clipboardData: { files, types: ['Files', 'text/plain'], getData: () => files.map((f) => `/Users/someone/${f.name}`).join('\n') },
  });
}

/** The chip of the file named `name`, once it is read and can be sent. */
async function readyChip(name: string): Promise<HTMLElement> {
  const chip = (await screen.findByText(name)).closest('li')!;
  await waitFor(() => expect(chip.getAttribute('aria-busy')).toBe('false'));
  return chip;
}

describe('ChatInput attachments', () => {
  it('attaches an image pasted from the clipboard as the file itself, never its path, and sends it', async () => {
    const { onSend, textarea } = renderInput();

    expect(paste(textarea, [png()])).toBe(false);

    await readyChip('shot.png');
    expect(textarea.value).toBe('');
    fireEvent.change(textarea, { target: { value: 'this breaks' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('this breaks', [{ name: 'shot.png', mime: 'image/png', data: PNG_BASE64 }]);
    expect(screen.queryByText('shot.png')).toBeNull();
  });

  it('opens a file before it is sent, where the host has a preview', async () => {
    const files = { look: vi.fn(), open: vi.fn() };
    render(<SentFilesContext.Provider value={files}><ChatInput onSend={vi.fn()} disabled={false} /></SentFilesContext.Provider>);
    paste(screen.getByRole('textbox'), [png()]);
    await readyChip('shot.png');
    fireEvent.click(screen.getByRole('button', { name: 'Open shot.png' }));
    expect(files.open).toHaveBeenCalledWith({ name: 'shot.png', mime: 'image/png', data: PNG_BASE64 });
  });

  it('attaches a PDF dropped on the composer as it is, and sends it with no words', async () => {
    const { onSend, textarea } = renderInput();
    const dataTransfer = { files: [pdf()], types: ['Files'], dropEffect: 'none' };

    expect(fireEvent.dragOver(textarea, { dataTransfer })).toBe(false);
    expect(fireEvent.drop(textarea, { dataTransfer })).toBe(false);

    await readyChip('spec.pdf');
    fireEvent.click(screen.getByTitle('Send (Enter)'));
    expect(onSend).toHaveBeenCalledWith('', [{ name: 'spec.pdf', mime: 'application/pdf', data: btoa(PDF_TEXT) }]);
  });

  it('takes ten files a message, and says which of the rest were left out', async () => {
    const { onSend, textarea } = renderInput();

    paste(textarea, Array.from({ length: 8 }, (_, i) => png(`shot-${i + 1}.png`)));
    paste(textarea, [png('shot-9.png'), pdf('spec-10.pdf'), png('shot-11.png'), png('shot-12.png')]);

    expect(screen.getByRole('status').textContent).toBe('A message takes at most 10 files: shot-11.png, shot-12.png not attached.');
    await readyChip('spec-10.pdf');
    await readyChip('shot-9.png');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][1].map((f: { name: string }) => f.name)).toEqual([
      'shot-1.png', 'shot-2.png', 'shot-3.png', 'shot-4.png', 'shot-5.png', 'shot-6.png', 'shot-7.png', 'shot-8.png', 'shot-9.png', 'spec-10.pdf',
    ]);
  });

  it('refuses a file over 20 MB as picked, and one that is no image or PDF, attaching neither', async () => {
    const { textarea } = renderInput();
    const huge = new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'huge.pdf', { type: 'application/pdf' });

    paste(textarea, [huge, new File(['hi'], 'notes.txt', { type: 'text/plain' })]);

    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('huge.pdf is over 20 MB. notes.txt is not a PNG, JPEG or WebP image or a PDF.'));
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull();
  });

  it('removes a file by its chip, which makes room for another', async () => {
    const { onSend, textarea } = renderInput();
    paste(textarea, [png('a.png'), png('b.png')]);
    await readyChip('a.png');

    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }));

    expect(screen.queryByText('a.png')).toBeNull();
    await readyChip('b.png');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ name: 'b.png' })]);
  });

  it('waits for a file still being read before it sends', async () => {
    const { onSend, textarea } = renderInput();
    fireEvent.change(textarea, { target: { value: 'look' } });
    paste(textarea, [png()]);

    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).not.toHaveBeenCalled();
    await readyChip('shot.png');
  });

  it('says what is attached may not be readable, unless the model is known to read images', async () => {
    const { textarea } = renderInput();
    paste(textarea, [png()]);
    expect(await screen.findByText(MAY_NOT_BE_READABLE)).toBeTruthy();
  });

  it('says nothing of readability for a model known to read images', async () => {
    const { textarea } = renderInput({ readsImages: true });
    paste(textarea, [png()]);
    await readyChip('shot.png');
    expect(screen.queryByText(MAY_NOT_BE_READABLE)).toBeNull();
  });

  it('shrinks an image over 2000 px on its long side before it goes, keeping its type', async () => {
    const resizeImage = vi.fn(async () => png());
    const { onSend, textarea } = renderInput({ resizeImage });
    paste(textarea, [new File([Uint8Array.from(atob(PNG_2001x1), (c) => c.charCodeAt(0))], 'wide.png', { type: 'image/png' })]);

    await readyChip('wide.png');
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(resizeImage).toHaveBeenCalledWith(expect.any(File), 2000, 'image/png', 0.92);
    expect(onSend).toHaveBeenCalledWith('', [{ name: 'wide.png', mime: 'image/png', data: PNG_BASE64 }]);
  });

  it('draws an image too heavy in its own type again as WebP, named for it', async () => {
    const heavy = new File([Uint8Array.from(atob(PNG_BASE64), (c) => c.charCodeAt(0)), new Uint8Array(5 * 1024 * 1024)], 'photo.png', { type: 'image/png' });
    const webp = new File([Uint8Array.from(atob(WEBP_3x2), (c) => c.charCodeAt(0))], 'x.webp', { type: 'image/webp' });
    const resizeImage = vi.fn(async (_image: Blob, _side: number, mime: string) => (mime === 'image/webp' ? webp : heavy));
    const { onSend, textarea } = renderInput({ resizeImage });
    paste(textarea, [heavy]);

    await readyChip('photo.png');
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(resizeImage.mock.calls.map(([, side, mime]) => [side, mime])).toEqual([[2000, 'image/png'], [2000, 'image/webp']]);
    expect(onSend).toHaveBeenCalledWith('', [{ name: 'photo.webp', mime: 'image/webp', data: WEBP_3x2 }]);
  });

  it('counts a file removed while it is being read once, so its failed read after opens no room for an eleventh', async () => {
    let fail: (err: unknown) => void = () => {};
    const resizeImage = vi.fn(() => new Promise<Blob>((_, reject) => { fail = reject; }));
    const { onSend, textarea } = renderInput({ resizeImage });
    paste(textarea, [new File([Uint8Array.from(atob(PNG_2001x1), (c) => c.charCodeAt(0))], 'wide.png', { type: 'image/png' })]);
    await waitFor(() => expect(resizeImage).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'Remove wide.png' }));
    await act(async () => { fail(new Error('no canvas')); });
    paste(textarea, Array.from({ length: 11 }, (_, i) => png(`shot-${i + 1}.png`)));

    expect(screen.getByRole('status').textContent).toBe('A message takes at most 10 files: shot-11.png not attached.');
    await readyChip('shot-10.png');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][1]).toHaveLength(10);
  });

  it('keeps a file still being read on the composer when a send now takes the ones that are ready', async () => {
    let finish: (image: Blob) => void = () => {};
    const resizeImage = vi.fn(() => new Promise<Blob>((resolve) => { finish = resolve; }));
    const onSendNow = vi.fn();
    const { textarea } = renderInput({ resizeImage, onSendNow, isTurnRunning: true, heldCount: 1 });
    paste(textarea, [png('ready.png')]);
    await readyChip('ready.png');
    paste(textarea, [new File([Uint8Array.from(atob(PNG_2001x1), (c) => c.charCodeAt(0))], 'wide.png', { type: 'image/png' })]);
    await waitFor(() => expect(resizeImage).toHaveBeenCalled());

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true, metaKey: true });

    expect(onSendNow).toHaveBeenCalledWith('', [expect.objectContaining({ name: 'ready.png' })]);
    await act(async () => { finish(png('wide.png')); });
    await readyChip('wide.png');
    expect(screen.queryByText('ready.png')).toBeNull();
  });

  it('puts the files given back with the words on the composer, and sends them again as the session keeps them', async () => {
    const onSend = vi.fn();
    const { rerender } = render(<ChatInput onSend={onSend} disabled={false} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    paste(textarea, [png('new.png')]);
    await readyChip('new.png');

    rerender(<ChatInput onSend={onSend} disabled={false} unsent={{ text: 'look at this', seq: 1, attachments: [kept('shot.png'), kept('spec.pdf')] }} />);

    expect(textarea.value).toBe('look at this');
    await readyChip('shot.png');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('look at this', [
      { kept: kept('shot.png') }, { kept: kept('spec.pdf') }, { name: 'new.png', mime: 'image/png', data: PNG_BASE64 },
    ]);
  });

  it('keeps every file given back past the cap on a message, and sends none until enough are removed', async () => {
    const onSend = vi.fn();
    const { rerender } = render(<ChatInput onSend={onSend} disabled={false} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    const twelve = Array.from({ length: 12 }, (_, i) => kept(`shot-${i + 1}.png`));

    rerender(<ChatInput onSend={onSend} disabled={false} unsent={{ text: 'all of these', seq: 1, attachments: twelve }} />);

    expect(screen.getAllByRole('listitem')).toHaveLength(12);
    expect(screen.getByRole('status').textContent).toBe('A message takes at most 10 files: remove 2 to send.');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    paste(textarea, [png('one-more.png')]);
    expect(screen.queryByText('one-more.png')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Remove shot-1.png' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove shot-2.png' }));
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend.mock.calls[0][1]).toHaveLength(10);
  });

  it('leaves a drag of text to the field', () => {
    const { textarea } = renderInput();

    expect(fireEvent.dragOver(textarea, { dataTransfer: { files: [], types: ['text/plain'] } })).toBe(true);
    expect(fireEvent.drop(textarea, { dataTransfer: { files: [], types: ['text/plain'] } })).toBe(true);
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull();
  });
});
