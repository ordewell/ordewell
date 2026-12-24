// relay/ is the relay Worker (ADR-0088). It is not an npm workspace: its own
// package.json and lockfile keep wrangler out of the root install, and one CI
// job, `relay`, installs and tests it. A change there owes that job, and root
// lint for its sources, and never the full run; the wire vectors it reads owe
// it too.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHECKS, fullScope, missedSteps, owedSteps, readWorkspaces, scopeForEvent, selectScope } from './change-scope.mjs';

const workspaces = readWorkspaces();
const onChecks = (scope) => Object.entries(scope.checks).filter(([, on]) => on).map(([check]) => check).sort();

describe('relay/', () => {
  it('is a check of its own', () => {
    assert.ok(CHECKS.includes('relay'));
  });

  for (const path of ['relay/src/room.ts', 'relay/src/index.ts', 'relay/test/room.test.ts', 'relay/vitest.config.ts']) {
    it(`owes the relay job and lint for ${path}, and no workspace's suite`, () => {
      const scope = selectScope([path], workspaces);
      assert.equal(scope.mode, 'selected');
      assert.deepEqual(scope.suites, {});
      assert.deepEqual(scope.windowsSuites, {});
      assert.deepEqual(onChecks(scope), ['lint', 'relay']);
    });
  }

  for (const path of ['relay/wrangler.jsonc', 'relay/package.json', 'relay/package-lock.json', 'relay/tsconfig.json']) {
    it(`owes the relay job alone for ${path}`, () => {
      const scope = selectScope([path], workspaces);
      assert.equal(scope.mode, 'selected');
      assert.deepEqual(onChecks(scope), ['relay']);
    });
  }

  it('owes nothing for its README, which no test reads', () => {
    const scope = selectScope(['relay/README.md'], workspaces);
    assert.equal(scope.mode, 'docs');
    assert.deepEqual(onChecks(scope), []);
  });

  it('is owed by a change to the wire vectors it reads, beside core\'s suites', () => {
    const scope = selectScope(['protocol/vectors/wire.json'], workspaces);
    assert.deepEqual(scope.suites, { 'packages/core': 'full' });
    assert.ok(scope.checks.relay);
  });

  it('is owed by either end of a phone\'s connection, which the phone e2e joins through it', () => {
    for (const path of [
      'packages/web/server/phone/relayLink.ts', 'packages/web/server/phone/__tests__/testPhone.ts', 'packages/web/server/security/phoneGate.ts',
      'packages/core/src/remote/noise/session.ts', 'packages/core/src/remote/relay/frames.ts', 'packages/core/src/remote/channel/channel.ts',
    ]) {
      const scope = selectScope([path], workspaces);
      assert.ok(scope.checks.relay, path);
      assert.ok(owedSteps(scope).some((step) => step.job === 'build-and-test' && step.id === 'phone-e2e'), path);
    }
    assert.equal(selectScope(['packages/core/src/remote/ssh.ts'], workspaces).checks.relay, false);
  });

  it('is not owed by a change that cannot reach it', () => {
    for (const path of ['packages/core/src/services/createSession.ts', 'packages/cli/src/tui/view.ts', 'protocol/README.md']) {
      assert.equal(selectScope([path], workspaces).checks.relay, false, path);
    }
  });

  it('is judged with the rest of a change, not as the full run', () => {
    const scope = selectScope(['relay/src/room.ts', 'packages/cli/src/tui/view.ts'], workspaces);
    assert.equal(scope.mode, 'selected');
    assert.ok(scope.checks.relay);
    assert.deepEqual(Object.keys(scope.suites), ['packages/cli']);
  });

  it('is owed by every full run: a push, the merge queue and the nightly one', () => {
    assert.ok(fullScope('test', workspaces).checks.relay);
    for (const event of ['push', 'merge_group', 'schedule', 'workflow_dispatch']) {
      assert.ok(scopeForEvent(event, '.', workspaces).checks.relay, event);
    }
  });

  it('owes its typecheck and its tests, and the job misses either one it did not run', () => {
    const scope = selectScope(['relay/src/room.ts'], workspaces);
    assert.deepEqual(owedSteps(scope).filter((step) => step.job === 'relay').map((step) => step.id), ['relay-typecheck', 'relay-tests']);
    assert.deepEqual(missedSteps(scope, { 'relay-typecheck': { outcome: 'success' } }, 'relay'), ['relay-tests: did not run']);
    assert.deepEqual(missedSteps(scope, { 'relay-typecheck': { outcome: 'success' }, 'relay-tests': { outcome: 'success' } }, 'relay'), []);
  });

  it('owes the job nothing it did not ask for: another change owes it no step', () => {
    const scope = selectScope(['packages/cli/src/tui/view.ts'], workspaces);
    assert.deepEqual(missedSteps(scope, {}, 'relay'), []);
  });

  it('owes bench for this test file itself, as the other selection tests do', () => {
    const scope = selectScope(['scripts/change-scope-relay.test.mjs'], workspaces);
    assert.deepEqual(onChecks(scope), ['bench', 'harness']);
  });
});
