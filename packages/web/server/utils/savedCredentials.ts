import { PROVIDER_CREDENTIAL_ENV, WEB_SEARCH_SETTINGS_ENV, globalEnvFile, readEnvFile, removesCredential, writeEnvFileVars } from '@ordewell/core';
import { PLANNER_CHOICE_ENV } from '../adapters/daemonPlannerChoice';

/** What a settings write saves to the file: provider keys and endpoints, and the user's web-search backend and key (ADR-0027). */
export function isSavedCredential(key: string): boolean {
  return PROVIDER_CREDENTIAL_ENV.has(key) || WEB_SEARCH_SETTINGS_ENV.includes(key);
}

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
 * Fill the credential variables `env` lacks from the file, for a daemon a
 * surface started without loading it. What `env` already holds wins, as the
 * shell's export does over the file in the CLI.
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
    if (isSavedCredential(key) && env[key] === undefined) env[key] = value;
  }
}

/**
 * Fill the planner choice `env` lacks from the file: `ordewell planner` and
 * the TUI's `/planner` save it there, and the CLI loads it into a daemon it
 * starts. A daemon the desktop app started would otherwise plan with the
 * detected default and ignore the user's pick, and wait on that detection
 * where a named planner need not. What `env` already holds wins.
 */
export function loadSavedPlannerChoice(env: NodeJS.ProcessEnv = process.env, file: string = globalEnvFile()): void {
  let saved: Record<string, string>;
  try {
    saved = readEnvFile(file);
  } catch (err) {
    console.error(`[web] could not read the saved planner choice from ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const key of PLANNER_CHOICE_ENV) {
    if (saved[key] !== undefined && env[key] === undefined) env[key] = saved[key];
  }
}
