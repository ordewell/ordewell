// What scripts/app-store-changes.mjs says goes into the app, against what
// esbuild really puts in the session page, on this repository's own sources.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { before, describe, it } from 'node:test';
import { build } from 'esbuild';
import { changesInTheApp, pageSources } from './app-store-changes.mjs';

const ROOT = resolve('.');
const LOCK = readFileSync('package-lock.json', 'utf8');
const changed = (...paths) => changesInTheApp(ROOT, paths, LOCK);

describe('the session page', () => {
  /** Every file and npm package esbuild reads for the page, with core taken from its sources. */
  const bundled = { files: [], packages: new Set() };
  before(async () => {
    const { metafile } = await build({
      absWorkingDir: ROOT, entryPoints: ['packages/ui/src/phone/main.tsx'], bundle: true, write: false, metafile: true, outdir: 'never-written', logLevel: 'error', jsx: 'automatic', external: ['path', 'node:path'],
      plugins: [{
        name: 'as-tsup.phone.config.ts',
        setup(page) {
          page.onResolve({ filter: /^@ordewell\/core/ }, ({ path }) => ({ path: resolve('packages/core/src', `${path.slice('@ordewell/core/'.length) || 'index'}.ts`) }));
          page.onResolve({ filter: /\/MermaidDiagram$/ }, () => ({ path: 'none', namespace: 'none' }));
          page.onLoad({ filter: /.*/, namespace: 'none' }, () => ({ contents: 'export default () => null;' }));
        },
      }],
    });
    const named = new Set();
    for (const [file, { imports }] of Object.entries(metafile.inputs)) {
      if (file.startsWith('packages/')) {
        bundled.files.push(file);
        for (const { path } of imports) if (path.startsWith('node_modules/')) named.add(path.split('/').slice(1, path.startsWith('node_modules/@') ? 3 : 2).join('/'));
      }
    }
    bundled.packages = named;
  });

  it('misses no file and no package that is in it', () => {
    const { files, packages } = pageSources(ROOT);
    assert.ok(bundled.files.length > 100, `${bundled.files.length} files`);
    assert.deepEqual(bundled.files.filter((file) => !files.has(file)), []);
    assert.deepEqual([...bundled.packages].filter((name) => !packages.has(name)), []);
  });

  it('is no more than a part of core, whose every release would else be an app update', () => {
    const more = [...pageSources(ROOT).files].filter((file) => !bundled.files.includes(file));
    assert.ok(more.length <= 25, `named, and not in the page: ${more.join(', ')}`);
  });
});

describe('a change goes into the app', () => {
  for (const path of [
    'ios/App/OrdewellApp.swift', 'ios/project.yml', 'ios/Signing.xcconfig', 'ios/Push/NotificationService.swift',
    'ios/OrdewellKit/Sources/OrdewellKit/Resources/demo-recording.json', 'protocol/vectors/wire.json',
    'packages/ui/src/phone/PhoneApp.tsx', 'packages/ui/src/phone/phone.css', 'packages/core/src/plan-utils.ts', 'packages/ui/tsup.phone.config.ts',
  ]) it(`with ${path}`, () => assert.deepEqual(changed('README.md', path), [path]));

  it('with another version of a package the page is built from', () => {
    const before = JSON.parse(LOCK);
    before.packages['node_modules/lucide-react'].version = '0.0.1';
    before.packages['node_modules/hono'].version = '0.0.1';
    const now = JSON.parse(LOCK).packages['node_modules/lucide-react'].version;
    assert.deepEqual(changesInTheApp(ROOT, ['package-lock.json'], JSON.stringify(before)), [`lucide-react ${now}`]);
  });
});

describe('a change stays out of the app', () => {
  for (const path of [
    'ios/README.md', 'ios/store/whats-new.txt', 'ios/store/screenshots/ipad-13/1-plan.png', 'ios/screenshots/Shots.swift', 'ios/.gitignore',
    'ios/OrdewellKit/Tests/OrdewellKitTests/Fixtures.swift', 'ios/OrdewellKit/scripts/swift-test-clt.sh', 'protocol/README.md',
    'packages/ui/src/phone/__tests__/PhoneApp.test.tsx', 'packages/core/src/services/PlanStore.ts', 'packages/cli/src/main.ts',
    'relay/src/room.ts', 'CHANGELOG.md', 'package.json', 'packages/ui/package.json', 'package-lock.json', '.github/workflows/ci.yml', 'scripts/change-scope.mjs',
  ]) it(`with ${path}`, () => assert.deepEqual(changed(path), []));
});
