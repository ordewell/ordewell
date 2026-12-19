// ios/ is the iOS app (#376, ADR-0088): an XcodeGen project and the SwiftPM
// package OrdewellKit, outside the npm workspaces. One CI job, `ios`, on a
// macOS runner, builds and tests it. A change there owes that job alone, never
// the full run; the wire and Noise vectors it reads under protocol/ owe it too.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHECKS, fullScope, missedSteps, owedSteps, readWorkspaces, scopeForEvent, selectScope } from './change-scope.mjs';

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

  it('is owed by every full run: a push, the merge queue and the nightly one', () => {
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
