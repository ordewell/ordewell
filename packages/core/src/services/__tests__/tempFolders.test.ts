import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';

/**
 * A repository-wide guard: a developer's temp folder held tens of thousands of
 * folders that tests had made and product code had left when it was killed.
 */

const REPO_ROOT = join(__dirname, '../../../../..');
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8');
const workspaces = (JSON.parse(read('package.json')) as { workspaces: string[]; scripts: Record<string, string> });

/** Product source under `dir`: tests and what only tests load aside. */
function productSources(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) return /^(__tests__|node_modules|test|test-integration)$/.test(entry.name) ? [] : productSources(file);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

const withoutComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('temp folders', () => {
  it('are made by the product only with scratchDir, which sweeps what a killed Ordewell left', () => {
    const calls = workspaces.workspaces
      .flatMap((workspace) => ['src', 'server'].flatMap((dir) => productSources(join(REPO_ROOT, workspace, dir))))
      .flatMap((file) => withoutComments(readFileSync(file, 'utf8')).split('\n')
        // A call by any of its names, or one taken under another name.
        .filter((line) => /\bmkdtemp\w*\s*(<[^>]*>)?\(|\bmkdtemp\w*\s+as\s/.test(line))
        .map((line) => `${relative(REPO_ROOT, file).split(sep).join('/')}: ${line.trim()}`));

    expect(calls.sort()).toEqual([
      // Under /tmp, and short: a harness warns past about thirty bytes, which the maker's process id would pass.
      "packages/core/src/services/sandbox/nativeShellLauncher.ts: shortTmp = realpathSync(mkdtempSync(path.join('/tmp', 'ow-')));",
      // Sweeps its own kind, named the same way (sweepOrphanScratch).
      'packages/core/src/services/sandbox/plannerSandbox.ts: const dir = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), `ordewell-planner-${process.pid}-`)));',
      'packages/core/src/utils/privateTempDir.ts: return mkdtempSync(join(parent, `ordewell-${kind}-${process.pid}-`));',
    ]);
  });

  it('that a test run makes go in a folder of the run\'s own, in every runner of tests here', () => {
    expect(read('vitest.shared.ts')).toMatch(/globalSetup: \[.*test-temp\.mjs/);
    for (const workspace of workspaces.workspaces) {
      if (existsSync(join(REPO_ROOT, workspace, 'vitest.config.ts'))) expect(read(`${workspace}/vitest.config.ts`), workspace).toContain('...sharedTest');
    }
    expect(workspaces.scripts['test:bench']).toMatch(/^node scripts\/test-temp\.mjs node --test /);
    expect(read('packages/desktop/playwright.config.ts')).toContain('test-temp.mjs');
  });
});
