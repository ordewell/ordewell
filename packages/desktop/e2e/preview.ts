/**
 * What the file previews' specs share (e2e/preview.<kind>.spec.ts): the
 * fixture files, put in a sandbox's repository, and the walk that opens one in
 * its tab. Each viewer's spec asserts what its viewer draws inside the
 * locator `openPreview` returns, and nothing about the other kinds.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { DESKTOP, git, type Sandbox } from './fixtures';

/** Made by preview-fixtures/generate.mjs: small, and licensed as this repository is. */
export const PREVIEW_FIXTURES = path.join(DESKTOP, 'e2e', 'preview-fixtures');

/**
 * One file per kind. `notes.md` links `bands.png` beside it; `letter.docx`
 * holds a heading, a table and that image; `workbook.xlsx` has the sheets
 * Tasks and Runners; `report.pdf` has two pages.
 */
export const PREVIEW_FILES = {
  markdown: 'notes.md',
  png: 'bands.png',
  svg: 'shapes.svg',
  mp4: 'clip.mp4',
  webm: 'clip.webm',
  pdf: 'report.pdf',
  docx: 'letter.docx',
  xlsx: 'workbook.xlsx',
  csv: 'tasks.csv',
} as const;

/** The folder of the repository the fixtures are committed in. */
export const PREVIEW_DIR = 'previews';

/** Copies every fixture into `previews/` of the sandbox's repository and commits them, so each scope has them. */
export function addPreviewFixtures(sandbox: Sandbox): void {
  const dir = path.join(sandbox.repo, PREVIEW_DIR);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of Object.values(PREVIEW_FILES)) fs.copyFileSync(path.join(PREVIEW_FIXTURES, file), path.join(dir, file));
  git(sandbox, 'add', PREVIEW_DIR);
  git(sandbox, 'commit', '-qm', 'Add the preview fixtures');
}

export interface OpenPreviewOptions {
  /** For a file with a source/preview toggle: the view to end on. Markdown opens on its source, CSV on its preview. */
  view?: 'source' | 'preview';
}

/**
 * Opens a fixture from the Explorer's checkout tree in a kept tab, and returns
 * its viewer's box (`[data-preview-kind]`), or its tab for the source view.
 */
export async function openPreview(win: Page, file: string, options: OpenPreviewOptions = {}): Promise<Locator> {
  const tree = win.getByRole('tree', { name: 'Files in Your checkout' });
  // A click on the activity already shown hides the sidebar, so it is clicked only to show it.
  if (!await tree.isVisible()) await win.getByRole('navigation', { name: 'Views' }).getByRole('tab', { name: 'Explorer' }).click();
  const folder = tree.getByRole('treeitem', { name: new RegExp(`^${PREVIEW_DIR}`) });
  if (await folder.getAttribute('aria-expanded') !== 'true') await folder.click();
  const item = tree.getByRole('treeitem', { name: new RegExp(`^${file.replace(/\./g, '\\.')}`) });
  await expect(item).toBeVisible({ timeout: 30_000 });
  await item.dblclick();
  const centre = win.getByRole('main', { name: 'Centre' });
  await expect(centre.getByRole('tab', { name: new RegExp(file.replace(/\./g, '\\.')), selected: true })).toBeVisible();
  const tab = centre.locator('.ft').first();
  if (options.view === 'source') return tab;
  if (options.view === 'preview') {
    const preview = tab.getByRole('button', { name: 'Preview' });
    if (await preview.getAttribute('aria-pressed') !== 'true') await preview.click();
  }
  const viewer = tab.locator('[data-preview-kind]');
  await expect(viewer).toBeVisible({ timeout: 30_000 });
  return viewer;
}
