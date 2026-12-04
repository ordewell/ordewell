#!/usr/bin/env node
// npm run test:floors: judges the per-file coverage floors of the files you
// changed, from their own tests alone, and says PASS, FAIL or UNVERIFIED.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

/**
 * The per-file floors in a workspace's vitest.config.ts, keyed by
 * workspace-relative path, read through vite as vitest reads them.
 */
export async function floorsOf(dir) {
  const config = path.resolve(dir, 'vitest.config.ts');
  if (!existsSync(config)) return {};
  const { loadConfigFromFile } = await import('vite');
  const loaded = await loadConfigFromFile({ command: 'serve', mode: 'test' }, config, path.resolve(dir), 'silent');
  const floors = {};
  for (const [key, value] of Object.entries(loaded?.config.test?.coverage?.thresholds ?? {})) {
    if (SETTINGS.has(key)) continue;
    if (/[*?{}[\]()!]/.test(key)) throw new Error(`${dir}/vitest.config.ts: floor "${key}" is a glob; test:floors reads exact paths only`);
    floors[key] = Object.fromEntries(METRICS.filter((metric) => typeof value[metric] === 'number').map((metric) => [metric, value[metric]]));
  }
  return floors;
}

/**
 * The touched files that have a floor, by workspace, with that workspace's
 * touched tests. Paths are repository-relative, in either separator; a
 * deleted file has nothing to judge.
 */
export async function touchedFloors(paths, workspaces, { floors = floorsOf, exists = existsSync } = {}) {
  const found = [];
  for (const { dir } of workspaces) {
    const mine = paths.map(slashes).filter((file) => file.startsWith(`${dir}/`) && exists(file)).map((file) => file.slice(dir.length + 1));
    if (!mine.length) continue;
    const all = await floors(dir);
    const files = mine.filter((file) => Object.hasOwn(all, file));
    if (files.length) found.push({ dir, files, floors: Object.fromEntries(files.map((file) => [file, all[file]])), changedTests: mine.filter(isTest) });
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

/**
 * The lines of `file` (repository-relative) that differ from `base`, in the
 * working tree. A pure deletion adds none; an untracked file is all new.
 */
export function changedLines(file, { base = 'HEAD', cwd = '.' } = {}) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  if (!git('ls-files', '--', file)) return EVERY_LINE;
  const lines = new Set();
  const diff = git('diff', '-U0', '--no-ext-diff', '--no-color', base, '--', file);
  for (const [, from, count = '1'] of diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let i = 0; i < Number(count); i++) lines.add(Number(from) + i);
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

/**
 * Judges one vitest run from its exit status and coverage reports. vitest runs
 * with the floors stripped, so a nonzero exit is a failed test or an error.
 */
export function verdict({ status, dir, files, floors, summary, final, changed }) {
  if (status !== 0) {
    return {
      verdict: 'fail',
      notes: [`${dir}: a selected test failed or vitest reported an error; no floor judged`
        + ' (a failure on `listen EPERM` in a sandbox leaves the floor to CI)'],
    };
  }
  const notes = [];
  const outcomes = [];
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
    const data = entryOf(final, dir, file);
    if (!data) {
      notes.push(`${dir}/${file}: no line report, so the lines it misses are unknown`);
      outcomes.push('fail');
      continue;
    }
    const mine = changed(`${dir}/${file}`);
    const own = [...uncoveredLines(data)].filter((line) => mine.has(line)).sort((a, b) => a - b);
    if (own.length) notes.push(`${dir}/${file}: changed lines no selected test runs: ${own.join(', ')}`);
    outcomes.push(own.length ? 'fail' : 'unverified');
  }
  return { verdict: outcomes.includes('fail') ? 'fail' : outcomes.includes('unverified') ? 'unverified' : 'pass', notes };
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

/** Runs one workspace's selected tests and judges its touched floors: 'pass', 'fail' or 'unverified'. */
export function runFloors({ dir, files, floors }, tests, { run = runVitest, changed = (file) => changedLines(file), log = console.log } = {}) {
  const reports = mkdtempSync(join(tmpdir(), 'ordewell-floors-'));
  const read = (name) => (existsSync(join(reports, name)) ? JSON.parse(readFileSync(join(reports, name), 'utf8')) : undefined);
  try {
    const status = run({ dir, files, tests, reports });
    const result = verdict({ status, dir, files, floors, summary: read('coverage-summary.json'), final: read('coverage-final.json'), changed });
    for (const note of result.notes) log(note);
    return result.verdict;
  } finally {
    rmSync(reports, { recursive: true, force: true });
  }
}

/** Every test file under a workspace's src/, as [workspace-relative path, text]. */
function testSources(dir) {
  const src = join(dir, 'src');
  if (!existsSync(src)) return [];
  return readdirSync(src, { recursive: true }).map((file) => `src/${slashes(String(file))}`).filter(isTest)
    .map((file) => [file, readFileSync(join(dir, file), 'utf8')]);
}

/** What changed since `base`: its diff to the working tree, and what git does not track yet. */
function pathsSince(base) {
  const diff = execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', base], { encoding: 'utf8' }).split('\0').filter(Boolean);
  return [...new Set([...diff, ...uncommittedPaths()])];
}

/**
 * `npm run test:floors [-- --base=<ref>] [files]`: the touched files with a
 * floor, from the uncommitted changes, the changes since --base, or the files
 * named. Exits 1 on a FAIL or when there is nothing to look at.
 */
export async function main(args = process.argv.slice(2), {
  log = console.log, workspaces = readWorkspaces(), uncommitted = uncommittedPaths, since = pathsSince,
  floors = floorsOf, exists = existsSync, sources = testSources, run = runVitest, changed = changedLines,
} = {}) {
  const base = args.find((arg) => arg.startsWith('--base='))?.slice('--base='.length);
  const named = args.filter((arg) => !arg.startsWith('--'));
  const paths = named.length ? named : base ? since(base) : uncommitted();
  if (!paths.length && !base) {
    log('Nothing uncommitted: pass --base=<the commit you started from> (npm run test:floors -- --base=<ref>) to check committed work.');
    return 1;
  }
  const touched = await touchedFloors(paths, workspaces, { floors, exists });
  if (!touched.length) {
    log('No touched file has a coverage floor: nothing to check.');
    return 0;
  }
  const results = [];
  for (const found of touched) {
    const tests = selectTests(found, sources(found.dir));
    log(`\n=== floors in ${found.dir}: ${found.files.join(', ')} (${tests.length} test files)`);
    const result = tests.length ? runFloors(found, tests, { run, log, changed: (file) => changed(file, { base }) }) : 'unverified';
    log(`floors in ${found.dir}: ${result.toUpperCase()}${tests.length ? '' : ' (no test file reaches them)'}`);
    results.push(result);
  }
  if (results.includes('unverified')) log('UNVERIFIED: these tests alone do not decide those floors; CI judges them over the whole suite.');
  return results.includes('fail') ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
