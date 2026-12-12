/**
 * The video viewer in the real app (preview/viewers/video.tsx): the MP4 (H.264)
 * and WebM (VP9) fixtures load from the daemon's bytes under the app's CSP,
 * with the browser's controls, never starting by themselves, and the bar names
 * their length and pixels. A file that is not a video shows the error state.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { appEnv, closeApp, freePort, git, launchApp, makeSandbox, openFolder, removeSandbox, startMock, untilListening, type Sandbox } from './fixtures';
import { addPreviewFixtures, openPreview, PREVIEW_DIR, PREVIEW_FILES } from './preview';

/** Named as a video, holding none: what Chromium cannot decode. */
const BROKEN = 'broken.mov';

let sandbox: Sandbox | undefined;
let mock: ChildProcess | undefined;
let app: ElectronApplication | undefined;
let daemonPort = 0;

test.beforeAll(async () => {
  sandbox = makeSandbox('ordewell-desktop-preview-video-');
  addPreviewFixtures(sandbox);
  fs.writeFileSync(path.join(sandbox.repo, PREVIEW_DIR, BROKEN), 'this is not a video\n');
  git(sandbox, 'add', PREVIEW_DIR);
  git(sandbox, 'commit', '-qm', 'Add a file that is not a video');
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

/** What the element read from the file's header: 0 × 0 until it has. */
const loaded = (video: Locator): Promise<{ width: number; height: number; paused: boolean }> =>
  video.evaluate((el: HTMLVideoElement) => ({ width: el.videoWidth, height: el.videoHeight, paused: el.paused }));

test('the MP4 and WebM fixtures load with controls and do not play by themselves; a broken one says so', async () => {
  if (!app || !sandbox) throw new Error('the app did not launch');
  let win: Page = await app.firstWindow();
  win = await openFolder(app, win, sandbox.repo);
  const refused: string[] = [];
  win.on('console', (message) => { if (/Refused to .*blob:/i.test(message.text())) refused.push(message.text()); });

  for (const file of [PREVIEW_FILES.mp4, PREVIEW_FILES.webm]) {
    await test.step(`${file} loads, paused, its length and pixels in the bar`, async () => {
      const viewer = await openPreview(win, file);
      const video = viewer.locator('video');
      await expect(video).toHaveAttribute('src', /^blob:/);
      await expect(video).toHaveAttribute('controls', '');
      await expect(video).toHaveAccessibleName(file);
      await expect.poll(() => loaded(video)).toEqual({ width: 160, height: 90, paused: true });
      const bar = viewer.getByRole('toolbar', { name: 'Video' });
      await expect(bar).toContainText('160 × 90 px');
      // One second at ten frames: 0:01, or 0:00 should a muxer round it under.
      await expect(bar).toContainText(/0:0[01]/);
    });
  }

  await test.step('a .mov Chromium cannot decode is the error state, with Open in editor', async () => {
    const centre = win.getByRole('main', { name: 'Centre' });
    const tree = win.getByRole('tree', { name: 'Files in Your checkout' });
    await tree.getByRole('treeitem', { name: new RegExp(`^${BROKEN.replace('.', '\\.')}`) }).dblclick();
    const tab = centre.locator('.ft').first();
    await expect(tab.getByText('The preview could not be shown')).toBeVisible({ timeout: 30_000 });
    await expect(tab.getByRole('alert')).toContainText('This video cannot be played here.');
    await expect(tab.locator('.fv-state').getByRole('button', { name: 'Open in editor' })).toBeVisible();
  });

  expect(refused).toEqual([]);
});
