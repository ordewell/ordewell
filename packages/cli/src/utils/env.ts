import { globalEnvFile, loadEnvFileInto, removesCredential, setOrdewellEnv, writeEnvFileVars } from '@ordewell/core';

// Before loadEnvFile (ADR-0030); the daemon runs the same move at its start.
export { moveAutonomyToSettings } from '@ordewell/core';

/** `~/.ordewell/.env`, which the daemon saves a key to as well, read and written by core's one set of rules. */
export function findEnvFile(): string {
  return globalEnvFile();
}

/**
 * `process.env` as the shell handed it over, before {@link loadEnvFile} filled
 * any gap from `.env`; null until that runs. A planner switch rewrites `.env`
 * and the process environment, so only a value from here outlives it and keeps
 * overriding the saved choice.
 */
let shellEnv: NodeJS.ProcessEnv | null = null;

/**
 * Populate process.env from ~/.ordewell/.env.
 * Shell-exported vars always win — a var already set is left untouched — so this
 * only fills gaps left by setting a key/model in the TUI. No-op if the file doesn't exist.
 */
export function loadEnvFile(): void {
  shellEnv = { ...process.env };
  loadEnvFileInto(process.env, findEnvFile());
}

/**
 * The value `key` had in the shell that launched this process, or undefined
 * before {@link loadEnvFile}, or for a key that only `.env` supplied. A value
 * a command wrote afterwards is not this: only the shell's survives the next
 * launch.
 */
export function shellEnvValue(key: string): string | undefined {
  return shellEnv?.[key];
}

/**
 * Write one variable into `.env`, owner-only, or take it out when `value` is
 * undefined. A name that is no shell variable or a value with a line break
 * throws and writes nothing; a write the file system refuses is said rather
 * than thrown, since the daemon took the change.
 */
export function writeEnvVar(filePath: string, key: string, value: string | undefined): void {
  try {
    writeEnvFileVars(filePath, { [key]: value });
  } catch (err) {
    // Only a file-system error carries a code; a refused name or value is the caller's mistake.
    if (!(err instanceof Error) || !('code' in err)) throw err;
    console.error(`Could not write to ${filePath}: ${err.message}`);
  }
}

/**
 * Persist one variable a settings write just set on the daemon, in `.env` and
 * this process, by the daemon's own reading of it: an empty provider key or
 * endpoint is taken out of both (`removesCredential`), as the daemon takes it
 * out of its own.
 */
export function saveEnvVar(key: string, value: string): void {
  if (removesCredential(key, value)) {
    writeEnvVar(findEnvFile(), key, undefined);
    setOrdewellEnv(key, undefined);
    return;
  }
  writeEnvVar(findEnvFile(), key, value);
  setOrdewellEnv(key, value);
}
