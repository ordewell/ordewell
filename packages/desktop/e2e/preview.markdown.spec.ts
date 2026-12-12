/**
 * The Markdown preview through Electron and a real daemon (ADR-0064, Previews):
 * Mod+Shift+V renders the fixture, a README-like file draws its HTML, pictures
 * and table, and the repository's own README draws as GitHub draws it.
 */
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { appEnv, closeApp, freePort, git, launchApp, makeSandbox, openFolder, removeSandbox, ROOT, startMock, untilListening, type Sandbox } from './fixtures';
import { addPreviewFixtures, openPreview, PREVIEW_DIR, PREVIEW_FILES, PREVIEW_FIXTURES } from './preview';

/** A README as GitHub projects write them: a <picture> per theme, a row of remote badges, an HTML table, <details>, and two handlers that must not run. */
const README_LIKE = 'readme-like.md';
const README_LIKE_TEXT = [
  '<p align="center">',
  '  <picture>',
  '    <source media="(prefers-color-scheme: dark)" srcset="img/logo-dark.png">',
  '    <img src="img/logo-light.png" width="240" alt="Logo">',
  '  </picture>',
  '</p>',
  '',
  '<p align="center">',
  '  <a href="https://example.com/a"><img src="https://img.shields.io/badge/a-b-blue.svg" alt="Badge one"></a>',
  '  <a href="notes.md"><img src="https://example.com/badge.svg" alt="Badge two"></a>',
  '  <picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/dark.png"><img srcset="https://example.com/x.png 1x" alt="Badge three"></picture>',
  '</p>',
  '',
  '<p align="center"><img src="bands.png" width="120" alt="Bands"></p>',
  '',
  '<table>',
  '  <tr><td><b>Plans</b></td><td>Edit them.</td></tr>',
  '  <tr><td><b>Runs</b></td><td>Watch them.</td></tr>',
  '</table>',
  '',
  '<details>',
  '<summary>More</summary>',
  '',
  'Hidden text.',
  '',
  '</details>',
  '',
  '<img src="missing.png" onerror="window.__ran = 1" alt="Gone"> <details open ontoggle="window.__ran = 1"><summary>Open</summary>Shown.</details>',
  '',
].join('\n');

/** The repository's own files the owner previews, beside the fixtures; README.md and its pictures in place of the sandbox's own. */
const REAL_FILES = ['SECURITY.md', 'CHANGELOG.md', 'CONTEXT.md'];

function addReadmeFixtures(sandbox: Sandbox): void {
  const dir = path.join(sandbox.repo, PREVIEW_DIR);
  fs.mkdirSync(path.join(dir, 'img'), { recursive: true });
  for (const name of ['logo-dark.png', 'logo-light.png']) fs.copyFileSync(path.join(PREVIEW_FIXTURES, PREVIEW_FILES.png), path.join(dir, 'img', name));
  fs.writeFileSync(path.join(dir, README_LIKE), README_LIKE_TEXT);
  for (const file of REAL_FILES) fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  for (const file of ['README.md', 'SECURITY.md', 'LICENSE']) fs.copyFileSync(path.join(ROOT, file), path.join(sandbox.repo, file));
  fs.cpSync(path.join(ROOT, 'assets', 'readme'), path.join(sandbox.repo, 'assets', 'readme'), { recursive: true });
  git(sandbox, 'add', '.');
  git(sandbox, 'commit', '-qm', 'Add the README fixtures');
}

let workspaceWindow: Page | undefined;

/** The window with the sandbox open: opened by the first test that asks, and the same for every test after. */
async function workspace(): Promise<Page> {
  if (!app || !sandbox) throw new Error('the app did not launch');
  workspaceWindow ??= await openFolder(app, await app.firstWindow(), sandbox.repo);
  return workspaceWindow;
}

interface PrefsBridge { ordewell: { prefs: { set(key: string, value: string): Promise<unknown> } } }

/**
 * Playwright pins an Electron page's prefers-color-scheme to light, which hides
 * nativeTheme (tour.spec.ts): the pref goes through main, and the page's media
 * follows it by emulation, as it follows nativeTheme in the app.
 */
async function setTheme(win: Page, theme: 'dark' | 'light'): Promise<void> {
  await win.evaluate(async (t) => { await (window as unknown as PrefsBridge).ordewell.prefs.set('theme', t); }, theme);
  await win.emulateMedia({ colorScheme: theme });
  await expect.poll(() => win.evaluate(() => window.matchMedia('(prefers-color-scheme: dark)').matches)).toBe(theme === 'dark');
}

/** Every request the page made that would leave the machine. */
function remoteRequests(win: Page): string[] {
  const seen: string[] = [];
  win.on('request', (request) => { if (/^(https?|wss?):/i.test(request.url())) seen.push(request.url()); });
  return seen;
}

/** Whether every picture the document drew has decoded, and how many it drew. */
async function drawnPictures(doc: Locator): Promise<number> {
  await expect(doc.locator('.md-image:not([data-md-state])')).toHaveCount(0, { timeout: 30_000 });
  const images = doc.locator('.md-image[data-md-state="loaded"] img');
  await expect.poll(() => images.evaluateAll((all: HTMLImageElement[]) => all.every((image) => image.complete && image.naturalWidth > 0)), { timeout: 30_000 }).toBe(true);
  return images.count();
}

/** The text a reader sees, code aside. */
const visibleText = (doc: Locator): Promise<string> => doc.evaluate((node) => {
  const copy = node.cloneNode(true) as HTMLElement;
  for (const code of copy.querySelectorAll('pre, code')) code.remove();
  return copy.textContent ?? '';
});

/**
 * The whole rendered document as one picture, for the owner and the reviewer
 * (ORDEWELL_PREVIEW_SHOTS names the folder): the page is emulated as wide as a
 * laptop window and as tall as the document, so nothing is cut, then put back.
 */
async function documentShot(win: Page, doc: Locator, name: string): Promise<void> {
  const folder = process.env.ORDEWELL_PREVIEW_SHOTS;
  if (!folder) return;
  fs.mkdirSync(folder, { recursive: true });
  const cdp = await win.context().newCDPSession(win);
  const size = async (width: number, height: number): Promise<void> => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await win.waitForFunction(([w, h]) => window.innerWidth === w && window.innerHeight === h, [width, height]);
  };
  try {
    const height = await win.evaluate(() => window.innerHeight);
    await size(1440, height);
    const hidden = await doc.evaluate((node) => node.scrollHeight - node.clientHeight);
    // Chromium paints a capture of at most 16384 device pixels a side, two to a CSS pixel here: a longer document is shot from its top.
    await size(1440, Math.min(height + hidden + 2, 8_000));
    await win.evaluate(() => new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))); }));
    await doc.screenshot({ path: path.join(folder, name), animations: 'disabled', timeout: 60_000 });
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }
}

let sandbox: Sandbox | undefined;
let mock: ChildProcess | undefined;
let app: ElectronApplication | undefined;
let daemonPort = 0;

test.beforeAll(async () => {
  sandbox = makeSandbox('ordewell-desktop-preview-markdown-');
  addPreviewFixtures(sandbox);
  addReadmeFixtures(sandbox);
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
  const win = await workspace();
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

test('a README-like file draws its HTML: pictures in the theme\'s variant, badges as labels, a table, and nothing run or fetched', async () => {
  const win = await workspace();
  const remote = remoteRequests(win);
  await setTheme(win, 'dark');

  const viewer = await openPreview(win, README_LIKE, { view: 'preview' });
  const doc = viewer.getByRole('document', { name: 'Markdown preview' });
  await expect(doc).toBeVisible({ timeout: 30_000 });
  expect(await drawnPictures(doc)).toBe(2);

  const logo = doc.getByRole('img', { name: 'Logo' });
  await expect(logo).toHaveAttribute('src', /^blob:/);
  await expect(doc.locator('.md-image:has(img[alt="Logo"])')).toHaveAttribute('data-md-chosen', 'img/logo-dark.png');
  expect(await logo.evaluate((image: HTMLImageElement) => image.getBoundingClientRect().width)).toBe(240);
  expect(await doc.getByRole('img', { name: 'Bands' }).evaluate((image: HTMLImageElement) => image.getBoundingClientRect().width)).toBe(120);
  // Centred, as align="center" asks.
  const centred = await doc.getByRole('img', { name: 'Bands' }).evaluate((image) => {
    const box = image.getBoundingClientRect();
    const column = (image.closest('p') as HTMLElement).getBoundingClientRect();
    return Math.abs((box.left - column.left) - (column.right - box.right)) < 2;
  });
  expect(centred).toBe(true);

  // The theme turns light: the <picture> shows its light variant, drawn.
  await setTheme(win, 'light');
  await expect(doc.locator('.md-image:has(img[alt="Logo"])')).toHaveAttribute('data-md-chosen', 'img/logo-light.png');
  expect(await drawnPictures(doc)).toBe(2);

  // Remote badges stay labels, each its alt text, and none was asked for.
  const badges = doc.locator('.md-image[data-md-state="remote"]');
  await expect(badges).toHaveCount(3);
  await expect(badges.locator('.md-image-alt')).toHaveText(['Badge one', 'Badge two', 'Badge three']);

  const table = doc.getByRole('table');
  await expect(table.getByRole('row')).toHaveCount(2);
  await expect(table.getByRole('cell', { name: 'Plans' })).toBeVisible();

  const details = doc.locator('details').first();
  await expect(details.getByText('Hidden text.')).toBeHidden();
  await details.locator('summary').click();
  await expect(details.getByText('Hidden text.')).toBeVisible();

  expect(await visibleText(doc)).not.toMatch(/<(p|img|picture|table|source|details)\b|<a /);
  expect(await win.evaluate(() => (window as unknown as { __ran?: number }).__ran)).toBeUndefined();
  expect(remote).toEqual([]);
});

test('the repository\'s README draws as GitHub draws it, in both themes, and CHANGELOG.md and CONTEXT.md render', async () => {
  const win = await workspace();
  const remote = remoteRequests(win);

  for (const theme of ['light', 'dark'] as const) {
    await setTheme(win, theme);
    const viewer = await openPreview(win, 'README.md', { view: 'preview' });
    const doc = viewer.getByRole('document', { name: 'Markdown preview' });
    await expect(doc.getByRole('img', { name: 'Ordewell', exact: true })).toBeVisible({ timeout: 30_000 });
    // The logo, the run and the desktop app: every picture of the repository it names.
    expect(await drawnPictures(doc)).toBe(3);
    const logo = doc.locator('.md-image:has(img[alt="Ordewell"])');
    await expect(logo).toHaveAttribute('data-md-chosen', `assets/readme/logo-${theme}.png`);
    expect(await visibleText(doc)).not.toMatch(/<(p|img|picture|table|source|sub|br)\b|<a /);
    await expect(doc.locator('table').filter({ hasText: 'More than code' }).getByRole('row')).toHaveCount(7);
    await documentShot(win, doc, `readme-${theme}.png`);
    // Closed, so the next theme opens it anew and the screenshot's boxes are the app's own again.
    await win.keyboard.press('ControlOrMeta+W');
  }

  await setTheme(win, 'light');
  const changelog = (await openPreview(win, 'CHANGELOG.md', { view: 'preview' })).getByRole('document', { name: 'Markdown preview' });
  await expect(changelog.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 30_000 });
  await documentShot(win, changelog, 'changelog-light.png');
  await win.keyboard.press('ControlOrMeta+W');

  // The largest document of the repository: drawn, and the window still answers right after.
  const started = Date.now();
  const context = (await openPreview(win, 'CONTEXT.md', { view: 'preview' })).getByRole('document', { name: 'Markdown preview' });
  await expect(context.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 30_000 });
  const drawn = Date.now() - started;
  const answered = Date.now();
  await win.evaluate(() => new Promise((resolve) => { requestAnimationFrame(() => resolve(undefined)); }));
  test.info().annotations.push({ type: 'CONTEXT.md', description: `drawn in ${drawn} ms; next frame ${Date.now() - answered} ms later` });
  expect(remote).toEqual([]);
});

/** The tag a stubbed main keeps of every remote image the page asked it for. */
interface RemoteStub { ordewellRemoteAsked?: string[] }

test('Load remote images asks main for the document\'s badges, draws them, and is not asked again for that file', async () => {
  if (!app) throw new Error('the app did not launch');
  const win = await workspace();
  const remote = remoteRequests(win);
  await setTheme(win, 'light');
  // Main's fetch, stubbed in main: each badge is the fixture PNG, and nothing leaves the machine.
  const png = [...fs.readFileSync(path.join(PREVIEW_FIXTURES, PREVIEW_FILES.png))];
  await app.evaluate(({ ipcMain }, { channel, bytes }) => {
    const asked: string[] = [];
    (globalThis as RemoteStub).ordewellRemoteAsked = asked;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_event, url: string) => { asked.push(url); return { ok: true, data: new Uint8Array(bytes), type: 'image/png' }; });
  }, { channel: 'ordewell:preview.remoteImage', bytes: png });
  const asked = (): Promise<string[]> => app?.evaluate(() => [...((globalThis as RemoteStub).ordewellRemoteAsked ?? [])]) ?? Promise.resolve([]);

  const viewer = await openPreview(win, README_LIKE, { view: 'preview' });
  const doc = viewer.getByRole('document', { name: 'Markdown preview' });
  await expect(doc).toBeVisible({ timeout: 30_000 });
  await expect(viewer.getByText('Remote images are not loaded.')).toBeVisible();
  const load = viewer.getByRole('button', { name: 'Load remote images' });
  const box = await load.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(24);
  expect(box?.height).toBeGreaterThanOrEqual(24);
  expect(await asked()).toEqual([]);

  // From the keyboard: the button takes focus and Enter presses it.
  await load.focus();
  await win.keyboard.press('Enter');
  await expect(load).toHaveCount(0);
  for (const name of ['Badge one', 'Badge two', 'Badge three']) {
    const badge = doc.getByRole('img', { name });
    await expect(badge).toBeVisible({ timeout: 30_000 });
    await expect(badge).toHaveAttribute('src', /^blob:/);
  }
  // Really drawn: every picture decoded, the badges with the logos and the bands.
  expect(await drawnPictures(doc)).toBe(5);
  expect((await asked()).sort()).toEqual(['https://example.com/badge.svg', 'https://example.com/x.png', 'https://img.shields.io/badge/a-b-blue.svg']);

  // To the source and back: the file still has its remote images, and the line does not ask again.
  await doc.focus();
  await win.keyboard.press('ControlOrMeta+Shift+V');
  await expect(doc).toHaveCount(0);
  const tab = win.getByRole('main', { name: 'Centre' }).locator('.ft').first();
  await tab.getByRole('button', { name: 'Preview' }).click();
  await expect(tab.getByRole('document', { name: 'Markdown preview' }).getByRole('img', { name: 'Badge one' })).toBeVisible({ timeout: 30_000 });
  await expect(tab.getByRole('button', { name: 'Load remote images' })).toHaveCount(0);
  // The page itself asked the network for nothing: main did, through the stub.
  expect(remote).toEqual([]);
});
