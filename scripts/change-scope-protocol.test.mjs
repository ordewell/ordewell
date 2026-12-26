// protocol/ holds the wire vectors core's relay codec tests read (ADR-0088).
// The relay and the iOS app read them too, but neither is a workspace, so a
// change there owes core's suites, the relay job (relay/) and the ios job
// (ios/), never the full run.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readWorkspaces, selectScope } from './change-scope.mjs';

const workspaces = readWorkspaces();
const onChecks = (scope) => Object.entries(scope.checks).filter(([, on]) => on).map(([check]) => check).sort();

describe('protocol/', () => {
  it('runs core\'s full suite, on Linux and Windows, for a vector file', () => {
    const scope = selectScope(['protocol/vectors/wire.json'], workspaces);
    assert.equal(scope.mode, 'selected');
    assert.deepEqual(scope.suites, { 'packages/core': 'full' });
    assert.deepEqual(scope.windowsSuites, { 'packages/core': 'full' });
    // The relay's tests and the iOS app's read the vectors too (ADR-0088).
    assert.deepEqual(onChecks(scope), ['ios', 'merge', 'relay', 'suites', 'windows']);
  });

  it('runs the desktop check too for a Noise vector file, which Electron runs', () => {
    const scope = selectScope(['protocol/vectors/noise/ordewell.json'], workspaces);
    assert.equal(scope.mode, 'selected');
    assert.deepEqual(scope.suites, { 'packages/core': 'full' });
    assert.deepEqual(onChecks(scope), ['desktop', 'ios', 'merge', 'suites', 'windows']);
  });

  it('runs web\'s suite too for the push vectors, whose hand-over the daemon\'s route answers', () => {
    const scope = selectScope(['protocol/vectors/push.json'], workspaces);
    assert.equal(scope.mode, 'selected');
    assert.deepEqual(scope.suites, { 'packages/core': 'full', 'packages/web': 'full' });
    assert.deepEqual(onChecks(scope), ['ios', 'merge', 'relay', 'suites', 'windows']);
  });

  it('owes the desktop check alone for the script that runs the Noise vectors under Electron', () => {
    const scope = selectScope(['scripts/noise-vectors.mjs'], workspaces);
    assert.deepEqual(scope.suites, {});
    assert.deepEqual(onChecks(scope), ['desktop']);
  });

  it('owes nothing for its README, which no test reads', () => {
    const scope = selectScope(['protocol/README.md'], workspaces);
    assert.equal(scope.mode, 'docs');
    assert.deepEqual(scope.suites, {});
  });

  it('is judged with the rest of a change, not as the full run', () => {
    const scope = selectScope(['protocol/vectors/wire.json', 'packages/core/src/remote/relay/frames.ts'], workspaces);
    assert.equal(scope.mode, 'selected');
  });

  it('owes bench for this test file itself, as the other selection tests do', () => {
    const scope = selectScope(['scripts/change-scope-protocol.test.mjs'], workspaces);
    assert.deepEqual(onChecks(scope), ['bench', 'harness']);
  });
});
