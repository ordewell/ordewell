import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchDetached } from '../start';

const HARD_NAMES = ['my file.ts', "it's (1).ts", 'a&calc&b.ts', '100% %PATH%.ts', '^caret^.ts', '$(touch x).ts', 'però 日本.ts'];

describe('launchDetached', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ow-start-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function fakeEditor(): string {
    const script = join(dir, 'fake.cjs');
    writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(join(dir, 'got.json'))}, JSON.stringify(process.argv.slice(2)));`);
    return script;
  }
  const got = (): unknown => JSON.parse(readFileSync(join(dir, 'got.json'), 'utf8'));

  it('starts the program with its arguments whole', async () => {
    const names = HARD_NAMES.map((name) => join(dir, name));
    await launchDetached(process.execPath, [fakeEditor(), ...names]);
    await vi.waitFor(() => expect(got()).toEqual(names));
  });

  it('rejects a program that is not there, and one that stops at once with an error', async () => {
    await expect(launchDetached(join(dir, 'nosuch'), [])).rejects.toThrow(/ENOENT/);
    await expect(launchDetached(process.execPath, ['-e', 'process.exit(3)'])).rejects.toThrow('it stopped at once with exit code 3');
  });

  it('takes a custom command as started once it runs, whatever it exits with', async () => {
    await expect(launchDetached(process.execPath, ['-e', 'process.exit(3)'], { watch: false })).resolves.toBeUndefined();
  });
});
