/**
 * The sheet viewer in the built app: a workbook read by SheetJS in its worker
 * and drawn on its first sheet, its sheets switched by their tabs, and a CSV
 * opened on its grid, which Mod+Shift+V flips to its source and back.
 */
import { expect, test } from '@playwright/test';
import { startFirstRun, type FirstRun } from './firstRunHarness';
import { addPreviewFixtures, openPreview, PREVIEW_FILES } from './preview';

let run: FirstRun | undefined;

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await run?.finish(testInfo);
  run = undefined;
});

test('a workbook opens on its first sheet and switches sheets; a CSV opens on its grid', async () => {
  run = await startFirstRun('ordewell-preview-sheet-', {
    // The fixtures are committed before the window opens its folder, so the Explorer lists them.
    workspace: (sandbox) => {
      addPreviewFixtures(sandbox);
      return sandbox.repo;
    },
  });
  const { win } = run;
  const errors: string[] = [];
  win.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

  await test.step('the workbook, on its first sheet', async () => {
    const viewer = await openPreview(win, PREVIEW_FILES.xlsx);
    const tabs = viewer.getByRole('tablist', { name: 'Sheets' });
    await expect(tabs.getByRole('tab')).toHaveText(['Tasks', 'Runners']);
    await expect(tabs.getByRole('tab', { name: 'Tasks' })).toHaveAttribute('aria-selected', 'true');
    const grid = viewer.getByRole('grid', { name: 'Tasks' });
    await expect(grid.getByRole('columnheader', { name: 'C' })).toBeVisible();
    await expect(grid.getByRole('gridcell', { name: 'Add the parser' })).toBeVisible();
    await expect(grid.getByRole('gridcell', { name: '12' })).toBeVisible();
    for (const tab of await tabs.getByRole('tab').all()) {
      const box = await tab.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(24);
      expect(box?.height).toBeGreaterThanOrEqual(24);
    }
  });

  await test.step('the second sheet, by pointer and back by keyboard', async () => {
    const viewer = win.locator('[data-preview-kind="sheet"]');
    const tabs = viewer.getByRole('tablist', { name: 'Sheets' });
    await tabs.getByRole('tab', { name: 'Runners' }).click();
    const runners = viewer.getByRole('grid', { name: 'Runners' });
    await expect(runners.getByRole('gridcell', { name: 'claude-code' })).toBeVisible();
    await runners.focus();
    await win.keyboard.press('ArrowDown');
    await win.keyboard.press('ArrowDown');
    await win.keyboard.press('ArrowRight');
    await expect(viewer.locator('.sg-status')).toContainText('B2');
    await expect(viewer.locator('.sg-value')).toHaveText('opus');

    await tabs.getByRole('tab', { name: 'Runners' }).focus();
    await win.keyboard.press('ArrowLeft');
    await expect(tabs.getByRole('tab', { name: 'Tasks' })).toHaveAttribute('aria-selected', 'true');
    await expect(viewer.getByRole('grid', { name: 'Tasks' }).getByRole('gridcell', { name: 'Write the docs' })).toBeVisible();
  });

  await test.step('the CSV, on its grid, its first row the header', async () => {
    const viewer = await openPreview(win, PREVIEW_FILES.csv);
    const grid = viewer.getByRole('grid', { name: PREVIEW_FILES.csv });
    await expect(grid.getByRole('columnheader', { name: 'Minutes' })).toBeVisible();
    await expect(grid.getByRole('gridcell', { name: 'Write the docs, all of them' })).toBeVisible();
    await expect(viewer.locator('.sg-status')).toHaveText('2 rows, 3 columns');
  });

  await test.step('Mod+Shift+V flips the CSV to its source and back', async () => {
    const tab = win.getByRole('main', { name: 'Centre' }).locator('.ft').first();
    await tab.getByRole('button', { name: 'Preview' }).focus();
    await win.keyboard.press('ControlOrMeta+Shift+V');
    await expect(tab.getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
    await expect(tab.locator('.monaco-editor')).toBeVisible();
    await tab.getByRole('button', { name: 'Preview' }).click();
    await expect(tab.getByRole('grid', { name: PREVIEW_FILES.csv })).toBeVisible();
  });

  expect(errors).toEqual([]);
});
