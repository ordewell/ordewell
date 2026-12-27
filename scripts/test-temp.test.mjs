import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./test-temp.mjs', import.meta.url));

let parent = '';
beforeEach(() => { parent = mkdtempSync(join(tmpdir(), 'run-temp-')); });
afterEach(() => { rmSync(parent, { recursive: true, force: true }); });

/** Run `code` as a test command would run, with `parent` as the temp folder it starts from. */
function run(code, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, 'node', '-e', code], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent, ORDEWELL_TEST_TMP: '', ORDEWELL_KEEP_TEST_TMP: '', CI: '', ...env },
  });
}

const LEAVES_A_FOLDER = `
  const fs = require('fs'), os = require('os'), path = require('path');
  fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-left-'));
  process.stdout.write(os.tmpdir());
`;

test('a command gets a temp folder of its own, gone with what it left there', () => {
  const ran = run(LEAVES_A_FOLDER);

  assert.equal(ran.status, 0, ran.stderr);
  assert.notEqual(ran.stdout, parent);
  assert.equal(ran.stdout.startsWith(parent), true, ran.stdout);
  assert.deepEqual(readdirSync(parent), []);
});

test('a failing command keeps its exit code, and its folder is removed all the same', () => {
  const ran = run(`${LEAVES_A_FOLDER}; process.exitCode = 3;`);

  assert.equal(ran.status, 3, ran.stderr);
  assert.deepEqual(readdirSync(parent), []);
});

test('a run sweeps the folder a killed run left, and nothing else', () => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const killed = join(parent, `ow-t${dead}-AbC123`);
  const live = join(parent, `ow-t${process.pid}-AbC123`);
  const other = join(parent, `ow-t${dead}-notes`);
  const elsewhere = join(parent, 'elsewhere');
  // No process by that id as far as this one can see, yet written to today: a
  // sandbox with process ids of its own sees none of the host's.
  const busy = join(parent, `ow-t${dead}-BuSy12`);
  for (const dir of [killed, live, other, elsewhere, busy]) mkdirSync(dir);
  writeFileSync(join(killed, 'left'), '');
  writeFileSync(join(elsewhere, 'kept'), '');
  const link = join(parent, `ow-t${dead}-LiNk12`);
  symlinkSync(elsewhere, link, 'junction');
  const daysAgo = new Date(Date.now() - 2 * 86_400_000);
  for (const path of [killed, live, other]) utimesSync(path, daysAgo, daysAgo);
  // A run stopped this morning may still be looked into.
  const hoursAgo = new Date(Date.now() - 5 * 3_600_000);
  utimesSync(busy, hoursAgo, hoursAgo);

  assert.equal(run('').status, 0);

  assert.equal(existsSync(killed), false);
  assert.deepEqual(readdirSync(parent).sort(), [live, other, elsewhere, link, busy].map((path) => path.slice(parent.length + 1)).sort());
  assert.equal(existsSync(join(elsewhere, 'kept')), true);
});

test('ORDEWELL_KEEP_TEST_TMP keeps the folder and says where it is', () => {
  const ran = run(LEAVES_A_FOLDER, { ORDEWELL_KEEP_TEST_TMP: '1' });

  assert.equal(ran.status, 0, ran.stderr);
  const [kept] = readdirSync(parent);
  assert.match(readdirSync(join(parent, kept)).join(), /^ordewell-left-/);
  assert.match(ran.stdout, new RegExp(`Kept this run's temp folder: .*${kept}`));
});

test('a run within a run uses the folder it was given', () => {
  const inner = `process.stdout.write(require('child_process').execFileSync(process.execPath, [${JSON.stringify(SCRIPT)}, 'node', '-e', "process.stdout.write(require('os').tmpdir())"], { encoding: 'utf8' }) + '\\n' + require('os').tmpdir())`;
  const ran = run(inner);

  assert.equal(ran.status, 0, ran.stderr);
  const [theirs, ours] = ran.stdout.split('\n');
  assert.equal(theirs, ours);
});

// A test that goes round its run's folder: one that hard-codes the temp folder, or starts a child without TMPDIR.
const escapes = `require('fs').mkdirSync(require('path').join(${'process.env.OUTER'}, 'ordewell-escaped-AbC123'))`;

test('on CI, what a run leaves outside its own folder is named in a warning', () => {
  const ran = run(escapes, { CI: 'true', OUTER: parent });

  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^::warning title=Temp folders left behind::.*ordewell-escaped-AbC123/m);
});

test('a developer machine, where other runs share the temp folder, is not warned', () => {
  const ran = run(escapes, { OUTER: parent });

  assert.equal(ran.status, 0, ran.stderr);
  assert.doesNotMatch(ran.stdout, /warning/);
});
