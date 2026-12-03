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
const OTHER = { desktop: ['windows-latest', 'ubuntu-latest'], cli: ['linux-x64', 'linux-arm64'] };
// One file for each thing MACOS_PATHS names.
const PACKAGING = {
  desktop: ['package.json', 'package-lock.json', '.nvmrc', 'LICENSE', 'NOTICE', 'AUTHORS.md', 'packages/core/package.json',
    'packages/ui/tsup.config.ts', 'packages/web/package.json', 'packages/desktop/electron-builder.yml', 'packages/desktop/vite.config.mts',
    'packages/desktop/build/entitlements.mac.plist', 'packages/desktop/resources/icon.png', 'packages/desktop/scripts/package.mjs',
    'scripts/build-legs.mjs', 'scripts/desktop-package-check.mjs', 'scripts/generate-third-party-notices.mjs',
    '.github/workflows/desktop-build.yml', '.github/workflows/verify-release-tag.mjs'],
  cli: ['package.json', 'package-lock.json', '.nvmrc', 'packages/cli/package.json', 'packages/core/tsup.config.ts', 'packages/web/package.json',
    'scripts/sea/build.mjs', 'packaging/sea/entitlements.plist', 'bench/live/drive-binary.mjs', 'bench/live/mock-provider.mjs',
    'scripts/build-legs.mjs', '.github/workflows/cli-build.yml', '.github/workflows/verify-release-tag.mjs'],
};

for (const name of ['desktop', 'cli']) {
  const built = (options) => names(buildLegs(name, legsOf(name), { changed: () => ['packages/core/src/index.ts'], ...options }));

  describe(`${name}-build.yml's legs`, () => {
    it('names every leg, each with a timeout', () => {
      assert.deepEqual(names(legsOf(name)), EVERY[name]);
      for (const leg of legsOf(name)) assert.ok(Number.isInteger(leg.timeout) && leg.timeout > 0, leg.os);
    });

    it('leaves macOS out of a pull request that changes sources alone', () => {
      assert.deepEqual(built({ event: 'pull_request' }), OTHER[name]);
    });

    it('builds macOS for a pull request that touches packaging, or carries build-all', () => {
      for (const path of PACKAGING[name]) {
        assert.deepEqual(built({ event: 'pull_request', changed: () => ['docs/a.md', path] }), EVERY[name], path);
      }
      assert.deepEqual(built({ event: 'pull_request', buildAll: true }), EVERY[name]);
    });

    it('builds everything for a pull request whose files cannot be read', () => {
      assert.deepEqual(built({ event: 'pull_request', changed: () => { throw new Error('no merge'); } }), EVERY[name]);
    });

    it('builds macOS in the merge queue and on a push to main', () => {
      for (const event of ['merge_group', 'push']) assert.deepEqual(built({ event }), MAC[name], event);
    });

    it('builds everything by hand and for a release, whatever event the release carries', () => {
      assert.deepEqual(built({ event: 'workflow_dispatch' }), EVERY[name]);
      for (const event of ['push', 'workflow_dispatch']) assert.deepEqual(built({ event, attach: true }), EVERY[name], event);
    });

    it('runs in the merge queue, on a push to main, by hand and when a label is added', () => {
      const { on } = workflows[name];
      assert.deepEqual(on.merge_group, { types: ['checks_requested'] });
      assert.deepEqual(on.push, { branches: ['main'] });
      assert.ok('workflow_dispatch' in on);
      assert.deepEqual(on.pull_request.types, ['opened', 'synchronize', 'reopened', 'labeled']);
    });

    // A path the workflow's filters miss never reaches the legs job at all.
    it('starts the workflow for every packaging path that owes it macOS', () => {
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

    it('writes the matrix as the legs job runs it', () => {
      const dir = mkdtempSync(join(tmpdir(), 'ordewell-legs-'));
      try {
        const output = join(dir, 'output');
        writeFileSync(output, '');
        const { status, stderr } = spawnSync(process.execPath, [resolve('scripts/build-legs.mjs'), name], {
          encoding: 'utf8',
          env: { ...process.env, EVENT: 'merge_group', ATTACH: '', BUILD_ALL: 'false', LEGS: choose(name).env.LEGS, GITHUB_OUTPUT: output },
        });
        assert.equal(status, 0, stderr);
        const [, matrix] = readFileSync(output, 'utf8').match(/^matrix=(.+)$/m);
        assert.deepEqual(names(JSON.parse(matrix)), MAC[name]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

it('refuses a workflow it has no macOS paths for', () => {
  assert.throws(() => buildLegs('nonsense', [], { event: 'push' }), /nonsense/);
});
