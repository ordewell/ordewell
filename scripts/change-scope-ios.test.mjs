// ios/ is the iOS app (#376, ADR-0088): an XcodeGen project and the SwiftPM
// package OrdewellKit, outside the npm workspaces. One CI job, `ios`, on a
// macOS runner, builds and tests it. A change there owes that job alone, never
// the full run; the wire and Noise vectors it reads under protocol/ owe it too.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { load } from 'js-yaml';
import {
  CHECKS, SEED_JOBS, STEPS_BY_JOB, WINDOWS_JOBS, fullScope, gateFailures, missedSteps, owedSteps, queueProof, readWorkspaces, scopeForEvent, selectScope,
} from './change-scope.mjs';

const workspaces = readWorkspaces();
const onChecks = (scope) => Object.entries(scope.checks).filter(([, on]) => on).map(([check]) => check).sort();

describe('ios/', () => {
  it('is a check of its own', () => {
    assert.ok(CHECKS.includes('ios'));
  });

  for (const path of [
    'ios/project.yml', 'ios/App/OrdewellApp.swift', 'ios/OrdewellKit/Package.swift',
    'ios/OrdewellKit/Sources/OrdewellKit/Noise/HandshakeState.swift', 'ios/OrdewellKit/Tests/OrdewellKitTests/Fixtures.swift',
    'ios/OrdewellKit/Sources/OrdewellKit/Resources/demo-recording.json', 'ios/.gitignore',
  ]) {
    it(`owes the ios job alone for ${path}, and no workspace's suite`, () => {
      const scope = selectScope([path], workspaces);
      assert.equal(scope.mode, 'selected');
      assert.deepEqual(scope.suites, {});
      assert.deepEqual(scope.windowsSuites, {});
      assert.deepEqual(onChecks(scope), ['ios']);
    });
  }

  it('owes nothing for its README, which no test reads', () => {
    const scope = selectScope(['ios/README.md'], workspaces);
    assert.equal(scope.mode, 'docs');
    assert.deepEqual(onChecks(scope), []);
  });

  it('is owed by a change to the wire vectors, beside core\'s suites and the relay', () => {
    const scope = selectScope(['protocol/vectors/wire.json'], workspaces);
    assert.deepEqual(scope.suites, { 'packages/core': 'full' });
    assert.ok(scope.checks.ios);
    assert.ok(scope.checks.relay);
  });

  it('is owed by a change to the Noise vectors, beside core\'s suites and Electron', () => {
    const scope = selectScope(['protocol/vectors/noise/published.json'], workspaces);
    assert.deepEqual(scope.suites, { 'packages/core': 'full' });
    assert.ok(scope.checks.ios);
    assert.ok(scope.checks.desktop);
  });

  it('is not owed by a change that cannot reach it', () => {
    for (const path of [
      'packages/core/src/remote/relay/frames.ts', 'packages/ui/src/index.ts', 'relay/src/room.ts', 'protocol/README.md', 'README.md',
    ]) {
      assert.equal(selectScope([path], workspaces).checks.ios, false, path);
    }
  });

  it('is judged with the rest of a change, not as the full run', () => {
    const scope = selectScope(['ios/App/OrdewellApp.swift', 'packages/cli/src/tui/view.ts'], workspaces);
    assert.equal(scope.mode, 'selected');
    assert.ok(scope.checks.ios);
    assert.deepEqual(Object.keys(scope.suites), ['packages/cli']);
  });

  it('is owed by every full run: a push, the nightly one, and a merge queue run that names no base', () => {
    assert.ok(fullScope('test', workspaces).checks.ios);
    for (const event of ['push', 'merge_group', 'schedule', 'workflow_dispatch']) {
      assert.ok(scopeForEvent(event, '.', workspaces).checks.ios, event);
    }
  });

  it('owes the generated project, the kit\'s tests and the app\'s build, and the job misses any it did not run', () => {
    const scope = selectScope(['ios/project.yml'], workspaces);
    assert.deepEqual(owedSteps(scope).filter((step) => step.job === 'ios').map((step) => step.id), ['ios-project', 'ios-kit-tests', 'ios-app-build']);
    const ran = { 'ios-project': { outcome: 'success' }, 'ios-kit-tests': { outcome: 'success' } };
    assert.deepEqual(missedSteps(scope, ran, 'ios'), ['ios-app-build: did not run']);
    assert.deepEqual(missedSteps(scope, { ...ran, 'ios-app-build': { outcome: 'success' } }, 'ios'), []);
  });

  it('owes the job nothing it did not ask for: another change owes it no step', () => {
    const scope = selectScope(['packages/cli/src/tui/view.ts'], workspaces);
    assert.deepEqual(missedSteps(scope, {}, 'ios'), []);
  });

  it('owes bench for this test file itself, as the other selection tests do', () => {
    const scope = selectScope(['scripts/change-scope-ios.test.mjs'], workspaces);
    assert.deepEqual(onChecks(scope), ['bench', 'harness']);
  });
});

// macOS runners are few, so a merge-queue entry waits for one only when the
// commit it would land differs from main in something the ios job reads.
describe('the ios job in the merge queue', () => {
  const MAIN = 'refs/heads/main';
  const made = [];
  after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
  const env = () => {
    const clean = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    for (const key of Object.keys(clean)) if (key.startsWith('GIT_') && !/^GIT_(AUTHOR|COMMITTER)_/.test(key)) delete clean[key];
    return clean;
  };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (root, message, ...paths) => {
    for (const path of paths) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), `${message}: ${path}\n`);
    }
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', message);
  };
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ordewell-ios-queue-'));
    made.push(dir);
    return dir;
  };
  /**
   * The checkout actions/checkout gives the scope job: two commits deep, at the
   * last of `entries`, each a pull request (its paths) merged onto the one
   * before, on top of main. The remote is main as GitHub holds it.
   */
  const group = (...entries) => {
    const remote = temp();
    git(remote, 'init', '-q', '-b', 'main');
    commit(remote, 'base', 'ios/project.yml', 'packages/core/src/a.ts', 'docs/a.md');
    git(remote, 'checkout', '-qb', 'queue');
    entries.forEach((paths, i) => {
      git(remote, 'checkout', '-qb', `pr-${i}`, 'main');
      commit(remote, `pr ${i}`, ...paths);
      git(remote, 'checkout', '-q', 'queue');
      git(remote, 'merge', '-q', '--no-ff', '-m', `merge ${i}`, `pr-${i}`);
    });
    const root = join(temp(), 'checkout');
    git(remote, 'clone', '-q', '--depth=2', '--branch', 'queue', `file://${remote.replaceAll('\\', '/').replace(/^(?=[A-Za-z]:)/, '/')}`, root);
    return { root, remote };
  };
  const queued = (root, over = {}) => scopeForEvent('merge_group', root, workspaces, { queueBase: MAIN, ...over });
  const off = (scope) => CHECKS.filter((check) => !scope.checks[check]);

  it('is skipped, and nothing else is, for a group that changes core alone', () => {
    const { root, remote } = group(['packages/core/src/services/Session.ts']);
    const scope = queued(root);
    assert.deepEqual(off(scope), ['ios']);
    const everything = fullScope('', workspaces);
    assert.deepEqual({ ...scope, reason: '' }, { ...everything, checks: { ...everything.checks, ios: false } });
    assert.ok(scope.reason.includes(git(remote, 'rev-parse', 'main')), scope.reason);
  });

  for (const path of [
    'ios/App/OrdewellApp.swift', 'protocol/vectors/wire.json', 'protocol/vectors/noise/published.json',
    '.github/workflows/ci.yml', 'scripts/change-scope.mjs', 'scripts/ci-scope.mjs', 'a-root-file-no-one-judged',
  ]) {
    it(`runs for a group that changes ${path}`, () => {
      assert.deepEqual(off(queued(group(['packages/core/src/services/Session.ts', path]).root)), []);
    });
  }

  // The queue's grouping is HEADGREEN: entries land together on the last one's
  // run alone, so that run must answer for what the ones ahead of it changed.
  it('runs for a core-only entry queued behind one that changes ios/, which its run alone may land', () => {
    assert.deepEqual(off(queued(group(['ios/App/OrdewellApp.swift'], ['packages/core/src/services/Session.ts']).root)), []);
  });

  it('is skipped for that entry once the one ahead of it is main', () => {
    const { root, remote } = group(['ios/App/OrdewellApp.swift'], ['packages/core/src/services/Session.ts']);
    git(remote, 'branch', '-f', 'main', 'queue^1');
    assert.deepEqual(off(queued(root)), ['ios']);
  });

  it('runs when the group\'s change cannot be worked out', () => {
    const { root } = group(['packages/core/src/services/Session.ts']);
    for (const queueBase of [undefined, '', 'main; rm -rf /', '--upload-pack=x', 'refs/heads/gone', '0'.repeat(40)]) {
      const scope = queued(root, { queueBase });
      assert.deepEqual(off(scope), [], String(queueBase));
      assert.match(scope.reason, /could not read what changed/, String(queueBase));
    }
    git(root, 'remote', 'set-url', 'origin', join(root, 'no-such-remote'));
    assert.deepEqual(off(queued(root)), []);
    assert.deepEqual(off(queued(temp())), []);
  });

  it('runs when nothing differs from main, which proves nothing about the change', () => {
    const { root, remote } = group(['packages/core/src/services/Session.ts']);
    git(remote, 'branch', '-f', 'main', 'queue');
    assert.deepEqual(off(queued(root)), []);
  });

  it('runs on every other event, whatever base it is given', () => {
    const { root } = group(['packages/core/src/services/Session.ts']);
    for (const event of ['push', 'schedule', 'workflow_dispatch', 'workflow_call', '']) {
      assert.ok(scopeForEvent(event, root, workspaces, { queueBase: MAIN }).checks.ios, event);
    }
  });

  describe('as Required checks judges it', () => {
    const coreOnly = () => queued(group(['packages/core/src/services/Session.ts']).root);
    const needs = (scope, over = {}) => ({
      scope: { result: 'success', outputs: { scope: JSON.stringify(scope) } },
      ...Object.fromEntries(Object.keys(STEPS_BY_JOB).map((job) => [job, { result: 'success', outputs: { confirmed: 'true' } }])),
      ...Object.fromEntries(['real-engine', ...Object.keys(WINDOWS_JOBS)].map((job) => [job, { result: 'success', outputs: {} }])),
      ...Object.fromEntries(SEED_JOBS.map((job) => [job, { result: 'skipped', outputs: {} }])),
      ...over,
    });
    const ios = (result) => ({ ios: { result, outputs: {} } });

    it('passes a group that owed no ios without it', () => {
      assert.deepEqual(gateFailures('merge_group', needs(coreOnly(), ios('skipped'))), []);
    });

    it('fails a group whose ios was cancelled or failed, owed or not', () => {
      for (const scope of [coreOnly(), fullScope('', workspaces)]) {
        for (const result of ['cancelled', 'failure']) {
          assert.deepEqual(gateFailures('merge_group', needs(scope, ios(result))), [`ios: ${result}`]);
        }
      }
    });

    it('fails a group that owed ios and skipped it', () => {
      assert.deepEqual(gateFailures('merge_group', needs(fullScope('', workspaces), ios('skipped'))), ['ios: skipped']);
    });

    it('lets the queue leave out ios alone', () => {
      const scope = coreOnly();
      for (const check of CHECKS.filter((name) => name !== 'ios')) {
        const narrowed = { ...scope, checks: { ...scope.checks, [check]: false } };
        assert.notDeepEqual(gateFailures('merge_group', needs(narrowed, ios('skipped'))), [], check);
      }
    });

    it('lets no other full run leave it out', () => {
      for (const event of ['push', 'schedule', 'workflow_dispatch']) {
        assert.notDeepEqual(gateFailures(event, needs(coreOnly(), ios('skipped'))), [], event);
      }
    });
  });

  // GitHub concludes a run with skipped jobs a success, and lists it with no
  // word of them, so what a release and a push to main read is what it was.
  it('leaves the run a proof that a push to main and a release reuse', () => {
    const SHA = 'c193a94861597281b4910417928016bf9baf95ba';
    const findQueueRuns = () => JSON.stringify({ workflow_runs: [{
      id: 51026103568, html_url: 'https://github.com/ordewell/ordewell/actions/runs/51026103568', head_sha: SHA, event: 'merge_group',
      status: 'completed', conclusion: 'success', head_branch: 'gh-readonly-queue/main/pr-648-a621f40d6ede91c2c6ab3178e7140021811d8860', path: '.github/workflows/ci.yml',
    }] });
    assert.ok(queueProof(SHA, findQueueRuns).url);
    assert.equal(scopeForEvent('push', '.', workspaces, { sha: SHA, ref: MAIN, findQueueRuns }).mode, 'seed');
    assert.equal(scopeForEvent('push', '.', workspaces, { sha: SHA, reuseMainProof: true, findMainRuns: () => '[]', findQueueRuns }).mode, 'reused');
  });

  it('is what no release ships: no publishing workflow reads ios/', () => {
    for (const file of ['release', 'desktop-build', 'cli-build', 'homebrew-publish', 'mcp-registry-publish']) {
      assert.doesNotMatch(readFileSync(`.github/workflows/${file}.yml`, 'utf8'), /\bios\/|xcodebuild|OrdewellKit/, file);
    }
  });

  it('is decided by the scope job from the branch the queue merges into', () => {
    const { jobs } = load(readFileSync('.github/workflows/ci.yml', 'utf8'));
    const select = jobs.scope.steps.find((step) => step.id === 'select');
    assert.equal(select.env.QUEUE_BASE, '${{ github.event.merge_group.base_ref }}');

    const { root } = group(['packages/core/src/a.ts']);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/core'] }));
    writeFileSync(join(root, 'packages/core/package.json'), JSON.stringify({ name: 'core' }));
    for (const [QUEUE_BASE, expected] of [[MAIN, 'false'], ['', 'true']]) {
      const output = join(temp(), 'output');
      writeFileSync(output, '');
      const { status, stderr } = spawnSync(process.execPath, [resolve('scripts/ci-scope.mjs'), 'select'], {
        cwd: root, encoding: 'utf8', env: { ...env(), EVENT: 'merge_group', QUEUE_BASE, REUSE_MAIN_PROOF: '', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '' },
      });
      assert.equal(status, 0, stderr);
      assert.match(readFileSync(output, 'utf8'), new RegExp(`^ios=${expected}$`, 'm'), QUEUE_BASE);
    }
  });
});
