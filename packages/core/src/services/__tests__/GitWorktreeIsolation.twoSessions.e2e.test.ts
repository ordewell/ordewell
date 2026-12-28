// Two sessions, each with an isolation of its own, merging into one checkout at the same moment.

import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { spawn } from 'child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { build } from 'esbuild';
import { CHECKOUT_LOCK, takeCheckouts } from '../checkoutTurn';
import { defaultExecFile } from '../gitExec';
import type { IsolationMergeResult, IsolationRun } from '../../interfaces/IWorktreeIsolation';
import { fakeConfig, patient, removeDir } from '../../testing';
import { mergeAsSession, type Merging } from './mergingSession';
import { hasGit, create, git, task, roots, repo, pair, realpath } from './gitWorktreeIsolationKit';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

let bundled = '';
beforeAll(async () => {
  bundled = realpath(mkdtempSync(join(tmpdir(), 'ordewell-session-')));
  await build({ entryPoints: [join(__dirname, 'mergingSession.ts')], outfile: join(bundled, 'session.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
});
afterAll(() => removeDir(bundled));

function folder(name: string): string {
  const dir = realpath(mkdtempSync(join(tmpdir(), `ordewell-${name}-`)));
  roots.push(dir);
  return dir;
}

/** `mergeAsSession` in a process of its own, as VS Code beside the desktop app. */
async function inAnotherProcess(merging: Merging): Promise<IsolationMergeResult> {
  const dir = folder('session-io');
  writeFileSync(join(dir, 'in.json'), JSON.stringify(merging));
  const child = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const [session, dir] = process.argv.slice(1);
    require(session).mergeAsSession(JSON.parse(fs.readFileSync(dir + '/in.json', 'utf8')))
      .then((result) => fs.writeFileSync(dir + '/out.json', JSON.stringify(result)));
  `, join(bundled, 'session.cjs'), dir], { stdio: ['ignore', 'ignore', 'pipe'] });
  let said = '';
  child.stderr.on('data', (chunk) => { said += String(chunk); });
  const code = await new Promise((resolve) => child.on('close', resolve));
  if (code !== 0) throw new Error(`the other session exited ${String(code)}: ${said}`);
  return JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8')) as IsolationMergeResult;
}

/** A session's run on `dir` that landed one task writing `files`. */
async function landed(dir: string, title: string, files: Record<string, string>): Promise<IsolationRun> {
  const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
  const run = await iso.startRun(dir);
  const t = task(1, title);
  const { cwd } = await iso.prepare(t, run);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
  expect(await iso.integrate(t, run)).toBe('merged');
  return run;
}

/** The user commits meanwhile, so that a merge into their branch makes a merge commit. */
function userCommits(dir: string, name: string, content: string): void {
  writeFileSync(join(dir, name), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'The user goes on');
}

/** The user's own commit-msg hook, which git runs with the merge under way (MERGE_HEAD written), slow for the first merge that runs it. */
function slowHook(dir: string, gate: string): void {
  const at = gate.replaceAll('\\', '/');
  const hook = join(dir, '.git', 'hooks', 'commit-msg');
  writeFileSync(hook, `#!/bin/sh
if mkdir "${at}/first-under-way" 2>/dev/null; then
  i=0
  while [ ! -e "${at}/second-done" ] && [ $i -lt 25 ]; do sleep 0.1; i=$((i + 1)); done
fi
exit 0
`);
  chmodSync(hook, 0o755);
}

const PLACES: Array<[string, (merging: Merging) => Promise<IsolationMergeResult>]> = [
  ['one process', mergeAsSession],
  ['two processes', inAnotherProcess],
];

describe.skipIf(!hasGit)('two sessions merging into one checkout at once', () => {
  it.each(PLACES)('land both, and leave the checkout clean, while the first runs the user\'s hook (%s)', async (_where, second) => {
    const dir = repo();
    const gate = folder('gate');
    const a = await landed(dir, 'Add a', { 'a.txt': 'a\n' });
    const b = await landed(dir, 'Add b', { 'b.txt': 'b\n' });
    userCommits(dir, 'user.txt', 'user\n');
    slowHook(dir, gate);

    const results = await Promise.all([mergeAsSession({ run: a, gate, as: 'first' }), second({ run: b, gate, as: 'second' })]);

    expect({ results, status: git(dir, 'status', '--porcelain'), files: git(dir, 'ls-files') }).toEqual({
      results: [{ outcome: 'merged' }, { outcome: 'merged' }],
      status: '',
      files: 'README.md\na.txt\nb.txt\nuser.txt',
    });
  }, patient(60_000));

  it.each(PLACES)('each say how their own merge went, where the first stops on a conflict (%s)', async (_where, second) => {
    const dir = repo();
    const gate = folder('gate');
    const a = await landed(dir, 'Change the readme', { 'README.md': 'from a\n' });
    const b = await landed(dir, 'Add b', { 'b.txt': 'b\n' });
    userCommits(dir, 'README.md', 'from the user\n');

    const results = await Promise.all([mergeAsSession({ run: a, gate, as: 'first' }), second({ run: b, gate, as: 'second' })]);

    expect({ results, status: git(dir, 'status', '--porcelain'), files: git(dir, 'ls-files') }).toEqual({
      results: [{ outcome: 'conflict', repo: '.', files: ['README.md'] }, { outcome: 'merged' }],
      status: '',
      files: 'README.md\nb.txt',
    });
  }, patient(60_000));

  it('leaves a merge the user began by hand under way, whatever moment they began it at', async () => {
    const dir = repo();
    const run = await landed(dir, 'Add b', { 'b.txt': 'b\n' });
    git(dir, 'checkout', '-q', '-b', 'theirs');
    userCommits(dir, 'README.md', 'their branch\n');
    git(dir, 'checkout', '-q', 'main');
    userCommits(dir, 'README.md', 'their main\n');
    const iso = create({
      config: fakeConfig({ worktreeIsolation: true }),
      execFileImpl: async (file, args, opts) => {
        if (args.includes('--no-edit') && opts.cwd === dir) {
          expect(() => git(dir, 'merge', 'theirs')).toThrow();
          writeFileSync(join(dir, 'README.md'), 'half resolved\n');
        }
        return defaultExecFile(file, args, opts);
      },
    });

    const result = await iso.mergeIntoCheckedOut(run);

    expect({ result, under: git(dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'), readme: readFileSync(join(dir, 'README.md'), 'utf8') }).toEqual({
      result: { outcome: 'blocked', blocked: [{ repo: '.', reason: 'merge-in-progress', files: [] }] },
      under: git(dir, 'rev-parse', 'theirs'),
      readme: 'half resolved\n',
    });
  });

  it('leaves the user\'s own merge of the same work under way, begun as their git held the index against ours', async () => {
    const dir = repo();
    const run = await landed(dir, 'Change the readme', { 'README.md': 'from the run\n' });
    userCommits(dir, 'README.md', 'from the user\n');
    const theirs = run.repos[0].integrationBranch;
    const iso = create({
      config: fakeConfig({ worktreeIsolation: true }),
      execFileImpl: async (file, args, opts) => {
        if (!args.includes('--no-edit') || opts.cwd !== dir) return defaultExecFile(file, args, opts);
        const index = join(dir, '.git', 'index.lock');
        writeFileSync(index, '');
        try {
          return await defaultExecFile(file, args, opts);
        } finally {
          rmSync(index);
          expect(() => git(dir, 'merge', theirs)).toThrow();
          writeFileSync(join(dir, 'README.md'), 'half resolved\n');
        }
      },
    });

    const result = await iso.mergeIntoCheckedOut(run);

    expect({ result, under: git(dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'), readme: readFileSync(join(dir, 'README.md'), 'utf8') }).toEqual({
      result: { outcome: 'blocked', blocked: [{ repo: '.', reason: 'merge-in-progress', files: [] }] },
      under: git(dir, 'rev-parse', theirs),
      readme: 'half resolved\n',
    });
  });

  it('of a group land every repository of both, whichever order each names them in', async () => {
    const dir = pair();
    const both = (name: string) => ({ [join('api', name)]: name, [join('web', name)]: name });
    const a = await landed(dir, 'Add a', both('a.txt'));
    const b = await landed(dir, 'Add b', both('b.txt'));
    b.repos.reverse();
    const session = () => create({ config: fakeConfig({ worktreeIsolation: true }) });

    const results = await Promise.all([session().mergeIntoCheckedOut(a), session().mergeIntoCheckedOut(b)]);

    expect(results).toEqual([{ outcome: 'merged' }, { outcome: 'merged' }]);
    for (const [name, own] of [['api', 'api.txt'], ['web', 'web.txt']]) {
      expect(git(join(dir, name), 'ls-files')).toBe(['a.txt', own, 'b.txt'].sort().join('\n'));
      expect(git(join(dir, name), 'status', '--porcelain')).toBe('');
    }
  });

  it('say a merge is in progress, and touch nothing, where the other one does not end', async () => {
    const dir = repo();
    const run = await landed(dir, 'Add b', { 'b.txt': 'b\n' });
    const other = await takeCheckouts([join(dir, '.git', CHECKOUT_LOCK)]);
    if ('busy' in other) throw new Error('nobody else merges here');
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }), checkoutWaitMs: 300 });

    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'blocked', blocked: [{ repo: '.', reason: 'merge-in-progress', files: [] }] });
    expect(git(dir, 'ls-files')).toBe('README.md');

    other.release();
    expect(await iso.mergeIntoCheckedOut(run)).toEqual({ outcome: 'merged' });
    expect(readdirSync(join(dir, '.git')).filter((name) => name.startsWith(CHECKOUT_LOCK))).toEqual([]);
  });
});
