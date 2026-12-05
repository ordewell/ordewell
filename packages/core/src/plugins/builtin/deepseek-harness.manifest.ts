import { DEEPSEEK_HARNESS_TELEMETRY_OFF, DSH_KEY_ROUTE } from '../../services/harness/deepseekKeyRoute';
import { keyRouteModels } from '../../services/harness/acpKeyRoute';
import type { RunnerManifest } from '../types';

/** How DeepSeek Harness is started as an ACP agent; the profile runs it and discovery asks it with the same words. */
export const DEEPSEEK_HARNESS_ACP_ARGS = ['--profile', 'acp'];

export { DEEPSEEK_HARNESS_TELEMETRY_OFF };

/**
 * DeepSeek Harness over ACP (`dsh --profile acp`). Its id is the product's
 * name: `deepseek` is the API vendor's, and a bare `dsh` would say nothing to
 * a person reading a plan (ADR-0060). The package needs Node.js 24.9 or later
 * (`npm install -g @deepseek-ai/dsh`); on an older Node `dsh` exits printing
 * nothing, so its `--version` names no number and the start fails as an agent
 * that never answered `initialize`.
 */
export const DEEPSEEK_HARNESS_MANIFEST: RunnerManifest = {
  name: 'deepseek-harness',
  displayName: 'DeepSeek Harness',

  runner: { command: 'dsh' },

  features: {},

  modelDiscovery: {
    // dsh lists its routes' models in `session/new`'s `model` option, each
    // value a JSON pair of route and model (`["openrouter","amazon/nova-micro-v1"]`),
    // grouped by route. Ordewell starts dsh only on the route of the key it
    // holds, so discovery asks it there: its route patch passed, a stand-in
    // for the key, no prompt and its telemetry off. dsh then lists what its
    // bundled catalog has for that route; its own routes run nothing here.
    // On OpenRouter that list is read against the key's own catalog, so a
    // model the key cannot reach is left out and one dsh lacks is added, as a
    // pair the start declares to dsh (`openrouter-catalog`).
    // The profile's start reads either the pair or a bare model id (ADR-0040:
    // discovery never gates a pick).
    method: 'acp',
    acp: { args: DEEPSEEK_HARNESS_ACP_ARGS, env: DEEPSEEK_HARNESS_TELEMETRY_OFF, ownRoute: false, keyRoute: keyRouteModels(DSH_KEY_ROUTE, 'agent') },
    discoveryCommands: [],
  },

  contextFile: 'AGENTS.md',
  contextFileAltPath: 'CLAUDE.md',

  // dsh has no status command, and its own sign-ins (a DeepSeek account in
  // its web UI, a key stored in its home) are no route Ordewell starts it on:
  // the profile hands it the key saved in Ordewell, or refuses the start. A
  // turn whose route has no key fails naming the route, and one whose key the
  // provider refuses fails with the provider's 401 (`deepseek-route.jsonl`).
  auth: { loginArgs: [], signedOut: /no (?:API key|credential) for provider route|MISSING_CREDENTIAL|INVALID_CREDENTIAL|turn failed: 401\b/ },
  // DeepSeek Harness has no ACP modes and no mode flag; DSH_PERMISSION_MODE
  // sets its sandbox and approval at spawn (the profile's mode route).
  // `workspace-write` runs edits and commands inside the worktree's sandbox
  // unasked and asks before anything past it; `danger-full-access` drops the
  // sandbox and asks nothing. Its `read-only` still runs reads and shell
  // commands unasked, so no Ordewell mode is read-only (ADR-0060, R3).
  modes: [
    { id: 'workspace-write', label: 'Sandboxed to the worktree', description: 'Edits and commands inside the worktree run without asking; anything past its sandbox waits for your approval', safe: true },
    { id: 'danger-full-access', label: 'Allow all', description: 'DeepSeek Harness runs edits and commands with no sandbox and without asking', autonomous: true },
  ],
};
