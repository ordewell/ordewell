// ios/ is the iOS app (#376, ADR-0088): an XcodeGen project and the SwiftPM
// package OrdewellKit, outside the npm workspaces. One CI job, `ios`, on a
// macOS runner, builds and tests it. A change there owes that job alone, never
// the full run; the wire and Noise vectors it reads under protocol/ owe it too.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { load } from 'js-yaml';
import {
  CHECKS, SEED_JOBS, STEPS_BY_JOB, WINDOWS_JOBS, fullScope, gateFailures, missedSteps, owedSteps, queueProof, readWorkspaces, scopeForEvent, selectScope,
} from './change-scope.mjs';

const workspaces = readWorkspaces();
const onChecks = (scope) => Object.entries(scope.checks).filter(([, on]) => on).map(([check]) => check).sort();
const offChecks = (scope) => CHECKS.filter((check) => !scope.checks[check]);

// `git diff --name-only v0.17.11^1 v0.17.11`, the pull request that released
// 0.17.11: version numbers in the manifests, the lockfile and the prose.
const AUTHORS = ['AUTHORS.md', ...['cli-alias', 'cli', 'core', 'desktop', 'ui', 'vscode', 'web'].map((dir) => `packages/${dir}/AUTHORS.md`)];
const RELEASE = [
  'CHANGELOG.md', 'README.ja.md', 'README.ko.md', 'README.md', 'README.zh-CN.md', 'SECURITY.md', 'package-lock.json', 'package.json',
  'packages/cli-alias/package.json', 'packages/cli/README.md', 'packages/cli/package.json', 'packages/core/package.json',
  'packages/desktop/package.json', 'packages/ui/package.json', 'packages/vscode/README.md', 'packages/vscode/package.json',
  'packages/web/package.json',
];

describe('ios/', () => {
  it('is a check of its own', () => {
    assert.ok(CHECKS.includes('ios'));
  });

  for (const path of [
    'ios/App/OrdewellApp.swift',
    'ios/OrdewellKit/Sources/OrdewellKit/Noise/HandshakeState.swift', 'ios/OrdewellKit/Tests/OrdewellKitTests/Fixtures.swift',
    'ios/.gitignore',
  ]) {
    it(`owes the ios job alone for ${path}, and no workspace's suite`, () => {
      const scope = selectScope([path], workspaces);
      assert.equal(scope.mode, 'selected');
      assert.deepEqual(scope.suites, {});
      assert.deepEqual(scope.windowsSuites, {});
      assert.deepEqual(onChecks(scope), ['ios']);
    });
  }

  for (const path of ['ios/project.yml', 'ios/OrdewellKit/Package.swift']) {
    it(`owes bench too for ${path}, whose test holds it to the encryption declaration`, () => {
      const scope = selectScope([path], workspaces);
      assert.deepEqual(scope.suites, {});
      assert.deepEqual(onChecks(scope).filter((check) => check !== 'harness'), ['bench', 'ios']);
    });
  }

  for (const path of ['ios/store/description.txt', 'ios/store/screenshots/ipad-13/1-plan.png', 'ios/screenshots/Shots.swift', 'scripts/app-store.mjs', 'scripts/app-store.test.mjs', 'scripts/app-store-screenshots.mjs', 'scripts/app-store-preview.mjs', 'ios/store/review-video.mp4',
    'scripts/app-store-fake.mjs', 'scripts/app-store-release.mjs', 'scripts/app-store-release.test.mjs', 'scripts/app-store-changes.mjs', 'scripts/app-store-changes.test.mjs']) {
    it(`owes bench alone for ${path}, which no build of the app has`, () => {
      const scope = selectScope([path], workspaces);
      assert.deepEqual(scope.suites, {});
      assert.deepEqual(onChecks(scope).filter((check) => check !== 'harness'), ['bench']);
    });
  }

  for (const file of ['Sources/OrdewellKit/Resources/session-routes.json', 'Sources/OrdewellKit/Resources/demo-recording.json', 'Tests/demo-trace.json']) {
    it(`owes ui's suite too for ${file}, which a test there writes and compares`, () => {
      const scope = selectScope([`ios/OrdewellKit/${file}`], workspaces);
      assert.deepEqual(scope.suites, { 'packages/ui': 'full' });
      assert.deepEqual(onChecks(scope).filter((check) => check !== 'suites'), ['ios']);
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

  it('is not owed by the READMEs\' pictures, which owe only the desktop e2e that draws them', () => {
    const pictures = execFileSync('git', ['ls-files', '-z', 'assets/readme'], { encoding: 'utf8' }).split('\0').filter(Boolean);
    assert.ok(pictures.length > 0);
    const scope = selectScope(['README.md', 'README.ja.md', ...pictures], workspaces);
    assert.equal(scope.mode, 'selected');
    assert.deepEqual(onChecks(scope), ['desktop']);
    assert.deepEqual(scope.suites, {});
    // Beside a change to the app, the job runs as ever, and what is no picture there is not judged.
    assert.ok(selectScope([...pictures, 'ios/App/OrdewellApp.swift'], workspaces).checks.ios);
    assert.equal(selectScope(['assets/readme/build.mjs'], workspaces).mode, 'full');
  });

  it('is judged with the rest of a change, not as the full run', () => {
    const scope = selectScope(['ios/App/OrdewellApp.swift', 'packages/cli/src/tui/view.ts'], workspaces);
    assert.equal(scope.mode, 'selected');
    assert.ok(scope.checks.ios);
    assert.deepEqual(Object.keys(scope.suites), ['packages/cli']);
  });

  it('is owed by every full run: a push, the nightly one and one by hand', () => {
    assert.ok(fullScope('test', workspaces).checks.ios);
    for (const event of ['push', 'schedule', 'workflow_dispatch']) {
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

// A release changes no file the ios job has: it must not wait for a macOS runner.
describe('the ios job on a release', () => {
  it('is left out, and nothing else is, of the release of 0.17.11', () => {
    const scope = selectScope(RELEASE, workspaces);
    assert.equal(scope.mode, 'full');
    assert.deepEqual(offChecks(scope), ['ios']);
    const everything = fullScope('', workspaces);
    assert.deepEqual({ ...scope, reason: '' }, { ...everything, checks: { ...everything.checks, ios: false } });
  });

  it('is left out of a release that also lists new authors, as 0.18.0 does', () => {
    assert.deepEqual(offChecks(selectScope([...RELEASE, ...AUTHORS, 'README.id.md', 'packages/vscode/CHANGELOG.md'], workspaces)), ['ios']);
  });

  for (const path of [
    'ios/project.yml', 'ios/App/OrdewellApp.swift', 'protocol/vectors/wire.json', 'protocol/vectors/noise/ordewell.json',
    '.github/workflows/ci.yml', '.github/workflows/release.yml', '.github/actions/setup/action.yml',
    'scripts/change-scope.mjs', 'scripts/ci-scope.mjs', 'scripts/npm.mjs', 'tsconfig.json', '.nvmrc', '.npmrc', 'NOTICE',
    'packages/cli-alias/bin.js', 'a-root-file-no-one-judged',
  ]) {
    it(`runs for the release's files plus ${path}`, () => {
      // Either side of the release's own files, so the order they are read in decides nothing.
      for (const paths of [[...RELEASE, path], [path, ...RELEASE]]) assert.ok(selectScope(paths, workspaces).checks.ios, paths[0]);
    });
  }

  // The job's confirm step loads ci-scope.mjs and whatever that imports, so
  // each is a file it reads, whichever other job owns it.
  it('runs for the release\'s files plus any script its confirm step loads', () => {
    const loaded = new Set();
    const load = (path) => {
      if (loaded.has(path)) return;
      loaded.add(path);
      for (const [, name] of readFileSync(path, 'utf8').matchAll(/^(?:import|export)\b[^\n]*?from '\.\/([^']+)';$/gm)) load(`scripts/${name}`);
    };
    load('scripts/ci-scope.mjs');
    assert.ok(loaded.has('scripts/change-scope.mjs'), [...loaded].join(' '));
    for (const path of loaded) assert.ok(selectScope([...RELEASE, path], workspaces).checks.ios, path);
  });

  // A dependency upgrade changes the same two files a version bump does, and the
  // job installs nothing: no version of anything in the lockfile reaches it.
  it('is left out of a dependency upgrade: the job installs nothing from the lockfile', () => {
    for (const paths of [['package-lock.json'], ['package.json', 'package-lock.json'], ['packages/web/package.json', 'package-lock.json']]) {
      assert.deepEqual(offChecks(selectScope(paths, workspaces)), ['ios'], paths.join(' '));
    }
  });

  // Why it may be left out: the job's checkout does not hold those files, so
  // nothing it runs can read one, now or after a change under ios/.
  it('checks out ios/, protocol/ and scripts/ alone, so it never has a file the release changes', () => {
    const { jobs } = load(readFileSync('.github/workflows/ci.yml', 'utf8'));
    const { with: checkout } = jobs.ios.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    // Cone mode would check out every file at the root, package.json among them.
    assert.equal(checkout['sparse-checkout-cone-mode'], false);
    assert.deepEqual(checkout['sparse-checkout'].trim().split('\n'), ['/ios/', '/protocol/', '/scripts/']);
    assert.doesNotMatch(JSON.stringify(jobs.ios.steps), /uses":"\.\/|\bnpm\b/);
  });

  it('confirms its steps with scripts/ alone, no package file beside it', () => {
    const root = mkdtempSync(join(tmpdir(), 'ordewell-ios-checkout-'));
    try {
      cpSync('scripts', join(root, 'scripts'), { recursive: true });
      const output = join(root, 'output');
      writeFileSync(output, '');
      const ran = Object.fromEntries(['ios-project', 'ios-kit-tests', 'ios-app-build'].map((id) => [id, { outcome: 'success' }]));
      const { status, stderr } = spawnSync(process.execPath, [join(root, 'scripts/ci-scope.mjs'), 'confirm'], {
        cwd: root, encoding: 'utf8',
        env: { ...process.env, JOB: 'ios', SCOPE: JSON.stringify(fullScope('', workspaces)), STEPS: JSON.stringify(ran), GITHUB_OUTPUT: output },
      });
      assert.equal(status, 0, stderr);
      assert.equal(readFileSync(output, 'utf8'), 'confirmed=true\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// GitHub can have no macOS runner to give, and the queue drops an entry whose
// check fails, so no entry waits for one.
describe('the ios job in the merge queue', () => {
  const MAIN = 'refs/heads/main';
  const queued = () => scopeForEvent('merge_group', '.', workspaces);
  const off = (scope) => CHECKS.filter((check) => !scope.checks[check]);

  it('is skipped, and nothing else is', () => {
    const scope = queued();
    assert.deepEqual(off(scope), ['ios', 'nix']);
    const everything = fullScope('', workspaces);
    assert.deepEqual({ ...scope, reason: '' }, { ...everything, checks: { ...everything.checks, ios: false, nix: false } });
  });

  // What makes leaving it out safe: a pull request that can break it runs it
  // before it is queued, and the nightly run asks again of what was merged.
  it('was run by every pull request that could break it, and is run again every night', () => {
    for (const path of ['ios/App/OrdewellApp.swift', 'protocol/vectors/wire.json', '.github/workflows/ci.yml', 'scripts/change-scope.mjs', 'scripts/ci-scope.mjs', 'a-root-file-no-one-judged']) {
      const scope = selectScope([path], workspaces);
      assert.ok(scope.checks.ios, path);
      for (const result of ['skipped', 'cancelled', 'failure']) assert.ok(gateFailures('pull_request', needs(scope, ios(result))).includes(`ios: ${result}`), `${path}: ${result}`);
    }
    for (const event of ['push', 'schedule', 'workflow_dispatch', 'workflow_call', '']) assert.ok(scopeForEvent(event, '.', workspaces).checks.ios, event);
    assert.ok(load(readFileSync('.github/workflows/ci.yml', 'utf8')).on.schedule[0].cron);
  });

  const needs = (scope, over = {}) => ({
    scope: { result: 'success', outputs: { scope: JSON.stringify(scope) } },
    ...Object.fromEntries(Object.keys(STEPS_BY_JOB).map((job) => [job, { result: 'success', outputs: { confirmed: 'true' } }])),
    ...Object.fromEntries(['real-engine', ...Object.keys(WINDOWS_JOBS)].map((job) => [job, { result: 'success', outputs: {} }])),
    ...Object.fromEntries(SEED_JOBS.map((job) => [job, { result: 'skipped', outputs: {} }])),
    ...over,
  });
  const ios = (result) => ({ ios: { result, outputs: {} } });

  describe('as Required checks judges it', () => {
    // The run a release reuses concludes a success only if this status does.
    it('passes a release without ios, on its pull request and in the queue, and still fails one cancelled', () => {
      for (const [event, scope] of [['merge_group', queued()], ['pull_request', selectScope(RELEASE, workspaces)]]) {
        // A release changes the lockfile, so its pull request owes `nix`; the queue does not.
        assert.deepEqual(gateFailures(event, needs(scope, ios('skipped'))), [], event);
        assert.deepEqual(gateFailures(event, needs(scope, ios('cancelled'))), ['ios: cancelled'], event);
      }
    });

    it('passes a queue entry without it', () => {
      assert.deepEqual(gateFailures('merge_group', needs(queued(), ios('skipped'))), []);
    });

    it('fails an entry whose ios was cancelled or failed, owed or not', () => {
      for (const scope of [queued(), fullScope('', workspaces)]) {
        for (const result of ['cancelled', 'failure']) {
          assert.deepEqual(gateFailures('merge_group', needs(scope, ios(result))), [`ios: ${result}`]);
        }
      }
    });

    it('fails an entry whose scope owed ios and skipped it', () => {
      assert.deepEqual(gateFailures('merge_group', needs(fullScope('', workspaces), ios('skipped'))), ['ios: skipped']);
    });

    it('lets the queue leave out ios and nix alone', () => {
      const scope = queued();
      for (const check of CHECKS.filter((name) => !['ios', 'nix'].includes(name))) {
        const narrowed = { ...scope, checks: { ...scope.checks, [check]: false } };
        assert.notDeepEqual(gateFailures('merge_group', needs(narrowed, ios('skipped'))), [], check);
      }
    });

    it('lets no other full run leave it out', () => {
      for (const event of ['push', 'schedule', 'workflow_dispatch']) {
        assert.notDeepEqual(gateFailures(event, needs(queued(), ios('skipped'))), [], event);
      }
    });
  });

  // GitHub concludes a run with skipped jobs a success, and lists it with no
  // word of them, so what a release and a push to main read is what it was.
  // release.yml calls ci.yml on the tag: with no proof to reuse it runs
  // everything, ios included, whatever the release changed.
  it('runs on a release that finds no run to reuse', () => {
    const none = () => JSON.stringify({ workflow_runs: [] });
    const scope = scopeForEvent('push', '.', workspaces, { reuseMainProof: true, sha: 'a'.repeat(40), findMainRuns: () => '[]', findQueueRuns: none });
    assert.deepEqual(off(scope), []);
  });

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

  it('is left out by the scope job as ci.yml runs it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ordewell-ios-queue-'));
    try {
      const output = join(dir, 'output');
      writeFileSync(output, '');
      const { status, stderr } = spawnSync(process.execPath, [resolve('scripts/ci-scope.mjs'), 'select'], {
        encoding: 'utf8', env: { ...process.env, EVENT: 'merge_group', REUSE_MAIN_PROOF: '', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '' },
      });
      assert.equal(status, 0, stderr);
      assert.match(readFileSync(output, 'utf8'), /^ios=false$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
