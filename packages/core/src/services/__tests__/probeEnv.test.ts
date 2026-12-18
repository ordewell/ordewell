import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultExec as installationExec } from '../RunnerInstallation';
import { defaultExec as discoveryExec } from '../ModelDiscovery';
import { readRunnerAuth } from '../runnerAuth';
import { CLAUDE_CODE_MANIFEST } from '../../plugins/builtin/claude-code.manifest';
import { setEnv } from '../../testEnv';
import { globalEnvFile, loadEnvFileInto, writeEnvFileVars } from '../../utils/globalEnvFile';
import { forgetOrdewellEnv } from '../../utils/ordewellEnv';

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

  it('holds no marker of a run it was started inside, for its model list', async () => {
    const env = { ...process.env, ORDEWELL_RUNNER: '4242' };
    const { stdout } = await discoveryExec(`sh -c 'echo "r=$ORDEWELL_RUNNER"'`, { timeout: 5000, env });
    expect(stdout.trim()).toBe('r=');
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

describe.skipIf(process.platform === 'win32')('a provider key Ordewell saved, in the environment an agent is probed under', () => {
  // Synthetic values, never real keys.
  const SAVED = 'sk-ant-saved-synthetic';
  const EXPORTED = 'sk-openai-exported-synthetic';
  const keys = `sh -c 'echo "a=$ANTHROPIC_API_KEY o=$OPENAI_API_KEY"'`;
  let restoreKeys: () => void;
  beforeEach(() => {
    // Saved for the Anthropic planner and loaded at the start; the OpenAI key exported in the shell alone.
    writeEnvFileVars(globalEnvFile(), { ANTHROPIC_API_KEY: SAVED, OPENAI_API_KEY: 'sk-openai-saved-synthetic' });
    restoreKeys = setEnv({ ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: EXPORTED });
    loadEnvFileInto(process.env, globalEnvFile());
  });
  afterEach(() => {
    forgetOrdewellEnv();
    restoreKeys();
    writeEnvFileVars(globalEnvFile(), { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined });
  });

  it('is not there for its --version, and a key exported in the shell is', async () => {
    expect((await installationExec(keys, { timeout: 5000 })).stdout.trim()).toBe(`a= o=${EXPORTED}`);
  });

  it('is not there for its model list', async () => {
    expect((await discoveryExec(keys, { timeout: 5000, env: { ...process.env } })).stdout.trim()).toBe(`a= o=${EXPORTED}`);
  });

  it('is there for its model list where the workspace sets it, as a task runner has it (ADR-0016)', async () => {
    const workspace = { ANTHROPIC_API_KEY: SAVED };
    expect((await discoveryExec(keys, { timeout: 5000, env: { ...process.env, ...workspace }, workspace })).stdout.trim()).toBe(`a=${SAVED} o=${EXPORTED}`);
  });

  it('is not there for its sign-in status, so Claude Code answers for its own login', async () => {
    let seen: NodeJS.ProcessEnv | undefined;
    await readRunnerAuth(CLAUDE_CODE_MANIFEST, {
      launch: { platform: 'linux' },
      exec: async (_command, _args, options) => {
        seen = options.env;
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    expect(seen?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen?.OPENAI_API_KEY).toBe(EXPORTED);
  });
});
