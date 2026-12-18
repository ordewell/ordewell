import { routeCredentials } from '../../services/harness/acpKeyRoute';
import { GEMINI_KEY_ROUTE } from '../../services/harness/geminiKeyRoute';
import type { RunnerManifest } from '../types';

/** How Gemini CLI is started as an ACP agent, the words discovery asks it with. */
export const GEMINI_ACP_ARGS = ['--acp'];

/**
 * Google's Gemini CLI over ACP. Its id is `gemini-cli`, never `gemini`:
 * `google` is the API vendor whose models are Gemini, and a bare `gemini`
 * would read as that vendor's models rather than this agent.
 */
export const GEMINI_CLI_MANIFEST: RunnerManifest = {
  name: 'gemini-cli',
  displayName: 'Gemini CLI',

  runner: { command: 'gemini' },

  features: { permissionModeValues: { plan: 'default' } },

  modelDiscovery: {
    // Gemini lists its models in `session/new`, so ACP answers and there is no
    // command to fall back to (ADR-0040: discovery never gates a pick).
    // Discovery hands it no server and writes nothing, so it runs untrusted,
    // as it was recorded doing; the task's start adds the trust (the profile).
    method: 'acp',
    // The key Ordewell holds lets discovery list the models a task would get (ADR-0060, R9).
    acp: { args: GEMINI_ACP_ARGS, credentials: routeCredentials(GEMINI_KEY_ROUTE) },
    discoveryCommands: [],
  },

  // Gemini has no login or status command: `gemini` itself offers its sign-in
  // on a first start, and a key may come from its settings or the environment.
  // A Google key saved in Ordewell is handed to it as `GEMINI_API_KEY`, the
  // variable its API-key auth reads (ADR-0060, R9). A signed-out agent refuses
  // `session/new` with ACP's auth-required error, which the adapter words as
  // "not signed in"; Gemini's own words are kept for a message that reaches
  // the person unworded.
  auth: { loginArgs: [], signedOut: /API key is missing or not configured|Authentication required|not signed in/i },
  // Google stopped serving personal accounts, so no route named here is one.
  // Gemini reads a saved `security.auth.selectedType` before `GEMINI_API_KEY`,
  // so a saved personal sign-in is switched inside Gemini or it overrides the key.
  // With any sign-in saved there, `gemini-api-key` included, Ordewell hands no
  // key, so Gemini's own `/auth` is the way in, not Ordewell's key entry.
  signIn: 'run gemini and choose an API key, Vertex AI or a Code Assist licence (personal Google sign-in ended 2026-06-18; where Gemini\'s settings already save a sign-in in security.auth.selectedType, an API key choice included, Ordewell hands it no key of its own, so run /auth inside gemini and enter the API key there)',
  // Gemini's own session mode ids, set with `session/set_mode`. Its default
  // mode runs a command it deems safe (`echo`) without asking, as recorded, so
  // the description does not promise that every command waits. The read-only
  // mode keeps the id `plan` a plan names, but runs Gemini's `default` under
  // Ordewell's policy (the profile's `restricted`): Gemini's own plan mode
  // denies Ordewell's tools and allows writing a `.md` file, so it is never
  // set (ADR-0046).
  modes: [
    { id: 'default', label: 'Ask before actions', description: 'Edits and commands wait for your approval, except commands Gemini deems safe', safe: true },
    { id: 'autoEdit', label: 'Auto-approve edits', description: 'Gemini writes files without asking; commands still wait' },
    { id: 'yolo', label: 'Allow all', description: 'Gemini runs edits and commands without asking', autonomous: true },
    { id: 'plan', label: 'Read-only', description: 'Ordewell commands with Gemini\'s own writes, shell and web off; lands nothing', readOnly: true },
  ],
};
