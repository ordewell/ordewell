import type { RunnerManifest } from '../types';
import { keyRouteModels } from '../../services/harness/acpKeyRoute';
import { GOOSE_KEY_ROUTE } from '../../services/harness/gooseKeyRoute';

/** How goose is started as an ACP agent; the profile runs it and discovery asks it with the same words. */
export const GOOSE_ACP_ARGS = ['acp'];

/**
 * goose over ACP (`goose acp`). Its id is its command's name, which no API
 * vendor of Ordewell's uses (ADR-0060).
 */
export const GOOSE_MANIFEST: RunnerManifest = {
  name: 'goose',
  displayName: 'goose',

  runner: { command: 'goose' },

  features: {},

  modelDiscovery: {
    // goose lists the models of its configured provider in `session/new`'s
    // `model` option, so ACP answers and there is no command to fall back to
    // (ADR-0040: discovery never gates a pick). With no provider of its own it
    // runs on Ordewell's OpenRouter key, any of OpenRouter's models that take
    // tools, read with that key; goose's own list there is a short one of its
    // known models (ADR-0060, R9).
    method: 'acp',
    acp: { args: GOOSE_ACP_ARGS, keyRoute: keyRouteModels(GOOSE_KEY_ROUTE, 'catalog') },
    discoveryCommands: [],
  },

  contextFile: 'AGENTS.md',
  contextFileAltPath: '.goosehints',

  // goose has no status command, and `goose configure` is the interactive
  // setup of its provider and key. With no provider it refuses `session/new`,
  // and with no key for its provider it fails the first turn, each with ACP's
  // internal error naming the setting it could not find (the signed-out
  // recordings); no other failure names one.
  // That setup is no sign-in, and Ordewell runs it as goose's login, so the
  // hint names what is missing and offers it once.
  auth: { loginArgs: ['configure'], signedOut: /Configuration value not found: (?:GOOSE_PROVIDER|[A-Z0-9_]+_API_KEY)\b/, setsUp: 'provider' },
  // goose's own session modes, set with `session/set_config_option`. Its
  // `smart_approve` lets a model judge which calls are sensitive, a decision
  // the plan's mode may not leave to a model, and `chat` runs no tool, so no
  // Ordewell mode names either. No mode is read-only, so goose runs no
  // read-only task; a planner is held in approve by its profile's restricted
  // start (ADR-0060, R3).
  modes: [
    { id: 'approve', label: 'Ask before actions', description: 'Every tool call waits for your approval', safe: true },
    { id: 'auto', label: 'Allow all', description: 'goose runs edits and commands without asking', autonomous: true },
  ],
};
