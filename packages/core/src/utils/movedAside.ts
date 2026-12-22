import * as fs from 'fs';
import * as path from 'path';

/*
 * A record that will not parse is moved to `<file>.<ms>.corrupt` beside it, so
 * its bytes are kept, and the time in the name says until when what it held is
 * unaccounted for. The trim asks this of the opens and of the pins alike.
 */

/** Moves `file` aside as damaged at `at`; answers the name it has now. The caller holds the file's lock. */
export function moveAsideDamaged(file: string, at: Date): string {
  const aside = `${file}.${at.getTime()}.corrupt`;
  fs.renameSync(file, aside);
  return path.basename(aside);
}

/** Whether a damaged `file` was moved aside at or after `since`, or its folder cannot be read to say. */
export function movedAsideSince(file: string, since: Date): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(path.dirname(file));
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  const prefix = `${path.basename(file)}.`;
  return names.some((name) => {
    const moved = name.startsWith(prefix) ? /^(\d+)\.corrupt$/.exec(name.slice(prefix.length)) : null;
    return moved !== null && Number(moved[1]) >= since.getTime();
  });
}
