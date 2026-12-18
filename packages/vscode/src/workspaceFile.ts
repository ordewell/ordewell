import * as fs from 'fs';
import * as path from 'path';

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * The absolute path to open for a workspace-relative `file` a webview asked
 * for, such as a handoff's saved patch (ADR-0050), or null when it is not a
 * workspace path.
 *
 * A committed link can name a workspace path and lead anywhere, so the path
 * is judged where it really leads too. One that does not exist yet is left to
 * the editor, which reports it.
 */
export function workspaceFileTarget(root: string, file: string): string | null {
  if (!file || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) return null;
  const absolute = path.resolve(root, file);
  if (!inside(root, absolute)) return null;
  let real: string;
  try {
    real = fs.realpathSync.native(absolute);
  } catch {
    return absolute;
  }
  return inside(fs.realpathSync.native(root), real) ? absolute : null;
}
