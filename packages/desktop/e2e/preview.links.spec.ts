/**
 * Links in the Explorer of the real app, on the layout people who use several
 * agents have: a folder of repositories, whose AGENTS.md is a link into one of
 * them and whose CLAUDE.md is a link to that. Each opens at a click, says it
 * is a link, and saves into its file; one that leads out says so.
 */
import { execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { appEnv, closeApp, freePort, launchApp, makeSandbox, openFolder, removeSandbox, startMock, untilListening, type Sandbox } from './fixtures';

let sandbox: Sandbox | undefined;
let mock: ChildProcess | undefined;
let app: ElectronApplication | undefined;
let daemonPort = 0;
let folder = '';

test.beforeAll(async () => {
  sandbox = makeSandbox('ordewell-desktop-links-');
  folder = path.join(sandbox.tmp, 'folder');
  const guide = path.join(folder, 'guide');
  fs.mkdirSync(path.join(guide, 'docs', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(guide, 'AGENTS.md'), '# Guide\n\nHow we work here.\n');
  fs.writeFileSync(path.join(guide, 'docs', 'deep', 'a.md'), 'a\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: guide });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Guide');
  fs.symlinkSync('guide/AGENTS.md', path.join(folder, 'AGENTS.md'), 'file');
  fs.symlinkSync('AGENTS.md', path.join(folder, 'CLAUDE.md'), 'file');
  fs.symlinkSync(path.join(guide, 'docs', 'deep'), path.join(folder, 'manual'), 'junction');
  fs.symlinkSync(path.join(sandbox.tmp, 'bin'), path.join(folder, 'outside'), 'junction');
  const started = await startMock();
  mock = started.process;
  daemonPort = await freePort();
  app = await launchApp(sandbox, appEnv(sandbox, daemonPort, started.port));
});

test.afterAll(async () => {
  const closed = await closeApp(app).then(() => undefined, (error: unknown) => ({ error }));
  mock?.kill();
  if (daemonPort) await untilListening(daemonPort, false);
  if (closed) throw closed.error;
  if (sandbox) removeSandbox(sandbox);
});

// eslint-disable-next-line no-empty-pattern
test('every link answers a click: opened as its file, shown in the tree, or refused in a sentence', async ({}, testInfo) => {
  if (!app || !sandbox) throw new Error('the app did not launch');
  const win: Page = await openFolder(app, await app.firstWindow(), folder);
  const shot = (name: string) => win.screenshot({ path: testInfo.outputPath(`${name}.png`) });
  await win.getByRole('navigation', { name: 'Views' }).getByRole('tab', { name: 'Explorer' }).click();
  const tree = win.getByRole('tree', { name: 'Files in Your checkout' });
  const row = (name: string) => tree.getByRole('treeitem', { name, exact: true });

  await row('CLAUDE.md').click();
  const tab = win.locator('.ft').first();
  await expect(tab.locator('.fv-link')).toHaveText('Link to guide/AGENTS.md. Edits change that file.');
  await expect(tab.locator('.monaco-editor').first()).toBeVisible();
  await shot('link-open');

  await tab.locator('.monaco-editor textarea, .monaco-editor .native-edit-context').first().focus();
  await win.keyboard.type('Edited. ');
  await tab.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => fs.readFileSync(path.join(folder, 'guide', 'AGENTS.md'), 'utf8')).toContain('Edited. ');
  expect(fs.lstatSync(path.join(folder, 'CLAUDE.md')).isSymbolicLink()).toBe(true);

  await row('outside').click();
  await expect(win.locator('.ex-notice')).toContainText('outside is a link that leads out of the workspace, to ');
  await shot('link-outside');

  await tab.locator('.fv-link').getByRole('button').click();
  await expect(row('AGENTS.md')).toHaveAttribute('aria-selected', 'true');
  await expect(row('docs')).toBeVisible();
  await shot('link-revealed');

  await win.getByRole('combobox', { name: 'Repository' }).selectOption('.');
  await row('manual').click();
  await expect(row('deep')).toHaveAttribute('aria-selected', 'true');
  await expect(row('a.md')).toBeVisible();
  await shot('link-folder');
});
