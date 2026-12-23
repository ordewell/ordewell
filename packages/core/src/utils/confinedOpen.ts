import * as fs from 'fs';

/** A path that was real when it was checked, and is a link, or another file, now that it is opened. */
export class PathSwappedError extends Error {
  constructor(file: string) {
    super(`"${file}" changed while it was being opened.`);
    this.name = 'PathSwappedError';
  }
}

/**
 * Opens a real path that was already checked, and nothing it may have become
 * since: a link put in its place is not followed, and a folder above it
 * swapped for a link is caught because the open file is then not the one the
 * real path names. The caller reads and writes through the descriptor alone.
 */
export function openConfined(real: string, flags: number): number {
  let fd: number;
  try {
    // Neither flag exists on Windows, where the comparison below stands alone. Nonblocking, as a pipe put in its place would wait forever.
    fd = fs.openSync(real, flags | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0), 0o666);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new PathSwappedError(real);
    throw error;
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const named = fs.lstatSync(real, { bigint: true });
    // Node's two stats may name one Windows volume differently, so there the file's own number decides.
    const same = opened.ino === named.ino && (process.platform === 'win32' || opened.dev === named.dev);
    if (!same || !opened.isFile() || fs.realpathSync(real) !== real) throw new PathSwappedError(real);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}
