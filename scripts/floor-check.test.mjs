import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { baselineAt, changedLines, floorsAt, floorsOf, main, removeScratchOnSignal, runFloors, scratchConfig, selectTests, touchedFloors, verdict } from './floor-check.mjs';

const FILE = 'src/services/signInWait.ts';
const FLOOR = { lines: 100, branches: 97, functions: 100, statements: 100 };
// Out of 100 items, so a percentage is also how many are covered.
const metric = (pct) => ({ total: 100, covered: typeof pct === 'number' ? pct : 0, skipped: 0, pct });
const summaryOf = (file, pcts) => ({
  total: { lines: metric(pcts.lines) },
  [`/repo/packages/core/${file}`]: Object.fromEntries(['lines', 'branches', 'functions', 'statements'].map((key) => [key, metric(pcts[key])])),
});
const met = { lines: 100, branches: 98.5, functions: 100, statements: 100 };
const missed = { lines: 90, branches: 100, functions: 100, statements: 90 };
const at = (start, end = start) => ({ start: { line: start, column: 0 }, end: { line: end, column: 1 } });
// Istanbul's coverage-final.json for a file whose statement on lines 5-6 never ran.
const finalOf = (file) => ({
  [`/repo/packages/core/${file}`]: {
    path: `/repo/packages/core/${file}`,
    statementMap: { 0: at(1), 1: at(5, 6) }, s: { 0: 3, 1: 0 },
    branchMap: { 0: { locations: [at(2), at(3)] } }, b: { 0: [1, 2] },
    fnMap: { 0: { loc: at(1) } }, f: { 0: 1 },
  },
});
const judge = (overrides) => verdict({ status: 0, dir: 'packages/core', files: [FILE], floors: { [FILE]: FLOOR }, summary: summaryOf(FILE, met), final: finalOf(FILE), changed: () => new Set(), ...overrides });

describe('the floor verdict', () => {
  it('passes when vitest exits 0 and every floor is met', () => {
    const result = verdict({ status: 0, dir: 'packages/core', files: [FILE], floors: { [FILE]: FLOOR }, summary: summaryOf(FILE, met) });
    assert.equal(result.verdict, 'pass');
  });

  it('fails a missed floor whose changed lines no selected test runs, naming them', () => {
    const result = judge({ summary: summaryOf(FILE, missed), changed: () => new Set([6, 40]) });
    assert.equal(result.verdict, 'fail');
    assert.match(result.notes.join('\n'), /packages\/core\/src\/services\/signInWait\.ts: .*lines 90%.*floor 100%[\s\S]*changed lines no selected test runs: 6$/m);
  });

  it('leaves a changed line no selected test runs UNVERIFIED when the same tests missed that floor at the base by as much: other tests decide it (#308 round 5 F1, StartLedger line 238)', () => {
    const result = judge({ summary: summaryOf(FILE, missed), changed: () => new Set([6]), before: summaryOf(FILE, missed) });
    assert.equal(result.verdict, 'unverified');
    assert.match(result.notes.join('\n'), /signInWait\.ts: changed lines no selected test runs: 6; these tests missed the floor at the base too, so CI judges them over the whole suite$/m);
    // Still a FAIL when the change leaves more uncovered, or the same tests met the floor at the base, or no base ran.
    assert.equal(judge({ summary: summaryOf(FILE, missed), changed: () => new Set([6]), before: summaryOf(FILE, { ...missed, lines: 91, statements: 91 }) }).verdict, 'fail');
    assert.equal(judge({ summary: summaryOf(FILE, missed), changed: () => new Set([6]), before: summaryOf(FILE, met) }).verdict, 'fail');
    assert.equal(judge({ summary: summaryOf(FILE, missed), changed: () => new Set([6]), before: {} }).verdict, 'fail', 'not at the base');
  });

  it('leaves a floor missed on unchanged lines only UNVERIFIED: narrow selection misses some floors on code nobody changed', () => {
    const result = judge({ summary: summaryOf(FILE, missed), changed: () => new Set([1, 2, 3]) });
    assert.equal(result.verdict, 'unverified');
    assert.match(result.notes.join('\n'), /lines 90% \(floor 100%\)/);
  });

  it('fails a floor missed on unchanged lines when the same tests left more of it uncovered at the base (#308 F1: a change made line 144 unreachable)', () => {
    const count = (covered) => ({ total: 108, covered, skipped: 0, pct: Math.round(covered / 108 * 10000) / 100 });
    const at = (branches) => ({ [`/base/packages/core/${FILE}`]: { lines: metric(100), branches: count(branches), functions: metric(100), statements: metric(100) } });
    const tip = { [`/repo/packages/core/${FILE}`]: { lines: metric(100), branches: count(107), functions: metric(100), statements: metric(100) } };
    const result = judge({ floors: { [FILE]: { ...FLOOR, branches: 100 } }, summary: tip, changed: () => new Set([1]), before: at(108) });
    assert.equal(result.verdict, 'fail');
    assert.match(result.notes.join('\n'), /signInWait\.ts: the same tests leave more uncovered than at the base: branches 1 \(was 0\)/);
    assert.equal(judge({ floors: { [FILE]: { ...FLOOR, branches: 100 } }, summary: tip, changed: () => new Set([1]), before: at(107) }).verdict, 'unverified', 'no worse than the base');
    assert.equal(judge({ floors: { [FILE]: { ...FLOOR, branches: 100 } }, summary: tip, changed: () => new Set([1]), before: {} }).verdict, 'unverified', 'not at the base');
    const unloaded = { [`/base/packages/core/${FILE}`]: { lines: { total: 50, covered: 0, skipped: 0, pct: 0 }, branches: { total: 0, covered: 0, skipped: 0, pct: 100 }, functions: metric(0), statements: metric(0) } };
    assert.equal(judge({ floors: { [FILE]: { ...FLOOR, branches: 100 } }, summary: tip, changed: () => new Set([1]), before: unloaded }).verdict, 'unverified', 'the base run never loaded the file');
  });

  it('fails a floor the same tests met at the base and miss now, as many left uncovered: covered branches removed (#309 F1, piModels 20/26 to 18/24)', () => {
    const entry = (covered, total, pct) => ({ lines: metric(100), branches: { total, covered, skipped: 0, pct }, functions: metric(100), statements: metric(100) });
    const floors = { [FILE]: { ...FLOOR, branches: 76 } };
    const tip = { [`/repo/packages/core/${FILE}`]: entry(18, 24, 75) };
    const result = judge({ floors, summary: tip, changed: () => new Set([1]), before: { [`/base/packages/core/${FILE}`]: entry(20, 26, 76.92) } });
    assert.equal(result.verdict, 'fail');
    assert.match(result.notes.join('\n'), /signInWait\.ts: the same tests met the floor at the base and miss it now: branches 75% \(was 76\.92%\)/);
    assert.equal(judge({ floors, summary: tip, changed: () => new Set([1]), before: { [`/base/packages/core/${FILE}`]: entry(18, 24, 75) } }).verdict, 'unverified', 'missed at the base too');
  });

  it('leaves a raised floor the selected tests miss on unchanged lines UNVERIFIED, naming the raise: floors are set over the whole suite (#308 round 4 F1, PiAdapter 88.79% against 89%)', () => {
    const floors = { [FILE]: { ...FLOOR, lines: 100 } };
    const result = judge({ floors, summary: summaryOf(FILE, missed), changed: () => new Set(), raised: { [FILE]: ['lines'] } });
    assert.equal(result.verdict, 'unverified');
    assert.match(result.notes.join('\n'), /signInWait\.ts: its floor was raised or added since the base, and these tests alone miss it: lines 90% \(floor 100%\); CI judges it over the whole suite/);
    // Still a FAIL on changed lines no selected test runs, or when the same tests met it at the base.
    assert.equal(judge({ floors, summary: summaryOf(FILE, missed), changed: () => new Set([5]), raised: { [FILE]: ['lines'] } }).verdict, 'fail');
    assert.equal(judge({ floors, summary: summaryOf(FILE, missed), changed: () => new Set(), raised: { [FILE]: ['lines'] }, before: summaryOf(FILE, met) }).verdict, 'fail');
  });

  it('fails any nonzero vitest exit, floors met or not: vitest ran with the floors stripped, so a test failed or vitest erred (#285 F4)', () => {
    const result = judge({ status: 1 });
    assert.equal(result.verdict, 'fail');
    assert.match(result.notes.join('\n'), /a selected test failed or vitest reported an error; no floor judged/);
  });

  it('fails a requested file the summary lacks: vitest passes a floor it never judged (#285 F1)', () => {
    const result = judge({ summary: { total: { lines: metric('Unknown') } } });
    assert.equal(result.verdict, 'fail');
    assert.match(result.notes.join('\n'), /packages\/core\/src\/services\/signInWait\.ts: not in the coverage report, so its floor was not judged/);
  });

  it('fails a file whose summary says Unknown: an include that matched nothing', () => {
    const result = judge({ summary: summaryOf(FILE, { lines: 'Unknown', branches: 'Unknown', functions: 'Unknown', statements: 'Unknown' }) });
    assert.equal(result.verdict, 'fail');
    assert.match(result.notes.join('\n'), /not in the coverage report/);
  });

  it('fails when vitest wrote no summary at all', () => {
    assert.equal(judge({ summary: undefined }).verdict, 'fail');
  });

  it('reads Windows report keys, absolute with backslashes', () => {
    const win = (report) => Object.fromEntries(Object.entries(report).map(([key, value]) => [key === 'total' ? key : `C:\\a\\repo\\packages\\core\\${FILE.replaceAll('/', '\\')}`, value]));
    assert.equal(judge({ summary: win(summaryOf(FILE, met)) }).verdict, 'pass');
    const result = judge({ summary: win(summaryOf(FILE, missed)), final: win(finalOf(FILE)), changed: () => new Set([5]) });
    assert.equal(result.verdict, 'fail');
    assert.match(result.notes.join('\n'), /changed lines no selected test runs: 5$/m);
  });
});

describe('which tests judge a floor', () => {
  const STATUS = 'src/taskRow/status.ts';
  const select = (files, sources, changedTests = []) => selectTests({ files, changedTests }, Object.entries(sources));

  it('takes a test that imports the file, with or without an extension', () => {
    assert.deepEqual(select([FILE], {
      'src/services/__tests__/runnerReadiness.test.ts': "import { waitForSignIn } from '../signInWait';\n",
      'src/services/__tests__/other.test.ts': "import { x } from '../signInWait.js';\n",
      'src/__tests__/dynamic.test.ts': "const m = await import('../services/signInWait');\n",
      'src/services/__tests__/unrelated.test.ts': "import { y } from '../Session';\n",
    }), ['src/__tests__/dynamic.test.ts', 'src/services/__tests__/other.test.ts', 'src/services/__tests__/runnerReadiness.test.ts']);
  });

  it('takes a test that imports the file\'s directory or its index (#302 F1: taskRow tests import \'..\')', () => {
    assert.deepEqual(select([STATUS], {
      'src/taskRow/__tests__/row.test.ts': "import { renderRow } from '..';\n",
      'src/ui/__tests__/a.test.ts': "import { renderRow } from '../../taskRow';\n",
      'src/ui/__tests__/b.test.ts': "import { renderRow } from '../../taskRow/index';\n",
      'src/ui/__tests__/c.test.ts': "import { renderRow } from '../../taskRow/index.js';\n",
      'src/ui/__tests__/d.test.ts': "import { other } from '../../taskRowExtra';\n",
      'src/ui/__tests__/e.test.ts': "import { other } from '../../taskRow/view';\n",
    }), ['src/taskRow/__tests__/row.test.ts', 'src/ui/__tests__/a.test.ts', 'src/ui/__tests__/b.test.ts', 'src/ui/__tests__/c.test.ts']);
  });

  it('takes a test named after the file, even one that imports nothing of it', () => {
    assert.deepEqual(select([FILE], {
      'src/services/__tests__/signInWait.test.ts': "import { fake } from './fakes';\n",
      'src/services/__tests__/signInWait.timeout.test.ts': '',
      'src/services/__tests__/signInWaitList.test.ts': '',
    }), ['src/services/__tests__/signInWait.test.ts', 'src/services/__tests__/signInWait.timeout.test.ts']);
  });

  it('takes every touched test of the workspace', () => {
    assert.deepEqual(select([FILE], {
      'src/services/__tests__/Session.test.ts': "import { Session } from '../Session';\n",
    }, ['src/services/__tests__/Session.test.ts']), ['src/services/__tests__/Session.test.ts']);
  });

  it('leaves out e2e and enumeration tests that only import it, but not touched or named ones (#285 F6, #302 F6)', () => {
    assert.deepEqual(select([STATUS], {
      'src/services/__tests__/childRunLifecycle.continue.e2e.test.ts': "import { renderRow } from '../../taskRow';\n",
      'src/services/__tests__/heldConfigStart.enumeration.test.ts': "import { status } from '../../taskRow/status';\n",
      'src/services/__tests__/touched.e2e.test.ts': "import { status } from '../../taskRow/status';\n",
      'src/taskRow/__tests__/status.e2e.test.ts': '',
      'src/taskRow/__tests__/row.test.ts': "import { renderRow } from '..';\n",
    }, ['src/services/__tests__/touched.e2e.test.ts']), [
      'src/services/__tests__/touched.e2e.test.ts', 'src/taskRow/__tests__/row.test.ts', 'src/taskRow/__tests__/status.e2e.test.ts',
    ]);
  });
});

describe('which touched files have a floor', () => {
  const workspaces = [{ dir: 'packages/core' }, { dir: 'packages/ui' }];
  const floors = async (dir) => (dir === 'packages/core' ? { [FILE]: FLOOR } : {});
  const touched = (paths, exists = () => true) => touchedFloors(paths, workspaces, { floors, exists });

  it('finds a floored file from a Windows path, and the workspace\'s touched tests with it', async () => {
    assert.deepEqual(await touched([
      'packages\\core\\src\\services\\signInWait.ts',
      'packages/core/src/services/__tests__/runnerReadiness.test.ts',
      'packages/core/src/index.ts',
      'packages/ui/src/x.test.ts',
      'README.md',
    ]), [{
      dir: 'packages/core',
      files: [FILE],
      floors: { [FILE]: FLOOR },
      changedTests: ['src/services/__tests__/runnerReadiness.test.ts'],
    }]);
  });

  it('judges the floored files a touched or deleted test covers, the test unchanged or not (#308 F2)', async () => {
    const DELETED = 'packages/core/src/services/__tests__/signInWait.test.ts';
    const EDITED = 'packages/core/src/services/__tests__/runnerReadiness.test.ts';
    const texts = { [DELETED]: "import { fake } from './fakes';\n", [EDITED]: "import { waitForSignIn } from '../signInWait';\n" };
    const read = (file) => texts[file.replaceAll('\\', '/')];
    const exists = (file) => file.replaceAll('\\', '/') !== DELETED;
    assert.deepEqual(await touchedFloors([DELETED], workspaces, { floors, exists, read }), [{
      dir: 'packages/core', files: [FILE], floors: { [FILE]: FLOOR }, changedTests: [],
    }]);
    assert.deepEqual(await touchedFloors(['packages\\core\\src\\services\\__tests__\\runnerReadiness.test.ts'], workspaces, { floors, exists, read }), [{
      dir: 'packages/core', files: [FILE], floors: { [FILE]: FLOOR }, changedTests: ['src/services/__tests__/runnerReadiness.test.ts'],
    }]);
    assert.deepEqual(await touchedFloors(['packages/core/src/services/__tests__/Session.test.ts'], workspaces, { floors, exists, read: () => "import { S } from '../Session';\n" }), []);
  });

  it('judges the files whose floor a touched vitest.config.ts raised or added since the base, and not the rest (#309 F3)', async () => {
    const OTHER = 'src/a.ts';
    const NEW = 'src/b.ts';
    const now = async () => ({ [FILE]: { ...FLOOR, branches: 98 }, [OTHER]: FLOOR, [NEW]: FLOOR });
    const asked = [];
    const then = async (dir) => { asked.push(dir); return { [FILE]: FLOOR, [OTHER]: FLOOR }; };
    const found = await touchedFloors(['packages\\core\\vitest.config.ts'], workspaces, { floors: now, baseFloors: then, exists: () => true });
    assert.deepEqual(found, [{
      dir: 'packages/core', files: [FILE, NEW], floors: { [FILE]: { ...FLOOR, branches: 98 }, [NEW]: FLOOR }, changedTests: [],
      raised: { [FILE]: ['branches'], [NEW]: ['lines', 'branches', 'functions', 'statements'] },
    }]);
    assert.deepEqual(asked, ['packages/core']);
    assert.deepEqual(await touchedFloors(['packages/core/vitest.config.ts'], workspaces, { floors: now, baseFloors: now, exists: () => true }), [], 'no floor changed');
  });

  it('skips a deleted file and a file without a floor', async () => {
    assert.deepEqual(await touched(['packages/core/src/services/signInWait.ts', 'packages/core/src/index.ts'], (path) => !path.endsWith('signInWait.ts')), []);
    assert.deepEqual(await touched(['packages/ui/src/App.tsx']), []);
  });
});

describe('the floors in a workspace config', () => {
  it('reads core\'s floors, each with its four numbers', async () => {
    const floors = await floorsOf('packages/core');
    for (const file of [FILE, 'src/taskRow/status.ts']) {
      for (const key of ['lines', 'branches', 'functions', 'statements']) assert.equal(typeof floors[file]?.[key], 'number', `${file} ${key}`);
    }
    assert.ok(!('lines' in floors) && !('perFile' in floors));
  });

  it('has none for a workspace without a vitest config', async () => {
    assert.deepEqual(await floorsOf('scripts'), {});
  });

  it('reads a per-file `100: true` as four 100s, and refuses a negative threshold, which vitest reads as a count (#308 F7)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'floor-check-config-'));
    const config = (thresholds) => writeFileSync(join(dir, 'vitest.config.ts'), `export default { test: { coverage: { thresholds: ${thresholds} } } };\n`);
    try {
      config("{ 'src/a.ts': { 100: true, perFile: true }, 'src/b.ts': { 100: true, branches: 90 } }");
      const all = { lines: 100, branches: 100, functions: 100, statements: 100 };
      assert.deepEqual(await floorsOf(dir), { 'src/a.ts': all, 'src/b.ts': all });
      config("{ 'src/b.ts': { lines: -5 } }");
      await assert.rejects(floorsOf(dir), /floor "src\/b\.ts" sets lines to -5/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the floors of a workspace\'s config as it was at a ref, leaving no file behind (#309 F3)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'floor-check-config-'));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
    const config = (branches) => writeFileSync(join(repo, 'w', 'vitest.config.ts'),
      `import { shared } from '../shared';\nexport default { test: { coverage: { thresholds: { 'src/a.ts': { ...shared, branches: ${branches} } } } } };\n`);
    try {
      git('init', '-q');
      mkdirSync(join(repo, 'w'));
      writeFileSync(join(repo, 'shared.ts'), 'export const shared = { lines: 100 };\n');
      config(76);
      git('add', '.');
      git('commit', '-q', '-m', 'start');
      config(77);
      assert.deepEqual(await floorsAt('HEAD', 'w', { root: repo }), { 'src/a.ts': { lines: 100, branches: 76 } });
      assert.deepEqual(await floorsAt('HEAD', 'v', { root: repo }), {}, 'no config there');
      assert.equal(git('status', '--porcelain', '--untracked-files=all'), ' M w/vitest.config.ts\n');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('refuses a glob floor: it reads exact paths only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'floor-check-config-'));
    try {
      writeFileSync(join(dir, 'vitest.config.ts'), "export default { test: { coverage: { thresholds: { 'src/**/*.ts': { lines: 90 } } } } };\n");
      await assert.rejects(floorsOf(dir), /floor "src\/\*\*\/\*\.ts" is a glob/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the lines a change touched', () => {
  let repo;
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
  const write = (file, lines) => writeFileSync(join(repo, file), `${lines.join('\n')}\n`);
  const lines = (file, options) => changedLines(file, { cwd: repo, ...options });
  let start;

  before(() => {
    repo = mkdtempSync(join(tmpdir(), 'floor-check-git-'));
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    mkdirSync(join(repo, 'src'));
    write('src/a.ts', ['one', 'two', 'three', 'four', 'five']);
    git('add', '.');
    git('commit', '-q', '-m', 'start');
    start = git('rev-parse', 'HEAD').trim();
  });
  after(() => rmSync(repo, { recursive: true, force: true }));

  it('names a modified and an added line, against HEAD by default', () => {
    write('src/a.ts', ['one', 'TWO', 'three', 'four', 'five', 'six']);
    assert.deepEqual([...lines('src/a.ts')].sort(), [2, 6]);
  });

  it('names none for a pure deletion', () => {
    write('src/a.ts', ['one', 'two', 'four', 'five']);
    assert.deepEqual([...lines('src/a.ts')], []);
  });

  it('counts every line of an untracked file and of a staged new one as changed', () => {
    write('src/new.ts', ['x']);
    assert.equal(lines('src/new.ts').has(123), true);
    write('src/staged.ts', ['x', 'y']);
    git('add', 'src/staged.ts');
    assert.deepEqual([...lines('src/staged.ts')].sort(), [1, 2]);
  });

  it('diffs against --base after the change is committed', () => {
    write('src/a.ts', ['one', 'two', 'three', 'FOUR', 'five']);
    git('commit', '-q', '-am', 'change');
    assert.deepEqual([...lines('src/a.ts')], []);
    assert.deepEqual([...lines('src/a.ts', { base: start })], [4]);
  });

  it('leaves out blank and comment-only lines, which no coverage counts (#308 F4)', () => {
    write('src/a.ts', ['one', '  // a note', 'two', '', '  /* a', '   * block', '   */', 'three', 'four', 'x(); // code', 'five']);
    assert.deepEqual([...lines('src/a.ts', { base: start })].sort((a, b) => a - b), [10]);
  });
});

describe('the same selection at the base', () => {
  let repo;
  let start;
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
  const put = (file, text) => { mkdirSync(join(repo, file, '..'), { recursive: true }); writeFileSync(join(repo, file), text); };
  const found = { dir: 'w', files: ['src/a.ts'], floors: { 'src/a.ts': FLOOR }, changedTests: [] };

  before(() => {
    repo = mkdtempSync(join(tmpdir(), 'floor-check-base-'));
    git('init', '-q');
    put('w/src/a.ts', 'export const a = 1;\n');
    put('w/src/__tests__/a.test.ts', "import { a } from '../a';\n");
    put('w/src/__tests__/b.test.ts', "import { b } from '../b';\n");
    git('add', '.');
    git('commit', '-q', '-m', 'start');
    start = git('rev-parse', 'HEAD').trim();
    // Since then: the test that covered a.ts deleted, and a.ts changed.
    rmSync(join(repo, 'w/src/__tests__/a.test.ts'));
    put('w/src/a.ts', 'export const a = 2;\n');
    mkdirSync(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'node_modules', 'marker'), '');
  });
  after(() => rmSync(repo, { recursive: true, force: true }));

  it('runs the tests that select the file at the base, on the base\'s code with this tree\'s node_modules, and returns its summary (#308 F1, F2)', () => {
    const seen = [];
    const run = ({ dir, files, tests, reports }) => {
      // git archive writes CRLF under core.autocrlf=true, as on Windows CI (#308 round 4 F2).
      seen.push({ files, tests, code: readFileSync(join(dir, 'src/a.ts'), 'utf8').replaceAll('\r\n', '\n'), modules: existsSync(join(dir, '..', 'node_modules', 'marker')), dir });
      writeFileSync(join(reports, 'coverage-summary.json'), JSON.stringify(summaryOf('src/a.ts', met)));
      return 0;
    };
    assert.deepEqual(baselineAt(start, found, { root: repo, run, log: () => {} }), summaryOf('src/a.ts', met));
    assert.deepEqual(seen.map(({ dir: _dir, ...rest }) => rest), [{ files: ['src/a.ts'], tests: ['src/__tests__/a.test.ts'], code: 'export const a = 1;\n', modules: true }]);
    assert.equal(existsSync(seen[0].dir), false, 'the base tree is removed');
    assert.equal(existsSync(join(repo, 'node_modules', 'marker')), true, 'the shared node_modules survives the cleanup');
    assert.equal(readFileSync(join(repo, 'w/src/a.ts'), 'utf8'), 'export const a = 2;\n', 'the working tree is untouched');
    assert.match(git('worktree', 'list'), /^\S+\s+\S+ \[\S+\]\n$/, 'no worktree left registered');
  });

  it('removes the base tree and the reports when interrupted mid-run, then exits as the signal would (#309 F4)', () => {
    const proc = new EventEmitter();
    const exits = [];
    proc.exit = (code) => exits.push(code);
    removeScratchOnSignal(proc);
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
      const left = [];
      const run = ({ dir, reports }) => {
        proc.emit(signal);
        left.push(existsSync(dir), existsSync(reports));
        return 1;
      };
      runFloors(found, ['t.test.ts'], { run: ({ reports }) => { proc.emit(signal); left.push(existsSync(reports)); return 0; }, changed: () => new Set(), log: () => {} });
      baselineAt(start, found, { root: repo, run, log: () => {} });
      assert.deepEqual(left, [false, false, false], signal);
      assert.equal(exits.at(-1), code);
    }
    assert.equal(exits.length, 4);
  });

  // Git's GNU tar, first on PATH under CI's `shell: bash` on Windows, reads
  // `-C C:\...` as host C and fails: so no absolute path goes to tar (#308 round 3 F1).
  it('unpacks the base with no absolute path handed to tar, which Git\'s tar on Windows reads as a host', { skip: process.platform === 'win32' && 'a sh shim does not run there' }, () => {
    const bin = mkdtempSync(join(tmpdir(), 'floor-check-tar-'));
    const real = execFileSync('sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'tar'), `#!/bin/sh\nfor a; do case "$a" in /*) echo "tar: $a: Cannot connect" >&2; exit 2;; esac; done\nexec ${real} "$@"\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      const run = ({ reports }) => { writeFileSync(join(reports, 'coverage-summary.json'), JSON.stringify(summaryOf('src/a.ts', met))); return 0; };
      assert.deepEqual(baselineAt(start, found, { root: repo, run, log: () => {} }), summaryOf('src/a.ts', met));
    } finally {
      process.env.PATH = PATH;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('has no summary when the base run fails, or lacks the file or any test of it', () => {
    const run = ({ reports }) => { writeFileSync(join(reports, 'coverage-summary.json'), '{}'); return 1; };
    assert.equal(baselineAt(start, found, { root: repo, run, log: () => {} }), undefined);
    const never = () => { throw new Error('ran'); };
    assert.equal(baselineAt(start, { ...found, files: ['src/b.ts'] }, { root: repo, run: never, log: () => {} }), undefined);
    assert.equal(baselineAt('no-such-ref', found, { root: repo, run: never, log: () => {} }), undefined);
  });
});

describe('one workspace\'s run', () => {
  const found = { dir: 'packages/core', files: [FILE], floors: { [FILE]: FLOOR }, changedTests: [] };
  // A fake vitest: writes the reports a real one would, and exits with `status`.
  const fake = (status, summary, final = finalOf(FILE)) => {
    const calls = [];
    const run = ({ reports, ...rest }) => {
      calls.push({ reports, ...rest });
      if (summary) writeFileSync(join(reports, 'coverage-summary.json'), JSON.stringify(summary));
      writeFileSync(join(reports, 'coverage-final.json'), JSON.stringify(final));
      return status;
    };
    return { run, calls };
  };
  const quiet = { log: () => {} };

  it('passes on a clean exit with the floor met, asking vitest for those tests and that file alone', () => {
    const { run, calls } = fake(0, summaryOf(FILE, met));
    assert.equal(runFloors(found, ['src/services/__tests__/signInWait.test.ts'], { run, changed: () => new Set(), ...quiet }), 'pass');
    assert.deepEqual(calls.map(({ dir, files, tests }) => ({ dir, files, tests })), [{ dir: 'packages/core', files: [FILE], tests: ['src/services/__tests__/signInWait.test.ts'] }]);
    assert.equal(existsSync(calls[0].reports), false, 'the reports are removed');
  });

  it('fails a nonzero exit even with every floor met, and says no floor was judged (#302 F2)', () => {
    const messages = [];
    const { run } = fake(1, summaryOf(FILE, met));
    assert.equal(runFloors(found, ['t.test.ts'], { run, changed: () => new Set(), log: (line) => messages.push(line) }), 'fail');
    assert.match(messages.join('\n'), /no floor judged/);
  });

  it('fails a missed floor on changed lines, and leaves one on unchanged lines UNVERIFIED', () => {
    assert.equal(runFloors(found, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => new Set([5]), ...quiet }), 'fail');
    assert.equal(runFloors(found, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => new Set([9]), ...quiet }), 'unverified');
  });

  it('asks for the base run only for a floor left UNVERIFIED, and fails one the base\'s run covered better (#308 F1)', () => {
    const asked = [];
    const baseline = (files) => { asked.push(files); return summaryOf(FILE, met); };
    assert.equal(runFloors(found, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => new Set([9]), baseline, ...quiet }), 'fail');
    assert.deepEqual(asked, [[FILE]]);
    assert.equal(runFloors(found, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => new Set([9]), baseline: () => summaryOf(FILE, missed), ...quiet }), 'unverified');
    assert.equal(runFloors(found, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => new Set([9]), baseline: () => undefined, ...quiet }), 'unverified', 'no base run');
    runFloors(found, ['t.test.ts'], { run: fake(0, summaryOf(FILE, met)).run, changed: () => new Set(), baseline, ...quiet });
    runFloors(found, ['t.test.ts'], { run: fake(1, summaryOf(FILE, missed)).run, changed: () => new Set([5]), baseline, ...quiet });
    assert.equal(asked.length, 1, 'a PASS or a failed test needs no base run');
  });

  it('asks the base run for a changed line no selected test runs, and leaves it UNVERIFIED when the same tests missed the floor there by as much (#308 round 5 F1)', () => {
    const asked = [];
    const messages = [];
    const baseline = (files) => { asked.push(files); return summaryOf(FILE, missed); };
    assert.equal(runFloors(found, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => new Set([5]), baseline, log: (line) => messages.push(line) }), 'unverified');
    assert.deepEqual(asked, [[FILE]]);
    assert.match(messages.join('\n'), /changed lines no selected test runs: 5; these tests missed the floor at the base too/);
    assert.equal(runFloors(found, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => new Set([5]), baseline: () => summaryOf(FILE, met), ...quiet }), 'fail', 'met at the base');
    assert.equal(runFloors(found, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => new Set([5]), baseline: () => undefined, ...quiet }), 'fail', 'no base run');
  });

  it('runs vitest under core\'s own config with the floors stripped and coverage narrowed to the file', async () => {
    const reports = mkdtempSync(join(tmpdir(), 'floor-check-scratch-'));
    try {
      const config = join(reports, 'vitest.config.mjs');
      writeFileSync(config, scratchConfig({ dir: 'packages/core', files: [FILE], reports }));
      const { loadConfigFromFile } = await import('vite');
      const { config: loaded } = await loadConfigFromFile({ command: 'serve', mode: 'test' }, config, undefined, 'silent');
      const resolved = typeof loaded === 'function' ? await loaded({ command: 'serve', mode: 'test' }) : loaded;
      const { coverage } = resolved.test;
      assert.equal(coverage.thresholds, undefined);
      assert.deepEqual(coverage.include, [FILE]);
      assert.equal(coverage.reportsDirectory, reports);
      assert.equal(coverage.enabled, true);
      assert.ok(coverage.reporter.includes('json-summary') && coverage.reporter.includes('json'));
      assert.ok(coverage.exclude.includes('**/__tests__/**'), 'core\'s own coverage settings stay');
      assert.deepEqual(resolved.test.include, ['src/**/*.test.ts']);
      assert.equal(resolved.test.setupFiles.length, 1, 'the shared setup stays');
    } finally {
      rmSync(reports, { recursive: true, force: true });
    }
  });

  it('asks the base run for a raised floor the tests miss on unchanged lines, and leaves it UNVERIFIED when the base missed it too (#308 round 4 F1)', () => {
    const asked = [];
    const baseline = (files) => { asked.push(files); return summaryOf(FILE, missed); };
    assert.equal(runFloors({ ...found, raised: { [FILE]: ['lines'] } }, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => new Set(), baseline, ...quiet }), 'unverified');
    assert.deepEqual(asked, [[FILE]]);
  });

  it('leaves a new file UNVERIFIED when its tests miss lines another file\'s tests may run: its floor was added since the base, and a file of the workspace imports it (#333 round 6 F1, wholeNumber)', () => {
    const fresh = { ...found, raised: { [FILE]: ['lines', 'branches', 'functions', 'statements'] } };
    const every = { has: () => true };
    const importer = () => [['src/services/maxParallel.ts', "import { isCount } from './signInWait';\n"]];
    const messages = [];
    for (const baseline of [() => undefined, () => ({})]) {
      assert.equal(runFloors(fresh, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => every, baseline, modules: importer, log: (line) => messages.push(line) }), 'unverified');
    }
    assert.match(messages.join('\n'), /signInWait\.ts: changed lines no selected test runs: 5, 6; .*files of the workspace import it, so CI judges it over the whole suite$/m);
    // Still a FAIL when no other file imports it, or a missed floor was not raised.
    assert.equal(runFloors(fresh, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => every, modules: () => [], ...quiet }), 'fail', 'no importer');
    assert.equal(runFloors({ ...found, raised: { [FILE]: ['lines'] } }, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => every, modules: importer, ...quiet }), 'fail', 'statements not raised');
  });

  it('fails a new file whose only importer is its own test: a test file is no importer whose tests may run its lines (#333 final check F1, wholeNumber)', () => {
    const fresh = { ...found, raised: { [FILE]: ['lines', 'branches', 'functions', 'statements'] } };
    const own = () => [['src/services/__tests__/signInWait.test.ts', "import { isCount } from '../signInWait';\n"]];
    const messages = [];
    assert.equal(runFloors(fresh, ['src/services/__tests__/signInWait.test.ts'], { run: fake(0, summaryOf(FILE, missed)).run, changed: () => ({ has: () => true }), modules: own, log: (line) => messages.push(line) }), 'fail');
    assert.doesNotMatch(messages.join('\n'), /files of the workspace import it/);
  });

  it('fails a missed floor when vitest left no line report to name the lines by', () => {
    assert.equal(runFloors(found, ['t.test.ts'], { run: fake(0, summaryOf(FILE, missed), {}).run, changed: () => new Set([5]), ...quiet }), 'fail');
  });

  it('fails when vitest left no summary', () => {
    assert.equal(runFloors(found, ['t.test.ts'], { run: fake(0, undefined).run, changed: () => new Set(), ...quiet }), 'fail');
  });
});

describe('npm run test:floors', () => {
  const PATH = `packages/core/${FILE}`;
  const start = (args, deps = {}) => {
    const out = [];
    const calls = [];
    const status = main(args, {
      log: (line) => out.push(line),
      workspaces: [{ dir: 'packages/core' }],
      uncommitted: () => [PATH],
      since: () => [PATH],
      floors: async () => ({ [FILE]: FLOOR }),
      exists: () => true,
      sources: () => [['src/services/__tests__/signInWait.test.ts', ''], ['src/services/__tests__/other.test.ts', '']],
      run: ({ reports, ...rest }) => {
        calls.push(rest);
        writeFileSync(join(reports, 'coverage-summary.json'), JSON.stringify(summaryOf(FILE, met)));
        return 0;
      },
      changed: () => new Set(),
      baseline: () => undefined,
      ...deps,
    });
    return status.then((code) => ({ code, out: out.join('\n'), calls }));
  };

  it('with nothing uncommitted and no --base, asks for --base instead of finding no floor (#302 F5)', async () => {
    const { code, out, calls } = await start([], { uncommitted: () => [] });
    assert.equal(code, 1);
    assert.match(out, /Nothing uncommitted: pass --base=<the commit you started from>/);
    assert.doesNotMatch(out, /No touched file has a coverage floor/);
    assert.deepEqual(calls, []);
  });

  it('says so and passes when no touched file has a floor', async () => {
    const { code, out, calls } = await start([], { uncommitted: () => ['packages/core/src/index.ts', 'README.md'] });
    assert.equal(code, 0);
    assert.match(out, /No touched file has a coverage floor: nothing to check\./);
    assert.deepEqual(calls, []);
  });

  it('runs the selected tests and passes a met floor', async () => {
    const { code, out, calls } = await start([]);
    assert.equal(code, 0);
    assert.deepEqual(calls, [{ dir: 'packages/core', files: [FILE], tests: ['src/services/__tests__/signInWait.test.ts'] }]);
    assert.match(out, /floors in packages\/core: PASS/);
  });

  it('is UNVERIFIED, exit 0, when no test reaches the file: an empty filter would run the whole suite', async () => {
    const { code, out, calls } = await start([], { sources: () => [] });
    assert.equal(code, 0);
    assert.deepEqual(calls, []);
    assert.match(out, /floors in packages\/core: UNVERIFIED \(no test file reaches them\)/);
    assert.match(out, /CI judges/);
  });

  it('fails a floored file no test reaches any more when the base\'s selection covered it: its only test deleted (#309 F2)', async () => {
    const TEST = 'packages/core/src/services/__tests__/signInWait.test.ts';
    const asked = [];
    const { code, out, calls } = await start([], {
      uncommitted: () => [TEST],
      exists: (file) => file !== TEST,
      show: () => '',
      sources: () => [],
      baseline: (base, found) => { asked.push([base, found.files]); return summaryOf(FILE, met); },
    });
    assert.equal(code, 1);
    assert.deepEqual(calls, []);
    assert.deepEqual(asked, [['HEAD', [FILE]]]);
    assert.match(out, /packages\/core\/src\/services\/signInWait\.ts: no test file reaches it now; at the base its tests covered 100 of 100 lines/);
    assert.match(out, /floors in packages\/core: FAIL/);
  });

  it('fails a floor raised or added since the base that no file of the workspace imports: it reads 0% (#308 round 3 F2)', async () => {
    const PROBE = 'src/utils/floorProbe.ts';
    const floors = async () => ({ [FILE]: FLOOR, [PROBE]: FLOOR });
    const added = await start([], {
      uncommitted: () => ['packages/core/vitest.config.ts', `packages/core/${PROBE}`],
      floors,
      floorsThen: async () => ({ [FILE]: FLOOR }),
      sources: () => [],
      modules: () => [[PROBE, 'export const probe = 1;\n'], ['src/utils/user.ts', "import { a } from './floorProbeKit';\n"]],
      show: () => undefined,
    });
    assert.equal(added.code, 1);
    assert.match(added.out, /packages\/core\/src\/utils\/floorProbe\.ts: no test file reaches it, no file of the workspace imports it, and its floor was raised or added since the base: it reads 0% against it/);
    assert.match(added.out, /floors in packages\/core: FAIL/);
    // Imported by another file of the workspace, its tests may reach it through that one: UNVERIFIED,
    // as CI reads piRepoConfig.ts through PiAdapter's tests (#308 round 4 F1).
    for (const importer of ["import { probe } from './floorProbe';\n", "export * from '../utils';\n"]) {
      const imported = await start([], {
        uncommitted: () => ['packages/core/vitest.config.ts', `packages/core/${PROBE}`],
        floors,
        floorsThen: async () => ({ [FILE]: FLOOR }),
        sources: () => [],
        modules: () => [[PROBE, "import { x } from './floorProbe';\n"], [importer.includes('../utils') ? 'src/adapters/index.ts' : 'src/utils/user.ts', importer]],
        show: () => undefined,
      });
      assert.equal(imported.code, 0, importer);
      assert.match(imported.out, /packages\/core\/src\/utils\/floorProbe\.ts: no test file selects it, and its floor was raised or added since the base; files of the workspace import it, so CI judges it over the whole suite/);
      assert.match(imported.out, /floors in packages\/core: UNVERIFIED/);
    }
    // A file whose floor is unchanged, no test reaching it, stays UNVERIFIED: tests elsewhere may load it.
    const old = await start([], { uncommitted: () => [`packages/core/${PROBE}`], floors, sources: () => [], show: () => 'export {};\n' });
    assert.equal(old.code, 0);
    assert.match(old.out, /UNVERIFIED \(no test file reaches them\)/);
  });

  it('names touched fixtures and kits as unchecked, UNVERIFIED with CI the gate, not "nothing to check" (#308 round 3 F3)', async () => {
    const FIXTURE = 'packages/core/src/services/__tests__/fixtures/pi/list-models-none.txt';
    const KIT = 'packages\\core\\src\\services\\__tests__\\sessionTestKit.ts';
    const { code, out, calls } = await start([], { uncommitted: () => [FIXTURE, KIT, 'packages/core/src/index.ts'], floors: async () => ({}) });
    assert.equal(code, 0);
    assert.deepEqual(calls, []);
    assert.match(out, /UNVERIFIED: test inputs that are not tests are not checked; CI is the gate: packages\/core\/src\/services\/__tests__\/fixtures\/pi\/list-models-none\.txt, packages\/core\/src\/services\/__tests__\/sessionTestKit\.ts/);
    assert.doesNotMatch(out, /nothing to check/);
    assert.doesNotMatch(out, /PASS/);
    // Beside a floor it does judge, the fixture is still named.
    const mixed = await start([], { uncommitted: () => [PATH, FIXTURE] });
    assert.match(mixed.out, /floors in packages\/core: PASS/);
    assert.match(mixed.out, /UNVERIFIED: test inputs that are not tests are not checked; CI is the gate: packages\/core\/src\/services\/__tests__\/fixtures\/pi\/list-models-none\.txt/);
  });

  it('judges a floor raised in vitest.config.ts alone, against the config at the base (#309 F3)', async () => {
    const asked = [];
    const { calls } = await start(['--base=abc123'], {
      since: () => ['packages/core/vitest.config.ts'],
      floorsThen: async (ref, dir) => { asked.push([ref, dir]); return { [FILE]: { ...FLOOR, branches: 90 } }; },
    });
    assert.deepEqual(asked, [['abc123', 'packages/core']]);
    assert.deepEqual(calls.map((call) => call.files), [[FILE]]);
  });

  it('exits 1 on a FAIL', async () => {
    const { code, out } = await start([], { run: () => 1 });
    assert.equal(code, 1);
    assert.match(out, /floors in packages\/core: FAIL/);
  });

  it('takes the paths changed since --base, and judges lines against it', async () => {
    const asked = [];
    const { code } = await start(['--base=abc123'], {
      uncommitted: () => [],
      since: (base) => { asked.push(['since', base]); return [PATH]; },
      run: ({ reports }) => {
        writeFileSync(join(reports, 'coverage-summary.json'), JSON.stringify(summaryOf(FILE, missed)));
        writeFileSync(join(reports, 'coverage-final.json'), JSON.stringify(finalOf(FILE)));
        return 0;
      },
      changed: (file, options) => { asked.push(['changed', file, options.base]); return new Set([5]); },
    });
    assert.equal(code, 1);
    assert.deepEqual(asked, [['since', 'abc123'], ['changed', PATH, 'abc123']]);
  });

  it('judges only the files named on the command line', async () => {
    const { calls } = await start(['packages/core/src/services/other.ts', PATH], { uncommitted: () => ['packages/core/src/services/other.ts', PATH] });
    assert.deepEqual(calls.map((call) => call.files), [[FILE]]);
  });

  it('fails a deleted test\'s floored file whose coverage the base\'s selection had, reading the test from HEAD (#308 F2)', async () => {
    const TEST = 'packages/core/src/services/__tests__/signInWait.test.ts';
    const asked = [];
    const { code, out } = await start([], {
      uncommitted: () => [TEST],
      exists: (file) => file !== TEST,
      show: (ref, file) => { asked.push(['show', ref, file]); return ''; },
      sources: () => [['src/services/__tests__/other.test.ts', "import { w } from '../signInWait';\n"]],
      run: ({ reports }) => { writeFileSync(join(reports, 'coverage-summary.json'), JSON.stringify(summaryOf(FILE, missed))); writeFileSync(join(reports, 'coverage-final.json'), JSON.stringify(finalOf(FILE))); return 0; },
      baseline: (base, found) => { asked.push(['baseline', base, found.files]); return summaryOf(FILE, met); },
    });
    assert.equal(code, 1);
    assert.deepEqual(asked, [['show', 'HEAD', TEST], ['baseline', 'HEAD', [FILE]]]);
    assert.match(out, /the same tests leave more uncovered than at the base: lines 10 \(was 0\)/);
  });

  it('refuses a named file with no uncommitted change and no --base: against HEAD it has no changed line (#308 F3)', async () => {
    const { code, out, calls } = await start([PATH], { uncommitted: () => [] });
    assert.equal(code, 1);
    assert.match(out, /packages\/core\/src\/services\/signInWait\.ts has no uncommitted change: .*--base=<the commit you started from>/);
    assert.deepEqual(calls, []);
    assert.equal((await start([PATH, '--base=abc123'], { uncommitted: () => [] })).calls.length, 1, 'with --base it runs');
  });

  it('refuses --base that npm took for itself, given without `--` (#308 F5)', async () => {
    const { code, out, calls } = await start([], { env: { npm_config_base: 'abc123' } });
    assert.equal(code, 1);
    assert.match(out, /npm run test:floors -- --base=abc123/);
    assert.deepEqual(calls, []);
  });

  it('refuses an unknown flag, `--base` without `=`, and a named path that does not exist (#308 F6)', async () => {
    for (const [args, message] of [
      [['--bse=abc123'], /unknown argument --bse=abc123/],
      [['--base', 'abc123'], /unknown argument --base: .*--base=<ref>/],
      [['--base='], /unknown argument --base=: .*--base=<ref>/],
      [['packages/core/src/services/signInWai.ts'], /no such file: packages\/core\/src\/services\/signInWai\.ts/],
    ]) {
      const { code, out, calls } = await start(args, { exists: (file) => !file.includes('signInWai.ts') });
      assert.equal(code, 1, args.join(' '));
      assert.match(out, message);
      assert.deepEqual(calls, []);
    }
  });

  it('reads a named path from the folder it was run in, else from the root (#308 F6, F8)', async () => {
    const root = join(tmpdir(), 'repo');
    const exists = (file) => resolve(root, file) === resolve(root, PATH);
    for (const [from, arg] of [[join(root, 'packages', 'core'), FILE], [join(root, 'scripts'), PATH], [root, PATH]]) {
      const { code, calls } = await start([arg], { root, from, exists });
      assert.equal(code, 0, `${arg} from ${from}`);
      assert.deepEqual(calls.map((call) => call.files), [[FILE]], `${arg} from ${from}`);
    }
  });
});
