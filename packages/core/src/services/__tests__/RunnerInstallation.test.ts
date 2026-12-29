import { getEventListeners } from 'events';
import type { RunnerLaunch } from '../../plugins/types';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RunnerInstallation, parseCliVersion } from '../RunnerInstallation';
import type { ExecImpl } from '../ModelDiscovery';
import type { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { CLAUDE_CODE_MANIFEST } from '../../plugins/builtin/claude-code.manifest';
import { OPENCODE_MANIFEST } from '../../plugins/builtin/opencode.manifest';
import { CODEX_MANIFEST } from '../../plugins/builtin/codex.manifest';
import { COPILOT_CLI_MANIFEST } from '../../plugins/builtin/copilot-cli.manifest';
import { QWEN_CODE_MANIFEST } from '../../plugins/builtin/qwen.manifest';
import { CLINE_MANIFEST } from '../../plugins/builtin/cline.manifest';
import { GEMINI_CLI_MANIFEST } from '../../plugins/builtin/gemini-cli.manifest';
import { CURSOR_AGENT_MANIFEST } from '../../plugins/builtin/cursor-agent.manifest';
import { GOOSE_MANIFEST } from '../../plugins/builtin/goose.manifest';
import { ANTIGRAVITY_CLI_MANIFEST } from '../../plugins/builtin/antigravity-cli.manifest';
import { DEEPSEEK_HARNESS_MANIFEST } from '../../plugins/builtin/deepseek-harness.manifest';
import { GROK_BUILD_MANIFEST } from '../../plugins/builtin/grok-build.manifest';
import { KIMI_CODE_MANIFEST } from '../../plugins/builtin/kimi-code.manifest';
import { PI_MANIFEST } from '../../plugins/builtin/pi.manifest';
import { CONNECTORS } from '../harness/connectors';
import { forgetSignedOutRunnerAuth, recordedRunnerAuth, recordRunnerAuth, resetRunnerAuth, signedOutFromFailure, type RunnerAuthExec, type RunnerAuthExecResult } from '../runnerAuth';
import type { LaunchDeps } from '../../utils/launch';
import { augmentedPath, clearAugmentedPathCache } from '../../utils/shellPath';
import * as path from 'path';
import { plannerNotReadyFor } from '../plannerReadiness';
import { providerForRunner } from '../ProviderRegistry';
import { fakeConfig } from '../../testing';

/**
 * Off Windows' PATH lookup: these cases are about what `--version` and the
 * status command answer, not about which files this host's PATH holds.
 */
const POSIX: LaunchDeps = { platform: 'linux' };

function registryWith(...manifests: Array<{ name: string; runner: RunnerLaunch }>): RunnerRegistry {
  const byName = new Map(manifests.map((m) => [m.name, m]));
  return { getManifest: (id: string) => byName.get(id) } as unknown as RunnerRegistry;
}

describe('RunnerInstallation', () => {
  it('runs `<command> --version` and treats a clean exit as installed', async () => {
    const exec: ExecImpl = vi.fn(async (command: string) => {
      expect(command).toBe('opencode --version');
      return { stdout: '0.1.0' };
    });
    const inst = new RunnerInstallation(registryWith(OPENCODE_MANIFEST), exec);

    expect(await inst.isInstalled('opencode')).toBe(true);
  });

  it('treats a thrown exec (CLI missing) as not installed', async () => {
    const exec: ExecImpl = vi.fn(async () => {
      throw new Error('command not found');
    });
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec);

    expect(await inst.isInstalled('claude-code')).toBe(false);
  });

  // Bug: on a loaded machine a CLI slower than the probe's limit read as not installed, and its agent vanished from every list.
  it('treats a probe that timed out as installed, not missing, and asks for the version again on the next look', async () => {
    let slow = true;
    const exec: ExecImpl = vi.fn(async () => {
      if (slow) throw Object.assign(new Error('Discovery command timed out after 8000ms'), { killed: true, signal: 'SIGKILL' });
      return { stdout: 'GitHub Copilot CLI 1.0.50' };
    });
    const inst = new RunnerInstallation(registryWith(COPILOT_CLI_MANIFEST), exec, Date.now, { launch: POSIX });

    expect(await inst.isInstalled('copilot-cli')).toBe(true);
    slow = false;
    const usability = await inst.runnerUsability('copilot-cli');

    expect(exec).toHaveBeenCalledTimes(2);
    // The version the second look read decides, as it would have at first.
    expect(usability).toMatchObject({ usable: false, reason: expect.stringContaining('found 1.0.50') });
  });

  it('filterInstalled returns only the installed subset', async () => {
    const exec: ExecImpl = vi.fn(async (command: string) => {
      if (command.startsWith('opencode')) return { stdout: 'ok' };
      throw new Error('not found');
    });
    const inst = new RunnerInstallation(
      registryWith(CLAUDE_CODE_MANIFEST, OPENCODE_MANIFEST),
      exec,
    );

    expect(await inst.filterInstalled(['claude-code', 'opencode'])).toEqual(['opencode']);
  });

  it('unknown runner (no manifest) is not installed', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '' }));
    const inst = new RunnerInstallation(registryWith(OPENCODE_MANIFEST), exec);

    expect(await inst.isInstalled('nonexistent')).toBe(false);
    expect(exec).not.toHaveBeenCalled();
  });

  it('caches the result — one probe per runner even across concurrent calls', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: 'ok' }));
    const inst = new RunnerInstallation(registryWith(OPENCODE_MANIFEST), exec);

    const [a, b] = await Promise.all([
      inst.isInstalled('opencode'),
      inst.isInstalled('opencode'),
    ]);

    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(exec).toHaveBeenCalledTimes(1);
  });
});

describe('parseCliVersion', () => {
  it('reads the first dotted number of what a CLI prints', () => {
    expect(parseCliVersion('1.4.2 (Claude Code)\n')).toBe('1.4.2');
    expect(parseCliVersion('codex-cli 0.9.1')).toBe('0.9.1');
    expect(parseCliVersion('opencode v0.15.0-beta.2')).toBe('0.15.0-beta.2');
    expect(parseCliVersion('ok')).toBeUndefined();
  });
});

// Signing in and being offered belong to an installed agent, not to its being
// able to plan: a task runner that cannot plan yet still has a login.
describe('RunnerInstallation.runnerUsability', () => {
  it('reports a task-only runner usable, with the login command its manifest declares and no verdict to ask', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '1.0.105' }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    // The host's PATH is not this test's subject: on Windows it would be searched for a real copilot.
    const inst = new RunnerInstallation(registryWith(COPILOT_CLI_MANIFEST), exec, Date.now, { authExec, launch: POSIX });

    expect(await inst.runnerUsability('copilot-cli')).toEqual({
      usable: true,
      auth: { state: 'unknown', loginCommand: ['copilot', 'login'], signIn: { runner: 'copilot-cli', label: 'GitHub Copilot CLI', login: ['copilot', 'login'] } },
      version: '1.0.105',
    });
    expect(authExec).not.toHaveBeenCalled();
  });

  it('reports usable on Windows a task-only runner npm installed as a .cmd shim', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '1.0.105' }));
    const inst = new RunnerInstallation(registryWith(COPILOT_CLI_MANIFEST), exec, Date.now, {
      authExec: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })),
      launch: { platform: 'win32', resolvePath: async () => 'C:\\npm', exists: (candidate) => candidate === 'C:\\npm\\copilot.cmd', comSpec: () => 'C:\\Windows\\System32\\cmd.exe' },
    });

    expect((await inst.runnerUsability('copilot-cli')).usable).toBe(true);
  });

  it('says an agent signed in with a key may be billed per token, and one on a plan says nothing of it', async () => {
    const usability = async (stdout: string) => new RunnerInstallation(registryWith(CODEX_MANIFEST), vi.fn(async () => ({ stdout: '0.172.0' })), Date.now, {
      authExec: vi.fn(async () => ({ code: 0, stdout, stderr: '' })), launch: POSIX,
    }).runnerUsability('codex');
    expect((await usability('Logged in using an API key - sk-***\n')).perToken).toBe(true);
    resetRunnerAuth();
    expect(await usability('Logged in using ChatGPT\n')).not.toHaveProperty('perToken');
  });

  it('names the missing binary like the planner check does', async () => {
    const exec: ExecImpl = vi.fn(async () => { throw new Error('command not found'); });
    const inst = new RunnerInstallation(registryWith(COPILOT_CLI_MANIFEST), exec);

    expect(await inst.runnerUsability('copilot-cli')).toEqual({ usable: false, reason: 'copilot is not installed or is not on PATH.' });
  });

  it('lists an ACP agent below the version its profile was checked against as unavailable, with both versions', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '1.0.104' }));
    const inst = new RunnerInstallation(registryWith(COPILOT_CLI_MANIFEST), exec, Date.now, { launch: POSIX });

    expect(await inst.runnerUsability('copilot-cli')).toEqual({
      usable: false,
      reason: 'GitHub Copilot CLI is too old for Ordewell: found 1.0.104, needs 1.0.105 or later.',
    });
  });

  it('keeps an ACP agent at or above its minimum usable, with its version', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '1.1.0' }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const inst = new RunnerInstallation(registryWith(COPILOT_CLI_MANIFEST), exec, Date.now, { authExec, launch: POSIX });

    expect(await inst.runnerUsability('copilot-cli')).toMatchObject({ usable: true, version: '1.1.0' });
  });

  it('lists a Pi older than the version its connector was checked against, 1.5.2, as unavailable, and keeps 1.5.2 itself', async () => {
    const usability = async (version: string) => new RunnerInstallation(registryWith(PI_MANIFEST), vi.fn(async () => ({ stdout: `${version}\n` })), Date.now, { launch: POSIX }).runnerUsability('pi');

    expect(await usability('1.5.1')).toEqual({ usable: false, reason: 'Pi is too old for Ordewell: found 1.5.1, needs 1.5.2 or later.' });
    expect(await usability('1.5.2')).toMatchObject({ usable: true, version: '1.5.2' });
  });

  it('refuses a runner no manifest names', async () => {
    const inst = new RunnerInstallation(registryWith(COPILOT_CLI_MANIFEST), vi.fn(async () => ({ stdout: '' })));

    expect((await inst.runnerUsability('nonexistent')).usable).toBe(false);
  });
});

describe('RunnerInstallation.plannerUsability (ADR-0009 preflight)', () => {
  it('reports a planner-capable runner whose CLI answers as usable', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, { authExec, launch: POSIX });

    expect(await inst.plannerUsability('claude-code')).toEqual({
      usable: true,
      auth: { state: 'signed-in', loginCommand: ['claude', 'auth', 'login'], signIn: { runner: 'claude-code', label: 'Claude Code', login: ['claude', 'auth', 'login'] } },
      version: '2.0.0',
    });
  });

  it('leaves the version out when `--version` printed no number', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: 'ok' }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, { authExec, launch: POSIX });

    const result = await inst.plannerUsability('claude-code');
    expect(result.usable).toBe(true);
    expect(result).not.toHaveProperty('version');
  });

  it('names the missing binary so the picker can say why an agent is greyed out', async () => {
    const exec: ExecImpl = vi.fn(async () => { throw new Error('command not found'); });
    const inst = new RunnerInstallation(registryWith(OPENCODE_MANIFEST), exec);

    const result = await inst.plannerUsability('opencode');
    expect(result.usable).toBe(false);
    expect(result.reason).toContain('opencode');
    expect(result.reason).toMatch(/not installed|PATH/);
  });

  it('refuses a runner with no planner transport, even when its CLI is installed', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: 'ok' }));
    const inst = new RunnerInstallation(
      registryWith({ name: 'aider', displayName: 'Aider', runner: { command: 'aider' } } as never),
      exec,
    );

    const result = await inst.plannerUsability('aider');
    expect(result.usable).toBe(false);
    expect(result.reason).toContain('no planner transport');
  });

  it('plans with exactly the runners whose connectors plan', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: 'ok' }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: -1, stdout: '', stderr: '' }));
    const manifests = [CLAUDE_CODE_MANIFEST, CODEX_MANIFEST, OPENCODE_MANIFEST, PI_MANIFEST, COPILOT_CLI_MANIFEST, QWEN_CODE_MANIFEST, CLINE_MANIFEST, GEMINI_CLI_MANIFEST, CURSOR_AGENT_MANIFEST, GOOSE_MANIFEST, ANTIGRAVITY_CLI_MANIFEST, DEEPSEEK_HARNESS_MANIFEST, GROK_BUILD_MANIFEST, KIMI_CODE_MANIFEST, { name: 'aider', runner: { command: 'aider' } }];
    const inst = new RunnerInstallation(registryWith(...manifests), exec, Date.now, { authExec, launch: POSIX });

    const plannable: string[] = [];
    for (const m of manifests) if ((await inst.plannerUsability(m.name)).usable) plannable.push(m.name);
    expect(plannable.sort()).toEqual(Object.keys(CONNECTORS).filter((runner) => CONNECTORS[runner].plans).sort());
  });

  it('refuses on Windows a CLI that answers --version through a shell but has no file to start directly', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, {
      launch: { platform: 'win32', resolvePath: async () => 'C:\\tools', exists: () => false },
    });

    const result = await inst.plannerUsability('claude-code');
    expect(result.usable).toBe(false);
    expect(result.reason).toContain('no file Ordewell can start directly');
  });

  it('starts on Windows a CLI found as a batch shim, and asks its status through the same route', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, {
      authExec,
      launch: { platform: 'win32', resolvePath: async () => 'C:\\tools', exists: (candidate) => candidate === 'C:\\tools\\claude.cmd', comSpec: () => 'C:\\Windows\\System32\\cmd.exe' },
    });

    expect((await inst.plannerUsability('claude-code')).usable).toBe(true);
    expect(vi.mocked(authExec).mock.calls[0][0]).toBe('C:\\Windows\\System32\\cmd.exe');
  });

  it('refuses an unregistered runner without probing anything', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: 'ok' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec);

    expect((await inst.plannerUsability('nonexistent')).usable).toBe(false);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('RunnerInstallation auth (ADR-0009 preflight)', () => {
  beforeEach(() => resetRunnerAuth());

  const signedOutClaude: RunnerAuthExec = vi.fn(async () => ({
    code: 1,
    stdout: '{"loggedIn":false,"authMethod":"none"}',
    stderr: '',
  }));

  it('carries the auth verdict beside usability, and never lets it make the planner unusable', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, { authExec: signedOutClaude, launch: POSIX });

    const result = await inst.plannerUsability('claude-code');

    expect(result.usable).toBe(true);
    expect(result.auth).toEqual({
      state: 'signed-out',
      loginCommand: ['claude', 'auth', 'login'],
      detail: 'not logged in',
      signIn: { runner: 'claude-code', label: 'Claude Code', login: ['claude', 'auth', 'login'] },
    });
    expect(recordedRunnerAuth('claude-code')).toEqual(result.auth);
  });

  it('asks the status command with the workspace environment the planner will use', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, {
      authExec,
      launch: POSIX,
      env: async () => ({ CLAUDE_CONFIG_DIR: '/home/me/.claude-b' }),
    });

    await inst.plannerUsability('claude-code');

    expect(vi.mocked(authExec).mock.calls[0][2].env.CLAUDE_CONFIG_DIR).toBe('/home/me/.claude-b');
  });

  it("asks an account's status command under the account's folder, over the workspace's (ADR-0082)", async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }));
    const account = {
      ...CLAUDE_CODE_MANIFEST,
      name: 'claude-code:work',
      displayName: 'Claude Code · Work',
      account: { runner: 'claude-code', id: 'work', label: 'Work', home: '/home/me/.ordewell/accounts/claude-code/work', env: { CLAUDE_CONFIG_DIR: '/home/me/.ordewell/accounts/claude-code/work' } },
    };
    const inst = new RunnerInstallation(registryWith(account), exec, Date.now, {
      authExec,
      launch: POSIX,
      env: async () => ({ CLAUDE_CONFIG_DIR: '/home/me/.claude-b', OTHER: 'kept' }),
    });

    await inst.plannerUsability('claude-code:work');

    const { env } = vi.mocked(authExec).mock.calls[0][2];
    expect(env.CLAUDE_CONFIG_DIR).toBe('/home/me/.ordewell/accounts/claude-code/work');
    expect(env.OTHER).toBe('kept');
  });

  it('records an in-flight probe under the workspace it was started for', async () => {
    // The root can move while a status command runs (a folder change). The
    // verdict was produced with A's account, so it belongs to A, not B.
    let workspace = '/a';
    let release!: (answer: { code: number; stdout: string; stderr: string }) => void;
    const authExec: RunnerAuthExec = vi.fn(() => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => { release = resolve; }));
    const env = vi.fn(async (root?: string) => ({ ACCOUNT: (root ?? workspace) === '/a' ? 'a' : 'b' }));
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, {
      authExec,
      launch: POSIX,
      workspace: () => workspace,
      env,
    });

    const pending = inst.plannerUsability('claude-code');
    await vi.waitFor(() => expect(authExec).toHaveBeenCalled());
    workspace = '/b';
    release({ code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' });
    await pending;

    expect(env).toHaveBeenCalledWith('/a');
    expect(recordedRunnerAuth('claude-code', '/a')).toMatchObject({ state: 'signed-out' });
    expect(recordedRunnerAuth('claude-code', '/b')).toBeUndefined();
  });

  it('refresh() forgets a signed-out verdict so the next look asks again', async () => {
    let authMethod = 'none';
    const authExec: RunnerAuthExec = vi.fn(async () => ({
      code: authMethod === 'none' ? 1 : 0,
      stdout: `{"authMethod":"${authMethod}"}`,
      stderr: '',
    }));
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, { authExec, launch: POSIX });

    expect((await inst.plannerUsability('claude-code')).auth?.state).toBe('signed-out');
    authMethod = 'claude.ai';
    expect((await inst.plannerUsability('claude-code')).auth?.state).toBe('signed-out');

    inst.refresh();
    expect((await inst.plannerUsability('claude-code')).auth?.state).toBe('signed-in');
    expect(authExec).toHaveBeenCalledTimes(2);
  });

  it('answers with the sign-out a failed turn recorded since its last probe', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    // Cursor has no status command: only a refused turn can say it is signed out.
    const inst = new RunnerInstallation(registryWith(CURSOR_AGENT_MANIFEST), exec, () => 0, { launch: POSIX, workspace: () => '/w' });
    expect((await inst.runnerUsability('cursor-agent')).auth?.state).toBe('unknown');

    recordRunnerAuth('cursor-agent', signedOutFromFailure(CURSOR_AGENT_MANIFEST, 'Cursor is not signed in.')!, '/w');

    expect((await inst.runnerUsability('cursor-agent')).auth).toMatchObject({
      state: 'signed-out',
      signIn: { runner: 'cursor-agent', label: 'Cursor', login: ['cursor-agent', 'login'] },
    });
  });

  // #46 F1/F2: a status-less agent's probe answers `unknown`, which is no
  // evidence, so neither a runner-list refresh nor the TTL may erase a refusal.
  for (const manifest of [CURSOR_AGENT_MANIFEST, COPILOT_CLI_MANIFEST, CLINE_MANIFEST]) {
    it(`keeps ${manifest.displayName}'s refused turn through refresh() and the TTL, for the list, the gate and the catalog`, async () => {
      let clock = 0;
      const exec: ExecImpl = vi.fn(async () => ({ stdout: '9.9.9' }));
      const inst = new RunnerInstallation(registryWith(manifest), exec, () => clock, { launch: POSIX, workspace: () => '/w' });
      expect((await inst.runnerUsability(manifest.name)).auth?.state).toBe('unknown');

      recordRunnerAuth(manifest.name, signedOutFromFailure(manifest, 'Authentication required')!, '/w');
      inst.refresh();
      expect((await inst.runnerUsability(manifest.name)).auth?.state).toBe('signed-out');
      clock += 31_000;
      expect((await inst.runnerUsability(manifest.name)).auth?.state).toBe('signed-out');

      const provider = providerForRunner(manifest.name)!;
      expect(plannerNotReadyFor(fakeConfig({ aiProvider: provider }), (runner) => recordedRunnerAuth(runner, '/w'))?.code).toBe('signed_out');
      // Another workspace's account is not this one's.
      expect(recordedRunnerAuth(manifest.name, '/other')).toBeUndefined();
    });
  }

  it('recheck() returns a status-less agent to an honest unknown, never signed in, and a new refusal restores the blocker', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '9.9.9' }));
    const inst = new RunnerInstallation(registryWith(CURSOR_AGENT_MANIFEST), exec, () => 0, { launch: POSIX, workspace: () => '/w' });
    recordRunnerAuth('cursor-agent', signedOutFromFailure(CURSOR_AGENT_MANIFEST, 'Authentication required')!, '/w');
    recordRunnerAuth('cursor-agent', signedOutFromFailure(CURSOR_AGENT_MANIFEST, 'Authentication required')!, '/v');

    expect((await inst.recheck('cursor-agent')).auth).toMatchObject({ state: 'unknown', loginCommand: ['cursor-agent', 'login'] });
    expect(recordedRunnerAuth('cursor-agent', '/w')?.state).toBe('unknown');
    // Scoped to the workspace that asked.
    expect(recordedRunnerAuth('cursor-agent', '/v')?.state).toBe('signed-out');

    recordRunnerAuth('cursor-agent', signedOutFromFailure(CURSOR_AGENT_MANIFEST, 'Authentication required')!, '/w');
    inst.refresh();
    expect((await inst.runnerUsability('cursor-agent')).auth?.state).toBe('signed-out');
  });

  it('a saved key forgets a status-less refusal, and the next look reads unknown', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '9.9.9' }));
    const inst = new RunnerInstallation(registryWith(CLINE_MANIFEST), exec, () => 0, { launch: POSIX, workspace: () => '/w' });
    recordRunnerAuth('cline', signedOutFromFailure(CLINE_MANIFEST, 'Authentication required')!, '/w');

    forgetSignedOutRunnerAuth();
    inst.refresh();

    expect((await inst.runnerUsability('cline')).auth?.state).toBe('unknown');
  });

  it('keeps a turn\'s refusal from hiding a working status command: a newer signed-in answer replaces it', async () => {
    // The account stays signed in: the turn's refusal was stale by the time the status command answers.
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '{"authMethod":"claude.ai"}', stderr: '' }));
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, { authExec, launch: POSIX, workspace: () => '/w' });
    expect((await inst.plannerUsability('claude-code')).auth?.state).toBe('signed-in');

    recordRunnerAuth('claude-code', signedOutFromFailure(CLAUDE_CODE_MANIFEST, 'Not logged in · Please run /login')!, '/w');
    expect((await inst.plannerUsability('claude-code')).auth?.state).toBe('signed-out');

    inst.refresh();
    expect((await inst.plannerUsability('claude-code')).auth?.state).toBe('signed-in');
    expect(recordedRunnerAuth('claude-code', '/w')?.state).toBe('signed-in');
  });

  it('drops a probe that was asked before a refusal arrived: the newer evidence stands', async () => {
    let release!: (answer: { code: number; stdout: string; stderr: string }) => void;
    const authExec: RunnerAuthExec = vi.fn(() => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => { release = resolve; }));
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, { authExec, launch: POSIX, workspace: () => '/w' });

    const pending = inst.plannerUsability('claude-code');
    await vi.waitFor(() => expect(authExec).toHaveBeenCalled());
    recordRunnerAuth('claude-code', signedOutFromFailure(CLAUDE_CODE_MANIFEST, 'Not logged in · Please run /login')!, '/w');
    release({ code: 0, stdout: '{"authMethod":"claude.ai"}', stderr: '' });

    expect((await pending).auth?.state).toBe('signed-out');
    expect(recordedRunnerAuth('claude-code', '/w')?.state).toBe('signed-out');
  });

  it('re-probes a verdict once its short TTL expires', async () => {
    let clock = 0;
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, () => clock, { authExec, launch: POSIX });

    await inst.plannerUsability('claude-code');
    clock += 29_000;
    await inst.plannerUsability('claude-code');
    expect(authExec).toHaveBeenCalledTimes(1);

    clock += 2_000;
    await inst.plannerUsability('claude-code');
    expect(authExec).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent auth probes into one status call', async () => {
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '2.0.0' }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }));
    const inst = new RunnerInstallation(registryWith(CLAUDE_CODE_MANIFEST), exec, Date.now, { authExec, launch: POSIX });

    const [a, b] = await Promise.all([
      inst.plannerUsability('claude-code'),
      inst.plannerUsability('claude-code'),
    ]);

    expect(a.auth?.state).toBe('signed-in');
    expect(b.auth?.state).toBe('signed-in');
    expect(authExec).toHaveBeenCalledTimes(1);
  });
});

describe('RunnerInstallation verdict freshness', () => {
  it('re-probes a missing CLI once its verdict expires', async () => {
    let present = false;
    let clock = 0;
    const exec: ExecImpl = vi.fn(async () => {
      if (!present) throw new Error('command not found');
      return { stdout: '1.0.0' };
    });
    const inst = new RunnerInstallation(registryWith(OPENCODE_MANIFEST), exec, () => clock);

    expect(await inst.isInstalled('opencode')).toBe(false);
    clock += 59_000;
    expect(await inst.isInstalled('opencode')).toBe(false);
    expect(exec).toHaveBeenCalledTimes(1);

    present = true;
    clock += 2_000;
    expect(await inst.isInstalled('opencode')).toBe(true);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('keeps an installed verdict past the expiry — only the miss goes stale', async () => {
    let clock = 0;
    const exec: ExecImpl = vi.fn(async () => ({ stdout: '1.0.0' }));
    const inst = new RunnerInstallation(registryWith(OPENCODE_MANIFEST), exec, () => clock);

    expect(await inst.isInstalled('opencode')).toBe(true);
    clock += 10 * 60_000;
    expect(await inst.isInstalled('opencode')).toBe(true);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('refresh() forgets the misses so the next probe sees a just-installed CLI', async () => {
    let present = false;
    const exec: ExecImpl = vi.fn(async () => {
      if (!present) throw new Error('command not found');
      return { stdout: '1.0.0' };
    });
    const inst = new RunnerInstallation(registryWith(OPENCODE_MANIFEST), exec);

    expect(await inst.filterInstalled(['opencode'])).toEqual([]);
    present = true;
    expect(await inst.filterInstalled(['opencode'])).toEqual([]);
    expect(exec).toHaveBeenCalledTimes(1);

    inst.refresh();
    expect(await inst.filterInstalled(['opencode'])).toEqual(['opencode']);
  });

  // The login shell answers only off Windows, which has none to ask.
  it.skipIf(process.platform === 'win32')('refresh() reads the login shell\'s PATH again, so an agent installed into a new directory while the host runs is found', async () => {
    clearAugmentedPathCache();
    try {
      const shellSays = (dir: string) => async () => ({ stdout: `__ORDEWELL_PATH__${dir}__ORDEWELL_PATH__` });
      expect((await augmentedPath(shellSays('/before/bin'))).split(path.delimiter)).toContain('/before/bin');

      new RunnerInstallation(registryWith(OPENCODE_MANIFEST), vi.fn(async () => ({ stdout: '1.0.0' }))).refresh();

      const segments = (await augmentedPath(shellSays('/after/bin'))).split(path.delimiter);
      expect(segments).toContain('/after/bin');
    } finally {
      clearAugmentedPathCache();
    }
  });

  it('a per-runner refresh supersedes its in-flight install result without affecting another runner', async () => {
    let releaseOld!: (answer: { stdout: string }) => void;
    let calls = 0;
    const exec: ExecImpl = async () => {
      calls += 1;
      if (calls === 1) return new Promise<{ stdout: string }>((resolve) => { releaseOld = resolve; });
      throw new Error('command not found');
    };
    const inst = new RunnerInstallation(registryWith(OPENCODE_MANIFEST), exec);

    const stale = inst.isInstalled('opencode');
    inst.refresh('opencode');
    expect(await inst.isInstalled('opencode')).toBe(false);
    releaseOld({ stdout: '1.0.0' });
    expect(await stale).toBe(true);
    expect(await inst.isInstalled('opencode')).toBe(false);
    expect(calls).toBe(2);
  });

  it('refresh() re-checks an installed verdict, so an upgrade or a removed binary is seen', async () => {
    let output = '1.0.0';
    const exec: ExecImpl = vi.fn(async () => ({ stdout: output }));
    const authExec: RunnerAuthExec = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const inst = new RunnerInstallation(registryWith(OPENCODE_MANIFEST), exec, Date.now, { authExec, launch: POSIX });

    expect(await inst.isInstalled('opencode')).toBe(true);
    output = '2.0.0';
    inst.refresh();
    expect(await inst.isInstalled('opencode')).toBe(true);
    expect(exec).toHaveBeenCalledTimes(2);
    expect((await inst.runnerUsability('opencode')).version).toBe('2.0.0');
  });
});

// #136 (C2 review) F1: a child's view hung on the host's signal until the host went.
describe('a child worktree\'s view of the installation', () => {
  const registry = { getManifest: (id: string) => (id === 'claude-code' ? CLAUDE_CODE_MANIFEST : undefined) } as unknown as RunnerRegistry;
  const hostSignal = (installation: RunnerInstallation): AbortSignal => (installation as unknown as { abort: AbortController }).abort.signal;
  const abortListeners = (signal: AbortSignal): number => getEventListeners(signal, 'abort').length;
  beforeEach(() => resetRunnerAuth());

  it('leaves no listener on the host once each of many child views is disposed', () => {
    const installation = new RunnerInstallation(registry, async () => ({ stdout: '2.0.0' }));
    const before = abortListeners(hostSignal(installation));
    for (let i = 0; i < 25; i++) installation.at(`/ws/.ordewell/worktrees/child-${i}`).dispose();
    expect(abortListeners(hostSignal(installation))).toBe(before);
  });

  it('is safe to dispose twice', () => {
    const installation = new RunnerInstallation(registry, async () => ({ stdout: '2.0.0' }));
    const view = installation.at('/ws/.ordewell/worktrees/child');
    view.dispose();
    expect(() => view.dispose()).not.toThrow();
    expect(abortListeners(hostSignal(installation))).toBe(0);
  });

  it('stops the child\'s own sign-in probe and records nothing for it', async () => {
    const authSignals: (AbortSignal | undefined)[] = [];
    const authExec: RunnerAuthExec = vi.fn((_command, _args, options) => {
      authSignals.push(options.signal);
      return new Promise<RunnerAuthExecResult>((resolve) => options.signal?.addEventListener('abort', () => resolve({ code: -1, stdout: '', stderr: '' }), { once: true }));
    });
    const installation = new RunnerInstallation(registry, async () => ({ stdout: 'claude 2.0.0' }), Date.now, { workspace: () => '/ws', authExec, launch: { platform: 'linux' } });
    const child = '/ws/.ordewell/worktrees/child';
    const view = installation.at(child);

    const asked = view.runnerUsability('claude-code');
    await vi.waitFor(() => expect(authExec).toHaveBeenCalledTimes(1));
    view.dispose();
    await asked;

    expect(authSignals[0]?.aborted).toBe(true);
    expect(recordedRunnerAuth('claude-code', child)).toBeUndefined();
  });

  it('leaves the host\'s probes running when a child view is disposed', async () => {
    let finish!: (out: { stdout: string }) => void;
    const installSignals: (AbortSignal | undefined)[] = [];
    const exec: ExecImpl = vi.fn((_command, options) => {
      installSignals.push(options?.signal);
      return new Promise<{ stdout: string }>((resolve) => { finish = resolve; });
    });
    const authSignals: (AbortSignal | undefined)[] = [];
    const authExec: RunnerAuthExec = vi.fn(async (_command, _args, options) => {
      authSignals.push(options.signal);
      return { code: 0, stdout: '{}', stderr: '' };
    });
    const installation = new RunnerInstallation(registry, exec, Date.now, { workspace: () => '/ws', authExec, launch: { platform: 'linux' } });
    const view = installation.at('/ws/.ordewell/worktrees/child');

    // The child starts the install probe the host then shares.
    const childAsked = view.isInstalled('claude-code');
    const hostAsked = installation.runnerUsability('claude-code');
    view.dispose();
    finish({ stdout: 'claude 2.0.0' });

    await expect(hostAsked).resolves.toMatchObject({ usable: true, auth: { state: 'signed-in' } });
    await childAsked;
    expect(exec).toHaveBeenCalledTimes(1);
    expect(installSignals[0]?.aborted).toBe(false);
    expect(authSignals.every((signal) => !signal?.aborted)).toBe(true);
    expect(recordedRunnerAuth('claude-code', '/ws')?.state).toBe('signed-in');
  });
});
