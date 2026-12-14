import { globalEnvFile, loadEnvFileInto } from '@ordewell/core';

/**
 * `env` as a plain object for a reader in this process, with each of
 * `switches` the app was launched without filled in from `~/.ordewell/.env`,
 * read as the CLI reads the file. Only those: the file's API keys stay out of
 * the Electron process, and the daemon loads them for itself (ADR-0087).
 *
 * Each of `switches` and `alsoRead`, the other names the reader reads, is
 * first looked up in `env` itself and kept under the name the reader asks for:
 * on Windows `process.env` finds `do_not_track` as `DO_NOT_TRACK`, a copy of it
 * does not, and the file would then fill in the switch the launch had set.
 */
export function withSavedSwitches(
  switches: readonly string[],
  env: Record<string, string | undefined> = process.env,
  file: string = globalEnvFile(),
  alsoRead: readonly string[] = [],
): Record<string, string | undefined> {
  const out = { ...env };
  for (const name of [...switches, ...alsoRead]) {
    const launched = env[name];
    if (launched !== undefined) out[name] = launched;
  }
  try {
    loadEnvFileInto(out, file, (key) => switches.includes(key));
  } catch (err) {
    console.error(`[settings] could not read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return out;
}
