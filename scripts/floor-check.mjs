#!/usr/bin/env node
// npm run test:floors: judges the per-file coverage floors of the files you
// changed, from their own tests alone, and says PASS, FAIL or UNVERIFIED.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path, { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readWorkspaces, uncommittedPaths } from './change-scope.mjs';

const METRICS = ['lines', 'branches', 'functions', 'statements'];
// The thresholds keys that are settings, not files.
const SETTINGS = new Set([...METRICS, 'perFile', 'autoUpdate', '100']);
const slashes = (file) => file.replaceAll('\\', '/');
const isTest = (file) => /\.test\.tsx?$/.test(file);
// A test's input that is not itself a test, a fixture or a kit: not checked here (#308 round 3 F3).
const isInput = (file) => !isTest(file) && /(^|\/)(__tests__|fixtures)\//.test(file);

// The scratch files and folders this run has made and not yet removed.
const scratches = new Set();
const scratch = (made) => { scratches.add(made); return made; };
const release = (made) => { rmSync(made, { recursive: true, force: true }); scratches.delete(made); };

/**
 * Removes this run's scratch files and folders when it is interrupted, then
 * exits as the signal would have: a finally block never runs then (#309 F4).
 */
export function removeScratchOnSignal(proc = process) {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    proc.on(signal, () => {
      for (const made of [...scratches]) release(made);
      proc.exit(code);
    });
  }
}

/**
 * The per-file floors in a workspace's vitest.config.ts, keyed by
 * workspace-relative path, read through vite as vitest reads them.
 */
export async function floorsOf(dir, name = 'vitest.config.ts') {
  const config = path.resolve(dir, name);
  if (!existsSync(config)) return {};
  const { loadConfigFromFile } = await import('vite');
  const loaded = await loadConfigFromFile({ command: 'serve', mode: 'test' }, config, path.resolve(dir), 'silent');
  const floors = {};
  for (const [key, value] of Object.entries(loaded?.config.test?.coverage?.thresholds ?? {})) {
    if (SETTINGS.has(key)) continue;
    if (/[*?{}[\]()!]/.test(key)) throw new Error(`${dir}/vitest.config.ts: floor "${key}" is a glob; test:floors reads exact paths only`);
    // `100: true` sets all four to 100, as vitest reads it (#308 F7).
    floors[key] = Object.fromEntries(METRICS.filter((metric) => value[100] === true || typeof value[metric] === 'number')
      .map((metric) => [metric, value[100] === true ? 100 : value[metric]]));
    for (const [metric, floor] of Object.entries(floors[key])) {
      if (floor < 0) throw new Error(`${dir}/vitest.config.ts: floor "${key}" sets ${metric} to ${floor}, a count of uncovered items; test:floors reads percentages only`);
    }
  }
  return floors;
}

/**
 * The per-file floors of a workspace's vitest.config.ts at `ref`: its text
 * there, read beside the current one so its relative imports resolve, and
 * removed after. None where it had no config.
 */
export async function floorsAt(ref, dir, { root = '.' } = {}) {
  const { status, stdout } = spawnSync('git', ['show', `${ref}:${dir}/vitest.config.ts`], { cwd: root, encoding: 'utf8', maxBuffer: 2 ** 28 });
  if (status !== 0) return {};
  const name = `vitest.config.floors-${process.pid}-${Date.now().toString(36)}.ts`;
  const file = scratch(path.resolve(root, dir, name));
  try {
    writeFileSync(file, stdout);
    return await floorsOf(path.resolve(root, dir), name);
  } finally {
    release(file);
  }
}

/**
 * The touched files that have a floor, by workspace, with that workspace's
 * touched tests, and the floored files a touched or deleted test covers: a
 * change to tests alone can lower a floor too (#308 F2). Paths are
 * repository-relative, in either separator; `read(path)` is a test's text,
 * from the working tree or, once deleted, from the base. A deleted source file
 * has nothing to judge. A touched vitest.config.ts brings in each file whose
 * floor it raised or added since `baseFloors(dir)`, named in `raised` (#309 F3).
 */
export async function touchedFloors(paths, workspaces, {
  floors = floorsOf, baseFloors = async () => ({}), exists = existsSync, read = () => undefined,
} = {}) {
  const found = [];
  for (const { dir } of workspaces) {
    const mine = paths.map(slashes).filter((file) => file.startsWith(`${dir}/`)).map((file) => file.slice(dir.length + 1));
    if (!mine.length) continue;
    const present = mine.filter((file) => exists(`${dir}/${file}`));
    const all = await floors(dir);
    const tests = mine.filter(isTest).map((test) => [test, read(`${dir}/${test}`) ?? '']);
    const covered = Object.keys(all).filter((file) => exists(`${dir}/${file}`) && selectTests({ files: [file] }, tests).length);
    // A floor raised or added in the config since the base (#309 F3).
    const then = mine.includes('vitest.config.ts') ? await baseFloors(dir) : all;
    const raised = Object.fromEntries(Object.keys(all).filter((file) => exists(`${dir}/${file}`))
      .map((file) => [file, METRICS.filter((metric) => (all[file][metric] ?? 0) > (then[file]?.[metric] ?? 0))])
      .filter(([, metrics]) => metrics.length));
    const files = [...new Set([...present.filter((file) => Object.hasOwn(all, file)), ...covered, ...Object.keys(raised)])];
    if (files.length) {
      found.push({
        dir, files, floors: Object.fromEntries(files.map((file) => [file, all[file]])), changedTests: present.filter(isTest),
        ...(Object.keys(raised).length && { raised }),
      });
    }
  }
  return found;
}

/** The summary entry for a workspace file: the report's keys are absolute, in the host's separators. */
const entryOf = (report, dir, file) => Object.entries(report ?? {})
  .find(([name]) => slashes(name).endsWith(`/${dir}/${file}`))?.[1];

const IMPORTS = /(?:from\s+|import\(\s*|import\s+)['"](\.[^'"]*)['"]/g;
const stem = (file) => file.replace(/\.(js|ts|tsx|mjs)$/, '');

// Slow and wide: an e2e file takes minutes, an enumeration one gigabytes (#285 F6, #302 F6).
const HEAVY = /\.(enumeration|e2e)\.test\.tsx?$/;

/**
 * The test files that judge `files`: every touched test, each named after one
 * of them, and each that imports one of them or the directory that holds one
 * (`'..'`, `'../taskRow'`, `'../taskRow/index'`), but no e2e or enumeration
 * test only for importing it. `sources` is [workspace-relative path, text] pairs.
 */
export function selectTests({ files, changedTests = [] }, sources) {
  const wanted = new Set(files.map(stem));
  const dirs = new Set(files.map((file) => posix.dirname(file)));
  const names = files.map((file) => `${posix.basename(stem(file))}.`);
  const selected = new Set(changedTests);
  for (const [test, text] of sources) {
    const named = names.some((name) => posix.basename(test).startsWith(name));
    const reaches = !HEAVY.test(test) && [...text.matchAll(IMPORTS)].some(([, specifier]) => {
      const target = stem(posix.join(posix.dirname(test), specifier)).replace(/\/index$/, '');
      return wanted.has(target) || dirs.has(target);
    });
    if (named || reaches) selected.add(test);
  }
  return [...selected].sort();
}

// An untracked file: every line of it is new.
const EVERY_LINE = { has: () => true };

// A line no coverage counts: blank, or a comment with no code after it.
const NO_CODE = /^\s*(?:$|\/\/|(?:\/\*|\*)(?!.*\*\/\s*\S))/;

/**
 * The lines of `file` (repository-relative) that differ from `base`, in the
 * working tree, but for blank and comment-only ones (#308 F4). A pure
 * deletion adds none; an untracked file is all new.
 */
export function changedLines(file, { base = 'HEAD', cwd = '.' } = {}) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  if (!git('ls-files', '--', file)) return EVERY_LINE;
  const lines = new Set();
  let line = 0;
  for (const text of git('diff', '-U0', '--no-ext-diff', '--no-color', base, '--', file).split('\n')) {
    const hunk = /^@@ -\S+ \+(\d+)/.exec(text);
    if (hunk) line = Number(hunk[1]);
    else if (line && text.startsWith('+')) {
      if (!NO_CODE.test(text.slice(1))) lines.add(line);
      line++;
    }
  }
  return lines;
}

/** The lines of a coverage-final.json entry that hold a statement, branch or function no test ran. */
export function uncoveredLines(data) {
  const lines = new Set();
  const add = ({ start, end }) => { for (let n = start.line; n <= end.line; n++) lines.add(n); };
  for (const [id, hits] of Object.entries(data.s)) if (!hits) add(data.statementMap[id]);
  for (const [id, hits] of Object.entries(data.b)) hits.forEach((n, i) => { if (!n) add(data.branchMap[id].locations[i]); });
  for (const [id, hits] of Object.entries(data.f)) if (!hits) add(data.fnMap[id].loc);
  return lines;
}

/** How many of a metric's items a summary entry leaves uncovered. */
const uncovered = (entry, key) => entry[key].total - entry[key].covered;

/**
 * Judges one vitest run from its exit status and coverage reports. vitest runs
 * with the floors stripped, so a nonzero exit is a failed test or an error.
 * `before` is the summary of the same selection at the base, if one ran: a
 * floor missed on unchanged lines fails when those tests leave more of the
 * file uncovered than they did there, as when a change makes old code
 * unreachable (#308 F1), or met the floor there and miss it now (#309 F1).
 * `raised` names, by file, the metrics whose floor the config raised since
 * the base: a miss on one of those is named, and judged as any other, since
 * floors are set over the whole suite (#309 F3, #308 round 4 F1). A changed
 * line these tests miss fails unless the base shows they missed the floor there
 * by as much, where other tests decide it (#308 round 5 F1); `needsBase` says
 * the base's run may yet clear every FAIL. A file the base has no entry for,
 * every missed floor raised or added since, that a file other than a test
 * imports, is left to the whole suite as untested() leaves it (#333 round 6
 * F1, final check F1); `modules()` is the workspace's code files.
 */
export function verdict({ status, dir, files, floors, raised = {}, summary, final, changed, before, modules = () => [] }) {
  if (status !== 0) {
    return {
      verdict: 'fail',
      notes: [`${dir}: a selected test failed or vitest reported an error; no floor judged`
        + ' (a failure on `listen EPERM` in a sandbox leaves the floor to CI)'],
    };
  }
  const notes = [];
  const outcomes = [];
  let pending = 0;
  for (const file of files) {
    const entry = entryOf(summary, dir, file);
    if (!METRICS.every((key) => typeof entry?.[key]?.pct === 'number')) {
      notes.push(`${dir}/${file}: not in the coverage report, so its floor was not judged`);
      outcomes.push('fail');
      continue;
    }
    const missed = METRICS.filter((key) => entry[key].pct < floors[file][key]);
    if (!missed.length) { outcomes.push('pass'); continue; }
    notes.push(`${dir}/${file}: ${missed.map((key) => `${key} ${entry[key].pct}% (floor ${floors[file][key]}%)`).join(', ')}`);
    // A floor raised since the base is set at what the whole suite reads, so
    // these tests alone may miss it: named, and judged as any other below (#308 round 4 F1).
    const rose = missed.filter((key) => raised[file]?.includes(key));
    if (rose.length) notes.push(`${dir}/${file}: its floor was raised or added since the base, and these tests alone miss it: ${rose.map((key) => `${key} ${entry[key].pct}% (floor ${floors[file][key]}%)`).join(', ')}; CI judges it over the whole suite`);
    const data = entryOf(final, dir, file);
    if (!data) {
      notes.push(`${dir}/${file}: no line report, so the lines it misses are unknown`);
      outcomes.push('fail');
      continue;
    }
    const mine = changed(`${dir}/${file}`);
    const own = [...uncoveredLines(data)].filter((line) => mine.has(line)).sort((a, b) => a - b);
    // A base entry with no line covered is a file its run never loaded: no basis.
    const then = [entryOf(before, dir, file)].find((found) => found?.lines?.covered > 0);
    const worse = then ? missed.filter((key) => typeof then[key]?.total === 'number' && uncovered(entry, key) > uncovered(then, key)) : [];
    // As many uncovered, but fewer covered: removed covered code lowers the
    // percentage the whole suite reads too (#309 F1).
    const lost = then ? missed.filter((key) => !worse.includes(key) && typeof then[key]?.pct === 'number' && then[key].pct >= floors[file][key]) : [];
    // New since the base, say: its floor is set over the whole suite, and an
    // importer's tests may run the lines these miss (#333 round 6 F1).
    // A test file is no such importer: its own test would count (#333 final check F1).
    const reached = own.length && !then && rose.length === missed.length && imported(file, modules().filter(([other]) => !isTest(other)));
    if (reached) {
      notes.push(`${dir}/${file}: changed lines no selected test runs: ${own.join(', ')}; the base has no entry for it and its floor was raised or added since; files of the workspace import it, so CI judges it over the whole suite`);
      outcomes.push('unverified');
      continue;
    }
    if (own.length) {
      // These tests missed the floor at the base by as much: other tests
      // decide it, and may run these lines (#308 round 5 F1). With no base
      // run to tell, the changed lines are taken to cause the miss.
      const decided = then && !worse.length && !lost.length;
      notes.push(`${dir}/${file}: changed lines no selected test runs: ${own.join(', ')}`
        + (decided ? '; these tests missed the floor at the base too, so CI judges them over the whole suite' : ''));
      if (!decided && !before) { outcomes.push('fail'); pending++; continue; }
    }
    if (worse.length) notes.push(`${dir}/${file}: the same tests leave more uncovered than at the base: ${worse.map((key) => `${key} ${uncovered(entry, key)} (was ${uncovered(then, key)})`).join(', ')}`);
    if (lost.length) notes.push(`${dir}/${file}: the same tests met the floor at the base and miss it now: ${lost.map((key) => `${key} ${entry[key].pct}% (was ${then[key].pct}%)`).join(', ')}`);
    outcomes.push(worse.length || lost.length || (own.length && !then) ? 'fail' : 'unverified');
  }
  // needsBase: every FAIL is a changed line these tests miss, which the base's run may yet decide.
  const fails = outcomes.filter((outcome) => outcome === 'fail').length;
  return { verdict: fails ? 'fail' : outcomes.includes('unverified') ? 'unverified' : 'pass', notes, needsBase: pending > 0 && pending === fails };
}

/**
 * The workspace's own vitest config with coverage narrowed to `files`, reported
 * into `reports`, and the floors stripped: vitest then exits nonzero only for a
 * failed test or an error, and this script judges the floors itself (#302 F2).
 */
export function scratchConfig({ dir, files, reports }) {
  return [
    `import original from ${JSON.stringify(path.resolve(dir, 'vitest.config.ts'))};`,
    'export default async (env) => {',
    '  const config = await (typeof original === "function" ? original(env) : original);',
    `  const coverage = { ...config.test?.coverage, enabled: true, include: ${JSON.stringify(files)}, reporter: ["text", "json-summary", "json"],`,
    `    reportsDirectory: ${JSON.stringify(reports)}, thresholds: undefined };`,
    '  return { ...config, test: { ...config.test, coverage } };',
    '};',
    '',
  ].join('\n');
}

/** Runs the selected tests under the scratch config; returns vitest's exit status. */
function runVitest({ dir, files, tests, reports }) {
  const config = join(reports, 'vitest.config.mjs');
  writeFileSync(config, scratchConfig({ dir, files, reports }));
  const vitest = join(path.dirname(createRequire(path.resolve(dir, 'package.json')).resolve('vitest/package.json')), 'vitest.mjs');
  // --no-cache: no write to node_modules/.vite, which worktrees may share or a sandbox may refuse (#302 F7).
  const { status } = spawnSync(process.execPath, [vitest, 'run', `--config=${config}`, `--root=${path.resolve(dir)}`, '--no-cache',
    '--maxWorkers=2', '--minWorkers=1', ...tests], { cwd: dir, stdio: 'inherit' });
  return status;
}

/**
 * Runs one workspace's selected tests and judges its touched floors: 'pass',
 * 'fail' or 'unverified'. `baseline(files)` runs the same selection at the
 * base and returns its coverage summary, or undefined when it cannot;
 * `modules()` the workspace's code files, read only when verdict() asks.
 */
export function runFloors({ dir, files, floors, raised }, tests, {
  run = runVitest, changed = (file) => changedLines(file), baseline = () => undefined, log = console.log, modules = () => [],
} = {}) {
  const reports = scratch(mkdtempSync(join(tmpdir(), 'ordewell-floors-')));
  const read = (name) => (existsSync(join(reports, name)) ? JSON.parse(readFileSync(join(reports, name), 'utf8')) : undefined);
  try {
    const status = run({ dir, files, tests, reports });
    const judged = { status, dir, files, floors, raised, summary: read('coverage-summary.json'), final: read('coverage-final.json'), changed, modules };
    let result = verdict(judged);
    // Only a floor missed by tests that may not decide it needs the base's run.
    if (result.verdict === 'unverified' || result.needsBase) {
      const before = baseline(files);
      if (before) result = verdict({ ...judged, before });
    }
    for (const note of result.notes) log(note);
    return result.verdict;
  } finally {
    release(reports);
  }
}

/** Every file under a workspace's src/ that `keep` takes, as [workspace-relative path, text]. */
function sourcesOf(dir, keep) {
  const src = join(dir, 'src');
  if (!existsSync(src)) return [];
  return readdirSync(src, { recursive: true }).map((file) => `src/${slashes(String(file))}`).filter(keep)
    .map((file) => [file, readFileSync(join(dir, file), 'utf8')]);
}

/** Every test file under a workspace's src/. */
const testSources = (dir) => sourcesOf(dir, isTest);

/** Every code file under a workspace's src/, tests too. */
const moduleSources = (dir) => sourcesOf(dir, (file) => /\.(tsx?|mts|cts|mjs|cjs|jsx?)$/.test(file) && !file.endsWith('.d.ts'));

/**
 * The coverage summary of `files` at `base`, under the tests that select them
 * there: the base's tree, unpacked by `git archive` into a temp folder that
 * shares this tree's node_modules, so nothing is checked out or registered.
 * Undefined when the base lacks the files or any test of them, or its run fails.
 */
export function baselineAt(base, { dir, files, changedTests = [] }, { root = '.', run = runVitest, log = console.log } = {}) {
  // Its real path: vite loads modules by theirs, and coverage would miss a
  // file whose path differs by a symlink (macOS's /var is /private/var).
  const folder = scratch(realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-floors-base-'))));
  const tree = join(folder, 'tree');
  try {
    const archive = spawnSync('git', ['archive', '--format=tar', base], { cwd: root, maxBuffer: 2 ** 31 - 1 });
    if (archive.status !== 0) return undefined;
    mkdirSync(tree);
    // Unpacked from within the tree, with no path for tar: Git's GNU tar, which
    // CI's bash finds first on Windows, reads `-C C:\...` as a remote host.
    if (spawnSync('tar', ['-x', '-f', '-'], { cwd: tree, input: archive.stdout, maxBuffer: 2 ** 31 - 1 }).status !== 0) return undefined;
    // Every node_modules of this tree: the root's and each workspace's.
    for (const modules of ['node_modules', join(dir, 'node_modules')]) {
      if (existsSync(join(root, modules)) && !existsSync(join(tree, modules))) symlinkSync(path.resolve(root, modules), join(tree, modules), 'junction');
    }
    const there = join(tree, dir);
    const present = files.filter((file) => existsSync(join(there, file)));
    const tests = present.length ? selectTests({ files: present, changedTests: changedTests.filter((test) => existsSync(join(there, test))) }, testSources(there)) : [];
    if (!tests.length) return undefined;
    log(`\n--- the same selection at ${base}, to compare (${tests.length} test files)`);
    const reports = join(folder, 'reports');
    mkdirSync(reports);
    if (run({ dir: there, files: present, tests, reports }) !== 0) return undefined;
    const summary = join(reports, 'coverage-summary.json');
    return existsSync(summary) ? JSON.parse(readFileSync(summary, 'utf8')) : undefined;
  } finally {
    release(folder);
  }
}

/**
 * Whether a file of `sources` other than `file` imports it or the directory
 * that holds it: then a test of that file may reach it too.
 */
export function imported(file, sources) {
  const target = stem(file);
  return sources.some(([other, text]) => other !== file && [...text.matchAll(IMPORTS)].some(([, specifier]) => {
    const to = stem(posix.join(posix.dirname(other), specifier)).replace(/\/index$/, '');
    return to === target || to === posix.dirname(file);
  }));
}

/**
 * The verdict on floored files no test reaches now: 'fail' for each the base's
 * selection covered, as when its only test is deleted (#309 F2), and for each
 * whose floor was raised or added since the base that no file of the workspace
 * imports: unreached, it reads 0% (#308 round 3 F2). One another file imports
 * may be reached through that file's tests, as the whole suite reads it
 * (#308 round 4 F1). Otherwise 'unverified'. `before` is that selection's
 * summary at the base, if one ran; `modules()` the workspace's code files.
 */
function untested({ dir, files, raised = {} }, before, log, modules) {
  const lost = files.map((file) => [file, entryOf(before, dir, file)]).filter(([, then]) => then?.lines?.covered > 0);
  for (const [file, then] of lost) log(`${dir}/${file}: no test file reaches it now; at the base its tests covered ${then.lines.covered} of ${then.lines.total} lines`);
  const rose = files.filter((file) => raised[file]?.length);
  const sources = rose.length ? modules() : [];
  const unmet = rose.filter((file) => !imported(file, sources));
  for (const file of rose) {
    log(unmet.includes(file)
      ? `${dir}/${file}: no test file reaches it, no file of the workspace imports it, and its floor was raised or added since the base: it reads 0% against it`
      : `${dir}/${file}: no test file selects it, and its floor was raised or added since the base; files of the workspace import it, so CI judges it over the whole suite`);
  }
  return lost.length || unmet.length ? 'fail' : 'unverified';
}

/** A file's text at `ref`, or undefined where it has none. */
function showAt(ref, file) {
  const { status, stdout } = spawnSync('git', ['show', `${ref}:${file}`], { encoding: 'utf8', maxBuffer: 2 ** 28 });
  return status === 0 ? stdout : undefined;
}

/** What changed since `base`: its diff to the working tree, and what git does not track yet. */
function pathsSince(base) {
  const diff = execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', base], { encoding: 'utf8' }).split('\0').filter(Boolean);
  return [...new Set([...diff, ...uncommittedPaths()])];
}

/**
 * `npm run test:floors [-- --base=<ref>] [files]`: the touched files with a
 * floor, from the uncommitted changes, the changes since --base, or the files
 * named. A named path is read from `from`, the folder it was run in, else from
 * `root`, the repository's top, which is the working directory. Exits 1 on a
 * FAIL, on an argument it cannot read, or when there is nothing to look at.
 */
export async function main(args = process.argv.slice(2), {
  log = console.log, root = process.cwd(), from = root, env = process.env, workspaces = readWorkspaces(),
  uncommitted = uncommittedPaths, since = pathsSince, floors = floorsOf, exists = existsSync, sources = testSources, modules = moduleSources,
  run = runVitest, changed = changedLines, baseline = baselineAt, show = showAt, floorsThen = floorsAt,
} = {}) {
  const flags = args.filter((arg) => arg.startsWith('-'));
  const bad = flags.find((arg) => !/^--base=./.test(arg));
  if (bad) {
    log(`test:floors: unknown argument ${bad}${bad.startsWith('--base') ? ': write it as --base=<ref>' : ''}`);
    return 1;
  }
  // `npm run test:floors --base=<ref>`, without `--`, hands --base to npm, which keeps it (#308 F5).
  if (!flags.length && env.npm_config_base) {
    log(`test:floors: npm kept --base for itself; run npm run test:floors -- --base=${env.npm_config_base}`);
    return 1;
  }
  const base = flags.at(-1)?.slice('--base='.length);
  const named = [];
  for (const arg of args.filter((arg) => !arg.startsWith('-'))) {
    const found = [path.resolve(from, arg), path.resolve(root, arg)].find((file) => exists(file));
    const file = found && slashes(path.relative(root, found));
    if (!file || file.startsWith('../') || path.isAbsolute(file)) {
      log(`test:floors: no such file: ${arg}${found ? ' (outside the repository)' : ''}`);
      return 1;
    }
    named.push(file);
  }
  if (named.length && !base) {
    const open = new Set(uncommitted().map(slashes));
    const done = named.find((file) => !open.has(file));
    if (done) {
      log(`${done} has no uncommitted change: to check committed work, pass --base=<the commit you started from> (npm run test:floors -- --base=<ref> ${done}).`);
      return 1;
    }
  }
  const paths = named.length ? named : base ? since(base) : uncommitted();
  if (!paths.length && !base) {
    log('Nothing uncommitted: pass --base=<the commit you started from> (npm run test:floors -- --base=<ref>) to check committed work.');
    return 1;
  }
  // A deleted test is read from where it was last: the base, or HEAD.
  const read = (file) => (exists(file) ? readFileSync(file, 'utf8') : show(base ?? 'HEAD', file));
  const touched = await touchedFloors(paths, workspaces, { floors, baseFloors: (dir) => floorsThen(base ?? 'HEAD', dir, { root }), exists, read });
  const inputs = paths.map(slashes).filter(isInput);
  const unchecked = () => log(`UNVERIFIED: test inputs that are not tests are not checked; CI is the gate: ${inputs.join(', ')}`);
  if (!touched.length && inputs.length) {
    unchecked();
    return 0;
  }
  if (!touched.length) {
    log('No touched file has a coverage floor: nothing to check.');
    return 0;
  }
  const results = [];
  for (const found of touched) {
    const tests = selectTests(found, sources(found.dir));
    log(`\n=== floors in ${found.dir}: ${found.files.join(', ')} (${tests.length} test files)`);
    const result = tests.length ? runFloors(found, tests, {
      run, log, changed: (file) => changed(file, { base }), baseline: (files) => baseline(base ?? 'HEAD', { ...found, files }, { run, log }),
      modules: () => modules(found.dir),
    }) : untested(found, baseline(base ?? 'HEAD', found, { run, log }), log, () => modules(found.dir));
    log(`floors in ${found.dir}: ${result.toUpperCase()}${tests.length || result === 'fail' ? '' : ' (no test file reaches them)'}`);
    results.push(result);
  }
  if (inputs.length) unchecked();
  if (results.includes('unverified')) log('UNVERIFIED: these tests alone do not decide those floors; CI judges them over the whole suite.');
  return results.includes('fail') ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    // Run from the repository's top, wherever it was started (#308 F8); npm
    // starts a script at the root and names the folder it was run in INIT_CWD.
    const from = (process.env.npm_lifecycle_event && process.env.INIT_CWD) || process.cwd();
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    process.chdir(root);
    removeScratchOnSignal();
    process.exitCode = await main(process.argv.slice(2), { root: process.cwd(), from });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
