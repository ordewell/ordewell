import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONNECTORS } from '../harness/connectors';
import { CURSOR_AGENT_MANIFEST } from '../../plugins/builtin/cursor-agent.manifest';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import type { AgentProcessDeps, AgentStartOptions, TaskModeAgentAdapter } from '../harness/AgentAdapter';
import { OrdewellMcpServer, mcpClientConfig, type McpClientConfig } from '../mcp';
import { fakeAcpSpawn } from './fakeAcpAgent';

/**
 * A planner and a read-only task refuse the vendor's unified Grok CLI under
 * `cursor-agent` or `grok`: nothing of it has been recorded, so nobody knows
 * whether their restrictions hold on it (ADR-0060, R3). Each layout below is
 * the one the vendor's own installer script leaves, read and never run.
 */

const dirs: string[] = [];
const adapters: TaskModeAgentAdapter[] = [];
const servers: OrdewellMcpServer[] = [];
let home: string;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ordewell-unified-grok-'));
  dirs.push(dir);
  return dir;
}

beforeEach(() => { home = tempDir(); });
afterEach(async () => {
  for (const adapter of adapters.splice(0)) adapter.dispose();
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function binary(path: string): void {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), '');
  chmodSync(join(home, path), 0o755);
}

function link(path: string, target: string): void {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  symlinkSync(target, join(home, path));
}

/** https://x.ai/cli/unified/install.sh on a machine with no `cursor-agent` and no Cursor switch. */
function unifiedInstall(): void {
  binary('.grok/downloads/agent-host-2.0.13-macos-aarch64');
  link('.grok/bin/agent-host', '../downloads/agent-host-2.0.13-macos-aarch64');
  link('.local/bin/agent-host', join(home, '.grok/bin/agent-host'));
  link('.local/bin/cursor-agent', 'agent-host');
  for (const name of ['grok', 'agent', 'gork']) {
    link(`.grok/bin/${name}`, 'agent-host');
    link(`.local/bin/${name}`, join(home, `.grok/bin/${name}`));
  }
}

/** https://cursor.com/install: both names link into a folder of the version's own. */
function legacyCursorInstall(): void {
  binary('.local/share/cursor-agent/versions/2026.12.04-3564be9/cursor-agent');
  for (const name of ['agent', 'cursor-agent']) link(`.local/bin/${name}`, join(home, '.local/share/cursor-agent/versions/2026.12.04-3564be9/cursor-agent'));
}

/** https://x.ai/cli/install.sh; its updater keeps the version in the file's name. */
function legacyGrokInstall(file: string): void {
  binary(`.grok/downloads/${file}`);
  link('.grok/bin/grok', `../downloads/${file}`);
  link('.local/bin/grok', join(home, '.grok/bin/grok'));
}

async function mcp(kind: AgentStartOptions['kind']): Promise<McpClientConfig> {
  const server = new OrdewellMcpServer();
  servers.push(server);
  const credential = kind === 'planner'
    ? await server.issuePlannerToken({ sessionId: 's1' }, {} as never)
    : await server.issueTaskToken({ sessionId: 's1', taskId: 't1', attempt: 1 }, {} as never);
  return mcpClientConfig(credential);
}

/** What the fake agent says as it exits, so a start that reached it fails with these words and no refusal. */
const REACHED = 'the agent was started';

/** The runner's own connector, over the files under `home`; its agent process is a fake, which answers `grok --version` with `version`. */
function runner(id: 'cursor-agent' | 'grok-build', { version, versionExit = 0, ...over }: Partial<AgentProcessDeps> & { version?: string; versionExit?: number } = {}) {
  const asked: NodeJS.ProcessEnv[] = [];
  const spawned = fakeAcpSpawn([], {
    exitOnSpawn: { code: 1, output: REACHED },
    probe: (_args, at) => { asked.push(at?.env ?? {}); return { code: versionExit, ...(version ? { stdout: `${version}\n` } : {}) }; },
  });
  const deps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: (async () => { throw new Error('no HTTP in this test'); }) as unknown as typeof fetch,
    resolvePath: async () => join(home, '.local/bin'),
    workspaceEnv: async () => ({ OPENROUTER_API_KEY: 'sk-or-v1-synthetic' }),
    ...over,
  };
  const adapter = CONNECTORS[id].create(deps);
  adapters.push(adapter);
  return { spawned, adapter, asked };
}

async function planner(): Promise<AgentStartOptions> {
  return { kind: 'planner', cwd: tempDir(), systemPrompt: 'You are the planner.', mcp: await mcp('planner'), model: 'openai/gpt-4.1' };
}

async function cursorTask(mode: 'plan' | 'default'): Promise<AgentStartOptions> {
  return { kind: 'task', cwd: tempDir(), mode, flags: resolveTaskRunnerFlags(CURSOR_AGENT_MANIFEST, { mode }), mcp: await mcp('task') };
}

// The unified installer's names are symlinks; on Windows it copies files instead and makes no `cursor-agent`.
describe.skipIf(process.platform === 'win32')('a `cursor-agent` or `grok` that links to the unified build', () => {
  it('starts no Cursor planner, naming the tested CLI and how to install it', async () => {
    unifiedInstall();
    const { spawned, adapter } = runner('cursor-agent');

    await expect(adapter.start(await planner())).rejects.toThrow(
      'Cursor cannot plan: `cursor-agent` here is the vendor\'s new unified Grok Build CLI, which is not tested with Ordewell yet. '
      + 'Ordewell is tested with the Cursor CLI (2026.10.22). Install that CLI with `curl https://cursor.com/install -fsS | bash`, then try again. '
      + 'https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md#supported-agents',
    );
    expect(spawned.processes).toHaveLength(0);
  });

  it('starts no read-only Cursor task', async () => {
    unifiedInstall();
    const { spawned, adapter } = runner('cursor-agent');

    await expect(adapter.start(await cursorTask('plan'))).rejects.toThrow('Cursor cannot run a read-only task: `cursor-agent` here is the vendor\'s new unified Grok Build CLI');
    expect(spawned.processes).toHaveLength(0);
  });

  it('starts no Grok Build planner, whatever it says of its version', async () => {
    unifiedInstall();
    const { spawned, adapter } = runner('grok-build', { version: 'grok 1.0.104 (abc1234)' });

    await expect(adapter.start(await planner())).rejects.toThrow('Grok Build cannot plan: `grok` here is the vendor\'s new unified Grok Build CLI');
    expect(spawned.processes).toHaveLength(0);
  });

  it('leaves a writable Cursor task as it was', async () => {
    unifiedInstall();
    const { adapter } = runner('cursor-agent');

    await expect(adapter.start(await cursorTask('default'))).rejects.toThrow(REACHED);
  });
});

describe.skipIf(process.platform === 'win32')('the CLIs the vendor installed before it', () => {
  it.each(['planner', 'read-only task'])('starts a Cursor %s on the Cursor CLI', async (start) => {
    legacyCursorInstall();
    const { spawned, adapter } = runner('cursor-agent');

    await expect(adapter.start(start === 'planner' ? await planner() : await cursorTask('plan'))).rejects.toThrow(REACHED);
    expect(spawned.lastArgs()).toEqual(['acp', '--sandbox', 'disabled']);
  });

  it.each(['grok-macos-aarch64', 'grok-1.0.104-macos-aarch64'])('starts a Grok Build planner on the Grok CLI kept as %s', async (file) => {
    legacyGrokInstall(file);
    const { spawned, adapter } = runner('grok-build', { version: 'grok 1.0.104 (abc1234)' });

    await expect(adapter.start(await planner())).rejects.toThrow(REACHED);
    expect(spawned.lastArgs()).toEqual(['agent', '--no-leader', 'stdio']);
  });
});

// No file to go by, as on Windows, where the unified installer copies the build over `grok.exe`.
describe('what `grok --version` says', () => {
  const elsewhere = { resolvePath: async () => '/nowhere', exists: () => true, platform: 'linux' } as const;

  it.each(['grok 2.0.13 (abc1234)', 'grok 2.0.9 (abc1234, public 1.0.100) [unified]'])('starts no planner on %s', async (version) => {
    const { spawned, adapter } = runner('grok-build', { ...elsewhere, version });

    await expect(adapter.start(await planner())).rejects.toThrow(
      'Grok Build cannot plan: `grok` here is the vendor\'s new unified Grok Build CLI, which is not tested with Ordewell yet. '
      + 'Ordewell is tested with the Grok CLI 1.0. Install that CLI with `curl -fsSL https://x.ai/cli/install.sh | bash && grok update --legacy-stable`, then try again. '
      + 'https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md#grok-build',
    );
    expect(spawned.processes).toHaveLength(0);
  });

  it('gives a Windows host a command PowerShell takes', async () => {
    const { adapter } = runner('grok-build', { resolvePath: async () => 'C:\\nowhere', exists: () => true, platform: 'win32', version: 'grok 2.0.13 (abc1234)' });

    await expect(adapter.start(await planner())).rejects.toThrow('Install that CLI with `irm https://x.ai/cli/install.ps1 | iex` and then `grok update --legacy-stable`, then try again.');
  });

  it.each([
    ['grok 1.0.98 (abc1234)', 0],
    ['grok 1.0.104 (abc1234)', 0],
    ['2026.12.04-3564be9', 0],
    [undefined, 0],
    ['grok 2.0.13 (abc1234)', 1],
  ])('starts a planner where it says %s and exits %i', async (version, versionExit) => {
    const { adapter, asked } = runner('grok-build', { ...elsewhere, version, versionExit });

    await expect(adapter.start(await planner())).rejects.toThrow(REACHED);
    expect(asked).toHaveLength(1);
  });

  it('is asked without the provider key', async () => {
    const { adapter, asked } = runner('grok-build', { ...elsewhere, version: 'grok 1.0.104 (abc1234)' });

    await expect(adapter.start(await planner())).rejects.toThrow(REACHED);
    expect(Object.keys(asked[0]).filter((name) => /API_KEY/.test(name))).toEqual([]);
  });
});
