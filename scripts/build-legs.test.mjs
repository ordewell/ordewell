// Which legs of the two build workflows each kind of run builds, and the
// script as their `legs` job runs it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { load } from 'js-yaml';
import { buildLegs } from './build-legs.mjs';

const workflows = Object.fromEntries(['desktop', 'cli'].map((name) => [name, load(readFileSync(`.github/workflows/${name}-build.yml`, 'utf8'))]));
const choose = (name) => workflows[name].jobs.legs.steps.find((step) => step.id === 'legs');
const legsOf = (name) => JSON.parse(choose(name).env.LEGS);
const names = (legs) => legs.map((leg) => leg.target ?? leg.os);

const EVERY = { desktop: ['macos-latest', 'windows-latest', 'ubuntu-latest'], cli: ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'] };
const MAC = { desktop: ['macos-latest'], cli: ['darwin-arm64', 'darwin-x64'] };
// The queue builds what ci.yml's full run does not: it packages the desktop app
// and builds the linux-x64 binary on Linux itself.
// It builds no macOS leg: the pull request built them.
const QUEUE = { desktop: ['windows-latest'], cli: ['linux-arm64'] };
// The runner each leg of a pull request is built on.
const PULL_REQUEST_OS = { desktop: ['macos-15-intel', 'windows-latest', 'ubuntu-latest'], cli: ['macos-15', 'macos-15-intel', 'ubuntu-24.04', 'ubuntu-24.04-arm'] };
// One file for each thing PACKAGING_PATHS names.
const PACKAGING = {
  desktop: ['package.json', 'package-lock.json', '.nvmrc', 'tsconfig.json', 'LICENSE', 'NOTICE', 'AUTHORS.md', 'packaging/winget/Ordewell.Ordewell.yaml.tmpl',
    'packages/core/package.json', 'packages/ui/tsup.config.ts', 'packages/ui/tsconfig.build.json', 'packages/web/package.json',
    'packages/desktop/electron-builder.yml', 'packages/desktop/vite.config.mts', 'packages/desktop/tsconfig.renderer.json',
    'packages/desktop/build/entitlements.mac.plist', 'packages/desktop/resources/icon.png', 'packages/desktop/scripts/package.mjs',
    'scripts/build-legs.mjs', 'scripts/desktop-package-check.mjs', 'scripts/generate-third-party-notices.mjs', 'scripts/network-retry.mjs',
    'scripts/npm.mjs', '.github/workflows/desktop-build.yml', '.github/workflows/verify-release-tag.mjs'],
  cli: ['package.json', 'package-lock.json', '.nvmrc', 'tsconfig.json', 'packages/cli/package.json', 'packages/core/tsup.config.ts', 'packages/web/package.json',
    'packages/cli/tsconfig.json', 'packages/cli/src/sea.ts', 'scripts/sea/build.mjs', 'packaging/sea/entitlements.plist',
    'packaging/homebrew/ordewell.rb.tmpl', 'bench/live/drive-binary.mjs', 'bench/live/mock-provider.mjs', 'bench/live/start-mock.mjs',
    'bench/lib/free-port.mjs', 'scripts/build-legs.mjs', '.github/workflows/cli-build.yml', '.github/workflows/verify-release-tag.mjs'],
};
// Sources, tests and prose: ci.yml's Linux packaging, the queue's legs and the nightly run cover them.
const SOURCES = ['packages/core/src/index.ts', 'packages/desktop/src/main/index.ts', 'packages/cli/src/main.ts',
  'packages/web/server/daemon.ts', 'packages/ui/src/index.ts', 'packages/desktop/package.json.md', 'docs/a.md'];

for (const name of ['desktop', 'cli']) {
  const built = (options) => names(buildLegs(name, legsOf(name), { changed: () => SOURCES, ...options }));

  describe(`${name}-build.yml's legs`, () => {
    it('names every leg, each with a timeout', () => {
      assert.deepEqual(names(legsOf(name)), EVERY[name]);
      for (const leg of legsOf(name)) assert.ok(Number.isInteger(leg.timeout) && leg.timeout > 0, leg.os);
    });

    it('builds nothing for a pull request that changes sources alone', () => {
      assert.deepEqual(built({ event: 'pull_request' }), []);
    });

    it('builds every leg for a pull request that touches packaging, on its pull request runner', () => {
      for (const path of PACKAGING[name]) {
        const legs = buildLegs(name, legsOf(name), { event: 'pull_request', changed: () => ['docs/a.md', path] });
        assert.deepEqual(legs.map((leg) => leg.os), PULL_REQUEST_OS[name], path);
        assert.deepEqual(legs.map((leg) => leg.target), legsOf(name).map((leg) => leg.target), path);
      }
    });

    it('builds every leg as a release does for a pull request that carries build-all', () => {
      const legs = buildLegs(name, legsOf(name), { event: 'pull_request', buildAll: true, changed: () => SOURCES });
      assert.deepEqual(legs.map((leg) => leg.os), legsOf(name).map((leg) => leg.os));
    });

    it('builds everything for a pull request whose files cannot be read, and says so to its caller alone', (t) => {
      const print = t.mock.method(console, 'log', () => {});
      const warnings = [];
      const legs = buildLegs(name, legsOf(name), { event: 'pull_request', changed: () => { throw new Error('no merge\nmore'); }, warn: (message) => warnings.push(message) });
      assert.equal(legs.length, EVERY[name].length);
      assert.deepEqual(warnings, ['could not read what changed, so it builds as a packaging change does: no merge']);
      // A line printed here is an annotation on the CI run that tests this.
      assert.equal(print.mock.callCount(), 0);
    });

    it('takes no macOS runner in the merge queue, whatever the change, and does not ask what it was', () => {
      const changed = () => { throw new Error('asked'); };
      assert.deepEqual(built({ event: 'merge_group', changed, warn: assert.fail }), QUEUE[name]);
    });

    it('builds macOS on a push to main that changes the lockfile, as every release does, and nothing on any other', () => {
      assert.deepEqual(built({ event: 'push', changed: () => ['CHANGELOG.md', 'package-lock.json', 'packages/core/package.json'] }), MAC[name]);
      for (const path of [...SOURCES, ...PACKAGING[name].filter((path) => path !== 'package-lock.json')]) {
        assert.deepEqual(built({ event: 'push', changed: () => [path] }), [], path);
      }
    });

    it('builds macOS on main when what changed cannot be read', () => {
      assert.deepEqual(built({ event: 'push', changed: () => { throw new Error('no base'); } }), MAC[name]);
    });

    it('hands the matrix each leg without the field that is only for choosing', () => {
      for (const event of ['pull_request', 'push', 'schedule', 'merge_group']) {
        for (const leg of buildLegs(name, legsOf(name), { event, changed: () => ['package-lock.json'] })) assert.ok(!('pullRequestOs' in leg), event);
      }
    });

    it('builds everything by hand, every night and for a release, whatever event the release carries', () => {
      for (const event of ['workflow_dispatch', 'schedule']) assert.deepEqual(built({ event }), EVERY[name], event);
      for (const event of ['push', 'workflow_dispatch']) assert.deepEqual(built({ event, attach: true }), EVERY[name], event);
    });

    it('runs in the merge queue, on a push to main, every night, by hand and when a label is added', () => {
      const { on } = workflows[name];
      assert.deepEqual(on.merge_group, { types: ['checks_requested'] });
      assert.deepEqual(on.push, { branches: ['main'] });
      assert.ok('workflow_dispatch' in on);
      assert.match(on.schedule[0].cron, /^\d+ \d+ \* \* \*$/);
      assert.deepEqual(on.pull_request.types, ['opened', 'synchronize', 'reopened', 'labeled']);
    });

    if (name === 'desktop') {
      it('starts for a pull request into main or feature/remote-control', () => {
        assert.deepEqual(workflows[name].on.pull_request.branches, ['main', 'feature/remote-control']);
      });
    }

    // A path the workflow's filters miss never reaches the legs job at all.
    it('starts the workflow for every packaging path', () => {
      const filters = workflows[name].on.pull_request.paths;
      for (const path of PACKAGING[name]) {
        assert.ok(filters.some((filter) => (filter.endsWith('/**') ? path.startsWith(filter.slice(0, -2)) : filter === path)), path);
      }
    });

    it('builds the matrix the legs job chose, and gives every job a timeout', () => {
      const { jobs } = workflows[name];
      assert.equal(jobs.build.needs, 'legs');
      assert.equal(jobs.build.strategy.matrix.include, '${{ fromJSON(needs.legs.outputs.matrix) }}');
      assert.match(jobs.build['timeout-minutes'], /matrix\.timeout/);
      for (const [job, { 'timeout-minutes': timeout }] of Object.entries(jobs)) assert.ok(timeout, job);
      assert.equal(choose(name).run, `node scripts/build-legs.mjs ${name}`);
    });

    // An empty matrix fails a job rather than skipping it.
    it('skips the build when no leg is chosen', () => {
      assert.equal(workflows[name].jobs.build.if, "needs.legs.outputs.matrix != '[]'");
    });

    it('compares a push with the commit main was at, and gives the legs job no permission of its own', () => {
      assert.equal(workflows[name].jobs.legs.permissions, undefined);
      assert.deepEqual(workflows[name].permissions, { contents: 'read' });
      assert.equal(choose(name).env.BASE, '${{ github.event.before }}');
    });

    // The queue deletes its branch once it has merged, and this workflow is not
    // required, so its jobs can start after that.
    it('checks out the commit, never a branch that may be gone', () => {
      for (const [job, { steps }] of Object.entries(workflows[name].jobs)) {
        for (const { with: options = {} } of steps.filter((step) => step.uses?.startsWith('actions/checkout@'))) {
          assert.ok([undefined, '${{ inputs.tag || github.sha }}'].includes(options.ref), `${job}: ${options.ref}`);
        }
      }
    });

    it('is called by release.yml with every permission its jobs ask for', () => {
      const release = load(readFileSync('.github/workflows/release.yml', 'utf8'));
      const [caller] = Object.values(release.jobs).filter((job) => job.uses === `./.github/workflows/${name}-build.yml`);
      const rank = { none: 0, read: 1, write: 2 };
      for (const [job, { permissions = workflows[name].permissions }] of Object.entries(workflows[name].jobs)) {
        for (const [scope, level] of Object.entries(permissions)) {
          assert.ok(rank[caller.permissions[scope] ?? 'none'] >= rank[level], `${job} asks ${scope}: ${level}`);
        }
      }
    });

    // A cache a pull request or a queue entry saves is readable by its ref
    // alone, and enough of them evict main's.
    it('saves the npm cache on a push to main alone, and restores main\'s on every other run', () => {
      const { steps } = workflows[name].jobs.build;
      const setup = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
      assert.equal(setup.with.cache, "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && 'npm' || '' }}");
      assert.equal(setup.with['package-manager-cache'], false);
      const others = "github.event_name != 'push' || github.ref != 'refs/heads/main'";
      const find = steps.find((step) => step.id === 'npm-cache');
      const restore = steps.find((step) => step.uses?.startsWith('actions/cache/restore@'));
      assert.equal(find.if, others);
      assert.equal(restore.if, others);
      // The folder and the key setup-node saves under: another spelling of either is a miss.
      assert.match(find.run, /path=\$\(npm config get cache\)/);
      assert.match(find.run, /arch=\$\(node -p process\.arch\)/);
      assert.equal(restore.with.path, '${{ steps.npm-cache.outputs.path }}');
      assert.equal(restore.with.key, "node-cache-${{ runner.os }}-${{ steps.npm-cache.outputs.arch }}-npm-${{ hashFiles('package-lock.json') }}");
      assert.ok(steps.indexOf(restore) < steps.findIndex((step) => step.run === 'npm ci'));
      assert.deepEqual(steps.filter((step) => /^actions\/cache(\/save)?@/.test(step.uses ?? '')), []);
    });

    it('writes the matrix as the legs job runs it', () => {
      const dir = mkdtempSync(join(tmpdir(), 'ordewell-legs-'));
      try {
        const output = join(dir, 'output');
        writeFileSync(output, '');
        const { status, stderr } = spawnSync(process.execPath, [resolve('scripts/build-legs.mjs'), name], {
          encoding: 'utf8',
          env: { ...process.env, EVENT: 'merge_group', BASE: '', ATTACH: '', BUILD_ALL: 'false', LEGS: choose(name).env.LEGS, GITHUB_OUTPUT: output },
        });
        assert.equal(status, 0, stderr);
        const [, matrix] = readFileSync(output, 'utf8').match(/^matrix=(.+)$/m);
        assert.deepEqual(names(JSON.parse(matrix)), QUEUE[name]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

// A push to main saves the macOS caches (its legs) and ci.yml the Linux x64 and
// Windows ones; linux-arm64 is built by neither.
it('seeds the linux-arm64 npm cache from a push to main, installing only when it is missing', () => {
  const seed = workflows.cli.jobs['seed-npm-cache'];
  assert.equal(seed.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
  assert.equal(seed['runs-on'], legsOf('cli').find((leg) => leg.target === 'linux-arm64').os);
  const setup = seed.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.deepEqual([setup.id, setup.with.cache], ['node', 'npm']);
  const install = seed.steps.find((step) => step.run);
  assert.deepEqual([install.if, install.run], ["steps.node.outputs.cache-hit != 'true'", 'npm ci --ignore-scripts']);
});

it('refuses a workflow it has no packaging paths for', () => {
  assert.throws(() => buildLegs('nonsense', [], { event: 'push' }), /nonsense/);
});
