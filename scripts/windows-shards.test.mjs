import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import yaml from 'js-yaml';
import { windowsRuns, selectScope, readWorkspaces } from './change-scope.mjs';
import { durationsPath, fileKey, packFiles, parseShard, slowShardWarning, suiteArgs, suiteFiles } from './windows-shards.mjs';
import { collectDurations, parseDurations } from './refresh-windows-durations.mjs';
import WindowsSequencer from './windows-sequencer.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const workflow = yaml.load(readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8'));
const count = workflow.jobs.windows.strategy.matrix.shard.length;
const scratch = mkdtempSync(path.join(tmpdir(), 'windows-shards-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

function partition(files, durations) {
  const shards = packFiles(files, count, durations);
  assert.equal(shards.length, count);
  assert.deepEqual(shards.flatMap((shard) => shard.files).sort(), [...files].sort());
  assert.equal(new Set(shards.flatMap((shard) => shard.files)).size, files.length);
  assert.deepEqual(shards, packFiles([...files].reverse(), count, durations), 'discovery order cannot change ownership');
  return shards;
}

describe('Windows duration packing against the real repository', () => {
  for (const tier of ['full', 'quick']) it(`partitions every ${tier} suite's actual Vitest file list, without stale entries`, async () => {
    const runs = windowsRuns(null).map((run) => ({ ...run, script: tier === 'full' ? 'test' : 'test:quick' }));
    const suites = await suiteFiles(runs, root);
    const files = suites.flatMap((suite) => suite.files);
    assert.ok(files.length > 800);
    // git is independent of Vitest discovery: a config accidentally omitting a
    // file must fail this proof too, not merely partition the incomplete list.
    const tracked = execFileSync('git', ['ls-files', '--', ...runs.map(({ dir }) => dir)], { cwd: root, encoding: 'utf8' }).trim().split('\n');
    const expected = tracked.filter((file) => /(?:src|server)\/.*\.test\.tsx?$/.test(file))
      .filter((file) => tier !== 'quick' || !((file.startsWith('packages/core/') || file.startsWith('packages/cli/')) && file.endsWith('.e2e.test.ts')))
      .filter((file) => tier !== 'quick' || file !== 'packages/core/src/services/__tests__/GitWorktreeIsolation.test.ts');
    assert.deepEqual([...files].sort(), expected.sort());
    const durations = JSON.parse(readFileSync(durationsPath, 'utf8')).files;
    const shards = partition(files, { ...durations, 'packages/core/src/deleted.test.ts': 999999 });
    for (const suite of suites) {
      assert.deepEqual(shards.flatMap((shard) => shard.files.filter((file) => suite.files.includes(file))).sort(), [...suite.files].sort());
    }
    if (tier === 'quick') assert.ok(!files.some((file) => file.startsWith('packages/core/') && file.endsWith('.e2e.test.ts')));
    const newFile = fileKey(root, path.join(root, 'packages', 'core', 'src', 'new.test.ts'));
    partition([...files, newFile], durations);
  });

  it('partitions a mixed full/quick PR scope, and owes the assignment tooling to Windows', async () => {
    const scope = selectScope(['packages/web/server/app.ts'], readWorkspaces(root));
    const suites = await suiteFiles(windowsRuns(scope), root);
    assert.ok(suites.some(({ script }) => script === 'test:quick'));
    partition(suites.flatMap(({ files }) => files));
    for (const file of ['scripts/windows-shards.mjs', 'scripts/windows-sequencer.mjs', 'scripts/windows-durations.json']) {
      assert.equal(selectScope([file], readWorkspaces(root)).checks.windows, true, file);
    }
  });

  it('packs longest first, breaks ties by path then shard index, and validates SHARD', () => {
    assert.deepEqual(packFiles(['c', 'b', 'a'], 2, { a: 10, b: 10, c: 2 }).map(({ files }) => files), [['a', 'c'], ['b']]);
    assert.deepEqual(parseShard('2/12'), { index: 2, count: 12 });
    for (const value of [undefined, '0/12', '13/12', '1/0', '1/2garbage']) assert.throws(() => parseShard(value));
    assert.throws(() => suiteArgs('vitest run && echo no'));
    assert.deepEqual(suiteArgs("vitest run --exclude '**/*.e2e.test.ts'"), ['vitest', 'run', '--exclude', '**/*.e2e.test.ts']);
  });
});

describe('Windows shard assignment stays put', () => {
  const durations = { 'p/a.test.ts': 70, 'p/b.test.ts': 50, 'p/c.test.ts': 40, 'p/d.test.ts': 30, 'p/e.test.ts': 20 };
  const recorded = Object.keys(durations);
  /** Each file's 1-based shard. */
  const shardOf = (files, shardCount = 3) => Object.fromEntries(
    packFiles(files, shardCount, durations).flatMap((shard, index) => shard.files.map((file) => [file, index + 1])));

  it('adding a test file moves no other file', () => {
    const before = shardOf(recorded);
    const added = 'p/new.test.ts';
    const after = shardOf([...recorded, added]);
    delete after[added];
    assert.deepEqual(after, before);
  });

  it('a narrower scope keeps each file on its shard', () => {
    const files = [...recorded, 'p/new.test.ts'];
    const full = shardOf(files);
    const owed = ['p/b.test.ts', 'p/e.test.ts', 'p/new.test.ts'];
    assert.deepEqual(shardOf(owed), Object.fromEntries(owed.map((file) => [file, full[file]])));
  });

  it('places a file the same way whichever separator its path has', () => {
    for (const name of ['one', 'two', 'three', 'four', 'five']) {
      const posix = `packages/core/src/${name}.test.ts`;
      const windows = posix.replaceAll('/', '\\');
      assert.equal(shardOf([windows], 12)[windows], shardOf([posix], 12)[posix], posix);
    }
    // A recorded time is found under either spelling too.
    assert.equal(shardOf(['p\\c.test.ts'])['p\\c.test.ts'], shardOf(['p/c.test.ts'])['p/c.test.ts']);
  });

  it('lands every file, recorded or not, on exactly one shard', () => {
    const files = [...recorded, ...Array.from({ length: 40 }, (_, i) => `p/new${i}.test.ts`)];
    for (const shardCount of [1, 3, 12]) {
      const shards = packFiles(files, shardCount, durations);
      assert.equal(shards.length, shardCount);
      assert.deepEqual(shards.flatMap((shard) => shard.files).sort(), [...files].sort(), `${shardCount} shards`);
    }
  });
});

describe('Windows execution and refresh', () => {
  it('names the refresh once a shard nears its limit, which leaves room above the warning', () => {
    assert.equal(slowShardWarning('2/12', 11 * 60_000), undefined);
    assert.match(slowShardWarning('2/12', 14 * 60_000), /shard 2\/12 ran its tests for 14 minutes.*windows-durations\.json/);
    assert.ok(workflow.jobs.windows['timeout-minutes'] >= 11 + 4);
  });

  it('filters by exact identity and runs the longest assigned file first', () => {
    const assignment = path.join(scratch, 'sequencer.json');
    const files = ['long.test.ts', 'a.test.ts'].map((file) => path.join(scratch, file));
    writeFileSync(assignment, JSON.stringify(files));
    const old = process.env.ORDEWELL_WINDOWS_FILES;
    process.env.ORDEWELL_WINDOWS_FILES = assignment;
    try {
      const sequencer = new WindowsSequencer({});
      const specs = ['a.test.ts', 'a.test.tsx', 'long.test.ts'].map((file) => ({ moduleId: path.join(scratch, file) }));
      assert.deepEqual(sequencer.sort(sequencer.shard(specs)).map(({ moduleId }) => moduleId), files);
      assert.throws(() => sequencer.shard(specs.slice(0, 1)), /differs/);
    } finally {
      if (old === undefined) delete process.env.ORDEWELL_WINDOWS_FILES;
      else process.env.ORDEWELL_WINDOWS_FILES = old;
    }
  });

  it('keeps running owed workspaces after failure, skips empty assignments, and rejects a bad shard', () => {
    const fixture = path.join(scratch, 'execution');
    const log = path.join(fixture, 'ran.log');
    const dirs = ['packages/core', 'packages/web'];
    const write = (file, text) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };
    write(path.join(fixture, 'package.json'), JSON.stringify({ private: true, workspaces: dirs }));
    for (const [index, dir] of dirs.entries()) {
      write(path.join(fixture, dir, 'src', 'one.test.ts'), '');
      write(path.join(fixture, dir, 'vitest.config.mjs'), 'export default { test: { include: ["src/**/*.test.ts"] } };');
      write(path.join(fixture, dir, 'record.cjs'), `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({args:process.argv.slice(2),files:JSON.parse(require('fs').readFileSync(process.env.ORDEWELL_WINDOWS_FILES,'utf8'))})+'\\n'); process.exit(${index === 0 ? 1 : 0});`);
      write(path.join(fixture, dir, 'package.json'), JSON.stringify({ name: `w${index}`, scripts: { test: 'vitest run', 'test:quick': 'vitest run', pretest: 'node record.cjs' } }));
    }
    const script = path.join(root, 'scripts', 'ci-scope.mjs');
    const env = { ...process.env, SCOPE: JSON.stringify({ mode: 'selected', checks: {}, windowsSuites: { 'packages/core': 'full', 'packages/web': 'quick' } }), SHARD: '1/1' };
    // Record each assignment before a lifecycle hook or missing binary fails.
    const manifest = path.join(fixture, dirs[1], 'package.json');
    const web = JSON.parse(readFileSync(manifest, 'utf8'));
    web.scripts['pretest:quick'] = 'node record.cjs';
    // Missing vitest in the fixture is allowed to fail after the hook records it.
    writeFileSync(manifest, JSON.stringify(web));
    const result = spawnSync(process.execPath, [script, 'windows-tests'], { cwd: fixture, env, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    const records = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(records.length, 2, result.stdout + result.stderr);
    assert.deepEqual(records.map(({ files }) => files.length), [1, 1]);
    // Neither fixture file has a recorded time, and their path hashes put them
    // on shards 1 and 3 of 4, so shard 2 has nothing to run.
    const empty = spawnSync(process.execPath, [script, 'windows-tests'], { cwd: fixture, env: { ...env, SHARD: '2/4' }, encoding: 'utf8' });
    assert.equal(empty.status, 0, empty.stderr);
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2);
    const invalid = spawnSync(process.execPath, [script, 'windows-tests'], { cwd: fixture, env: { ...env, SHARD: '0/12' }, encoding: 'utf8' });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Invalid SHARD/);
  });

  it('reads colored raw/gh logs across workspaces, preserves maxima, and ignores test-case timings', () => {
    const log = '##[group]test in packages/core (shard 1/12)\n ✓ src/same.test.ts (2 tests) 123ms\n > a slow test 999ms\n##[group]test:quick in packages/web (shard 1/12)\n \x1b[32m✓\x1b[39m server/same.test.ts (1 test) 5ms\n';
    assert.deepEqual(parseDurations(log), { 'packages/core/src/same.test.ts': 123, 'packages/web/server/same.test.ts': 5 });
    assert.equal(collectDurations([log, log.replace('123ms', '100ms')])['packages/core/src/same.test.ts'], 123);
    assert.equal(parseDurations(log.replaceAll('##[group]', '::group::'))['packages/core/src/same.test.ts'], 123);
  });

  it('reads a log whose colour codes gh wrote out as caret text', () => {
    // As `gh run view --log` printed run 46976575060's lines: `^[` is two characters.
    const log = [
      'windows (2/12)\tUNKNOWN STEP\t2026-12-02T21:57:47.8057480Z ##[group]test in packages/core (shard 2/12, 70 files)',
      'windows (2/12)\tUNKNOWN STEP\t2026-12-02T21:58:42.8075419Z  ^[[32m✓^[[39m src/services/a.test.ts ^[[2m(^[[22m^[[2m23 tests^[[22m^[[2m)^[[22m^[[33m 50421^[[2mms^[[22m^[[39m',
    ].join('\n');
    assert.deepEqual(parseDurations(log), { 'packages/core/src/services/a.test.ts': 50421 });
  });

  it('reads the file, not the project, where a suite runs several Vitest projects', () => {
    const log = '##[group]test in packages/vscode (shard 1/12, 2 files)\n \x1b[32m✓\x1b[39m \x1b[30m\x1b[46m dom \x1b[49m\x1b[39m src/views/App.help.test.tsx \x1b[2m(\x1b[22m\x1b[2m3 tests\x1b[22m\x1b[2m)\x1b[22m\x1b[32m 41\x1b[2mms\x1b[22m\x1b[39m\n ✓ |node| src/firstRun.test.ts (2 tests | 1 skipped) 7ms\n';
    assert.deepEqual(parseDurations(log), { 'packages/vscode/src/views/App.help.test.tsx': 41, 'packages/vscode/src/firstRun.test.ts': 7 });
  });

  it('builds only what the Windows suites and integration harness consume', () => {
    const build = (job) => workflow.jobs[job].steps.find((step) => step.id === 'setup').with.build.split(' ');
    assert.deepEqual(build('windows'), ['core', 'ui', 'cli', 'web']);
    assert.deepEqual(build('windows-harness'), ['core', 'ui', 'vscode']);
    const list = execFileSync(process.execPath, [path.join(root, 'scripts', 'ci.mjs'), '--list'], { cwd: root, encoding: 'utf8' });
    assert.match(list, /Test with coverage/);
    assert.doesNotMatch(list, /Build the Windows|Test on Windows/);
  });
});
