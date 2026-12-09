/**
 * The PDF viewer in the real app (preview/viewers/pdf.tsx): the two-page
 * fixture read through the daemon, drawn by pdf.js and its worker under the
 * production policy. Both pages draw ink to their canvases, their text lies
 * over them to select, the zoom and page buttons and keys do what they say,
 * and nothing the policy refuses is asked for.
 */
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { appEnv, closeApp, freePort, launchApp, makeSandbox, openFolder, removeSandbox, startMock, untilListening, type Sandbox } from './fixtures';
import { addPreviewFixtures, openPreview, PREVIEW_FILES } from './preview';

let sandbox: Sandbox | undefined;
let mock: ChildProcess | undefined;
let app: ElectronApplication | undefined;
let daemonPort = 0;

test.beforeAll(async () => {
  sandbox = makeSandbox('ordewell-desktop-preview-pdf-');
  addPreviewFixtures(sandbox);
  const started = await startMock();
  mock = started.process;
  daemonPort = await freePort();
  app = await launchApp(sandbox, appEnv(sandbox, daemonPort, started.port));
});

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  for (const [i, page] of (app?.windows() ?? []).entries()) {
    await page.screenshot({ path: testInfo.outputPath(`window-${i}.png`) }).catch(() => undefined);
  }
});

test.afterAll(async () => {
  const closed = await closeApp(app).then(() => undefined, (error: unknown) => ({ error }));
  mock?.kill();
  if (daemonPort) await untilListening(daemonPort, false);
  if (closed) throw closed.error;
  if (sandbox) removeSandbox(sandbox);
});

/** How many of a page canvas's pixels are dark: ink drawn, rather than a blank page. */
function inked(page: Locator): Promise<number> {
  return page.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
    const context = canvas.getContext('2d');
    if (!context || canvas.width === 0) return 0;
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] < 128 && data[i + 3] > 0) dark += 1;
    return dark;
  });
}

const width = async (locator: Locator): Promise<number> => (await locator.boundingBox())?.width ?? 0;

test('a PDF opens on both its pages, zooms, and counts its pages', async () => {
  if (!app || !sandbox) throw new Error('the app did not launch');
  let win: Page = await app.firstWindow();
  win = await openFolder(app, win, sandbox.repo);
  const refused: string[] = [];
  win.on('console', (message) => { if (message.type() === 'error') refused.push(message.text()); });

  const viewer = await openPreview(win, PREVIEW_FILES.pdf);
  const count = viewer.getByRole('status', { name: /^Page \d of 2$/ });
  await expect(count).toHaveText('1 of 2');
  const first = viewer.getByRole('region', { name: 'Page 1 of 2' });
  const second = viewer.getByRole('region', { name: 'Page 2 of 2' });

  // Both pages are drawn: ink on each canvas, at the screen's pixel ratio, and each page's own text to select.
  await expect.poll(() => inked(first)).toBeGreaterThan(50);
  await expect(first.locator('.pv-pdf-text')).toContainText('Preview fixture, page 1');
  const ratio = await win.evaluate(() => window.devicePixelRatio);
  const canvas = first.locator('canvas');
  const backing = await canvas.evaluate((c: HTMLCanvasElement) => c.width);
  expect(backing).toBeGreaterThanOrEqual(Math.floor(await width(canvas) * ratio) - 1);

  await viewer.getByRole('button', { name: 'Next page' }).click();
  await expect(count).toHaveText('2 of 2');
  await expect(second).toBeInViewport();
  await expect.poll(() => inked(second)).toBeGreaterThan(50);
  await expect(second.locator('.pv-pdf-text')).toContainText('Preview fixture, page 2');

  // Fit width is where it opens; a step in makes the page wider, and fit width puts it back.
  const fit = viewer.getByRole('button', { name: 'Fit width' });
  await expect(fit).toHaveAttribute('aria-pressed', 'true');
  const fitted = await width(first);
  await viewer.getByRole('button', { name: 'Zoom out' }).click();
  await expect(fit).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => width(first)).toBeLessThan(fitted - 1);
  await viewer.getByRole('button', { name: 'Zoom in' }).click();
  await viewer.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(() => width(first)).toBeGreaterThan(fitted);
  await expect.poll(() => inked(first)).toBeGreaterThan(50);
  await fit.click();
  await expect.poll(() => width(first)).toBeCloseTo(fitted, 0);

  // The keys move by page from the page list.
  await viewer.locator('.pv-pdf-scroll').focus();
  await win.keyboard.press('Home');
  await expect(count).toHaveText('1 of 2');
  await win.keyboard.press('End');
  await expect(count).toHaveText('2 of 2');
  await win.keyboard.press('PageUp');
  await expect(count).toHaveText('1 of 2');

  // pdf.js asked for nothing the policy refuses: no fetch, no font file, no eval, no wasm.
  expect(refused.filter((text) => /Content Security Policy|Refused to/i.test(text))).toEqual([]);
});
