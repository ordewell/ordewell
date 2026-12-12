import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { bytesOf, mediaTab } from './mediaHarness';

/**
 * The video viewer (viewers/video.tsx), driven through the file tab: a
 * <video> with the browser's own controls, from a blob: URL of the bytes.
 */

vi.mock('../../../../monaco', async () => (await import('../../../../test/monacoMock')).fakeMonacoModule());

// 00 00 00 18 66 74 79 70 (an MP4's first box, "....ftyp"): "AAAAGGZ0eXA=" in base64, worked by hand.
const MP4 = { kind: 'bytes', base64: 'AAAAGGZ0eXA=', contentType: 'video/mp4', size: 8 };

const { blobs, revoked, workspace, mount, open, close } = mediaTab();
const viewer = (): HTMLElement => document.querySelector<HTMLElement>('[data-preview-kind="video"]') as HTMLElement;
const video = async (): Promise<HTMLVideoElement> => {
  await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
  return document.querySelector('video') as HTMLVideoElement;
};

/** jsdom plays nothing: give the video what a browser reads from its header, and say so. */
function metadata(el: HTMLVideoElement, duration: number, width: number, height: number): void {
  Object.defineProperty(el, 'duration', { configurable: true, value: duration });
  Object.defineProperty(el, 'videoWidth', { configurable: true, value: width });
  Object.defineProperty(el, 'videoHeight', { configurable: true, value: height });
  fireEvent.loadedMetadata(el);
}

describe('the video viewer', () => {
  it('draws the bytes in a <video> with controls, never autoplaying, and names its length, pixels and size', async () => {
    workspace(() => MP4);
    await mount();
    open('media/clip.mp4');
    const el = await video();
    expect(el.getAttribute('src')).toMatch(/^blob:/);
    expect(el.controls).toBe(true);
    expect(el.autoplay).toBe(false);
    expect(el.hasAttribute('autoplay')).toBe(false);
    expect(el).toHaveAttribute('aria-label', 'clip.mp4');
    expect(el).toHaveClass('preview-foreign');
    const blob = blobs.get(el.getAttribute('src') ?? '') as Blob;
    expect(blob.type).toBe('video/mp4');
    expect(await bytesOf(blob)).toEqual([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);

    const bar = within(viewer()).getByRole('toolbar', { name: 'Video' });
    expect(bar).toHaveTextContent('8 B');
    metadata(el, 65.4, 1920, 1080);
    expect(bar).toHaveTextContent('1:05');
    expect(bar).toHaveTextContent('1920 × 1080 px');
  });

  it('writes an hour-long video\'s length with its hours, and leaves out a length the file does not give', async () => {
    workspace(() => MP4);
    await mount();
    open('media/long.webm');
    const el = await video();
    const bar = within(viewer()).getByRole('toolbar', { name: 'Video' });
    metadata(el, 3725, 640, 360);
    expect(bar).toHaveTextContent('1:02:05');
    // A recording's webm often has no duration in its header until it is played through.
    metadata(el, Number.POSITIVE_INFINITY, 640, 360);
    expect(bar).not.toHaveTextContent('1:02:05');
    expect(bar).toHaveTextContent('640 × 360 px');
  });

  it('plays a QuickTime file as MP4, the container Chromium reads for both', async () => {
    workspace(() => ({ ...MP4, contentType: 'video/quicktime' }));
    await mount();
    open('media/screen.mov');
    const el = await video();
    expect((blobs.get(el.getAttribute('src') ?? '') as Blob).type).toBe('video/mp4');
  });

  it('shows a video Chromium cannot decode as the error state, with Open in editor', async () => {
    const harness = workspace(() => ({ ...MP4, contentType: 'video/quicktime' }));
    await mount();
    open('media/prores.mov');
    fireEvent.error(await video());
    expect(await screen.findByText('The preview could not be shown')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('This video cannot be played here.');
    fireEvent.click(within(document.querySelector<HTMLElement>('.fv-state') as HTMLElement).getByRole('button', { name: 'Open in editor' }));
    expect(harness.shell.openInEditor).toHaveBeenCalledWith({ repo: '.', path: 'media/prores.mov' });
  });

  it('says an empty file is empty', async () => {
    workspace(() => ({ kind: 'bytes', base64: '', contentType: 'video/mp4', size: 0 }));
    await mount();
    open('media/none.mp4');
    expect(await screen.findByText('This file is empty')).toBeInTheDocument();
    expect(document.querySelector('video')).toBeNull();
  });

  it('revokes its URL when the tab closes', async () => {
    workspace(() => MP4);
    await mount();
    open('media/clip.mp4');
    const src = (await video()).getAttribute('src') ?? '';
    expect(revoked).toEqual([]);
    close('media/clip.mp4');
    await waitFor(() => expect(revoked).toEqual([src]));
  });
});
