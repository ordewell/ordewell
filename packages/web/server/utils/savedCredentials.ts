import { PROVIDER_CREDENTIAL_ENV, WEB_SEARCH_SETTINGS_ENV, globalEnvFile, loadEnvFileInto, readEnvFile, removesCredential, setOrdewellEnv, writeEnvFileVars } from '@ordewell/core';
import { PLANNER_CHOICE_ENV } from '../adapters/daemonPlannerChoice';

/** What a settings write saves to the file: provider keys and endpoints, and the user's web-search backend and key (ADR-0027). */
export function isSavedCredential(key: string): boolean {
  return PROVIDER_CREDENTIAL_ENV.has(key) || WEB_SEARCH_SETTINGS_ENV.includes(key);
}

/**
 * The run settings the daemon saves beside the credentials: the planner
 * choice, Parallel tasks (ADR-0030) and trace endpoint. The CLI and the TUI use the
 * same file, so the latest pick wins whichever surface made it.
 */
export const SAVED_CHOICE_ENV: readonly string[] = [...PLANNER_CHOICE_ENV, 'ORDEWELL_MAX_PARALLEL', 'ORDEWELL_TRACES', 'ORDEWELL_TRACES_PORT', 'ORDEWELL_TRACES_PATH'];

/**
 * Provider keys and endpoints set through the daemon outlive it, in the file
 * the CLI keeps them in (`~/.ordewell/.env`, owner-only). A surface with no
 * file of its own, the desktop app, sets a key only here, and a daemon it
 * starts again inherits nothing that holds it; the CLI and the TUI write the
 * file too, after the daemon accepted the change, so either order lands the
 * same line.
 */

/**
 * Save the credential variables of an accepted settings write; anything else
 * in it is not saved here. An empty one is taken out of the file, as it was
 * out of the daemon (`removesCredential`): left there, the next start would
 * load it back. Answers the ones it could not save, every one of them when the
 * write failed: each works for this daemon's life, and only its next start
 * would miss it, which the surface that set it says.
 */
export function saveCredentials(env: Readonly<Record<string, string>>, file: string = globalEnvFile()): string[] {
  const credentials = Object.fromEntries(Object.entries(env)
    .filter(([key]) => isSavedCredential(key))
    .map(([key, value]) => [key, removesCredential(key, value) ? undefined : value]));
  if (Object.keys(credentials).length === 0) return [];
  try {
    writeEnvFileVars(file, credentials);
    return [];
  } catch (err) {
    console.error(`[web] could not save the provider key to ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return Object.keys(credentials);
  }
}

/**
 * Save the choices of an accepted settings write, so
 * a daemon started again (the app quit, an update, a crash) comes back with
 * them. An empty value clears the line, as it cleared the daemon's own. Only
 * the ones the file holds another value for are written, and a file that
 * already holds them all is not written, so a pick or a followed session that
 * lands where the default stood leaves it as it was. An empty line and no line
 * are the same value: the CLI and the TUI keep an empty one. Answers the ones
 * it could not save, as `saveCredentials` does.
 */
export function saveChoices(env: Readonly<Record<string, string>>, file: string = globalEnvFile()): string[] {
  const choices: Record<string, string | undefined> = Object.fromEntries(Object.entries(env)
    .filter(([key]) => SAVED_CHOICE_ENV.includes(key))
    .map(([key, value]) => [key, value === '' ? undefined : value]));
  if (Object.keys(choices).length === 0) return [];
  try {
    const saved = readEnvFile(file);
    const changed = Object.fromEntries(Object.entries(choices).filter(([key, value]) => (saved[key] || undefined) !== value));
    if (Object.keys(changed).length === 0) return [];
    writeEnvFileVars(file, changed);
    return [];
  } catch (err) {
    console.error(`[web] could not save the planner choice or Parallel tasks to ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return Object.keys(choices);
  }
}

/**
 * Fill the credential variables `env` lacks from the file, for a daemon a
 * surface started without loading it. What `env` already holds wins, as the
 * shell's export does over the file in the CLI. Loaded into this process, a
 * key is recorded as Ordewell's own, so no agent it starts inherits it (#511).
 */
export function loadSavedCredentials(env: NodeJS.ProcessEnv = process.env, file: string = globalEnvFile()): void {
  let saved: Record<string, string>;
  try {
    saved = readEnvFile(file);
  } catch (err) {
    console.error(`[web] could not read saved provider keys from ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const [key, value] of Object.entries(saved)) {
    if (!isSavedCredential(key) || env[key] !== undefined) continue;
    if (env === process.env) setOrdewellEnv(key, value);
    else env[key] = value;
  }
}

/**
 * Fill the default planner choice and Parallel tasks `env` lacks from the
 * file: the daemon saves the default there as it moves (ADR-0085), as
 * `ordewell planner` and the TUI's `/planner` do, and the CLI loads them into a
 * daemon it starts. A daemon the desktop app started would otherwise seed new
 * sessions with the detected default and ignore the user's last pick, and wait
 * on that detection where a named planner need not. A session's own choice is
 * in its plan and is not read from here. What `env` already holds wins.
 */
export function loadSavedPlannerChoice(env: NodeJS.ProcessEnv = process.env, file: string = globalEnvFile()): void {
  let saved: Record<string, string>;
  try {
    saved = readEnvFile(file);
  } catch (err) {
    console.error(`[web] could not read the saved planner choice from ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const key of SAVED_CHOICE_ENV) {
    if (saved[key] === undefined || env[key] !== undefined) continue;
    if (env === process.env) setOrdewellEnv(key, saved[key]);
    else env[key] = saved[key];
  }
}

/**
 * Fill every other variable `env` lacks from the file, as the CLI loads the
 * whole file for a daemon it starts: the models.dev switch, the approval and
 * effect allowlists, the notify command and the rest. What `env` already
 * holds wins. The keys {@link loadSavedCredentials} and
 * {@link loadSavedPlannerChoice} own are theirs to load; nothing here is ever
 * written back, since a settings write saves only those.
 */
export function loadSavedSettings(env: NodeJS.ProcessEnv = process.env, file: string = globalEnvFile()): void {
  try {
    loadEnvFileInto(env, file, (key) => !isSavedCredential(key) && !SAVED_CHOICE_ENV.includes(key));
  } catch (err) {
    console.error(`[web] could not read saved settings from ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
