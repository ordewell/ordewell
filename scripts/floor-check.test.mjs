import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { changedLines, floorsOf, main, runFloors, scratchConfig, selectTests, touchedFloors, verdict } from './floor-check.mjs';

const FILE = 'src/services/signInWait.ts';
const FLOOR = { lines: 100, branches: 97, functions: 100, statements: 100 };
const metric = (pct) => ({ total: 10, covered: 10, skipped: 0, pct });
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

  it('leaves a floor missed on unchanged lines only UNVERIFIED: narrow selection misses some floors on code nobody changed', () => {
    const result = judge({ summary: summaryOf(FILE, missed), changed: () => new Set([1, 2, 3]) });
    assert.equal(result.verdict, 'unverified');
    assert.match(result.notes.join('\n'), /lines 90% \(floor 100%\)/);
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
    const { calls } = await start(['packages/core/src/services/other.ts', PATH], { uncommitted: () => [] });
    assert.deepEqual(calls.map((call) => call.files), [[FILE]]);
  });
});
