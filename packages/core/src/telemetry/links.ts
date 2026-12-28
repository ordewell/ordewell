import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { now, type Fields, type Point, type Ref } from './point';

/** What a paused planner or task goes on from; `until` while it goes by itself. */
export interface Wait extends Ref { until?: string }

/** What a session's next trace goes on from, in this process or a later one: ids, names and times, never text. */
export interface Links extends Ref {
  waits: Map<string, Wait>;
  /** The spans others hang from, still open. */
  open: Point[];
}

interface Pending { latest: Links; at: number; done: Promise<void> }
const writes = new Map<string, Pending>();

const MAX_BYTES = 256 * 1024;
const MAX_KEPT = 128;

const isRef = (v: unknown): v is Ref => {
  const { traceId, spanId } = (v ?? {}) as Partial<Ref>;
  return typeof traceId === 'string' && /^[a-f0-9]{32}$/.test(traceId) && !/^0+$/.test(traceId)
    && typeof spanId === 'string' && /^[a-f0-9]{16}$/.test(spanId) && !/^0+$/.test(spanId);
};
const refOf = ({ traceId, spanId }: Ref): Ref => ({ traceId, spanId });
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

function restored(v: unknown, end: number): Point[] {
  const { name, start, parent, attributes } = (v ?? {}) as Partial<Point>;
  if (!isRef(v) || typeof name !== 'string' || !/^[a-z_]{1,32}$/.test(name) || !isTime(start)) return [];
  const known = Object.entries(attributes ?? {}).filter(([key, value]) =>
    /^(?:gen_ai|ordewell|session)\.[\w.]{1,64}$/.test(key) && (typeof value === 'boolean' || Number.isFinite(value) || (typeof value === 'string' && value.length <= 8192)));
  return [{ ...refOf(v), name, start, end: Math.max(start, end), attributes: Object.fromEntries(known) as Fields, links: [], ...(isRef(parent) && { parent: refOf(parent) }) }];
}

function parse(raw: string): Links | undefined {
  const saved = JSON.parse(raw) as { at?: unknown; waits?: unknown; open?: unknown } | null;
  if (!isRef(saved)) return undefined;
  const waits = Array.isArray(saved.waits) ? saved.waits.slice(0, MAX_KEPT) : [];
  const open = Array.isArray(saved.open) && isTime(saved.at) ? saved.open.slice(0, MAX_KEPT) : [];
  return {
    ...refOf(saved),
    waits: new Map(waits.flatMap((entry: unknown): [string, Wait][] => {
      const [key, wait] = Array.isArray(entry) ? entry as unknown[] : [];
      if (typeof key !== 'string' || !isRef(wait)) return [];
      const { until } = wait as Wait;
      return [[key, { ...refOf(wait), ...(typeof until === 'string' && { until }) }]];
    })),
    open: open.flatMap(v => restored(v, saved.at as number)),
  };
}

function text({ latest, at }: Pending): string {
  const waits = [...latest.waits].slice(-MAX_KEPT);
  // The first are the outermost: what is left out can only be a leaf's parent, never a root.
  const open = latest.open.slice(0, MAX_KEPT).map(({ name, start, parent, attributes, ...p }) => ({ ...refOf(p), name, start, parent, attributes }));
  return JSON.stringify({ ...refOf(latest), ...(waits.length && { waits }), ...(open.length && { at, open }) });
}

export function readLinks(file: string): Links | undefined {
  try {
    const pending = writes.get(file);
    if (pending) return parse(text(pending));
    // Never read an arbitrary file into memory or block on a pipe in a workspace.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      const { size } = stat;
      if (!stat.isFile() || size > MAX_BYTES) return undefined;
      const buf = Buffer.alloc(size);
      return parse(buf.toString('utf8', 0, readSync(fd, buf)));
    } finally { closeSync(fd); }
  } catch { /* First use or no access to session storage. */ }
  return undefined;
}

/**
 * Coalesces a burst into one pending replacement per file. An exporter crash
 * can lose the last one but must not stall the turn on fsync. `create` makes
 * the session's folder: without it, one deleted meanwhile stays deleted.
 */
export function rememberLinks(file: string, latest: Links, create: boolean) {
  const pending = writes.get(file);
  if (pending) {
    pending.latest = latest;
    pending.at = now();
    return;
  }
  if (writes.size >= 64) return;
  const entry: Pending = { latest, at: now(), done: Promise.resolve() };
  writes.set(file, entry);
  entry.done = (async () => {
    if (create) await mkdir(dirname(file), { recursive: true });
    let written: Links;
    do {
      written = entry.latest;
      const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
      await writeFile(temp, text(entry), { flag: 'wx', mode: 0o600 });
      try { await rename(temp, file); }
      catch { await unlink(temp); }
    } while (written !== entry.latest);
    // Off the list in the step that finds nothing newer, or what is remembered next would be lost.
    writes.delete(file);
  })().catch(() => { writes.delete(file); });
}

export async function flushLinks() {
  await Promise.all([...writes.values()].map(w => w.done));
}
