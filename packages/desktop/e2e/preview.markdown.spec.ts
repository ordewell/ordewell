/** The Markdown preview through Electron and a real daemon (ADR-0064, Previews): Mod+Shift+V renders the fixture. */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { appEnv, closeApp, freePort, launchApp, makeSandbox, openFolder, removeSandbox, startMock, untilListening, type Sandbox } from './fixtures';
import { addPreviewFixtures, openPreview, PREVIEW_FILES } from './preview';

let sandbox: Sandbox | undefined;
let mock: ChildProcess | undefined;
let app: ElectronApplication | undefined;
let daemonPort = 0;

test.beforeAll(async () => {
  sandbox = makeSandbox('ordewell-desktop-preview-markdown-');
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

test('Mod+Shift+V renders notes.md, its heading, table and relative image, and goes back to the source', async () => {
  if (!app || !sandbox) throw new Error('the app did not launch');
  let win: Page = await app.firstWindow();
  win = await openFolder(app, win, sandbox.repo);
  const refused: string[] = [];
  win.on('requestfailed', (request) => refused.push(request.url()));

  const tab = await openPreview(win, PREVIEW_FILES.markdown, { view: 'source' });
  await expect(tab.getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
  await expect(tab.locator('.monaco-editor')).toBeVisible({ timeout: 30_000 });

  // Monaco has the keyboard after a double click on the file: its own binding takes the chord there.
  await tab.locator('.monaco-editor').click();
  await win.keyboard.press('ControlOrMeta+Shift+V');
  const doc = tab.getByRole('document', { name: 'Markdown preview' });
  await expect(doc).toBeVisible({ timeout: 30_000 });
  await expect(tab.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');

  await expect(doc.getByRole('heading', { level: 1, name: 'Preview fixture' })).toBeVisible();
  const table = doc.getByRole('table');
  await expect(table.getByRole('columnheader')).toHaveText(['Kind', 'Count']);
  await expect(table.getByRole('cell', { name: 'Runners' })).toBeVisible();

  // bands.png beside the file, read through the daemon and drawn from a blob: URL.
  const image = doc.getByRole('img', { name: 'Four bands' });
  await expect(image).toBeVisible({ timeout: 30_000 });
  await expect(image).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  // The code block, in Monaco's colours.
  await expect(doc.locator('pre code.md-colorized')).toContainText("export const greeting = 'hello';", { timeout: 30_000 });
  // Nothing the document holds asked the app's origin for a relative path.
  expect(refused.filter((url) => url.includes(PREVIEW_FILES.png))).toEqual([]);

  // From the rendered document, which is no text field, the chord goes back.
  await doc.focus();
  await win.keyboard.press('ControlOrMeta+Shift+V');
  await expect(tab.locator('.monaco-editor')).toBeVisible({ timeout: 30_000 });
  await expect(doc).toHaveCount(0);
});
