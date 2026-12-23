/**
 * "Open files with" through the real bridge: a program picked in the system's
 * dialog is what Open in editor starts, its action takes the program's name,
 * and one that is gone is said, with the way back to Settings. The dialog and
 * the editor are the test's own, and the windows stay hidden.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { appEnv, closeApp, freePort, launchApp, makeSandbox, openFolder, removeSandbox } from './fixtures';

// Playwright reads fixtures from a destructured first parameter.
// eslint-disable-next-line no-empty-pattern
test('a file opens in the program chosen in Settings', async ({}, info) => {
  test.skip(process.platform === 'win32', 'the fake editor is a shell script');
  const sandbox = makeSandbox('ordewell-desktop-editor-');
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    const editor = path.join(sandbox.home, 'Fake Editor');
    const opened = path.join(sandbox.home, 'opened.txt');
    fs.writeFileSync(editor, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${opened}'\n`, { mode: 0o755 });
    const name = 'a & $(touch pwned) %PATH%.ts';
    fs.writeFileSync(path.join(sandbox.repo, name), 'export {};\n');
    // A port nothing answers on: no planner is needed here.
    app = await launchApp(sandbox, appEnv(sandbox, await freePort(), await freePort()));
    const page = await openFolder(app, await app.firstWindow(), sandbox.repo);
    // After the folder's own dialog, which openFolder answers.
    await app.evaluate(({ dialog }, picked) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
    }, editor);

    const views = page.getByRole('navigation', { name: 'Views' });
    await views.getByRole('button', { name: 'Settings', exact: true }).click();
    const choice = page.getByRole('combobox', { name: 'Open files with' });
    await expect(choice).toBeVisible({ timeout: 90_000 });
    await expect(choice.locator('option').first()).toHaveText('System default');
    await choice.selectOption({ label: 'Other program…' });
    await expect(choice.locator('option:checked')).toHaveText('Fake Editor');
    for (const theme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await choice.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`open-files-with-${theme}.png`) });
    }

    await views.getByRole('tab', { name: 'Explorer' }).click();
    const row = page.getByRole('treeitem', { name, exact: true });
    await row.hover();
    await row.getByRole('button', { name: `Open in Fake Editor: ${name}` }).click();
    await expect.poll(() => (fs.existsSync(opened) ? fs.readFileSync(opened, 'utf8') : '')).toBe(`${path.join(fs.realpathSync(sandbox.repo), name)}\n`);
    expect(fs.existsSync(path.join(sandbox.repo, 'pwned'))).toBe(false);

    fs.rmSync(editor);
    await row.hover();
    await row.getByRole('button', { name: `Open in Fake Editor: ${name}` }).click();
    await expect(page.getByText('Fake Editor was not found on this computer.').first()).toBeVisible();
    await page.screenshot({ path: info.outputPath('program-gone.png') });
    await expect(page.getByRole('button', { name: 'Open Settings' })).toBeVisible();
  } finally {
    if (app) await closeApp(app);
    removeSandbox(sandbox);
  }
});
