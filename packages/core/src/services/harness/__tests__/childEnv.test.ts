import { afterEach, describe, expect, it, vi } from 'vitest';
import { childEnv, type ChildPurpose } from '../childEnv';
import { forgetOrdewellEnv, setOrdewellEnv } from '../../../utils/ordewellEnv';

/**
 * Every process Ordewell starts gets its environment from one place, by
 * purpose. Each row is a kind of variable in the host's environment; each
 * column what a purpose does with it. Synthetic values, never real keys.
 */

type Fate = 'kept' | 'dropped' | 'own';

const HOST_CLASSES = {
  // A parent session's channel back into it (VS Code's extension host).
  'host-only': ['VSCODE_IPC_HOOK', '/tmp/vscode-ipc-synthetic.sock'],
  // A debugged host's Node flags.
  'node flags': ['NODE_OPTIONS', '--inspect=9230'],
  // Loaded from ~/.ordewell/.env or set by a key save: Ordewell's own.
  'Ordewell-set key': ['ANTHROPIC_API_KEY', 'sk-ant-saved-synthetic'],
  // In the environment Ordewell was launched with: the user's.
  'launch-env key': ['OPENAI_API_KEY', 'sk-openai-exported-synthetic'],
  'MCP token': ['ORDEWELL_MCP_TOKEN_0', 'Bearer parent-synthetic'],
  'runner marker': ['ORDEWELL_RUNNER', '424242'],
  'search credential': ['ORDEWELL_WEB_SEARCH_KEY', 'BSA-synthetic'],
} as const;
type HostClass = keyof typeof HOST_CLASSES;

const TABLE: Record<ChildPurpose, Record<HostClass, Fate>> = {
  'task runner': { 'host-only': 'dropped', 'node flags': 'dropped', 'Ordewell-set key': 'dropped', 'launch-env key': 'kept', 'MCP token': 'dropped', 'runner marker': 'own', 'search credential': 'dropped' },
  planner: { 'host-only': 'dropped', 'node flags': 'dropped', 'Ordewell-set key': 'dropped', 'launch-env key': 'kept', 'MCP token': 'dropped', 'runner marker': 'own', 'search credential': 'dropped' },
  'discovery probe': { 'host-only': 'dropped', 'node flags': 'dropped', 'Ordewell-set key': 'dropped', 'launch-env key': 'kept', 'MCP token': 'dropped', 'runner marker': 'dropped', 'search credential': 'dropped' },
  'sign-out check': { 'host-only': 'dropped', 'node flags': 'dropped', 'Ordewell-set key': 'dropped', 'launch-env key': 'kept', 'MCP token': 'dropped', 'runner marker': 'dropped', 'search credential': 'dropped' },
  'research shell': { 'host-only': 'dropped', 'node flags': 'dropped', 'Ordewell-set key': 'dropped', 'launch-env key': 'kept', 'MCP token': 'dropped', 'runner marker': 'dropped', 'search credential': 'dropped' },
  'login terminal': { 'host-only': 'dropped', 'node flags': 'dropped', 'Ordewell-set key': 'dropped', 'launch-env key': 'kept', 'MCP token': 'dropped', 'runner marker': 'dropped', 'search credential': 'dropped' },
  // The daemon is Ordewell itself: it needs its own search key and may be debugged, and loads saved keys for itself.
  daemon: { 'host-only': 'dropped', 'node flags': 'kept', 'Ordewell-set key': 'dropped', 'launch-env key': 'kept', 'MCP token': 'kept', 'runner marker': 'kept', 'search credential': 'kept' },
};

/** The host as Ordewell holds it: launched with every class but the saved key, which Ordewell set itself. */
function host(): NodeJS.ProcessEnv {
  for (const [name, value] of Object.values(HOST_CLASSES)) {
    if (name === 'ANTHROPIC_API_KEY') {
      vi.stubEnv(name, undefined);
      setOrdewellEnv(name, value);
    } else {
      vi.stubEnv(name, value);
    }
  }
  return process.env;
}

afterEach(() => {
  forgetOrdewellEnv();
  vi.unstubAllEnvs();
});

describe('childEnv: what each purpose keeps of the host', () => {
  const cases = Object.entries(TABLE).flatMap(([purpose, row]) =>
    Object.entries(row).map(([variable, fate]) => ({ purpose: purpose as ChildPurpose, variable: variable as HostClass, fate })));

  it.each(cases)('$purpose: $variable is $fate', ({ purpose, variable, fate }) => {
    const [name, value] = HOST_CLASSES[variable];
    const env = childEnv(purpose, { host: host(), path: '/usr/bin', platform: 'linux' });
    if (fate === 'kept') expect(env[name]).toBe(value);
    else if (fate === 'dropped') expect(env[name]).toBeUndefined();
    else expect(env[name]).toBe(String(process.pid));
  });
});

describe('childEnv: the provenance of a provider key', () => {
  it('drops a key that only Ordewell set, under any spelling on Windows', () => {
    vi.stubEnv('XAI_API_KEY', undefined);
    setOrdewellEnv('XAI_API_KEY', 'xai-saved-synthetic');
    const env = childEnv('task runner', { host: { Xai_Api_Key: 'xai-saved-synthetic' }, path: 'C:\\bin', platform: 'win32' });
    expect(Object.keys(env).filter((name) => name.toUpperCase() === 'XAI_API_KEY')).toEqual([]);
  });

  it('keeps a key the user exported even when the same value is saved', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-same-synthetic');
    expect(childEnv('task runner', { host: process.env, path: '/usr/bin', platform: 'linux' }).ANTHROPIC_API_KEY).toBe('sk-ant-same-synthetic');
  });

  it('hands on the exported key, not the one a key save put over it', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-exported-synthetic');
    setOrdewellEnv('ANTHROPIC_API_KEY', 'sk-ant-saved-synthetic');
    expect(process.env.ANTHROPIC_API_KEY).toBe('sk-ant-saved-synthetic');
    expect(childEnv('planner', { host: process.env, path: '/usr/bin', platform: 'linux' }).ANTHROPIC_API_KEY).toBe('sk-ant-exported-synthetic');
  });

  it('keeps a key the workspace or the launch sets, whatever its value', () => {
    vi.stubEnv('GEMINI_API_KEY', undefined);
    setOrdewellEnv('GEMINI_API_KEY', 'gemini-saved-synthetic');
    const env = childEnv('task runner', {
      host: process.env,
      workspace: { GEMINI_API_KEY: 'gemini-saved-synthetic' },
      launch: { DEEPSEEK_API_KEY: 'deepseek-granted-synthetic' },
      path: '/usr/bin',
      platform: 'linux',
    });
    expect(env.GEMINI_API_KEY).toBe('gemini-saved-synthetic');
    expect(env.DEEPSEEK_API_KEY).toBe('deepseek-granted-synthetic');
  });
});

describe('childEnv: the workspace and launch layers', () => {
  it('lets a workspace set a host-only variable on purpose, never a token, the marker or the search key', () => {
    const env = childEnv('task runner', {
      host: {},
      workspace: { NODE_OPTIONS: '--max-old-space-size=4096', ORDEWELL_MCP_TOKEN_1: 'Bearer w', ORDEWELL_RUNNER: '2', ORDEWELL_WEB_SEARCH_URL: 'https://search.example' },
      path: '/usr/bin',
      platform: 'linux',
    });
    expect(env.NODE_OPTIONS).toBe('--max-old-space-size=4096');
    expect(env.ORDEWELL_MCP_TOKEN_1).toBeUndefined();
    expect(env.ORDEWELL_WEB_SEARCH_URL).toBeUndefined();
    expect(env.ORDEWELL_RUNNER).toBe(String(process.pid));
  });

  it('takes an MCP token only from the launch, and the marker from nothing', () => {
    const env = childEnv('task runner', { host: {}, launch: { ORDEWELL_MCP_TOKEN_0: 'Bearer fresh', ORDEWELL_RUNNER: '3' }, path: '/usr/bin', platform: 'linux' });
    expect(env.ORDEWELL_MCP_TOKEN_0).toBe('Bearer fresh');
    expect(env.ORDEWELL_RUNNER).toBe(String(process.pid));
  });

  it('removes what `drop` names from the host and the workspace, not from the launch', () => {
    const env = childEnv('planner', {
      host: { AWS_SECRET_ACCESS_KEY: 'host' },
      workspace: { AWS_SESSION_TOKEN: 'workspace' },
      launch: { AWS_PROFILE: 'launch' },
      drop: (name) => name.startsWith('AWS_'),
      path: '/usr/bin',
      platform: 'linux',
    });
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.AWS_SESSION_TOKEN).toBeUndefined();
    expect(env.AWS_PROFILE).toBe('launch');
  });

  it('sets the PATH it is given, once, and leaves the host\'s when given none', () => {
    expect(childEnv('discovery probe', { host: { Path: 'C:\\old' }, path: 'C:\\new', platform: 'win32' })).toEqual({ Path: 'C:\\new' });
    expect(childEnv('login terminal', { host: { PATH: '/usr/bin:/bin' }, platform: 'linux' }).PATH).toBe('/usr/bin:/bin');
  });
});
