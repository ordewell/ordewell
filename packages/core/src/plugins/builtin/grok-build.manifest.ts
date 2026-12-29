import { existsSync } from 'fs';
import { join } from 'path';
import type { AcpSignInCheck, RunnerEnv, RunnerManifest } from '../types';
import { runnerHomeDir } from '../../utils/runnerHome';
import { keyRouteModels } from '../../services/harness/acpKeyRoute';
import { GROK_KEY_ROUTE } from '../../services/harness/grokKeyRoute';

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
const GROK_TERMS =
  'As of 2026-12-03 xAI\'s documentation presents headless and ACP use from other apps, while its Acceptable Use Policy bars access by "unauthorized automated or non-human means" and its terms bar sharing account credentials. '
  + 'Whether this use is authorized is xAI\'s to decide, and a breach can suspend your account: https://x.ai/legal/terms-of-service and https://x.ai/legal/acceptable-use-policy. '
  + 'Ordewell never reads, copies or touches grok\'s credentials.';

export const GROK_FIRST_USE_NOTICE = `Grok Build is using your own grok.com sign-in, not an OpenRouter key from Ordewell. ${GROK_TERMS}`;

/** Said in its place where the Cursor runner's `cursor-agent` turns out to be the unified CLI, whose sign-in is grok.com's. */
export const UNIFIED_CURSOR_NOTICE = `Cursor is running on the vendor's new unified Grok Build CLI, on the sign-in that CLI holds, which is made at grok.com. ${GROK_TERMS}`;

/** What both are recorded under, so a machine is told of xAI's terms once, whichever runner starts first. */
export const GROK_FIRST_USE_ID = 'grok-build';

/**
 * Whether Grok holds a login of its own for `env`: its docs keep one in
 * `$GROK_HOME/auth.json` (default `~/.grok`), or the file `GROK_AUTH_PATH`
 * names, or take one from `GROK_AUTH`. Only that something is there is
 * looked at, never what it holds.
 */
function grokStoredLogin(env: RunnerEnv): boolean {
  if (env.GROK_AUTH) return true;
  const file = env.GROK_AUTH_PATH || join(env.GROK_HOME || join(runnerHomeDir(env), '.grok'), 'auth.json');
  return existsSync(file);
}

/**
 * Grok 1.0.104 writes a session into `~/.grok/sessions/<encoded cwd>/` on
 * every `session/new`, one it refuses signed out included, so discovery
 * asks its `_x.ai/auth/info` first: `methodId` is null signed out, and
 * with `XAI_API_KEY` alone, which opens no session either. Only that field
 * is read; nothing else of the account is kept. Only the signed-out answer
 * was ever seen, so a null is trusted only with no stored login: a signed-in
 * Grok that answered null too would otherwise lose its models, which matter
 * more than a session left in its home.
 */
export const GROK_SIGN_IN_CHECK: AcpSignInCheck = {
  method: '_x.ai/auth/info',
  signedOut: (result, env) => typeof result === 'object' && result !== null && 'methodId' in result && result.methodId === null && !grokStoredLogin(env),
};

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
    // Two routes, each asked apart (ADR-0060, R9). On its own grok.com
    // sign-in Grok offers its own `grok-4.x`, named in `initialize`'s
    // `_meta.modelState` and listed once a session opens, so none while it is
    // signed out. On Ordewell's OpenRouter key it runs the plan's model as an
    // OpenRouter id, named in a `config.toml` of its own home, so those are
    // OpenRouter's that take tools, read with that key; Grok's own carry no
    // credential there (ADR-0040: discovery never gates a pick).
    method: 'acp',
    acp: { args: GROK_ACP_ARGS, keyRoute: keyRouteModels(GROK_KEY_ROUTE, 'catalog'), signInCheck: GROK_SIGN_IN_CHECK },
    discoveryCommands: [],
  },

  contextFile: 'AGENTS.md',

  // `grok login` signs in with grok.com in the browser. Grok has no status
  // command; a signed-out agent refuses `session/new` with ACP's
  // auth-required error, which the adapter words as "not signed in", and
  // with only XAI_API_KEY it asks for an `authenticate` call Ordewell never
  // makes (ADR-0060), naming no auth method.
  // `--device-auth` prints a link and a code, so the browser can be on another machine.
  auth: { loginArgs: ['login'], remoteLoginArgs: ['login', '--device-auth'], signedOut: /Authentication required|no auth method id provided/i },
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
