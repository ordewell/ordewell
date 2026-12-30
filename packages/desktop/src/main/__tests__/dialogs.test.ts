import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const shown = vi.hoisted(() => [] as unknown[][]);
vi.mock('electron', () => ({
  dialog: { showMessageBox: (...args: unknown[]) => { shown.push(args); return Promise.resolve({ response: 0 }); } },
}));

import { showMessageBox } from '../dialogs';

const main = join(__dirname, '..');
const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const file = join(dir, name);
  if (statSync(file).isDirectory()) return name === '__tests__' ? [] : sources(file);
  return name.endsWith('.ts') ? [file] : [];
});

/** Windows titles an untitled message box with the package's name, "@ordewell/desktop". */
describe('the app\'s message boxes', () => {
  it('are titled Ordewell, on their window or alone', async () => {
    const win = {} as Electron.BrowserWindow;
    await showMessageBox(win, { message: 'Quit?' });
    await showMessageBox(undefined, { message: 'Quit?' });

    expect(shown).toEqual([[win, { title: 'Ordewell', message: 'Quit?' }], [{ title: 'Ordewell', message: 'Quit?' }]]);
  });

  it('are all opened through this one', () => {
    const direct = sources(main)
      .filter((file) => /dialog\.showMessageBox(Sync)?\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(main, file));

    expect(direct).toEqual(['dialogs.ts']);
  });
});
