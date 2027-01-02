import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PoolFileSystem } from '../PoolFileSystem';

let repo: string;

function put(file: string, content = 'needle\n'): void {
  fs.mkdirSync(path.join(repo, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
}

const rows = (output: string) => output.split('\n').sort();

beforeEach(() => {
  repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-pfs-ignored-')));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  put('.gitignore', '*.env\nout\\[1]/\n');
  put('a.ts');
  put('k.env');
  put('out[1]/built.ts');
});
afterEach(() => { fs.rmSync(repo, { recursive: true, force: true }); });

describe.each([['ripgrep', true], ['grep and find', false]])('a planner searching with %s', (_, rg) => {
  const planner = () => {
    const adapter = new PoolFileSystem(repo);
    if (!rg) (adapter as unknown as { rgAvailable: Promise<boolean> }).rgAvailable = Promise.resolve(false);
    return adapter;
  };

  it('lists no file .gitignore hides', async () => {
    expect((await planner().glob('**/*.env')).output).toBe('No files matched.');
    expect((await planner().glob('**/*.ts')).output).toBe('a.ts');
    expect((await planner().glob('k.env')).output).toBe('No files matched.');
  });

  it('matches no line of one, with an include or without', async () => {
    expect((await planner().grep('needle', { outputMode: 'files' })).output).toBe('a.ts');
    expect((await planner().grep('needle', { include: '*.env' })).output).toBe('No matches found.');
    expect(rows((await planner().grep('needle', { include: '**/*.ts', outputMode: 'files' })).output)).toEqual(['a.ts']);
  });

  it('still reads one that is named by its path', async () => {
    expect((await planner().readFile('k.env')).output).toBe('1|needle');
    expect((await planner().grep('needle', { path: 'k.env' })).output).toContain('needle');
  });
});
