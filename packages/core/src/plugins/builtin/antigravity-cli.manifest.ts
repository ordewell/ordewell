import type { RunnerManifest } from '../types';

/**
 * How Antigravity CLI is started as an ACP agent; the profile runs it and
 * discovery asks it with the same words. Without `--process-per-session`
 * agy 1.5.22 advertises no `mcpCapabilities.http` and so cannot be handed
 * Ordewell's server; with it each session gets a worker process of its own,
 * as Google's ACP guide says HTTP MCP servers need.
 */
export const ANTIGRAVITY_ACP_ARGS = ['acp', '--process-per-session'];

/**
 * Said once per machine, the first time a task or a planner starts on
 * Antigravity CLI: what Google's terms allowed when Ordewell admitted it
 * (ADR-0060), whose they are to enforce, and that Ordewell only runs `agy` as
 * it is.
 */
export const ANTIGRAVITY_FIRST_USE_NOTICE =
  'Ordewell runs Antigravity CLI through its own `agy acp`. As of 2026-12-02 Google\'s Antigravity terms permit running the unmodified harness through its supported interfaces, ACP and calls from another harness included; '
  + 'enforcing them is Google\'s, and a breach of them can suspend your Antigravity access. Ordewell never reads, copies or touches agy\'s sign-in or its credential files.';

/**
 * Google's Antigravity CLI over ACP (`agy acp`). Its id is the name Google
 * ships it under (the `antigravity-cli` cask), which no API vendor of
 * Ordewell's uses; its command is `agy` (ADR-0060).
 */
export const ANTIGRAVITY_CLI_MANIFEST: RunnerManifest = {
  name: 'antigravity-cli',
  displayName: 'Antigravity CLI',

  runner: { command: 'agy' },

  features: {},

  modelDiscovery: {
    // agy lists its models in `session/new`'s `model` option, with the
    // thinking level as its effort, so ACP answers; `agy models` prints the
    // same models with the level folded into each id, which the session's
    // option does not take, so it is no fallback (ADR-0040: discovery never
    // gates a pick).
    method: 'acp',
    acp: { args: ANTIGRAVITY_ACP_ARGS },
    discoveryCommands: [],
  },

  contextFile: 'AGENTS.md',
  contextFileAltPath: 'GEMINI.md',

  // agy has no status command. `agy acp --login` signs in with Google and
  // exits; a signed-out agent is learned from ACP's auth-required error,
  // which the adapter words as "not signed in".
  auth: { loginArgs: ['acp', '--login'], signedOut: /Authentication required|not signed in/i },
  signIn: 'run agy and sign in with Google there',
  firstUseNotice: ANTIGRAVITY_FIRST_USE_NOTICE,
  // agy's `default` session mode asks before edits and commands, as the
  // user's own permission settings say; `--dangerously-skip-permissions`
  // allows every call. Its `accept-edits` and `auto` modes still ask before
  // some commands, and its `plan` mode is no restriction, so no Ordewell mode
  // names them. No mode is read-only, so agy runs no read-only task; a planner
  // is held in `default`, behind its profile's restricted start (ADR-0060, R3).
  modes: [
    { id: 'default', label: 'Ask before actions', description: 'Edits and commands wait for your approval', safe: true },
    { id: 'allowAll', label: 'Allow all', description: 'Antigravity runs edits and commands without asking (--dangerously-skip-permissions)', autonomous: true },
  ],
};
