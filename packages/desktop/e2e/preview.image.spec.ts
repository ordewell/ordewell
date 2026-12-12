/**
 * The image viewer in the real app (preview/viewers/image.tsx): the PNG and
 * SVG fixtures decode from the daemon's bytes under the app's CSP, the bar
 * names their pixels and zooms them, and an SVG that carries a script is drawn
 * without running it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { appEnv, closeApp, freePort, git, launchApp, makeSandbox, openFolder, removeSandbox, startMock, untilListening, type Sandbox } from './fixtures';
import { addPreviewFixtures, openPreview, PREVIEW_DIR, PREVIEW_FILES } from './preview';

/** Would set a mark on the window from its script or its onload, if either ran in the page. */
const EVIL_SVG = 'evil.svg';
const EVIL = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10" onload="window.svgRan=1">'
  + '<script>window.svgRan=1;parent.svgRan=1</script><rect width="20" height="10" fill="#6366f1"/></svg>\n';

let sandbox: Sandbox | undefined;
let mock: ChildProcess | undefined;
let app: ElectronApplication | undefined;
let daemonPort = 0;

test.beforeAll(async () => {
  sandbox = makeSandbox('ordewell-desktop-preview-image-');
  addPreviewFixtures(sandbox);
  fs.writeFileSync(path.join(sandbox.repo, PREVIEW_DIR, EVIL_SVG), EVIL);
  git(sandbox, 'add', PREVIEW_DIR);
  git(sandbox, 'commit', '-qm', 'Add an SVG with a script');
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

/** The image's size as the browser decoded it: 0 × 0 for one that did not decode. */
const decoded = (img: Locator): Promise<[number, number]> =>
  img.evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight]);

test('the PNG and SVG fixtures decode, zoom from the bar and the keys, and an SVG\'s script never runs', async () => {
  if (!app || !sandbox) throw new Error('the app did not launch');
  let win: Page = await app.firstWindow();
  win = await openFolder(app, win, sandbox.repo);
  const refused: string[] = [];
  win.on('console', (message) => { if (/Refused to .*blob:/i.test(message.text())) refused.push(message.text()); });

  await test.step('the PNG decodes, fitted, its pixels and size in the bar', async () => {
    const viewer = await openPreview(win, PREVIEW_FILES.png);
    const img = viewer.getByRole('img', { name: PREVIEW_FILES.png });
    await expect(img).toBeVisible();
    await expect(img).toHaveAttribute('src', /^blob:/);
    await expect.poll(() => decoded(img)).toEqual([48, 32]);
    const bar = viewer.getByRole('toolbar', { name: 'Image' });
    await expect(bar).toContainText('48 × 32 px');
    await expect(bar).toContainText('123 B');
    await expect(bar.getByRole('status', { name: 'Zoom' })).toHaveText('Fit');

    // Every control is a 24px target at least (the tour's check d).
    for (const button of await bar.getByRole('button').all()) {
      const box = await button.boundingBox();
      expect(box?.width, await button.getAttribute('aria-label') ?? await button.innerText()).toBeGreaterThanOrEqual(24);
      expect(box?.height).toBeGreaterThanOrEqual(24);
    }

    await bar.getByRole('button', { name: '100%' }).click();
    await expect(img).toHaveCSS('width', '48px');
    const stage = viewer.getByRole('group', { name: `${PREVIEW_FILES.png}, image` });
    await stage.focus();
    await win.keyboard.press('+');
    await expect(bar.getByRole('status', { name: 'Zoom' })).toHaveText('150%');
    await expect(img).toHaveCSS('width', '72px');
    await win.keyboard.press('-');
    await expect(bar.getByRole('status', { name: 'Zoom' })).toHaveText('100%');
    await win.keyboard.press('0');
    await expect(bar.getByRole('status', { name: 'Zoom' })).toHaveText('Fit');
  });

  await test.step('the SVG decodes through <img>, at the size it names', async () => {
    const viewer = await openPreview(win, PREVIEW_FILES.svg);
    const img = viewer.getByRole('img', { name: PREVIEW_FILES.svg });
    await expect.poll(() => decoded(img)).toEqual([48, 32]);
    await expect(viewer.getByRole('toolbar', { name: 'Image' })).toContainText('48 × 32 px');
  });

  await test.step('an SVG with a script is drawn, and the script never runs', async () => {
    const viewer = await openPreview(win, EVIL_SVG);
    const img = viewer.getByRole('img', { name: EVIL_SVG });
    await expect.poll(() => decoded(img)).toEqual([20, 10]);
    expect(await win.evaluate(() => (window as unknown as { svgRan?: number }).svgRan)).toBeUndefined();
    expect(await viewer.locator('script, [onload]').count()).toBe(0);
  });

  expect(refused).toEqual([]);
});
