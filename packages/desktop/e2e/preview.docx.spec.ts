/**
 * The Word viewer in the built app (docs/adr/surfaces/0064, Previews): the
 * fixture's bytes come through the daemon, docx-preview lays them out in a
 * shadow root under the app's CSP, and a file that turns unreadable on disk
 * shows the error state when the window comes back, not a blank tab.
 */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { appEnv, closeApp, freePort, launchApp, makeSandbox, openFolder, removeSandbox, startMock, untilListening, type Sandbox } from './fixtures';
import { addPreviewFixtures, openPreview, PREVIEW_DIR, PREVIEW_FILES } from './preview';

let sandbox: Sandbox | undefined;
let mock: ChildProcess | undefined;
let app: ElectronApplication | undefined;
let daemonPort = 0;
const consoleErrors: string[] = [];

test.beforeAll(async () => {
  sandbox = makeSandbox('ordewell-desktop-preview-docx-');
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

// eslint-disable-next-line no-empty-pattern
test('draws letter.docx as a page with its heading, table and image, and an unreadable change as the error state', async ({}, testInfo) => {
  if (!app || !sandbox) throw new Error('the app did not launch');
  let win: Page = await app.firstWindow();
  win = await openFolder(app, win, sandbox.repo);
  win.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });

  const viewer = await openPreview(win, PREVIEW_FILES.docx);
  await expect(viewer).toHaveAttribute('data-preview-kind', 'docx');
  const doc = viewer.getByRole('document', { name: PREVIEW_FILES.docx });
  await expect(doc).toHaveAttribute('tabindex', '0');
  await expect(doc).toHaveClass(/preview-foreign/);

  // Playwright's locators pierce the open shadow root the document is drawn in.
  await expect(doc.locator('section.docx')).toHaveCount(1);
  await expect(doc.getByText('Preview fixture', { exact: true })).toBeVisible();
  await expect(doc.getByText('A paragraph above a table and an image.')).toBeVisible();
  const cells = doc.locator('table td');
  await expect(cells).toHaveText(['Kind', 'Count', 'Tasks', '3']);
  // The image is the page's own blob:, which the CSP's img-src takes, decoded at the fixture's 48x32.
  const img = doc.locator('img');
  await expect(img).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(48);
  // The page is white paper whatever the theme, and the app's styles stop at the shadow boundary.
  expect(await doc.locator('section.docx').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(255, 255, 255)');
  await win.screenshot({ path: testInfo.outputPath('docx-preview.png') });

  await doc.focus();
  await expect(doc).toBeFocused();

  // The file changes on disk into something that is no Word document; the viewer sees it when the window regains focus.
  fs.writeFileSync(path.join(sandbox.repo, PREVIEW_DIR, PREVIEW_FILES.docx), 'not a word document');
  await win.evaluate(() => window.dispatchEvent(new Event('focus')));
  const tab = win.getByRole('main', { name: 'Centre' }).locator('.ft').first();
  await expect(tab.getByText('The preview could not be shown')).toBeVisible();
  await expect(tab.getByText('This file is not a Word document the preview can read.')).toBeVisible();

  expect(consoleErrors.filter((text) => /Content Security Policy|Refused to/i.test(text))).toEqual([]);
});
