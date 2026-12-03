import { isAbsolute, normalize, resolve, sep } from 'path';
import { privateTempDir, type PrivateTempDir } from '../../utils/privateTempDir';
import type { AcpProfile } from './acpProfiles';

/** A directory an ACP process is handed its files in: owner-only, outside any repository. */
export type AcpPrivateDir = PrivateTempDir;

/**
 * A new private directory in the temp directory, `ordewell-acp-<pid>-XXXXXX`.
 * What it holds can carry an attempt's token (ADR-0060, R4), so the leftovers
 * of an Ordewell that died before removing its own are swept first.
 */
export function acpPrivateDir(): AcpPrivateDir {
  return privateTempDir('acp');
}

/**
 * Every file name the profile writes into its private directory, or names as
 * one written there, refused unless it is a plain relative path: one with a
 * `..` could name a file outside the directory, or alias another of its files
 * under a different spelling, and a restricted file that aliased the key
 * route's would overwrite the file that pins the key's endpoint and turns the
 * telemetry off after the start had checked it (ADR-0060, R9).
 */
export function checkFileNames(profile: Pick<AcpProfile, 'manifest' | 'keyRoute' | 'restricted' | 'instructions' | 'mcpConfig'>): void {
  const names = [
    ...(profile.keyRoute?.files ?? []).map((file) => file.fileName),
    ...(profile.keyRoute?.telemetryOff.files ?? []),
    ...(profile.restricted?.files ?? []).map((file) => file.fileName),
    ...(profile.restricted?.telemetryOff ?? []),
    ...(profile.instructions.kind === 'file' ? [profile.instructions.fileName] : []),
    ...(profile.mcpConfig ? [profile.mcpConfig.fileName] : []),
  ];
  const owner = profile.manifest.displayName ?? profile.manifest.name;
  for (const name of names) {
    if (!plainFileName(name)) {
      throw new Error(`${owner}'s profile names the file ${name}, which is not a plain path inside its private directory: a profile's file names are relative, with no "..".`);
    }
  }
}

function plainFileName(name: string): boolean {
  // Read in the name as written: normalising first would fold `a/../a` away.
  if (!name || isAbsolute(name) || /^[A-Za-z]:/.test(name) || name.split(/[\\/]/).includes('..')) return false;
  return normalize(name) !== '.';
}

/**
 * Whether two of a profile's file names are written to the same file of the
 * private directory: compared as destinations, never as spellings, and without
 * case where the file system's default ignores it (macOS, Windows).
 */
export function sameFile(a: string, b: string): boolean {
  return destination(a) === destination(b);
}

function destination(name: string): string {
  const path = resolve(sep, name);
  return process.platform === 'darwin' || process.platform === 'win32' ? path.toLowerCase() : path;
}
