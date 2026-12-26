import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SentFilesContext, type SentFiles, type SmallPicture } from '../../sentFiles';
import PendingMessages from '../PendingMessages';
import SentWith from '../SentWith';

const SHOT = { name: 'shot.png', kind: 'image' as const, sha256: 'a'.repeat(64) };
const SPEC = { name: 'spec.pdf', kind: 'pdf' as const, sha256: 'b'.repeat(64) };
/** Two pixels, red and blue, as the phone's app hands them over. */
const PIXELS: SmallPicture = { pixels: btoa(String.fromCharCode(255, 0, 0, 255, 0, 0, 255, 255)), width: 2, height: 1 };

const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });

describe('the files a message was sent with, where they can be opened', () => {
  let put: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    put = vi.fn();
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ putImageData: put, drawImage: put } as unknown as never);
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const drawn = async (files: Partial<SentFiles>, attachments: React.ComponentProps<typeof SentWith>['attachments'] = [SHOT, SPEC]) => {
    const sent = { look: vi.fn(async () => PIXELS as SmallPicture | undefined), open: vi.fn(), ...files };
    render(<SentFilesContext.Provider value={sent}><SentWith attachments={attachments} /></SentFilesContext.Provider>);
    await settle();
    return sent;
  };

  it('shows a picture small and a PDF by its name, and opens either at a tap', async () => {
    const sent = await drawn({});

    expect(sent.look.mock.calls).toEqual([[SHOT.sha256]]);
    const picture = screen.getByRole('button', { name: 'Open shot.png' });
    expect(picture.querySelector('canvas')).toMatchObject({ width: 2, height: 1 });
    expect([...(put.mock.calls[0][0] as ImageData).data]).toEqual([255, 0, 0, 255, 0, 0, 255, 255]);
    expect(picture.textContent).toBe('');
    const pdf = screen.getByRole('button', { name: 'Open spec.pdf' });
    expect(pdf.textContent).toBe('spec.pdf');
    fireEvent.click(picture);
    fireEvent.click(pdf);
    expect(sent.open.mock.calls).toEqual([[SHOT], [SPEC]]);
  });

  it('draws no image element and names no address: the phone may load none', async () => {
    await drawn({});
    expect(document.querySelectorAll('img, [src], [srcset], [style*="url"]')).toHaveLength(0);
  });

  it('shows the name of a picture with no small version, which still opens', async () => {
    const sent = await drawn({ look: vi.fn(async () => undefined) });
    const picture = screen.getByRole('button', { name: 'Open shot.png' });
    expect(picture.textContent).toBe('shot.png');
    fireEvent.click(picture);
    expect(sent.open).toHaveBeenCalledWith(SHOT);
  });

  it.each([
    ['of a session saved before', { name: 'old.png', kind: 'image' as const }],
    ['whose hash is none', { ...SHOT, sha256: '../secret' }],
  ])('leaves a file %s a name, with nothing to tap', async (_, file) => {
    const sent = await drawn({}, [file]);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(file.name)).toBeTruthy();
    expect(sent.look).not.toHaveBeenCalled();
  });

  it('asks for a picture only as it comes near the screen', async () => {
    let seen: (entries: { isIntersecting: boolean }[]) => void = () => undefined;
    vi.stubGlobal('IntersectionObserver', class { constructor(tell: typeof seen) { seen = tell; } observe() {} disconnect() {} });
    const sent = await drawn({});
    expect(sent.look).not.toHaveBeenCalled();
    act(() => seen([{ isIntersecting: false }]));
    expect(sent.look).not.toHaveBeenCalled();
    act(() => seen([{ isIntersecting: true }]));
    await settle();
    expect(sent.look).toHaveBeenCalledOnce();
  });

  it('opens a file of a message still queued, by its name alone', () => {
    const sent = { look: vi.fn(async () => PIXELS), open: vi.fn() };
    render(<SentFilesContext.Provider value={sent}><PendingMessages title="Queued" messages={[{ key: '1', text: 'and this', state: 'queued', attachments: [SHOT] }]} /></SentFilesContext.Provider>);
    fireEvent.click(screen.getByRole('button', { name: 'Open shot.png' }));
    expect(sent.open).toHaveBeenCalledWith(SHOT);
    expect(sent.look).not.toHaveBeenCalled();
  });
});
