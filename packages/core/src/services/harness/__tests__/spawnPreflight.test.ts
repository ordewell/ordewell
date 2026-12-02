import { describe, it, expect, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../ClaudeCodeAdapter';
import { OpenCodeAdapter } from '../OpenCodeAdapter';
import type { AgentProcessDeps, AgentStartOptions } from '../AgentAdapter';
import { WorkspaceNotFoundError } from '../../../utils/workspace';
import { ExecutableNotFoundError } from '../../../utils/launch';
import { ABSENT_REPO, fakeProcessDeps, fakeSpawn } from '../../__tests__/harnessTestKit';

/**
 * The `spawn` ENOENT this repo used to blame on a missing agent binary was
 * actually a workspace directory that did not exist — `child_process.spawn`
 * reports the same error for either cause. Every adapter checks both,
 * separately, before it ever calls `spawn`.
 */

function startOptions(cwd: string): AgentStartOptions {
  return { kind: 'planner', cwd, systemPrompt: 'plan read-only' };
}

describe('StdioAgentAdapter (via ClaudeCodeAdapter) — spawn preflight', () => {
  it('rejects with WorkspaceNotFoundError for a workspace that does not exist, without spawning', async () => {
    const spawned = fakeSpawn([]);
    const deps = fakeProcessDeps(spawned.spawn, { isDirectory: () => false });
    const adapter = new ClaudeCodeAdapter(deps);

    await expect(adapter.start(startOptions('/nope'))).rejects.toThrow(WorkspaceNotFoundError);
    await expect(adapter.start(startOptions('/nope'))).rejects.toThrow('/nope');
    expect(spawned.processes).toHaveLength(0);
  });

  it('rejects with ExecutableNotFoundError when the workspace exists but "claude" is not on PATH, without spawning', async () => {
    const spawned = fakeSpawn([]);
    const deps = fakeProcessDeps(spawned.spawn, { resolvePath: async () => '/usr/local/bin:/usr/bin', exists: () => false });
    const adapter = new ClaudeCodeAdapter(deps);

    const err = await adapter.start(startOptions(ABSENT_REPO)).catch((e) => e);
    expect(err).toBeInstanceOf(ExecutableNotFoundError);
    expect(err.message).toContain('claude');
    expect(err.message).toContain('/usr/local/bin:/usr/bin');
    expect(spawned.processes).toHaveLength(0);
  });

  it('spawns once the workspace exists and the binary resolves', async () => {
    const spawned = fakeSpawn([]);
    // Pinned: Windows would spawn the `.exe` it resolved, not the bare name.
    const deps = fakeProcessDeps(spawned.spawn, { platform: 'linux' });
    const adapter = new ClaudeCodeAdapter(deps);

    await adapter.start(startOptions(ABSENT_REPO));

    expect(spawned.processes).toHaveLength(1);
    expect(spawned.lastCommand()).toBe('claude');
  });
});

describe('OpenCodeAdapter — spawn preflight', () => {
  it('rejects with WorkspaceNotFoundError for a workspace that does not exist, without spawning', async () => {
    const spawned = fakeSpawn([]);
    const deps = fakeProcessDeps(spawned.spawn, { isDirectory: () => false });
    const adapter = new OpenCodeAdapter(deps);

    await expect(adapter.start(startOptions('/nope'))).rejects.toThrow(WorkspaceNotFoundError);
    expect(spawned.processes).toHaveLength(0);
  });

  it('rejects with ExecutableNotFoundError when the workspace exists but "opencode" is not on PATH, without spawning', async () => {
    const spawned = fakeSpawn([]);
    const deps = fakeProcessDeps(spawned.spawn, { resolvePath: async () => '/usr/local/bin:/usr/bin', exists: () => false });
    const adapter = new OpenCodeAdapter(deps);

    const err = await adapter.start(startOptions(ABSENT_REPO)).catch((e) => e);
    expect(err).toBeInstanceOf(ExecutableNotFoundError);
    expect(err.message).toContain('opencode');
    expect(err.message).toContain('/usr/local/bin:/usr/bin');
    expect(spawned.processes).toHaveLength(0);
  });
});

describe('planner agents run with the workspace environment (ADR-0016)', () => {
  it.each([
    ['Claude Code', (deps: AgentProcessDeps) => new ClaudeCodeAdapter(deps)],
    ['OpenCode', (deps: AgentProcessDeps) => new OpenCodeAdapter(deps)],
  ])('%s gets the variables its workspace sets', async (_name, make) => {
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const deps = fakeProcessDeps(
      (cmd, argv, opts) => { envs.push(opts.env ?? {}); return spawned.spawn(cmd, argv, opts); },
      { workspaceEnv: async (cwd): Promise<Record<string, string>> => (cwd === ABSENT_REPO ? { CLAUDE_CONFIG_DIR: '/home/me/.claude-work' } : {}) },
    );

    // OpenCode's start then waits for a server banner this fake never prints.
    void make(deps).start(startOptions(ABSENT_REPO)).catch(() => undefined);

    await vi.waitFor(() => expect(envs[0]?.CLAUDE_CONFIG_DIR).toBe('/home/me/.claude-work'));
  });
});
