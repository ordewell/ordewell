import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultExec as installationExec } from '../RunnerInstallation';
import { defaultExec as discoveryExec } from '../ModelDiscovery';
import { readRunnerAuth } from '../runnerAuth';
import { CLAUDE_CODE_MANIFEST } from '../../plugins/builtin/claude-code.manifest';
import { setEnv } from '../../testEnv';

/**
 * A probe of an agent (`--version`, its sign-in status, its model list) starts
 * the same binary a task spawn does, so it gets no more of the host than a
 * spawn: never the web-search key or URL (ADR-0027), nor an MCP token.
 */
const KEY = 'ORDEWELL_WEB_SEARCH_KEY';
const TOKEN = 'ORDEWELL_MCP_TOKEN_PROBE';
const echo = `sh -c 'echo "k=$${KEY} t=$${TOKEN}"'`;

let restore: () => void;
beforeEach(() => {
  restore = setEnv({ [KEY]: 'fake-search-key', [TOKEN]: 'fake-token' });
});
afterEach(() => restore());

describe.skipIf(process.platform === 'win32')('the environment an agent is probed under', () => {
  it('holds neither for its --version', async () => {
    expect((await installationExec(echo, { timeout: 5000 })).stdout.trim()).toBe('k= t=');
  });

  it('holds neither for its model list, the account and workspace variables kept', async () => {
    const env = { ...process.env, CODEX_HOME: '/accounts/work' };
    const { stdout } = await discoveryExec(`sh -c 'echo "k=$${KEY} t=$${TOKEN} h=$CODEX_HOME"'`, { timeout: 5000, env });
    expect(stdout.trim()).toBe('k= t= h=/accounts/work');
  });

  it('holds neither for its sign-in status, the account folder kept', async () => {
    let seen: NodeJS.ProcessEnv | undefined;
    await readRunnerAuth(CLAUDE_CODE_MANIFEST, {
      launch: { platform: 'linux' },
      env: { CLAUDE_CONFIG_DIR: '/accounts/work' },
      exec: async (_command, _args, options) => {
        seen = options.env;
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    expect(seen?.[KEY]).toBeUndefined();
    expect(seen?.[TOKEN]).toBeUndefined();
    expect(seen?.CLAUDE_CONFIG_DIR).toBe('/accounts/work');
  });
});
