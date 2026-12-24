// What rerun-unstarted.yml reruns, and above all what it leaves alone. The runs
// are shaped as GitHub's API returned them on 2026-12-22 to 24.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { load } from 'js-yaml';
import { NO_RUNNER, WAITS, WORKFLOWS, api, follow, judge, neverStarted, plain } from './rerun-unstarted.mjs';

const read = (name) => load(readFileSync(`.github/workflows/${name}.yml`, 'utf8'));
const EXIT = 'Process completed with exit code 1.';

let ids = 0;
const job = (name, conclusion, over = {}) => ({ id: ++ids, name, conclusion, runner_id: 1000048029, steps: [{ name: 'Set up job', conclusion: 'success' }], notes: [], ...over });
const passed = (name) => job(name, 'success');
const skipped = (name) => job(name, 'skipped', { runner_id: 0, steps: [] });
const unstarted = (name) => job(name, 'cancelled', { runner_id: 0, steps: [], notes: [NO_RUNNER] });
const failed = (name, ...notes) => job(name, 'failure', { notes: [EXIT, ...notes] });
const gate = (...reasons) => failed('Required checks', ...reasons);
const run = (over = {}) => ({ id: 1, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'completed', conclusion: 'failure', run_attempt: 1, head_sha: 'a'.repeat(40), ...over });
const decide = (jobs, over) => judge(run(over), jobs, (one) => one.notes);

describe('what is rerun', () => {
  it('a run whose only failure is a job GitHub had no runner for', () => {
    assert.deepEqual(decide([passed('legs'), unstarted('build (macos-latest)')], { path: '.github/workflows/desktop-build.yml', event: 'schedule' }),
      { rerun: true, names: ['build (macos-latest)'], wait: 5 });
  });

  it('CI, when its gate fails for that job alone', () => {
    assert.ok(decide([passed('scope'), unstarted('ios'), gate('ios: abandoned')]).rerun);
    assert.ok(decide([unstarted('windows (3/12)'), gate('windows: cancelled')]).rerun);
    assert.ok(decide([unstarted('coverage merge (core)'), gate('coverage-merge: abandoned')]).rerun);
  });

  it('a release, with the jobs that published left as they passed', () => {
    const jobs = [passed('npm-publish'), passed('vscode-publish'), passed('github-release'), unstarted('cli / build (darwin-arm64, macos-15)'), skipped('cli / attach'), skipped('release-assets'), skipped('homebrew')];
    assert.ok(decide(jobs, { path: '.github/workflows/release.yml', event: 'push' }).rerun);
  });

  it('five times at most, waiting longer each time, and then it says it gave up', () => {
    const waits = [1, 2, 3, 4, 5].map((run_attempt) => decide([unstarted('ios'), gate('ios: abandoned')], { run_attempt }).wait);
    assert.deepEqual(waits, WAITS);
    assert.deepEqual(waits, [...waits].sort((a, b) => a - b));
    for (const run_attempt of [6, 7, 50, undefined]) {
      const { rerun, gaveUp } = decide([unstarted('ios'), gate('ios: abandoned')], { run_attempt });
      assert.deepEqual([rerun, gaveUp], [false, true], String(run_attempt));
    }
  });

  it('within the six hours its job may last, with half an hour for each attempt', () => {
    const minutes = WAITS.reduce((sum, wait) => sum + wait + 30, 0);
    assert.ok(minutes < read('rerun-unstarted').jobs.rerun['timeout-minutes'], `${minutes} minutes`);
  });
});

describe('what is left alone', () => {
  const alone = (jobs, over) => assert.equal(decide(jobs, over).rerun, false);

  it('a test that failed, alone or beside a job that never started', () => {
    alone([failed('coverage (cli)', 'expected 1 to be 2'), gate('coverage: failure')]);
    alone([unstarted('ios'), failed('windows (9/12)', 'test failed in packages/core'), gate('ios: abandoned', 'windows: failure')]);
    alone([unstarted('build (macos-latest)'), failed('build (windows-latest)')]);
  });

  it('a gate that names any reason of its own, names none, or names a job that did start', () => {
    alone([unstarted('ios'), gate('ios: abandoned', 'typecheck: did not confirm its steps')]);
    alone([unstarted('ios'), gate('ios: abandoned', 'scope: gave no readable scope')]);
    alone([unstarted('ios'), gate()]);
    alone([unstarted('ios'), gate('lint: cancelled')]);
    alone([unstarted('ios'), gate('ios: failure')]);
    alone([unstarted('ios'), job('Required checks', 'cancelled', { notes: ['The job has exceeded the maximum execution time of 5m0s'] })]);
  });

  it('a job someone cancelled, one that timed out, and a conclusion it does not know', () => {
    alone([job('ios', 'cancelled', { runner_id: 0, steps: [] })]);
    alone([unstarted('ios'), job('lint', 'cancelled', { notes: ['The operation was canceled.'] }), gate('ios: abandoned')]);
    alone([unstarted('ios'), job('lint', 'timed_out')]);
    alone([unstarted('ios'), job('lint', null)]);
  });

  it('a job that started, whatever its own steps wrote', () => {
    assert.ok(neverStarted(unstarted('ios'), [NO_RUNNER]));
    assert.ok(!neverStarted(failed('ios'), [NO_RUNNER]));
    assert.ok(!neverStarted(job('ios', 'cancelled'), [NO_RUNNER]));
    assert.ok(!neverStarted(job('ios', 'cancelled', { runner_id: 0 }), [NO_RUNNER]));
    assert.ok(!neverStarted(job('ios', 'cancelled', { runner_id: 0, steps: undefined }), [NO_RUNNER]));
  });

  it('the merge queue\'s runs, a run that passed or is running, one with no jobs, and any other workflow', () => {
    const jobs = [unstarted('ios'), gate('ios: abandoned')];
    alone(jobs, { event: 'merge_group' });
    alone(jobs, { conclusion: 'success' });
    alone(jobs, { status: 'in_progress', conclusion: null });
    alone([]);
    for (const file of ['rerun-unstarted', 'homebrew-publish', 'mcp-registry-publish', 'evil']) alone(jobs, { path: `.github/workflows/${file}.yml` });
  });
});

describe('following a run', () => {
  /** A run that goes through `attempts`, each a list of jobs, as reruns are asked for. */
  function world(attempts, { over = {}, open = true, meanwhile } = {}) {
    const log = [];
    let at = 0;
    const current = () => run({ run_attempt: at + 1, conclusion: attempts[at].some((one) => !['success', 'skipped'].includes(one.conclusion)) ? 'failure' : 'success', ...over });
    return {
      log,
      github: {
        run: current,
        jobs: (id, attempt) => attempts[attempt - 1],
        notes: (id) => attempts.flat().find((one) => one.id === id).notes,
        isNewest: () => open,
        rerunFailed: () => { log.push('rerun'); at++; },
      },
      wait: async (minutes) => { log.push(minutes); if (meanwhile) { at++; meanwhile = false; } },
      say: () => {},
    };
  }
  const none = () => [unstarted('ios'), gate('ios: abandoned')];

  it('reruns until the runner comes', async () => {
    const it = world([none(), none(), [passed('ios'), passed('Required checks')]]);
    assert.deepEqual(await follow(1, it), { reruns: 2, gaveUp: false });
    assert.deepEqual(it.log, [5, 'rerun', 2, 5, 5, 'rerun', 2]);
  });

  it('stops at a real failure a rerun brought out', async () => {
    const it = world([none(), [failed('ios', 'a test'), gate('ios: failure')]]);
    assert.deepEqual(await follow(1, it), { reruns: 1, gaveUp: false });
  });

  it('never asks for a sixth rerun, and says it gave up', async () => {
    const it = world(Array.from({ length: 9 }, none));
    assert.deepEqual(await follow(1, it), { reruns: WAITS.length, gaveUp: true });
    assert.equal(it.log.reduce((sum, one) => sum + (Number.isInteger(one) ? one : 0), 0), WAITS.reduce((sum, one) => sum + one + 2, 0));
  });

  it('leaves a run someone reran while it waited', async () => {
    const it = world([none(), none()], { meanwhile: true });
    assert.deepEqual(await follow(1, it), { reruns: 0, gaveUp: false });
    assert.deepEqual(it.log, [5]);
  });

  it('leaves a pull request that closed or moved on, whose newer run the rerun would cancel', async () => {
    // Within minutes, not at the end of an hour's wait.
    const replaced = world([none(), none(), none(), none(), none(), none()], { open: false, over: { run_attempt: 5 } });
    assert.equal((await follow(1, replaced)).reruns, 0);
    assert.deepEqual(replaced.log, [5]);
    // Only a pull request has a head to compare.
    assert.equal((await follow(1, world([none(), [passed('ios')]], { open: false, over: { event: 'schedule' } }))).reruns, 1);
  });
});

it('prints nothing of a run that the log or the summary would act on', () => {
  for (const text of ['::error::x', 'a\n::set-output name=x::y', '##[command]x', '[x](http://evil)', '<img src=x>', '`x`']) {
    assert.doesNotMatch(plain(text), /::|[\n#[\]<>`]/, text);
  }
  assert.equal(plain('build (darwin-arm64, macos-15)'), 'build (darwin-arm64, macos-15)');
});

it('takes a pull request\'s run as the newest only while its commit is the open head and no later run is for it', () => {
  const sha = 'a'.repeat(40);
  const mine = run({ run_number: 7, workflow_id: 9, head_branch: 'b', head_repository: { owner: { login: 'someone' } } });
  const newest = (pulls, runs, over = {}) => api('o/r', (...args) => JSON.stringify(args.some((arg) => arg.endsWith('/pulls')) ? pulls : { workflow_runs: runs })).isNewest({ ...mine, ...over });
  const open = [{ head: { sha } }];
  assert.ok(newest(open, [{ run_number: 7 }, { run_number: 6 }]));
  assert.ok(newest(open, [{ run_number: 8, conclusion: 'skipped' }]));
  // The build-all label and a reopening both start a run at the same commit.
  assert.ok(!newest(open, [{ run_number: 8, conclusion: null }, { run_number: 7 }]));
  assert.ok(!newest([{ head: { sha: 'b'.repeat(40) } }], [{ run_number: 7 }]));
  assert.ok(!newest([], [{ run_number: 7 }]));
  assert.ok(!newest(open, [{ run_number: 7 }], { head_repository: null }));
});

it('reads every page of a run\'s jobs, and refuses half a list', () => {
  const page = (all) => (...args) => JSON.stringify({ total_count: 150, jobs: all.slice((Number(args.at(-1).split('=')[1]) - 1) * 100).slice(0, 100) });
  assert.equal(api('o/r', page(Array.from({ length: 150 }, () => ({})))).jobs(1, 1).length, 150);
  assert.throws(() => api('o/r', page(Array.from({ length: 120 }, () => ({})))).jobs(1, 1), /listed 120 of 150 jobs/);
});

it('asks gh for the run\'s own attempt, and for nothing by a shell', { skip: process.platform === 'win32' && 'the fake gh is a POSIX shim' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ordewell-rerun-'));
  try {
    const failure = failed('lint', 'a real one');
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$*" in
  *annotations*) echo '[{"annotation_level":"failure","message":"a real one"}]' ;;
  *jobs*) echo '${JSON.stringify({ total_count: 1, jobs: [failure] })}' ;;
  *) echo '${JSON.stringify(run({ head_branch: '$(touch pwned)' }))}' ;;
esac
`);
    chmodSync(join(dir, 'gh'), 0o755);
    const start = (RUN_ID) => spawnSync(process.execPath, [resolve('scripts/rerun-unstarted.mjs')], {
      encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUN_ID, GITHUB_REPOSITORY: 'ordewell/ordewell', GITHUB_STEP_SUMMARY: join(dir, 'summary') },
    });
    const { status, stdout, stderr } = start('51566250485');
    assert.equal(status, 0, stderr);
    assert.match(stdout, /^Left alone: no job of it was left without a runner\.$/m);
    assert.deepEqual(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').slice(0, 2), [
      'api --method GET repos/ordewell/ordewell/actions/runs/51566250485',
      'api --method GET repos/ordewell/ordewell/actions/runs/51566250485/attempts/1/jobs -f per_page=100 -f page=1',
    ]);
    assert.notEqual(start('1; echo pwned').status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('rerun-unstarted.yml', () => {
  const workflow = read('rerun-unstarted');
  const { rerun } = workflow.jobs;

  it('watches the workflows the script may rerun, and only their ends', () => {
    assert.deepEqual(Object.keys(workflow.on), ['workflow_run']);
    assert.deepEqual(workflow.on.workflow_run.types, ['completed']);
    assert.deepEqual(workflow.on.workflow_run.workflows, WORKFLOWS.map((path) => load(readFileSync(path, 'utf8')).name));
  });

  it('may rerun and read, and nothing more', () => {
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(rerun.permissions, { actions: 'write', checks: 'read', contents: 'read', 'pull-requests': 'read' });
    assert.doesNotMatch(JSON.stringify(workflow), /secrets\./);
  });

  it('checks out main\'s copy of the script and takes only a number from the run', () => {
    assert.deepEqual(rerun.steps.map((step) => step.uses ?? step.run), ['actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1', 'node scripts/rerun-unstarted.mjs']);
    assert.equal(rerun.steps[0].with.ref, '${{ github.sha }}');
    assert.equal(rerun.steps[0].with['persist-credentials'], false);
    const used = JSON.stringify({ rerun, concurrency: workflow.concurrency }).match(/github\.event\.workflow_run\.\w+/g);
    assert.deepEqual([...new Set(used)].sort(), ['conclusion', 'event', 'id'].map((name) => `github.event.workflow_run.${name}`));
  });

  it('keeps one watcher a run', () => {
    assert.deepEqual(workflow.concurrency, { group: 'rerun-unstarted-${{ github.event.workflow_run.id }}', 'cancel-in-progress': false });
  });
});

describe('a release that is rerun', () => {
  const { jobs } = read('release');
  const needs = (name) => [jobs[name].needs ?? []].flat();
  const dependents = (name) => Object.keys(jobs).filter((other) => needs(other).includes(name)).flatMap((other) => [other, ...dependents(other)]);
  /** The jobs that ask for an Apple silicon runner, themselves or through the workflow they call. */
  const APPLE = ['desktop', 'cli', 'homebrew-verify'];

  // Rerunning failed jobs also reruns what depends on them, whether it passed or not.
  it('never reruns a job that has published to npm, a marketplace or GitHub', () => {
    for (const name of APPLE) {
      for (const publisher of ['npm-publish', 'vscode-publish', 'github-release']) assert.ok(!dependents(name).includes(publisher), `${publisher} after ${name}`);
    }
    assert.deepEqual(dependents('homebrew-verify'), []);
  });

  // homebrew and winget come after the builds, so a build that never started must have stopped both.
  it('has not reached Homebrew or winget while a build is missing', () => {
    const { if: assets } = jobs['release-assets'];
    assert.ok(assets.includes("needs.cli.result == 'success'"));
    assert.ok(assets.includes("needs.desktop.result == 'success' || (needs.desktop.result == 'skipped' && vars.ORDEWELL_RELEASE_DESKTOP != 'true')"));
    assert.ok(jobs.homebrew.if.includes("needs.release-assets.result == 'success'"));
    assert.deepEqual(needs('winget'), ['release-assets']);
    assert.doesNotMatch(jobs.winget.if, /always|cancelled|failure/);
  });
});

// GitHub runs out of these most, so a check a pull request waits for must not need one.
describe('where an Apple silicon runner is asked for', () => {
  const isApple = (label) => /^macos-/.test(label) && !/-intel$/.test(label);

  it('in no job of ci.yml, which the required status waits for', () => {
    for (const [name, { 'runs-on': label }] of Object.entries(read('ci').jobs)) assert.ok(typeof label === 'string' && !isApple(label), `${name}: ${label}`);
  });
});
