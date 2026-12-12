/** What a sweep of earlier runs' leftovers is said as, on every surface. */

function bytesWord(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

const counted = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** "Freed 5.0 MB from 3 earlier runs.", or null when the sweep freed none. */
export function freedWords(freed: { bytes: number; runs: number }): string | null {
  return freed.runs > 0 ? `Freed ${bytesWord(freed.bytes)} from ${counted(freed.runs, 'earlier run', 'earlier runs')}.` : null;
}

/** A surface's one line for `leftovers_swept`: what went and how much waits for the user; null when neither. */
export function leftoversNotice(frame: { freed: { bytes: number; runs: number }; unmerged: number; unreadable: number }): string | null {
  const waiting = [
    frame.unmerged > 0 ? `${counted(frame.unmerged, 'earlier run', 'earlier runs')} with unmerged work` : '',
    frame.unreadable > 0 ? `${counted(frame.unreadable, 'folder', 'folders')} git can no longer read` : '',
  ].filter(Boolean);
  const left = waiting.length > 0 ? `Left for you: ${waiting.join(' and ')} (the desktop's Left over list).` : null;
  const said = [freedWords(frame.freed), left].filter(Boolean).join(' ');
  return said || null;
}
