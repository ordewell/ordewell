/**
 * Paths of a folder on another machine (ADR-0084). This computer's `path`
 * module follows this computer's rules, so a remote path is read by its own
 * shape instead: a drive letter or a UNC share is Windows, anything else is
 * POSIX. Pure, since a renderer imports it.
 */

export function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:($|[\\/])/.test(path) || path.startsWith('\\\\');
}

interface Split {
  /** What nothing is above: `/`, `C:\` or `\\server\share`. */
  root: string;
  segments: string[];
  separator: '/' | '\\';
}

function split(path: string): Split {
  if (!isWindowsPath(path)) {
    return { root: path.startsWith('/') ? '/' : '', segments: path.split('/').filter(Boolean), separator: '/' };
  }
  const parts = path.split(/[\\/]/).filter(Boolean);
  const unc = path.startsWith('\\\\');
  const root = unc ? `\\\\${parts.slice(0, 2).join('\\')}` : `${parts[0]}\\`;
  return { root, segments: parts.slice(unc ? 2 : 1), separator: '\\' };
}

function assemble({ root, separator }: Split, segments: readonly string[]): string {
  const rest = segments.join(separator);
  if (rest === '') return root;
  return root === '' || root.endsWith(separator) ? `${root}${rest}` : `${root}${separator}${rest}`;
}

export function remoteBasename(path: string): string {
  const parts = split(path);
  return parts.segments.at(-1) ?? parts.root;
}

/** The folder above `path`, or undefined at a root. */
export function remoteParent(path: string): string | undefined {
  const parts = split(path);
  return parts.segments.length === 0 ? undefined : assemble(parts, parts.segments.slice(0, -1));
}

/** `relative`, written with `/`, under the folder `base`, in `base`'s own style. */
export function remoteJoin(base: string, relative: string): string {
  const parts = split(base);
  const more = relative.split(parts.separator === '\\' ? /[\\/]/ : '/').filter((segment) => segment !== '' && segment !== '.');
  return assemble(parts, [...parts.segments, ...more]);
}

/**
 * *On <host>* (ADR-0084 M5), for the folder `path` there. A Windows remote is
 * a preview until it is verified on a real one (M11).
 */
export function onMachine(host: string, path?: string): string {
  return path !== undefined && isWindowsPath(path) ? `On ${host} (preview)` : `On ${host}`;
}
