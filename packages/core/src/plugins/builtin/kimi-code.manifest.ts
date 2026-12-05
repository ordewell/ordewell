import { keyRouteModels } from '../../services/harness/acpKeyRoute';
import { KIMI_ENV_MODEL, KIMI_KEY_ROUTE, KIMI_QUIET_ENV } from '../../services/harness/kimiKeyRoute';
import type { RunnerManifest } from '../types';

/** How Kimi Code is started as an ACP agent; the profile runs it and discovery asks it with the same words. */
export const KIMI_ACP_ARGS = ['acp'];

/** Moonshot's Community Guidelines for Kimi Code, which the subscription notice quotes. */
export const KIMI_COMMUNITY_GUIDELINES = 'https://www.kimi.com/code/docs/en/kimi-code/community-guidelines.html';

/**
 * Said once per machine, the first time Kimi Code starts on its own sign-in
 * rather than a key Ordewell hands it: a `kimi login` subscription is the one
 * Moonshot's guidelines hold to interactive use (ADR-0060).
 */
export const KIMI_SUBSCRIPTION_NOTICE =
  'Kimi Code is running on its own sign-in, not on a provider key Ordewell hands it. If that is a Kimi Code subscription (`kimi login`), Moonshot\'s Community Guidelines say: '
  + '"Kimi Code subscriptions are for personal interactive use only. Using it for non-interactive purposes, such as scripted batch execution or data annotation pipelines, goes beyond normal use." '
  + `Enforcing them is Moonshot's, and use beyond them can limit your account: ${KIMI_COMMUNITY_GUIDELINES}. `
  + 'A pay-as-you-go key saved with /key-set runs Kimi Code with no subscription.';

/**
 * Moonshot's Kimi Code CLI over ACP (`kimi acp`). Its id is `kimi-code`, the
 * name of its package and its home: `kimi` is the API vendor id, and a runner
 * and a vendor must never share one (ADR-0060).
 */
export const KIMI_CODE_MANIFEST: RunnerManifest = {
  name: 'kimi-code',
  displayName: 'Kimi Code',

  runner: { command: 'kimi' },

  features: {},

  modelDiscovery: {
    // Kimi lists the models of its sign-in in `session/new`'s `model` option,
    // asked without the key. On the key Ordewell holds, that option is only a
    // stand-in for the model its variables name, so the key route lists the
    // catalog of the key's vendor: the plan's model is the provider's own id,
    // handed at spawn (ADR-0060, R9; ADR-0040: discovery never gates a pick).
    method: 'acp',
    acp: { args: KIMI_ACP_ARGS, env: KIMI_QUIET_ENV, placeholders: [KIMI_ENV_MODEL], keyRoute: keyRouteModels(KIMI_KEY_ROUTE, 'catalog') },
    discoveryCommands: [],
  },

  contextFile: 'AGENTS.md',
  contextFileAltPath: '.kimi-code/AGENTS.md',

  // Kimi has no status command; `kimi login` signs in with a device code.
  // Signed out, it refuses `session/new` with ACP's auth-required error.
  auth: { loginArgs: ['login'], signedOut: /Authentication required|not signed in/i },
  // Proven on Kimi Code 2.8.1 (ADR-0082): a fresh KIMI_CODE_HOME reads as
  // signed out, a key in its config.toml signs that folder in alone, and
  // `kimi login` keeps its tokens in the folder's own `credentials`. A planner
  // still starts in a home of its own (the profile's restricted configDirs).
  accounts: { homeVariable: 'KIMI_CODE_HOME', defaultHome: '~/.kimi-code' },
  firstUseNotice: KIMI_SUBSCRIPTION_NOTICE,
  // Only off a key Ordewell hands it: the notice speaks of Kimi's own subscription.
  firstUseNoticeWhen: 'own-sign-in',
  // Kimi's own session modes, set with `session/set_config_option`. In
  // `default` it runs reads, edits inside a git workspace, read-only commands
  // and its own subagents without asking, and asks before any other command
  // (the probe's recordings); `yolo` asks about nothing. `auto` also runs
  // everything, ahead of the user's own ask rules, and `plan` still lets a
  // command through on approval, so no Ordewell mode names either. No mode is
  // read-only; a planner is held in `default` behind its profile's restricted
  // start (ADR-0060, R3).
  modes: [
    { id: 'default', label: 'Ask before commands', description: 'Kimi edits the workspace and runs read-only commands without asking; other commands wait for your approval', safe: true },
    { id: 'yolo', label: 'Allow all', description: 'Kimi runs edits and commands without asking', autonomous: true },
  ],
};
