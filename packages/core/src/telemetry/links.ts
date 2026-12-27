import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Ref } from './point';

interface Pending { latest: Ref; done: Promise<void> }
const writes = new Map<string, Pending>();

export function previousRoot(file: string): Ref | undefined {
  const pending = writes.get(file);
  if (pending) return pending.latest;
  // Only the first root needs the previous ID immediately. Never read an
  // arbitrary file into memory or block on a pipe in a workspace.
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile()) return;
      const buf = Buffer.alloc(128);
      const raw = buf.toString('utf8', 0, readSync(fd, buf));
      const { traceId, spanId } = JSON.parse(raw);
      if (typeof traceId === 'string' && /^[a-f0-9]{32}$/.test(traceId) && !/^0+$/.test(traceId) &&
          typeof spanId === 'string' && /^[a-f0-9]{16}$/.test(spanId) && !/^0+$/.test(spanId)) return { traceId, spanId };
    } finally { closeSync(fd); }
  } catch { /* First use or no access to session storage. */ }
}

// Coalesce a burst into one pending replacement per file. An exporter crash
// can lose the last link but must not stall the turn on fsync.
export function rememberRoot(file: string, ref: Ref) {
  const pending = writes.get(file);
  if (pending) {
    pending.latest = ref;
    return;
  }
  if (writes.size >= 64) return;
  const entry = { latest: ref, done: Promise.resolve() };
  writes.set(file, entry);
  entry.done = (async () => {
    await mkdir(dirname(file), { recursive: true });
    do {
      const latest = entry.latest;
      const temp = file + '.' + latest.spanId + '.tmp';
      await writeFile(temp, JSON.stringify(latest), { flag: 'wx', mode: 0o600 });
      try { await rename(temp, file); }
      catch { await unlink(temp); }
      if (latest === entry.latest) break;
    } while (true);
  })().catch(() => {}).finally(() => { writes.delete(file); });
}

export async function flushLinks() {
  await Promise.all([...writes.values()].map(w => w.done));
}
