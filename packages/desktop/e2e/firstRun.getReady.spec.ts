/**
 * The first run of someone with no coding agent, as they live it: the app says
 * what is missing and offers two ways to get it, and once the agent chosen is
 * installed, then signed in, in a terminal beside it, the open window moves on
 * by itself. Nothing here clicks Retry.
 */
import { expect, test, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import { appEnv, closeApp, freePort, launchApp, makeSandbox, openFolder, removeSandbox, untilListening, type Sandbox } from './fixtures';
import { switchableClaude } from './firstRunHarness';

let sandbox: Sandbox;
let app: ElectronApplication | undefined;
let port = 0;

test.afterEach(async () => {
  await closeApp(app);
  app = undefined;
  await untilListening(port, false);
  removeSandbox(sandbox);
});

test('a window open since before the agent was installed notices the install and the sign-in', async () => {
  sandbox = makeSandbox('ordewell-first-run-');
  port = await freePort();
  const claude = switchableClaude(sandbox);
  const env = appEnv(sandbox, port, 0, { noProvider: true });
  const [, ...rest] = env.PATH!.split(path.delimiter);
  app = await launchApp(sandbox, { ...env, PATH: [claude.bin, ...rest].join(path.delimiter) });

  const welcome = await app.firstWindow();
  const needs = { name: 'Ordewell needs a coding agent or an API key to start.' };
  await expect(welcome.getByRole('heading', needs)).toBeVisible({ timeout: 60_000 });
  await expect(welcome.getByRole('button', { name: 'Add an API key' })).toBeVisible();

  const win = await openFolder(app, welcome, sandbox.repo);
  const start = win.getByRole('heading', needs);
  if (!await start.isVisible()) await win.getByRole('button', { name: 'New session' }).first().click();
  await expect(start).toBeVisible({ timeout: 60_000 });
  await win.getByRole('button', { name: 'Choose a coding agent' }).click();
  await win.getByRole('button', { name: /^Codex/ }).click();
  // The page is refused every web permission, so the copy is the one thing here only the real window can prove.
  // What a copy put on the clipboard is the page's own word: the developer's clipboard is theirs to keep.
  await win.evaluate(() => {
    document.addEventListener('copy', (event) => {
      document.body.dataset.copied = (document.activeElement as HTMLTextAreaElement).value;
      event.preventDefault();
    }, { once: true });
  });
  await win.getByRole('button', { name: 'Copy the Codex install command' }).click();
  await expect(win.getByRole('button', { name: 'Copied' })).toBeVisible();
  await expect(win.locator('body')).toHaveAttribute('data-copied', /chatgpt\.com\/codex\/install/);

  claude.become('signed-out');
  const logIn = win.getByRole('button', { name: 'Log in to Claude Code' }).last();
  await expect(logIn).toBeInViewport();
  await expect(win.getByRole('heading', { name: 'Choose a coding agent' })).toBeHidden();

  claude.become('ready');
  await expect(win.getByRole('button', { name: 'Log in to Claude Code' })).toHaveCount(0);
  await expect(win.getByRole('heading', { name: 'What would you like to build?' })).toBeVisible();
});
