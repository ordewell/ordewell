// A test run's own temporary folder. Tests make thousands of folders and few
// remove them all: a skipped file runs no afterAll, a killed worker nothing,
// and a developer's temp folder filled by the tens of thousands. So each run
// gets one folder, everything it and its children make goes there, and the run
// removes that one folder as it ends.
//
// vitest and Playwright reach this as their globalSetup, the node tests through
// `node scripts/test-temp.mjs <command>`, and a script that is its own run
// through useRunTemp. ORDEWELL_KEEP_TEST_TMP=1 keeps the folder, to look at what
// a test left; a run a day or more later sweeps it.
import { spawn } from 'node:child_process';
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VARS = ['TMPDIR', 'TMP', 'TEMP'];
/** Short, since a test's unix socket path lies inside it and may not pass 104 bytes. */
const RUN_FOLDER = /^ow-t(\d+)-[A-Za-z0-9]{6}$/;
/** A live run writes in its folder with every test file; one untouched for a day is nobody's, a kept one included. */
const IDLE_MS = 24 * 60 * 60 * 1000;
/** What Ordewell and its tests name outside their own folder, so what a run left there is worth a warning. */
const OURS = /^(ordewell|ow)[-.]|^tmp\./;

/**
 * Point this process's temp folder, and so every child's, at a new one of this
 * run's own. Returns what removes it and puts the old values back, or nothing
 * inside a run that has one already.
 */
export function openRunTemp() {
  const parent = tmpdir();
  if (process.env.ORDEWELL_TEST_TMP && resolve(process.env.ORDEWELL_TEST_TMP) === resolve(parent)) return undefined;

  sweepKilledRuns(parent);
  // Only on CI, where one run has the machine: elsewhere another run's folders would read as this one's.
  const before = process.env.CI ? new Set(readdirSync(parent)) : undefined;
  const path = mkdtempSync(join(parent, `ow-t${process.pid}-`));
  const names = [...VARS, 'ORDEWELL_TEST_TMP'];
  const saved = names.map((name) => [name, process.env[name]]);
  for (const name of names) process.env[name] = path;

  return {
    path,
    close() {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      if (process.env.ORDEWELL_KEEP_TEST_TMP) process.stdout.write(`Kept this run's temp folder: ${path}\n`);
      else remove(path);
      if (before) warnOfNewEntries(parent, before, path);
    },
  };
}

/** vitest's and Playwright's globalSetup: what it returns is the teardown. */
export default function setup() {
  const temp = openRunTemp();
  return () => temp?.close();
}

/** For a script that is its own run: a folder for this process, removed as it exits. */
export function useRunTemp() {
  const temp = openRunTemp();
  process.on('exit', () => temp?.close());
}

function remove(path) {
  const options = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 };
  try {
    try {
      rmSync(path, options);
    } catch (error) {
      if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
      // A read-only snapshot a test left: a directory without write permission keeps what is in it.
      giveWriteBack(path);
      rmSync(path, options);
    }
  } catch (error) {
    // Never fails a run whose tests passed: the next one sweeps it.
    process.stdout.write(`::warning title=Temp folder not removed::${path}: ${error.message}\n`);
  }
}

function giveWriteBack(target) {
  try {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink()) return;
    chmodSync(target, stat.mode | 0o200);
    if (stat.isDirectory()) for (const name of readdirSync(target)) giveWriteBack(join(target, name));
  } catch {
    // Gone meanwhile.
  }
}

/**
 * The folders of runs that were killed: named as above, this user's, with no
 * process by that id and nothing written for a day. A process id alone would
 * not do, since a run inside a sandbox with ids of its own sees no host run's.
 */
function sweepKilledRuns(parent) {
  const uid = process.getuid?.();
  for (const name of readdirSync(parent)) {
    const pid = RUN_FOLDER.exec(name)?.[1];
    if (pid === undefined || running(Number(pid))) continue;
    const path = join(parent, name);
    try {
      const entry = lstatSync(path);
      if (entry.isDirectory() && (uid === undefined || entry.uid === uid) && Date.now() - entry.mtimeMs > IDLE_MS) remove(path);
    } catch {
      // Another run's sweep got there first.
    }
  }
}

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function warnOfNewEntries(parent, before, kept) {
  const left = readdirSync(parent).filter((name) => OURS.test(name) && !before.has(name) && join(parent, name) !== kept);
  if (left.length === 0) return;
  const named = `${left.slice(0, 10).join(', ')}${left.length > 10 ? `, and ${left.length - 10} more` : ''}`;
  process.stdout.write(`::warning title=Temp folders left behind::${left.length} new in ${parent}: ${named}. A test run removes only what it makes under os.tmpdir().\n`);
}

async function main([command, ...args]) {
  const temp = openRunTemp();
  const child = spawn(command === 'node' ? process.execPath : command, args, { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  const code = await new Promise((done) => {
    child.on('error', (error) => { console.error(error.message); done(1); });
    child.on('exit', (status) => done(status ?? 1));
  });
  temp?.close();
  process.exitCode = code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
