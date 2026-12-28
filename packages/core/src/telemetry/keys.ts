import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { withFileLock } from '../utils/fileLock';
import { globalDataDir } from '../utils/globalDataDir';
import { ensurePrivateDir, writePrivateFile } from '../utils/privateFile';
import { applyTelemetrySecretPatch, validateTelemetrySecrets, type TelemetrySecretPatch, type TelemetrySecrets } from './contract';

/**
 * The receivers' keys, in a file only the user can read. Not beside the
 * provider keys in `~/.ordewell/.env`: every line of that is loaded into the
 * environment, which each runner and child process inherits. Like it, it is
 * the user's own whatever `ORDEWELL_SETTINGS_PATH` says of the settings, which
 * could be in a repository.
 */
export function telemetryKeysFile(): string {
  return join(globalDataDir(), 'telemetry-keys.json');
}

/** None when there is no file, or a damaged one. Throws when it is there and cannot be read. */
function load(file: string): TelemetrySecrets {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  // The parser quotes the text it stops at, which here is a key: its error goes nowhere.
  try { return validateTelemetrySecrets(JSON.parse(text)); }
  catch { return {}; }
}

let cache: { stamp: string; keys: TelemetrySecrets } | undefined;

/** The keys as the file holds them now, whichever process wrote it; none when it cannot be read. */
export function readTelemetryKeys(): TelemetrySecrets {
  const file = telemetryKeysFile();
  try {
    const { ino, mtimeMs, size } = statSync(file);
    const stamp = [file, ino, mtimeMs, size].join(':');
    if (cache?.stamp !== stamp) cache = { stamp, keys: load(file) };
    return cache.keys;
  } catch { return {}; }
}

/** Throws, writing nothing, when the file cannot be read: that would drop keys nobody has seen. */
export function patchTelemetryKeys(patch: TelemetrySecretPatch): void {
  const file = telemetryKeysFile();
  ensurePrivateDir(globalDataDir());
  withFileLock(file, () => {
    writePrivateFile(file, JSON.stringify(validateTelemetrySecrets(applyTelemetrySecretPatch(load(file), patch))));
  }, 'save the telemetry keys');
}

/** Every secret in `keys`, in each form it is sent. */
export function secretValues(keys: TelemetrySecrets): string[] {
  return Object.values(keys).flatMap(({ token, user, password, headers }) =>
    [token, password, user && password && Buffer.from(user + ':' + password).toString('base64'), ...Object.values(headers ?? {})].filter(v => !!v) as string[]);
}

/** What a session hides wherever it hides a credential, whether or not the export is on. */
export const savedTelemetryValues = (): string[] => secretValues(readTelemetryKeys());
