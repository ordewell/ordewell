// The release guard (.github/workflows/verify-release-tag.mjs): the packages
// release in lockstep, so a published package must pin every @ordewell/*
// dependency to its own version. A caret range let `npm i ordewell@0.16.1`
// resolve core and web 0.16.2, and run a daemon of the wrong version.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const guard = join(root, '.github', 'workflows', 'verify-release-tag.mjs');
const scratch = mkdtempSync(join(tmpdir(), 'verify-release-tag-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const MANIFESTS = {
  'package.json': {},
  'packages/core/package.json': {},
  'packages/web/package.json': { dependencies: ['@ordewell/core'] },
  'packages/cli/package.json': { dependencies: ['@ordewell/core', '@ordewell/web'] },
  'packages/cli-alias/package.json': { dependencies: ['@ordewell/cli'] },
  'packages/vscode/package.json': { dependencies: ['@ordewell/core', '@ordewell/ui'] },
  'packages/ui/package.json': { peerDependencies: ['@ordewell/core'] },
  'packages/desktop/package.json': { dependencies: ['@ordewell/web'], devDependencies: ['@ordewell/core', '@ordewell/ui'] },
};

/** A checkout at `version` whose internal dependencies all read `range(version)`, except `overrides`. */
function checkout(name, version, range, overrides = {}) {
  const dir = join(scratch, name);
  for (const [path, fields] of Object.entries(MANIFESTS)) {
    const manifest = { name: path, version };
    for (const [field, deps] of Object.entries(fields)) {
      manifest[field] = Object.fromEntries(deps.map((dep) => [dep, overrides[`${path} ${dep}`] ?? range(version)]));
    }
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(manifest, null, 2));
  }
  return dir;
}

function verify(cwd, tag) {
  return spawnSync(process.execPath, [guard, tag], { cwd, encoding: 'utf8' });
}

describe('verify-release-tag', () => {
  it('passes a checkout whose internal dependencies are pinned exactly to the tag', () => {
    const run = verify(checkout('exact', '1.2.3', (v) => v), 'v1.2.3');
    assert.equal(run.status, 0, run.stderr);
  });

  it('fails a caret range, naming the manifest, the dependency and the exact pin it wants', () => {
    const dir = checkout('caret', '1.2.3', (v) => v, { 'packages/cli/package.json @ordewell/core': '^1.2.3' });
    const run = verify(dir, 'v1.2.3');
    assert.equal(run.status, 1);
    assert.match(run.stderr, /packages\/cli\/package\.json: @ordewell\/core is \^1\.2\.3, expected 1\.2\.3/);
  });

  it('fails a pin to another version', () => {
    const dir = checkout('stale', '1.2.3', (v) => v, { 'packages/web/package.json @ordewell/core': '1.2.2' });
    const run = verify(dir, 'v1.2.3');
    assert.equal(run.status, 1);
    assert.match(run.stderr, /packages\/web\/package\.json: @ordewell\/core is 1\.2\.2, expected 1\.2\.3/);
  });

  it('holds for this checkout, between releases too', () => {
    const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const run = verify(root, `v${version}`);
    assert.equal(run.status, 0, run.stderr);
  });
});
