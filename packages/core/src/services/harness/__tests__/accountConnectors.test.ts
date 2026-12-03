import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { homeEnv, setEnv } from '../../../testEnv';
import { addRunnerAccount } from '../../RunnerAccounts';
import { accountProcessDeps, connectorFor, createPlannerAdapter, createTaskAdapter, CONNECTORS, runnerPlans } from '../connectors';
import type { AgentProcessDeps } from '../AgentAdapter';
import { inTurnAgents } from '../../PlanPrompts';
import { nativeShellOffer } from '../nativeShell';

let restore: () => void;
beforeEach(() => { restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-account-connectors-')))); });
afterEach(() => restore());

const deps = (workspace: Record<string, string>): AgentProcessDeps => ({
  spawn: () => { throw new Error('no spawn in this test'); },
  fetch: globalThis.fetch,
  workspaceEnv: async () => workspace,
});

describe("an account's runner at spawn (ADR-0082)", () => {
  it("is driven by its agent's connector, and plans where the agent plans", () => {
    addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    expect(connectorFor('claude-code:work')).toBe(CONNECTORS['claude-code']);
    expect(runnerPlans('claude-code:work')).toBe(true);
    expect(connectorFor('toString:x')).toBeUndefined();
  });

  it("puts the account's folder over a workspace that sets the same variable, keeping the rest", async () => {
    const account = addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    const workspace = { CLAUDE_CONFIG_DIR: '/projects/app/.claude-team', FOO: 'bar' };
    const env = await accountProcessDeps('claude-code:work', deps(workspace)).workspaceEnv!('/projects/app');
    expect(env).toEqual({ CLAUDE_CONFIG_DIR: account.home, FOO: 'bar' });
  });

  it('leaves the plain runner on the workspace as it is: its default sign-in, or what the workspace chose', async () => {
    const plain = deps({ CLAUDE_CONFIG_DIR: '/projects/app/.claude-team' });
    expect(accountProcessDeps('claude-code', plain)).toBe(plain);
  });

  it('refuses to start an account this machine does not hold, for a task and a planner alike', () => {
    expect(() => createTaskAdapter('codex:gone', deps({}))).toThrow(/No account "gone" for Codex on this machine/);
    expect(() => createPlannerAdapter('codex:gone', deps({}))).toThrow(/No account "gone" for Codex/);
  });

  it("plans as its agent does: the agent's own subagent tool and native-shell rules", () => {
    expect(inTurnAgents(true, 'claude-code:work')).toBe(inTurnAgents(true, 'claude-code'));
    expect(nativeShellOffer({ runner: 'codex:personal', version: '0.172.0', platform: 'darwin' })).toEqual(nativeShellOffer({ runner: 'codex', version: '0.172.0', platform: 'darwin' }));
  });
});
