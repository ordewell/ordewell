// Which legs of the two build workflows each kind of run builds, and the
// script as their `legs` job runs it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { load } from 'js-yaml';
import { buildLegs, chooseLegs } from './build-legs.mjs';

const workflows = Object.fromEntries(['desktop', 'cli'].map((name) => [name, load(readFileSync(`.github/workflows/${name}-build.yml`, 'utf8'))]));
const choose = (name) => workflows[name].jobs.legs.steps.find((step) => step.id === 'legs');
const legsOf = (name) => JSON.parse(choose(name).env.LEGS);
const names = (legs) => legs.map((leg) => leg.target ?? leg.os);

const EVERY = { desktop: ['macos-latest', 'windows-latest', 'ubuntu-latest'], cli: ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'] };
const MAC = { desktop: ['macos-latest'], cli: ['darwin-arm64', 'darwin-x64'] };
// The queue builds what ci.yml's full run does not: it packages the desktop app
// and builds the linux-x64 binary on Linux itself.
const QUEUE = { desktop: ['macos-latest', 'windows-latest'], cli: ['darwin-arm64', 'darwin-x64', 'linux-arm64'] };
// macOS runners are few, so a change that touches no packaging path waits for none.
const QUEUE_NO_MAC = { desktop: ['windows-latest'], cli: ['linux-arm64'] };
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
// Sources, tests and prose: ci.yml's Linux packaging, the queue's other legs and the nightly run cover them.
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

    it('builds every leg for a pull request that touches packaging, or carries build-all', () => {
      for (const path of PACKAGING[name]) {
        assert.deepEqual(built({ event: 'pull_request', changed: () => ['docs/a.md', path] }), EVERY[name], path);
      }
      assert.deepEqual(built({ event: 'pull_request', buildAll: true }), EVERY[name]);
    });

    it('builds everything for a pull request whose files cannot be read', () => {
      assert.deepEqual(built({ event: 'pull_request', changed: () => { throw new Error('no merge'); } }), EVERY[name]);
    });

    it('builds every leg ci.yml does not in the merge queue for a packaging change, so none reaches main unbuilt', () => {
      for (const path of PACKAGING[name]) {
        assert.deepEqual(built({ event: 'merge_group', changed: () => ['docs/a.md', path] }), QUEUE[name], path);
      }
    });

    it('takes no macOS runner in the merge queue for a change that touches no packaging', () => {
      assert.deepEqual(built({ event: 'merge_group' }), QUEUE_NO_MAC[name]);
    });

    it('builds macOS on a push to main that touches packaging, and nothing on any other', () => {
      for (const path of PACKAGING[name]) assert.deepEqual(built({ event: 'push', changed: () => [path] }), MAC[name], path);
      assert.deepEqual(built({ event: 'push' }), []);
    });

    it('builds macOS in the queue and on main when what changed cannot be read', () => {
      const changed = () => { throw new Error('no base'); };
      assert.deepEqual(built({ event: 'merge_group', changed }), QUEUE[name]);
      assert.deepEqual(built({ event: 'push', changed }), MAC[name]);
    });

    describe('on a push to main the merge queue\'s run of this workflow proved', () => {
      // What `gh api repos/{repo}/actions/workflows/<file>/runs?head_sha=…&event=merge_group` prints.
      const SHA = 'f53af78f83930b0618517b85b3d89ac1aedf5e86';
      const URL = `https://github.com/ordewell/ordewell/actions/runs/${name === 'desktop' ? 50834457996 : 50834457838}`;
      const queueRun = {
        id: name === 'desktop' ? 50834457996 : 50834457838, html_url: URL, head_sha: SHA, event: 'merge_group', status: 'completed', conclusion: 'success',
        head_branch: 'gh-readonly-queue/main/pr-609-ce208dfe96d31615df95f89e0b5552e7b5209d2f', path: `.github/workflows/${name}-build.yml`,
      };
      const runs = (...list) => JSON.stringify({ total_count: list.length, workflow_runs: list });
      const pushed = (output, over = {}) => {
        const asked = [];
        const findQueueRuns = (sha) => {
          asked.push(sha);
          if (output instanceof Error) throw output;
          return output;
        };
        const chosen = chooseLegs(name, legsOf(name), { event: 'push', ref: 'refs/heads/main', sha: SHA, findQueueRuns, changed: () => PACKAGING[name], ...over });
        return { ...chosen, asked };
      };

      it('builds nothing, seeds the macOS caches, and names the run', () => {
        const { legs, seed, proof, reason, asked } = pushed(runs(queueRun));
        assert.deepEqual(asked, [SHA]);
        assert.deepEqual(legs, []);
        assert.deepEqual(names(seed), MAC[name]);
        assert.deepEqual(proof, { url: URL, sha: SHA });
        assert.ok(reason.includes(URL), reason);
      });

      for (const [title, output] of [
        ['no queue run at that commit', runs()],
        ['a failed queue run', runs({ ...queueRun, conclusion: 'failure' })],
        ['a queue run still in progress', runs({ ...queueRun, status: 'in_progress', conclusion: null })],
        ['a queue run for a different SHA', runs({ ...queueRun, head_sha: '0'.repeat(40) })],
        ['ci.yml\'s queue run, not this workflow\'s', runs({ ...queueRun, path: '.github/workflows/ci.yml' })],
        ['the lookup throwing', new Error('gh: HTTP 403: Resource not accessible by integration (HTTP 403)')],
        ['output that is not JSON', 'gh: To use GitHub CLI in a GitHub Actions workflow, set the GH_TOKEN environment variable.'],
      ]) {
        it(`builds macOS as before for ${title}, and says why`, () => {
          const { legs, seed, proof, reason } = pushed(output);
          assert.deepEqual(names(legs), MAC[name]);
          assert.deepEqual(seed, []);
          assert.equal(proof, undefined);
          assert.match(reason, /^push builds macOS: ./);
        });
      }

      it('builds, seeds and claims nothing when the push touches no packaging, whatever the queue\'s run says', () => {
        for (const output of [runs(queueRun), runs()]) {
          const { legs, seed, proof, asked } = pushed(output, { changed: () => SOURCES });
          assert.deepEqual([legs, seed, proof, asked], [[], [], undefined, []]);
        }
      });

      it('never asks for a release, off main, or for any other event', () => {
        for (const over of [{ attach: true }, { ref: 'refs/tags/v0.14.0', attach: true }, { ref: 'refs/tags/v0.14.0' }, { event: 'merge_group' }, { event: 'pull_request' }, { event: 'workflow_dispatch' }]) {
          const { legs, seed, proof, asked } = pushed(runs(queueRun), over);
          assert.deepEqual(asked, [], JSON.stringify(over));
          assert.deepEqual(legs, buildLegs(name, legsOf(name), { event: 'push', changed: () => PACKAGING[name], ...over }), JSON.stringify(over));
          assert.deepEqual([seed, proof], [[], undefined], JSON.stringify(over));
        }
      });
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

    // The lookup of the queue's runs reads Actions; release.yml grants it too (below).
    it('lets the legs job look up the queue\'s run of this commit, and hands on what it chose', () => {
      const { legs } = workflows[name].jobs;
      assert.deepEqual(legs.permissions, { contents: 'read', actions: 'read' });
      assert.equal(choose(name).env.REF, '${{ github.ref }}');
      assert.equal(choose(name).env.GH_TOKEN, '${{ github.token }}');
      assert.equal(choose(name).env.BASE, '${{ github.event.merge_group.base_ref || github.event.before }}');
      assert.equal(legs.outputs.seed, '${{ steps.legs.outputs.seed }}');
      assert.equal(legs.outputs.proof, '${{ steps.legs.outputs.proof }}');
    });

    // A push the queue proved builds nothing, so these save main's macOS npm
    // cache, which pull requests and the queue restore, in its place.
    it('seeds the macOS npm cache on the legs the legs job names, installing only when it is missing', () => {
      const seed = workflows[name].jobs['seed-macos-npm-cache'];
      assert.equal(seed.needs, 'legs');
      assert.equal(seed.if, "needs.legs.outputs.seed != '[]'");
      assert.equal(seed.strategy.matrix.include, '${{ fromJSON(needs.legs.outputs.seed) }}');
      assert.equal(seed['runs-on'], '${{ matrix.os }}');
      const checkout = seed.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
      assert.equal(checkout.with['persist-credentials'], false);
      const setup = seed.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
      assert.deepEqual([setup.id, setup.with['node-version'], setup.with.cache], ['node', '22.x', 'npm']);
      const install = seed.steps.find((step) => step.run);
      assert.deepEqual([install.if, install.run], ["steps.node.outputs.cache-hit != 'true'", 'npm ci --ignore-scripts']);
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
        assert.match(readFileSync(output, 'utf8'), /^seed=\[\]$/m);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('asks gh for this workflow\'s queue run on a push to main, and writes the seed legs and the run it reuses', { skip: process.platform === 'win32' && 'the fake gh is a POSIX shim' }, () => {
      const SHA = 'f53af78f83930b0618517b85b3d89ac1aedf5e86';
      const URL = 'https://github.com/ordewell/ordewell/actions/runs/50834457996';
      const dir = mkdtempSync(join(tmpdir(), 'ordewell-legs-'));
      try {
        writeFileSync(join(dir, 'runs.json'), JSON.stringify({ total_count: 1, workflow_runs: [{
          id: 50834457996, html_url: URL, head_sha: SHA, event: 'merge_group', status: 'completed', conclusion: 'success',
          head_branch: 'gh-readonly-queue/main/pr-609-ce208dfe96d31615df95f89e0b5552e7b5209d2f', path: `.github/workflows/${name}-build.yml`,
        }] }));
        writeFileSync(join(dir, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$(dirname "$0")/args"\ncat "$(dirname "$0")/runs.json"\n`);
        chmodSync(join(dir, 'gh'), 0o755);
        const output = join(dir, 'output');
        const summary = join(dir, 'summary');
        writeFileSync(output, '');
        const { status, stdout, stderr } = spawnSync(process.execPath, [resolve('scripts/build-legs.mjs'), name], {
          encoding: 'utf8',
          env: {
            ...process.env, PATH: `${dir}:${process.env.PATH}`, EVENT: 'push', REF: 'refs/heads/main', GITHUB_SHA: SHA, GITHUB_REPOSITORY: 'ordewell/ordewell',
            BASE: '', ATTACH: '', BUILD_ALL: 'false', LEGS: choose(name).env.LEGS, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
          },
        });
        assert.equal(status, 0, stderr);
        assert.deepEqual(readFileSync(join(dir, 'args'), 'utf8').split('\n').filter(Boolean),
          ['api', '--method', 'GET', `repos/ordewell/ordewell/actions/workflows/${name}-build.yml/runs`, '-f', `head_sha=${SHA}`, '-f', 'event=merge_group', '-f', 'per_page=100']);
        const outputs = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
        assert.deepEqual(JSON.parse(outputs.matrix), []);
        assert.deepEqual(names(JSON.parse(outputs.seed)), MAC[name]);
        assert.equal(outputs.proof, URL);
        assert.match(stdout, new RegExp(`the merge queue's run ${URL} of ${name}-build\\.yml already built ${SHA}`));
        assert.ok(readFileSync(summary, 'utf8').includes(URL));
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
