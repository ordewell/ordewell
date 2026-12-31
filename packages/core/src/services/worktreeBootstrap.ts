import { exec } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import type { IsolationRepo } from '../interfaces/IWorktreeIsolation';
import { withPath } from '../utils/shellPath';
import { STATE_DIR } from '../utils/fsHelpers';
import { withoutBom } from '../utils/byteOrderMark';
import { cleanEnv, MAX_BUFFER } from './gitExec';
import { linkPath, mirrorDir } from './worktreeLink';

const execAsync = promisify(exec);

const SETUP_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Ignored artifacts worth sharing with a task worktree so it is runnable at
 * once. `.ordewell/` is deliberately not here and never will be: session and
 * skills state stays at the main root where Ordewell owns it, and a runner
 * that could reach it could corrupt it.
 */
export const LINKED_ARTIFACTS = new Set(['node_modules', 'vendor', '.venv', '.claude', '.opencode', '.codegraph', '.envrc']);
export const isEnvFile = (name: string) => name.startsWith('.env');

/** Whether `name` is linked whole into every task worktree; an install is mirrored instead. */
export const isDefaultLink = (name: string) => name !== 'node_modules' && (LINKED_ARTIFACTS.has(name) || isEnvFile(name));

export const NEVER_SCANNED = new Set(['.git', STATE_DIR, 'node_modules']);

export interface BootstrapOptions {
  setupCommand?: string;
  /** The `worktreeLinks` patterns. */
  links: string[];
  /** Default artifacts not to link; `worktreeLinks` and the setup command are the user's own word. */
  leaveOut?: ReadonlySet<string>;
  platform: NodeJS.Platform;
  resolvePath: () => Promise<string>;
}

export function lexists(target: string): boolean {
  try { fs.lstatSync(target); return true; } catch { return false; }
}

export function listDir(dir: string): string[] {
  try { return fs.readdirSync(dir).sort(); } catch { return []; }
}

/**
 * The `worktreeLinks` entries present under `root`, relative to it. `*` and
 * `?` match within one path segment; there is no `**`, so a pattern never
 * walks a whole tree, unless `deep` reads it as npm and pnpm do in the
 * workspace globs.
 */
export function matchLinks(root: string, patterns: string[], deep = false): string[] {
  const found = new Set<string>();
  for (const pattern of patterns) {
    const segments = pattern.replace(/\\/g, '/').split('/').filter((seg) => seg !== '' && seg !== '.');
    if (segments.length === 0 || segments.includes('..')) continue;
    let matches = [''];
    for (const segment of segments) {
      matches = deep && segment === '**'
        ? [...new Set(matches.flatMap((base) => foldersFrom(root, base)))]
        : matches.flatMap((base) => segmentMatches(root, base, segment));
    }
    for (const match of matches) if (match) found.add(match);
  }
  return [...found];
}

/** `base` and every folder below it, links not followed; like npm and pnpm, none with a dot name. */
function foldersFrom(root: string, base: string): string[] {
  const folders = [base];
  for (const folder of folders) {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(path.join(root, folder), { withFileTypes: true }); } catch { /* not a folder */ }
    for (const { name } of entries.filter((entry) => entry.isDirectory())) {
      if (!name.startsWith('.') && !NEVER_SCANNED.has(name)) folders.push(folder ? `${folder}/${name}` : name);
    }
  }
  return folders;
}

function segmentMatches(root: string, base: string, segment: string): string[] {
  const under = (name: string) => (base ? `${base}/${name}` : name);
  if (!/[*?]/.test(segment)) return lexists(path.join(root, base, segment)) ? [under(segment)] : [];
  const pattern = new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  return listDir(path.join(root, base)).filter((name) => !NEVER_SCANNED.has(name) && pattern.test(name)).map(under);
}

/**
 * The `node_modules` directories under `root`, relative to it: its own and
 * those of the workspace packages its package.json or pnpm-workspace.yaml lists.
 */
export function installDirs(root: string): string[] {
  const globs = workspaceGlobs(root, readJson(path.join(root, 'package.json')) ?? {}).filter((glob) => !glob.startsWith('!'));
  const packages = matchLinks(root, globs, true).map((pkg) => `${pkg}/node_modules`);
  return ['node_modules', ...packages].filter((dir) => lexists(path.join(root, dir)));
}

type ReadFs = { readFileSync(target: string, encoding: 'utf8'): string };

export function readJson(file: string, io: ReadFs = fs): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(withoutBom(io.readFileSync(file, 'utf8')));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

/**
 * The `packages` of a pnpm-workspace.yaml: a list of one item a line or a
 * `[...]` one, quoted or not, with comments. Only what people write there is
 * read, not all of YAML; a list that never ends is none.
 */
function pnpmPackages(yaml: string): string[] {
  const key = /^packages[ \t]*:(?=\s|$)/m.exec(yaml);
  if (!key) return [];
  const value = yaml.slice(key.index + key[0].length);
  const globs: string[] = [];

  const flow = /^(?:\s|#[^\n]*\n)*\[/.exec(value);
  if (flow) {
    // A quoted item, a comment, the end, or an item without quotes, which a comma, the end or a comment ends.
    for (const [token, single, double] of value.slice(flow[0].length).matchAll(/'([^']*)'|"([^"]*)"|#[^\n]*|\]|[^\s,\]'"](?:[^\s,\]]|[ \t]+(?=[^\s,\]#]))*/g)) {
      if (token === ']') return globs;
      if (!token.startsWith('#')) globs.push(single ?? double ?? token);
    }
    return [];
  }

  for (const line of value.split(/\r?\n/)) {
    // YAML lets a list sit at its key's own indentation.
    const item = /^\s*-\s+(?:'([^']*)'|"([^"]*)"|([^\s#].*?))(?:\s+#.*)?\s*$/.exec(line);
    if (item) globs.push(item[1] ?? item[2] ?? item[3]);
    else if (!/^\s*(?:-\s*)?(?:#|$)/.test(line)) break;
  }
  return globs;
}

/** The workspace globs of package.json (an array, or yarn's `{ packages }`) and of pnpm-workspace.yaml; a `!` one excludes. */
export function workspaceGlobs(root: string, manifest: Record<string, unknown>, io: ReadFs = fs): string[] {
  const { workspaces } = manifest;
  const listed: unknown = typeof workspaces === 'object' && workspaces !== null && 'packages' in workspaces ? workspaces.packages : workspaces;
  const globs = Array.isArray(listed) ? listed.filter((g): g is string => typeof g === 'string') : [];
  let yaml = '';
  try { yaml = withoutBom(io.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8')); } catch { /* not a pnpm workspace */ }
  return [...globs, ...pnpmPackages(yaml)];
}

/**
 * Make one repo's worktree runnable: the default artifacts, unless a setup
 * command replaces them, then the `worktreeLinks` matches, then the setup
 * command, which can rely on those. Returns what it linked and, of that,
 * what had to be copied.
 */
export async function bootstrap(repo: IsolationRepo, cwd: string, opts: BootstrapOptions): Promise<{ linked: string[]; copied: string[] }> {
  const setup = opts.setupCommand?.trim();
  const linked: string[] = [];
  const copied: string[] = [];
  const link = (name: string): void => {
    const target = path.join(cwd, name);
    const source = path.join(repo.root, name);
    // Present already means it is tracked: the checkout is the truth, not a link to the main tree's copy.
    // A link of the user's that leads nowhere has nothing to share.
    if (lexists(target) || !fs.existsSync(source)) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (linkPath(source, target, opts.platform) === 'copy') copied.push(name);
    linked.push(name);
  };

  // A whole-folder link would resolve a workspace link such as
  // node_modules/@scope/pkg -> ../../packages/pkg from the main checkout,
  // so the task would build against the main checkout's copy of the code it
  // is changing. Mirroring entry by entry lets those links land in the worktree.
  const mirror = (name: string): void => {
    const target = path.join(cwd, name);
    const source = path.join(repo.root, name);
    if (lexists(target) || !fs.existsSync(path.dirname(target)) || !fs.existsSync(source)) return;
    // Followed: an install the user keeps elsewhere behind a link is as much theirs, and a whole link would let a manager into it.
    if (!fs.statSync(source).isDirectory()) return link(name);
    const mirrored = mirrorDir(source, target, { platform: opts.platform, from: repo.root, to: cwd });
    copied.push(...mirrored.map((entry) => path.join(name, entry)));
    linked.push(name);
  };

  if (!setup) {
    for (const name of fs.readdirSync(repo.root)) {
      if (isDefaultLink(name) && !opts.leaveOut?.has(name)) link(name);
    }
    for (const dir of installDirs(repo.root)) mirror(dir);
  }
  for (const name of matchLinks(repo.root, opts.links)) link(name);
  if (setup) await runSetup(setup, repo, cwd, opts.resolvePath);
  return { linked, copied };
}

/** The setup command failed; the worktree may hold whatever it left half-done. */
export class SetupCommandError extends Error {
  constructor(readonly detail: string) {
    super(`Worktree setup command failed: ${detail}`);
  }
}

async function runSetup(command: string, repo: IsolationRepo, cwd: string, resolvePath: () => Promise<string>): Promise<void> {
  const env = withPath(cleanEnv(), await resolvePath(), {
    ORDEWELL_REPO: repo.path,
    ORDEWELL_MAIN_REPO: repo.root,
    ORDEWELL_MAIN_WORKTREE: repo.root,
  });
  try {
    await execAsync(command, { cwd, env, timeout: SETUP_TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true });
  } catch (err) {
    throw new SetupCommandError(err instanceof Error ? err.message : String(err));
  }
}
