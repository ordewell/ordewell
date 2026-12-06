import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { removeDir, setEnv } from '@ordewell/core/testing';
import { gitProblem, runDemo } from '../demo';
import { painter, runForReal } from '../demoView';

const roots: string[] = [];
let restoreEnv: () => void = () => undefined;
afterEach(async () => {
  restoreEnv();
  restoreEnv = () => undefined;
  while (roots.length) await removeDir(roots.pop()!);
});

function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-demo-unit-')));
  roots.push(dir);
  return dir;
}

function stream(isTTY: boolean) {
  const chunks: string[] = [];
  return { isTTY, write: (text: string) => { chunks.push(text); return true; }, text: () => chunks.join('') };
}

describe('ordewell demo refuses what it cannot play', () => {
  it('tells a terminal that is not interactive why, exits 1 and makes nothing', async () => {
    const out = stream(false);
    const err = stream(false);
    const tmp = tempDir();

    const code = await runDemo({ out, err, tmpRoot: tmp, pace: 0 });

    expect(code).toBe(1);
    expect(err.text()).toContain('needs an interactive terminal');
    expect(err.text()).toContain('run it in your terminal itself, not piped or in CI');
    expect(err.text().trimEnd().split('\n')).toHaveLength(1);
    expect(err.text()).toContain('Scripted demo: no real agent ran.');
    expect(out.text()).toBe('');
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('names git as missing, with where to get it, when PATH has none', async () => {
    restoreEnv = setEnv({ PATH: tempDir() });
    const out = stream(true);
    const err = stream(false);
    const tmp = tempDir();

    const code = await runDemo({ out, err, tmpRoot: tmp, pace: 0 });

    expect(code).toBe(1);
    expect(err.text()).toContain('ordewell demo needs git, and no git was found on PATH');
    expect(err.text()).toContain('https://git-scm.com/downloads');
    expect(out.text()).toBe('');
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('accepts git 2.38 and newer, and names an older one', () => {
    expect(gitProblem('git version 2.38.0')).toBeNull();
    expect(gitProblem('git version 2.50.1 (Apple Git-155)')).toBeNull();
    expect(gitProblem('git version 3.0.0.windows.1')).toBeNull();
    expect(gitProblem('git version 2.34.1')).toContain('needs git 2.38 or newer; this one is 2.34');
  });

  it('says in one line what to do about an old git', () => {
    const problem = gitProblem('git version 2.34.1')!;
    expect(problem.split('\n')).toHaveLength(1);
    expect(problem).toContain('Update git (https://git-scm.com/downloads) and run `ordewell demo` again.');
  });
});

describe('the way on the demo ends with', () => {
  const plain = painter(false);

  it('names the install commands, the repo, and a no-pressure star line', () => {
    const text = runForReal(plain, 'darwin').join('\n');
    expect(text).toContain('npm i -g ordewell');
    expect(text).toContain('curl -fsSL https://ordewell.ai/install.sh | sh');
    expect(text).toContain('https://github.com/ordewell/ordewell');
    expect(text).toMatch(/star/i);
    expect(text).toContain('Scripted demo: no real agent ran.');
    // Plain output: no escape codes.
    expect(text).not.toContain('\u001b');
  });

  it('offers npm only on Windows, where the install script does not run', () => {
    const text = runForReal(plain, 'win32').join('\n');
    expect(text).toContain('npm i -g ordewell');
    expect(text).not.toContain('curl');
  });
});
