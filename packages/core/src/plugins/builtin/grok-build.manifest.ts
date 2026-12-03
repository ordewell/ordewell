import type { RunnerManifest } from '../types';
import { parseOpenRouterToolModels } from './grokModels';

/**
 * How Grok Build is started as an ACP agent: `--no-leader` keeps it a local
 * agent of its own rather than a client of a shared leader process, whose
 * sessions skip the agent profile a planner is restricted by. Grok 1.0.98
 * reads its agent options only before `stdio`, and refuses one after it as a
 * parse error, so nothing may follow these words: the profile has no mode
 * flag and no model flag (ADR-0060).
 */
export const GROK_ACP_ARGS = ['agent', '--no-leader', 'stdio'];

/**
 * Said once per machine, the first time a task starts on Grok Build on its
 * own grok.com sign-in rather than on a key Ordewell hands it: what xAI's
 * terms said when Ordewell admitted it (ADR-0060), whose they are to
 * enforce, and that Ordewell only runs `grok` as it is.
 */
export const GROK_FIRST_USE_NOTICE =
  'Ordewell runs Grok Build through its own `grok agent stdio` (ACP), here on your own grok.com sign-in, since Ordewell holds no OpenRouter key to hand it. '
  + 'As of 2026-12-03 xAI\'s Grok Build documentation presents headless and ACP use from other apps, while xAI\'s Acceptable Use Policy bars access by "unauthorized automated or non-human means" and its terms bar sharing account credentials. '
  + 'Whether this use is authorized is xAI\'s to decide, and a breach can suspend your account: read https://x.ai/legal/terms-of-service and https://x.ai/legal/acceptable-use-policy. '
  + 'Ordewell never reads, copies or touches grok\'s sign-in or its credential files.';

/**
 * xAI's Grok Build over ACP (`grok agent stdio`). Its id is the product's
 * name: `xai` is Ordewell's API vendor for xAI's models, a separate
 * integration, and a runner and a vendor must never share an id.
 */
export const GROK_BUILD_MANIFEST: RunnerManifest = {
  name: 'grok-build',
  displayName: 'Grok Build',

  runner: { command: 'grok' },

  features: {
    // Grok has no ACP session modes and takes its allow-all switch only as a
    // flag before `stdio`, so the adapter answers its requests per the mode.
    modeSettings: { approvals: { 'always-approve': 'auto' } },
  },

  modelDiscovery: {
    // On Ordewell's OpenRouter key Grok runs the plan's model as an OpenRouter
    // id, named in its own home's `config.toml`, which a discovery start, made
    // with variables alone, cannot hand it (ADR-0060, R9); asked over ACP on
    // its own route instead, it would list its own `grok-4.x`, which carry no
    // credential on that key, and read a missing grok.com sign-in as signed
    // out though the key would run it. So the models listed are OpenRouter's
    // that take tools, read with that key, and none without it: on its own
    // sign-in Grok runs its own default model (ADR-0040: discovery never
    // gates a pick).
    method: 'command',
    apiDiscovery: {
      url: 'https://openrouter.ai/api/v1/models',
      // The shared store's key too, which its key route hands a start from there.
      auth: [{ type: 'env', varName: 'OPENROUTER_API_KEY', header: 'Authorization', prefix: 'Bearer ', shared: true }],
      parser: parseOpenRouterToolModels,
    },
    discoveryCommands: [],
  },

  contextFile: 'AGENTS.md',

  // `grok login` signs in with grok.com in the browser. Grok has no status
  // command; a signed-out agent refuses `session/new` with ACP's
  // auth-required error, which the adapter words as "not signed in", and
  // with only XAI_API_KEY it asks for an `authenticate` call Ordewell never
  // makes (ADR-0060), naming no auth method.
  auth: { loginArgs: ['login'], signedOut: /Authentication required|no auth method id provided/i },
  signIn: 'run grok and sign in with your grok.com account there',
  firstUseNotice: GROK_FIRST_USE_NOTICE,
  // Only on its own sign-in: on Ordewell's key it reaches OpenRouter, not xAI.
  firstUseNoticeWhen: 'own-sign-in',
  // Grok's agent sessions start in its ask mode, which asks before edits and
  // most commands; it runs reads, searches and the commands it judges safe
  // (`mkdir`, `touch`, read-only ones) without asking. `always-approve` is
  // Ordewell answering every request, as Grok's own flag would. No mode is
  // read-only: a planner is restricted by its profile's start (ADR-0060, R3).
  modes: [
    { id: 'default', label: 'Ask before actions', description: 'Edits and most commands wait for your approval; Grok runs reads and commands it judges safe without asking', safe: true },
    { id: 'always-approve', label: 'Allow all', description: 'Ordewell allows every edit and command Grok asks about', autonomous: true },
  ],
};
