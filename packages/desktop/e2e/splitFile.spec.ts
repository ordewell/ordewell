/**
 * One file in both halves of the split, with the real editor and a real
 * daemon: both show its text, what is typed in one is in the other at once,
 * and either one's save writes it all.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { appEnv, closeApp, freePort, launchApp, makeSandbox, openFolder, removeSandbox } from './fixtures';

const NAME = 'shared.txt';

const half = (win: Page, index: number): Locator => win.locator('.frame-group').nth(index);
/** Monaco draws a space as a no-break one. */
const reads = async (win: Page, index: number): Promise<string> => (await half(win, index).locator('.view-lines').innerText()).replace(/\u00a0/g, ' ').trim();
const typeAtEnd = async (win: Page, index: number, text: string): Promise<void> => {
  await half(win, index).locator('.view-lines').click();
  await win.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
  await win.keyboard.type(text);
};

// Playwright reads fixtures from a destructured first parameter.
// eslint-disable-next-line no-empty-pattern
test('a file open in both halves of the split is one file', async ({}, info) => {
  const sandbox = makeSandbox('ordewell-split-file-');
  const file = path.join(sandbox.repo, NAME);
  fs.writeFileSync(file, 'one');
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    // A port nothing answers on: no planner is needed here.
    app = await launchApp(sandbox, appEnv(sandbox, await freePort(), await freePort()));
    const win = await openFolder(app, await app.firstWindow(), sandbox.repo);
    await win.getByRole('navigation', { name: 'Views' }).getByRole('tab', { name: 'Explorer' }).click();
    await win.getByRole('treeitem', { name: NAME, exact: true }).dblclick({ timeout: 90_000 });
    await expect.poll(() => reads(win, 0)).toBe('one');
    await half(win, 0).getByRole('button', { name: 'Split right' }).click();
    await expect(half(win, 1).locator('.view-lines')).toBeVisible();
    await win.screenshot({ path: info.outputPath('split.png') });
    await expect.poll(() => reads(win, 1)).toBe('one');
    await expect.poll(() => reads(win, 0), 'the first half keeps its text').toBe('one');

    await typeAtEnd(win, 1, ' two');
    await expect.poll(() => reads(win, 0)).toBe('one two');
    await expect(half(win, 1), 'the keyboard stays where it types').toHaveClass(/frame-group-focused/);
    await expect(win.getByRole('tab', { name: `● ${NAME}` })).toHaveCount(2);
    await typeAtEnd(win, 0, ' three');
    await win.screenshot({ path: info.outputPath('typed.png') });
    await win.keyboard.press('ControlOrMeta+s');
    await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe('one two three');
    await expect(win.getByText('Unsaved changes')).toHaveCount(0);
    await expect(win.getByRole('button', { name: 'Overwrite the file' })).toHaveCount(0);

    // The half opened last closes: Mod+S in the one left still saves.
    await half(win, 1).getByRole('button', { name: `Close ${NAME}` }).click();
    await expect(win.locator('.frame-group')).toHaveCount(1);
    await typeAtEnd(win, 0, ' and');
    await win.keyboard.press('ControlOrMeta+s');
    await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe('one two three and');
    await half(win, 0).getByRole('button', { name: 'Split right' }).click();
    await expect.poll(() => reads(win, 1)).toBe('one two three and');

    // Another program's change, then a deletion, with words typed: nothing typed goes, and it can be written again.
    await typeAtEnd(win, 1, ' four');
    fs.rmSync(file);
    await win.keyboard.press('ControlOrMeta+s');
    await expect(win.getByRole('button', { name: 'Overwrite the file' })).toHaveCount(2);
    await half(win, 0).getByRole('button', { name: `Close ● ${NAME}` }).click();
    await expect.poll(() => win.locator('.frame-group .monaco-editor .view-lines').count()).toBe(1);
    await win.getByRole('button', { name: 'Overwrite the file' }).click();
    await expect.poll(() => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')).toBe('one two three and four');
    await win.screenshot({ path: info.outputPath('closed.png') });
  } finally {
    if (app) await closeApp(app);
    removeSandbox(sandbox);
  }
});
