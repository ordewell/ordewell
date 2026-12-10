import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { bytesOf, mediaTab, textOf } from './mediaHarness';

/**
 * The image viewer (viewers/image.tsx), driven through the file tab as a user
 * opens a file: the bytes come from the daemon's base64 read, the image from a
 * blob: URL, and the controls from its own bar.
 */

vi.mock('../../../../monaco', async () => (await import('../../../../test/monacoMock')).fakeMonacoModule());

// 89 50 4e 47 ("\x89PNG"): "iVBORw==" in base64, worked by hand.
const PNG = { kind: 'bytes', base64: 'iVBORw==', contentType: 'image/png', size: 4 };
// The daemon calls an SVG text; this one would set window.svgRan from its script or its onload, were either run.
const SVG_TEXT = '<svg xmlns="http://www.w3.org/2000/svg" onload="window.svgRan=1"><script>window.svgRan=1</script></svg>';
const SVG = { kind: 'bytes', base64: btoa(SVG_TEXT), contentType: 'text/plain', size: SVG_TEXT.length };

const { blobs, revoked, workspace, mount, open, close } = mediaTab();

// jsdom 25 has no PointerEvent, and fireEvent would drop a drag's coordinates without one: a MouseEvent with an id is what the viewer reads.
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
  }
}
window.PointerEvent ??= TestPointerEvent as unknown as typeof PointerEvent;
const viewer = (): HTMLElement => document.querySelector<HTMLElement>('[data-preview-kind="image"]') as HTMLElement;

/** jsdom decodes nothing: give the image the size a browser would read from it, and say it loaded. */
function decode(img: HTMLImageElement, width: number, height: number): void {
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: width });
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: height });
  fireEvent.load(img);
}

describe('the image viewer', () => {
  it('draws the file\'s bytes from a blob: URL and names its size and pixels in its bar', async () => {
    workspace(() => PNG);
    await mount();
    open('img/logo.png');
    const img = await screen.findByRole('img', { name: 'logo.png' });
    const src = img.getAttribute('src') ?? '';
    expect(src).toMatch(/^blob:/);
    const blob = blobs.get(src) as Blob;
    expect(blob.type).toBe('image/png');
    expect(await bytesOf(blob)).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(img).toHaveClass('preview-foreign');

    decode(img as HTMLImageElement, 640, 480);
    const bar = within(viewer()).getByRole('toolbar', { name: 'Image' });
    expect(bar).toHaveTextContent('640 × 480');
    expect(bar).toHaveTextContent('4 B');
  });

  it('draws an SVG only through <img>, as image/svg+xml, so its scripts never run', async () => {
    workspace(() => SVG);
    await mount();
    open('art/evil.svg');
    const img = await screen.findByRole('img', { name: 'evil.svg' });
    decode(img as HTMLImageElement, 100, 50);
    const blob = blobs.get(img.getAttribute('src') ?? '') as Blob;
    // The daemon calls an SVG text; the type comes from the extension, the bytes as they are.
    expect(blob.type).toBe('image/svg+xml');
    expect(await textOf(blob)).toBe(SVG_TEXT);
    // Nothing of the file is markup in the page: no element of it, no handler, no script.
    expect(document.querySelector('svg script, script')).toBeNull();
    expect(document.querySelector('[onload]')).toBeNull();
    expect(document.body.innerHTML).not.toContain('svgRan');
    expect((window as unknown as { svgRan?: number }).svgRan).toBeUndefined();
  });

  it('opens fitted, and zooms from its bar and from +, - and 0 while it has focus', async () => {
    workspace(() => PNG);
    await mount();
    open('img/logo.png');
    const img = await screen.findByRole('img', { name: 'logo.png' }) as HTMLImageElement;
    const bar = within(viewer()).getByRole('toolbar', { name: 'Image' });
    const button = (name: string): HTMLElement => within(bar).getByRole('button', { name });
    // Nothing to zoom until the image has a size.
    expect(button('Zoom in (+)')).toBeDisabled();
    decode(img, 200, 100);

    const zoom = within(bar).getByRole('status', { name: 'Zoom' });
    expect(zoom).toHaveTextContent('Fit');
    expect(button('Fit')).toHaveAttribute('aria-pressed', 'true');
    expect(img.style.width).toBe('');

    // jsdom lays nothing out, so the fitted image counts as drawn at 100%: the next step up is 150%.
    fireEvent.click(button('Zoom in (+)'));
    expect(zoom).toHaveTextContent('150%');
    expect(img.style.width).toBe('300px');
    expect(img.style.height).toBe('150px');
    expect(button('Fit')).toHaveAttribute('aria-pressed', 'false');

    const stage = within(viewer()).getByRole('group', { name: 'logo.png, image' });
    fireEvent.keyDown(stage, { key: '+' });
    expect(zoom).toHaveTextContent('200%');
    fireEvent.keyDown(stage, { key: '-' });
    fireEvent.keyDown(stage, { key: '-' });
    expect(zoom).toHaveTextContent('100%');
    expect(button('100%')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(button('Zoom out (-)'));
    expect(zoom).toHaveTextContent('75%');
    expect(img.style.width).toBe('150px');
    fireEvent.keyDown(stage, { key: '0' });
    expect(zoom).toHaveTextContent('Fit');
    expect(img.style.width).toBe('');
    fireEvent.click(button('100%'));
    expect(img.style.width).toBe('200px');

    // A chord with a modifier is the app's, not the image's.
    fireEvent.keyDown(stage, { key: '+', ctrlKey: true });
    expect(zoom).toHaveTextContent('100%');
  });

  it('stops zooming at its last step each way', async () => {
    workspace(() => PNG);
    await mount();
    open('img/logo.png');
    const img = await screen.findByRole('img', { name: 'logo.png' }) as HTMLImageElement;
    decode(img, 10, 10);
    const stage = within(viewer()).getByRole('group', { name: 'logo.png, image' });
    for (let i = 0; i < 20; i++) fireEvent.keyDown(stage, { key: '+' });
    expect(within(viewer()).getByRole('status', { name: 'Zoom' })).toHaveTextContent('1600%');
    expect(within(viewer()).getByRole('button', { name: 'Zoom in (+)' })).toBeDisabled();
    for (let i = 0; i < 20; i++) fireEvent.keyDown(stage, { key: '-' });
    expect(within(viewer()).getByRole('status', { name: 'Zoom' })).toHaveTextContent('5%');
    expect(within(viewer()).getByRole('button', { name: 'Zoom out (-)' })).toBeDisabled();
  });

  it('shows an image that does not decode as the error state, with Open in editor', async () => {
    const harness = workspace(() => PNG);
    await mount();
    open('img/logo.png');
    fireEvent.error(await screen.findByRole('img', { name: 'logo.png' }));
    expect(await screen.findByText('The preview could not be shown')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('This image could not be decoded.');
    fireEvent.click(within(document.querySelector<HTMLElement>('.fv-state') as HTMLElement).getByRole('button', { name: 'Open in editor' }));
    expect(harness.shell.openInEditor).toHaveBeenCalledWith({ repo: '.', path: 'img/logo.png' });
  });

  it('says an empty file is empty, and makes no URL for it', async () => {
    workspace(() => ({ kind: 'bytes', base64: '', contentType: 'image/png', size: 0 }));
    await mount();
    open('img/blank.png');
    expect(await screen.findByText('This file is empty')).toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('shows the too-large state over the image cap, under the daemon\'s', async () => {
    workspace(() => ({ kind: 'too-large', size: 30 * 1024 * 1024, limit: 50 * 1024 * 1024 }));
    await mount();
    open('img/huge.png');
    expect(await screen.findByText('This file is 30.0 MB, over the 20.0 MB the preview opens.')).toBeInTheDocument();
  });

  it('revokes its URL when the tab closes', async () => {
    workspace(() => PNG);
    await mount();
    open('img/logo.png');
    const src = (await screen.findByRole('img', { name: 'logo.png' })).getAttribute('src') ?? '';
    expect(revoked).toEqual([]);
    close('img/logo.png');
    await waitFor(() => expect(revoked).toEqual([src]));
  });

  it('draws the file again when it changed on disk while the window was away', async () => {
    let answer: unknown = PNG;
    const harness = workspace(() => answer);
    await mount();
    open('img/logo.png');
    const first = (await screen.findByRole('img', { name: 'logo.png' })).getAttribute('src') ?? '';

    // Unchanged: read again, and the same URL kept.
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(harness.callsTo('files.content')).toHaveLength(2));
    expect(screen.getByRole('img', { name: 'logo.png' })).toHaveAttribute('src', first);

    // "GIF8": "R0lGOA==" in base64.
    answer = { kind: 'bytes', base64: 'R0lGOA==', contentType: 'image/png', size: 4 };
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.getByRole('img', { name: 'logo.png' }).getAttribute('src')).not.toBe(first));
    const now = screen.getByRole('img', { name: 'logo.png' }).getAttribute('src') ?? '';
    expect(await bytesOf(blobs.get(now) as Blob)).toEqual([0x47, 0x49, 0x46, 0x38]);
    expect(revoked).toContain(first);
  });

  it('asks the daemon by the hash it shows on focus, and is sent no bytes while the file is unchanged', async () => {
    let hash = 'h1';
    const harness = workspace(({ params }) => (params.unlessHash === hash ? { kind: 'unchanged', hash, size: 4 } : { ...PNG, hash }));
    await mount();
    open('img/logo.png');
    const first = (await screen.findByRole('img', { name: 'logo.png' })).getAttribute('src') ?? '';
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(harness.callsTo('files.content')).toHaveLength(2));
    expect(harness.callsTo('files.content')[1]?.params).toMatchObject({ encoding: 'base64', unlessHash: 'h1' });
    expect(screen.getByRole('img', { name: 'logo.png' })).toHaveAttribute('src', first);

    hash = 'h2';
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.getByRole('img', { name: 'logo.png' }).getAttribute('src')).not.toBe(first));
    // The next focus asks against the file now drawn.
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(harness.callsTo('files.content')).toHaveLength(4));
    expect(harness.callsTo('files.content')[3]?.params).toMatchObject({ unlessHash: 'h2' });
  });

  it('pans by dragging once zoomed past the view, and not while it fits', async () => {
    workspace(() => PNG);
    await mount();
    open('img/logo.png');
    decode(await screen.findByRole('img', { name: 'logo.png' }) as HTMLImageElement, 400, 300);
    const stage = within(viewer()).getByRole('group', { name: 'logo.png, image' });
    // jsdom lays nothing out: a 200 by 100 view onto an image drawn larger.
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 200 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 100 });
    Object.defineProperty(stage, 'scrollWidth', { configurable: true, value: 800 });
    Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: 600 });
    fireEvent.keyDown(stage, { key: '+' });
    stage.scrollLeft = 300;
    stage.scrollTop = 200;

    fireEvent.pointerDown(stage, { button: 0, pointerId: 1, clientX: 100, clientY: 50 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 60, clientY: 80 });
    expect([stage.scrollLeft, stage.scrollTop]).toEqual([340, 170]);
    fireEvent.pointerUp(stage, { pointerId: 1 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 0, clientY: 0 });
    expect([stage.scrollLeft, stage.scrollTop]).toEqual([340, 170]);

    // Fitted, all of it is in view: a drag is nothing to the image.
    Object.defineProperty(stage, 'scrollWidth', { configurable: true, value: 200 });
    Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: 100 });
    fireEvent.keyDown(stage, { key: '0' });
    stage.scrollLeft = 0;
    fireEvent.pointerDown(stage, { button: 0, pointerId: 2, clientX: 100, clientY: 50 });
    fireEvent.pointerMove(stage, { pointerId: 2, clientX: 0, clientY: 0 });
    expect(stage.scrollLeft).toBe(0);
  });
});
