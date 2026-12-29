// Give each test file Vitest discovers a Windows shard that no other file moves.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const durationsPath = fileURLToPath(new URL('./windows-durations.json', import.meta.url));
export const fileKey = (root, file) => path.relative(root, file).split(path.sep).join('/');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function parseShard(value) {
  const match = /^(\d+)\/(\d+)$/.exec(value ?? '');
  const [index, count] = match ? match.slice(1).map(Number) : [];
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(index) || index < 1 || index > count) {
    throw new Error(`Invalid SHARD: ${value}; expected an index/count with 1 <= index <= count`);
  }
  return { index, count };
}

/**
 * Where each file runs, whatever else does: the whole recorded list is packed,
 * longest first, and only then narrowed to `files`. A file with no recorded time
 * goes by a hash of its path. Path order breaks every tie on every OS.
 */
export function packFiles(files, count, durations = JSON.parse(readFileSync(durationsPath, 'utf8')).files) {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('Shard count must be positive');
  if (new Set(files).size !== files.length) throw new Error('Duplicate test file');
  const known = (file) => Number.isFinite(durations[file]) && durations[file] >= 0;
  // New files have a small estimate. Zero-duration skipped files count as 1 ms,
  // so they do not all pile into the first shard.
  const weight = (file) => Math.max(1, known(file) ? durations[file] : 1000);
  const longestFirst = (list, key = (file) => file) =>
    [...list].sort((a, b) => weight(key(b)) - weight(key(a)) || compare(key(a), key(b)));
  const shards = Array.from({ length: count }, () => ({ files: [], milliseconds: 0 }));
  const recorded = new Map();
  const load = new Array(count).fill(0);
  for (const file of longestFirst(Object.keys(durations).filter(known))) {
    const least = load.indexOf(Math.min(...load));
    recorded.set(file, least);
    load[least] += weight(file);
  }
  const hashed = (key) => createHash('sha256').update(key).digest().readUInt32BE(0) % count;
  // The record and the hash both spell a path with `/`, whatever the OS gave.
  const posix = new Map(files.map((file) => [file, file.replaceAll('\\', '/')]));
  for (const file of longestFirst(files, (name) => posix.get(name))) {
    const key = posix.get(file);
    const shard = shards[recorded.get(key) ?? hashed(key)];
    shard.files.push(file);
    shard.milliseconds += weight(key);
  }
  return shards;
}

/**
 * What a shard says once its tests near the job's limit: the record goes stale
 * as suites grow and new files join it by hash. Balanced, a shard's tests take
 * some eight minutes, and nearly eleven on the slowest runners seen.
 */
export function slowShardWarning(shard, milliseconds) {
  if (milliseconds <= 11 * 60_000) return undefined;
  return `Windows shard ${shard} ran its tests for ${Math.round(milliseconds / 60_000)} minutes. If it keeps doing so, refresh scripts/windows-durations.json (CONTRIBUTING.md, "Refreshing the Windows shard durations").`;
}

/** Fail on a new script shape rather than silently losing its selection flags. */
export function suiteArgs(script) {
  if (typeof script !== 'string') throw new Error('Windows suite has no test script');
  const tokens = script.match(/'[^']*'|"[^"]*"|[^\s'"|&;<>]+/g) ?? [];
  if (tokens.join(' ') !== script.trim().replace(/\s+/g, ' ') || tokens[0] !== 'vitest' || tokens[1] !== 'run') {
    throw new Error(`Windows file discovery needs a plain vitest run script: ${script}`);
  }
  return tokens.map((token) => /^['"]/.test(token) ? token.slice(1, -1) : token);
}

export async function suiteFiles(runs, root = process.cwd()) {
  const { createVitest, parseCLI } = await import('vitest/node');
  const suites = [];
  // Each workspace keeps its config, including setup, excludes and environment.
  for (const run of runs) {
    const dir = path.resolve(root, run.dir);
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const { options, filter } = parseCLI(suiteArgs(manifest.scripts[run.script]));
    const ctx = await createVitest('test', { ...options, root: dir, maxWorkers: 2 });
    try {
      const specs = await ctx.globTestSpecifications(filter);
      suites.push({ ...run, config: ctx.vite.config.configFile, files: specs.map(({ moduleId }) => fileKey(root, moduleId)).sort(compare) });
    } finally {
      await ctx.close();
    }
  }
  return suites;
}
