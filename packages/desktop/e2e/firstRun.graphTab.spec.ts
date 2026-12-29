/**
 * The Graph beside the Planner (docs/desktop/design.md, Centre and Keyboard)
 * in the app itself: it comes with the plan, the number keys reach every tab
 * from every editor and leave the keyboard in the one they go to, and a
 * session opens again on the one of the two it was left on. Where the keyboard
 * is, and what xterm and Monaco do with a key, is true only here.
 */
import { expect, test, type Locator } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { escapeRegExp, startFirstRun, type FirstRun } from './firstRunHarness';

let run: FirstRun | undefined;

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await run?.finish(testInfo);
  run = undefined;
});

const mac = process.platform === 'darwin';

test('the Graph comes with the plan, and the number keys go between it, the planner and a file from wherever one types', async () => {
  run = await startFirstRun('ordewell-graph-tab-');
  const { win, editor, composer, workspace } = run;
  fs.writeFileSync(path.join(workspace, 'notes.txt'), 'one line\n');
  const tab = (name: string): Locator => editor.getByRole('tab', { name: new RegExp(`^${escapeRegExp(name)}`) });
  // A tab that closes is named with its close button too.
  const selected = (name: string): Promise<void> => expect(tab(name)).toHaveAttribute('aria-selected', 'true');
  const press = (key: string): Promise<void> => win.keyboard.press(`ControlOrMeta+${key}`);
  const strip = editor.getByRole('tablist', { name: 'Editor tabs' }).getByRole('tab');

  // A first start has the planner alone, and nothing to split.
  await expect(strip).toHaveText(['Planner']);
  await expect(editor.getByRole('button', { name: 'Split right' })).toHaveCount(0);
  await press('2');
  await expect(strip).toHaveText(['Planner']);

  await composer.fill('Add greeting and farewell modules');
  await composer.press('Enter');
  await expect(tab('Graph')).toBeVisible({ timeout: 90_000 });
  await selected('Planner');

  // From the composer to the graph's first card and back, a half-typed message as it was.
  await composer.fill('and one m');
  await press('2');
  await selected('Graph');
  await expect(editor.getByRole('grid', { name: 'Plan graph' }).getByRole('button', { name: /^#1 / })).toBeFocused();
  // And back again, the graph is as it was left.
  const whole = editor.getByRole('button', { name: 'Whole plan' });
  await whole.click();
  await press('1');
  await expect(composer).toBeFocused();
  await press('2');
  await expect(whole).toHaveAttribute('aria-pressed', 'true');
  await press('1');
  await expect(composer).toBeFocused();
  await win.keyboard.type('ore');
  await expect(composer).toHaveValue('and one more');

  // A file: its text takes the keyboard once Monaco has drawn it, and the key writes nothing in it.
  const explorer = win.getByRole('navigation', { name: 'Explorer' });
  await win.keyboard.press(mac ? 'Meta+Alt+2' : 'Alt+2');
  await expect(explorer).toBeVisible();
  await explorer.getByRole('treeitem', { name: /notes\.txt/ }).dblclick();
  await selected('notes.txt');
  await expect(editor.locator('.monaco-editor .view-line').first()).toBeVisible({ timeout: 30_000 });
  await press('1');
  await press('3');
  await selected('notes.txt');
  const inText = (): Promise<boolean> => win.evaluate(() => !!document.activeElement?.closest('.monaco-editor'));
  await expect.poll(inText).toBe(true);
  const text = await editor.locator('.monaco-editor .view-lines').first().innerText();
  await press('2');
  await selected('Graph');
  await press('9');
  await expect.poll(inText).toBe(true);
  expect(await editor.locator('.monaco-editor .view-lines').first().innerText()).toBe(text);
  await press('8');
  await selected('notes.txt');

  // The terminal: the shell gets none of the keys, and what is typed there stays.
  await win.keyboard.press('Control+`');
  const terminal = win.getByRole('region', { name: 'Terminal' });
  await terminal.locator('.xterm-helper-textarea').first().focus({ timeout: 30_000 });
  await win.keyboard.type('echo kept');
  await expect(terminal.locator('.xterm-rows').first()).toContainText('echo kept', { timeout: 30_000 });
  await press('8');
  await win.keyboard.press(mac ? 'Meta+Alt+1' : 'Alt+1');
  await expect(win.getByRole('navigation', { name: 'Sessions' })).toBeVisible();
  await press('2');
  await selected('Graph');
  await expect(terminal.locator('.xterm-rows').first()).toContainText(/echo kept\s*$/m);

  // Side by side: one graph, and both keep their numbers.
  await editor.getByRole('button', { name: 'Split right' }).click();
  await expect(editor.getByRole('grid', { name: 'Plan graph' })).toHaveCount(1);
  await expect(whole).toHaveAttribute('aria-pressed', 'true');
  await press('1');
  await expect(composer).toBeFocused();
  await press('2');
  await expect(editor.getByRole('tablist', { name: 'Editor tabs, right group' }).getByRole('tab')).toHaveText(['Graph']);
  await editor.getByRole('button', { name: 'Move Graph left' }).click();
  await expect(strip).toHaveText(['Planner', 'Graph', 'notes.txt']);
  await selected('Graph');

  // Another session has no plan and no Graph; back in the first, its Graph is in front as it was left.
  await win.getByRole('navigation', { name: 'Sessions' }).getByRole('button', { name: 'New session' }).click();
  await expect(tab('Graph')).toHaveCount(0);
  await win.getByRole('navigation', { name: 'Sessions' }).getByRole('button', { name: /^Add greeting/ }).first().click();
  await selected('Graph');
  // And in a window that opens anew.
  await win.reload();
  await win.getByRole('navigation', { name: 'Sessions' }).getByRole('button', { name: /^Add greeting/ }).first().click({ timeout: 60_000 });
  await selected('Graph');
});
