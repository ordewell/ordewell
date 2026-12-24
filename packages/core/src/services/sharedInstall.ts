import * as fs from 'fs';
import * as path from 'path';
import { lexists, NEVER_SCANNED, readJson, workspaceGlobs } from './worktreeBootstrap';
import { SELF_REPO } from './repoPath';
import { STATE_DIR } from '../utils/fsHelpers';
import { TOOL_CACHES } from './worktreeLink';

/**
 * The installed dependencies every task shares (ADR-0013): what a task is told
 * of them, how a repository's install is checked, and the command the user
 * runs to make it whole. Ordewell never installs into the user's checkout.
 */

/** The install directories a task can reach in the user's checkout, a whole link or a folder of links in a worktree. */
export const INSTALL_NAMES: ReadonlySet<string> = new Set(['node_modules', '.venv', 'vendor']);

/**
 * What a task's first message says of the shared install: in a worktree, the
 * install entries Ordewell linked in and the checkouts they lead to; in the
 * user's checkout, the install directories it holds. Paths are relative to the
 * task's working directory, posix-separated. `folders`, in a group, are the
 * worktrees of the repositories linked into, each an install's own folder:
 * the task's holds one per repository, and no install of its own.
 */
export type InstallGuard =
  | { readonly in: 'worktree'; readonly checkouts: readonly string[]; readonly links: readonly string[]; readonly folders?: readonly string[] }
  | { readonly in: 'checkout'; readonly installs: readonly string[] };

const listed = (items: readonly string[]): string => {
  const quoted = items.map((item) => `\`${item}\``);
  return quoted.length <= 1 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
};

const isInstall = (entry: string): boolean => INSTALL_NAMES.has(path.posix.basename(entry));

const under = (repo: string, entry: string): string => path.posix.join(repo.replace(/\\/g, '/'), entry.replace(/\\/g, '/'));

const isLink = (at: string): boolean => { try { return fs.lstatSync(at).isSymbolicLink(); } catch { return false; } };

const listOf = (dir: string): string[] => { try { return fs.readdirSync(dir); } catch { return []; } };

/**
 * Whether the install entry at `at` in the worktree folder `within` still
 * leads out of it: a link, or a folder Ordewell mirrored whose packages, a
 * scope's included, link out. An install a task made there in their place,
 * its workspace packages linked within, is its own.
 */
function linksOut(at: string, within: string): boolean {
  if (isLink(at)) return true;
  const out = (link: string): boolean => {
    try {
      const rel = path.relative(within, path.resolve(path.dirname(link), fs.readlinkSync(link)));
      return rel.startsWith('..') || path.isAbsolute(rel);
    } catch { return false; }
  };
  return listOf(at).some((name) => {
    const entry = path.join(at, name);
    return isLink(entry) ? out(entry) : name.startsWith('@') && listOf(entry).some((inner) => out(path.join(entry, inner)));
  });
}

/**
 * The guard for an attempt in a worktree: every entry Ordewell's record says
 * it linked into each of its repositories' worktrees that is an install, and
 * those repositories' checkouts. Undefined when nothing installed is linked.
 */
export function worktreeGuard(repos: ReadonlyArray<{ path: string; root: string; linked: readonly string[] }>): InstallGuard | undefined {
  const linking = repos.map((repo) => ({
    root: repo.root, path: repo.path.replace(/\\/g, '/'),
    links: repo.linked.map((l) => under(repo.path, l)).filter(isInstall),
  })).filter((r) => r.links.length > 0);
  if (linking.length === 0) return undefined;
  const group = repos.some((repo) => repo.path !== SELF_REPO);
  return {
    in: 'worktree', checkouts: linking.map((r) => r.root), links: linking.flatMap((r) => r.links),
    ...(group ? { folders: linking.map((r) => r.path) } : {}),
  };
}

/**
 * The guard for an attempt in the user's checkout, at `cwd`: the install
 * directories each repository of the workspace holds, as `repos` lists them
 * relative to it. Undefined when none has any.
 */
export function checkoutGuard(cwd: string, repos: readonly string[]): InstallGuard | undefined {
  const installs = repos.flatMap((repo) => [...INSTALL_NAMES].map((name) => under(repo, name)).filter((rel) => lexists(path.join(cwd, rel))));
  return installs.length > 0 ? { in: 'checkout', installs } : undefined;
}

/**
 * The guard for an attempt of a child plan outside a worktree, at `cwd`: its
 * delegated task's worktree, whose install directories are links into the
 * user's workspace `user` (ADR-0055 D11), as `repos` lists them relative to
 * both. With no record of what was linked there, only the install directories
 * that still link out are named: one a task made there in their place is its own.
 */
export function delegatedGuard(cwd: string, repos: readonly string[], user: string): InstallGuard | undefined {
  return worktreeGuard(repos.map((repo) => {
    const worktree = path.join(cwd, repo);
    return { path: repo, root: path.join(user, repo), linked: [...INSTALL_NAMES].filter((name) => lexists(path.join(worktree, name)) && linksOut(path.join(worktree, name), worktree)) };
  }));
}

/**
 * The part's text, or null when there is nothing installed to guard. A sealed
 * task has no network, so it is told never to start an install: `npm ci`
 * deletes its links before it fails.
 */
export function renderInstallGuard(guard: InstallGuard, sealed: boolean): string | null {
  if (guard.in === 'checkout') {
    if (guard.installs.length === 0) return null;
    return [
      '## Installed dependencies',
      `This is the user's own checkout. Its installed dependencies (${listed(guard.installs)}) are the user's install, and every task of this run uses it.`,
      '- Install, update or delete dependencies here only when your brief asks for it: an install that fails or is stopped halfway leaves every task without dependencies.',
      '- Never link this checkout\'s `node_modules`, `.venv` or `vendor` into another folder, and never write a trailing slash on a path you delete.',
      '- An install meant for another folder runs from that folder: `cd <folder> && npm ci`. `git worktree add` does not change directory, so `git worktree add X && npm ci` installs here.',
    ].join('\n');
  }
  const links = guard.links.filter(isInstall);
  if (links.length === 0) return null;
  const checkouts = listed(guard.checkouts);
  const nodeModules = links.filter((l) => path.posix.basename(l) === 'node_modules');
  const from = guard.folders?.length
    ? `the folder of the repository it is for (${guard.folders.map((f) => `\`cd ${f} && <install command>\``).join(', ')}), never from this folder, which holds one worktree per repository`
    : 'this worktree\'s root';
  // Without a trailing slash: through a link, `rm -rf .venv/` deletes the user's.
  const removals = [
    ...(nodeModules.length > 0 ? [`\`rm -rf ${nodeModules.join(' ')}\``] : []),
    ...links.filter((l) => path.posix.basename(l) !== 'node_modules').map((l) => `\`rm ${l}\``),
  ];
  return [
    '## Installed dependencies',
    `The installed dependencies in this worktree are links into the user's own install in ${checkouts}, which every task shares: ${listed(links)}. Anything written through a link lands in the user's copy.`,
    `- Never install, update or delete dependencies in ${checkouts}, and never link its \`node_modules\`, \`.venv\` or \`vendor\` into another folder.`,
    '- If a dependency is missing or broken, do not repair the shared install: say so in a finding.',
    sealed
      ? '- Your commands run sealed, with no network: never start an install, since `npm ci` deletes your links before it fails.'
      : `- Before any command that installs, adds, updates or removes dependencies here (npm, pnpm, yarn, bun, pip, uv, composer), remove the links first: ${removals.join(', ')}, then run it from ${from}. An install needs the network: where your commands have none, never start one, since \`npm ci\` deletes your links before it fails.`,
    '- Never write a trailing slash on a path you delete (`rm -rf .venv/`): through a link, that deletes what the link points to.',
    '- In a checkout you make yourself (`git worktree add`, `git clone`), install with `cd <that folder> && <install command>`: `git worktree add` does not change directory.',
  ].join('\n');
}

/** The folder of the nearest pnpm-workspace.yaml from `cwd` up, where pnpm 10 takes its workspace to be. */
function pnpmWorkspace(cwd: string): string | undefined {
  for (let at = cwd; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, 'pnpm-workspace.yaml'))) return at;
    if (path.dirname(at) === at) return undefined;
  }
}

/** Whether the way from `folder` to `at` goes through a task's worktree. */
const throughWorktree = (folder: string, at: string): boolean => path.relative(folder, at).split(path.sep).join('/').includes(`${STATE_DIR}/worktrees/`);

/**
 * The variables an attempt working at `cwd` is started with where its packages
 * are links into a pnpm install, the second line behind the layout, which
 * keeps an install made in a worktree out of the user's (ADR-0013).
 *
 * pnpm 11 and later install before `pnpm run`, `test` and `exec` unless told
 * not to, and take a worktree's links for no install: each task would wait
 * for one, which a sealed one has no network for. And a worktree sits inside
 * the user's checkout, so where it has no pnpm-workspace.yaml of its own (git
 * does not track the user's, or the workspace is a larger one around the
 * repository) pnpm 10 works in the user's: it is told the worktree is its
 * workspace.
 */
export function installEnv(guard: InstallGuard | undefined, cwd: string): Record<string, string> {
  if (guard?.in !== 'worktree' || !guard.links.some((l) => path.posix.basename(l) === 'node_modules')) return {};
  const workspace = pnpmWorkspace(cwd);
  if (workspace === undefined && !guard.checkouts.some((root) => fs.existsSync(path.join(root, 'pnpm-lock.yaml')))) return {};
  return {
    pnpm_config_verify_deps_before_run: 'false',
    ...(workspace !== undefined && !guard.folders && throughWorktree(workspace, cwd) ? { NPM_CONFIG_WORKSPACE_DIR: cwd } : {}),
  };
}

/** What the probe reads through: `fs` itself, or a test's counting stand-in. */
export interface ProbeFs {
  existsSync(target: string): boolean;
  readFileSync(target: string, encoding: 'utf8'): string;
  readdirSync(target: string): string[];
  readlinkSync(target: string): string;
}

/**
 * A repository's install as the probe found it. `unchecked` when there is
 * nothing it can judge: no manifest, Yarn PnP, or nothing installed and no
 * lockfile to install from.
 */
export type InstallHealth =
  | { readonly state: 'whole' }
  | { readonly state: 'unchecked' }
  | { readonly state: 'incomplete'; readonly missing: readonly string[]; readonly declared: number; readonly command: string }
  | { readonly state: 'harmed'; readonly at: string; readonly links: readonly string[]; readonly command: string }
  | { readonly state: 'not-installed'; readonly lockfile: string; readonly command: string };

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'] as const;

/** A probe never reads more than this, however many names and workspaces a monorepo declares. */
const MAX_CHECKS = 5_000;

const keysOf = (value: unknown): string[] => (typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.keys(value) : []);

/**
 * The folders `root`'s workspace globs can name, relative to it, posix-separated:
 * a listing through `io` per wildcard segment, none for a plain one, whose
 * folder may not be there. Undefined once `spent` says the reads ran out.
 */
function workspaceDirs(root: string, globs: readonly string[], io: ProbeFs, spent: () => boolean): string[] | undefined {
  const found = new Set<string>();
  for (const glob of globs.filter((g) => !g.startsWith('!'))) {
    const segments = segmentsOf(glob);
    if (segments.length === 0 || segments.includes('..')) continue;
    let matches = [''];
    for (const segment of segments) {
      const inBase = (base: string, name: string) => (base ? `${base}/${name}` : name);
      if (!/[*?]/.test(segment)) { matches = matches.map((base) => inBase(base, segment)); continue; }
      const pattern = segmentPattern(segment);
      matches = matches.flatMap((base) => {
        if (spent()) return [];
        let names: string[] = [];
        try { names = io.readdirSync(path.join(root, base)); } catch { /* not a folder */ }
        return names.filter((name) => !NEVER_SCANNED.has(name) && pattern.test(name)).map((name) => inBase(base, name));
      });
    }
    for (const match of matches) found.add(match);
  }
  if (spent()) return undefined;
  return [...found].filter((rel) => globsInclude(globs, rel));
}

/**
 * Whether `root`'s install is whole (ADR-0013): every name in the
 * dependencies and devDependencies of its manifest and its workspaces'
 * manifests, optional ones aside, resolves as Node resolves it, upward from
 * the manifest's folder, to a folder holding a package.json. Only that file
 * is looked for: a package's `exports` may refuse it to `require.resolve`, and
 * `.bin` is absent from many a whole install. Pure file reads, no process,
 * no network, and at most {@link MAX_CHECKS} reads, lookups and listings
 * through `given` to read the manifests and look the names up: what is missing
 * by then is said, and with nothing missing, `unchecked`, never `whole`.
 * Deciding which folder the install is made in (a lookup per lockfile name in
 * each folder up, that folder's manifest and workspace globs, and a PnP check)
 * and the command that goes with it cost a few more. Workspace globs are expanded by a directory listing per
 * wildcard segment, never a walk of a whole tree.
 */
export function installHealth(root: string, given: ProbeFs = fs): InstallHealth {
  let spent = 0;
  const io: ProbeFs = {
    existsSync: (target) => { spent++; return given.existsSync(target); },
    readFileSync: (target, encoding) => { spent++; return given.readFileSync(target, encoding); },
    readdirSync: (target) => { spent++; return given.readdirSync(target); },
    readlinkSync: (target) => { spent++; return given.readlinkSync(target); },
  };
  const spentAll = (): boolean => spent >= MAX_CHECKS;
  const pnp = (dir: string): boolean => io.existsSync(path.join(dir, '.pnp.cjs')) || io.existsSync(path.join(dir, '.pnp.loader.mjs'));
  if (pnp(root)) return { state: 'unchecked' };
  const manifest = readJson(path.join(root, 'package.json'), io);
  if (!manifest) return { state: 'unchecked' };
  // A node_modules holding only tools' caches, as Vite makes under Yarn PnP, is no install.
  let installed = false;
  try {
    const names = io.readdirSync(path.join(root, 'node_modules'));
    installed = names.length === 0 || names.some((name) => !TOOL_CACHES.has(name));
  } catch { /* none */ }
  const workspaces = workspaceDirs(root, workspaceGlobs(root, manifest, io), io, spentAll);
  // Reads that ran out before all was looked at say nothing of what was not: never whole.
  let stopped = workspaces === undefined;
  const dirs = [root, ...(workspaces ?? []).map((rel) => path.join(root, rel))];
  const declared = new Map<string, string[]>();
  for (const dir of dirs) {
    if (dir !== root && spentAll()) { stopped = true; break; }
    const own = dir === root ? manifest : readJson(path.join(dir, 'package.json'), io);
    if (!own) continue;
    const optional = new Set(keysOf(own.optionalDependencies));
    const names = new Set([...keysOf(own.dependencies), ...keysOf(own.devDependencies)].filter((name) => !optional.has(name)));
    for (const name of names) declared.set(name, [...(declared.get(name) ?? []), dir]);
  }
  if (declared.size === 0) return { state: 'unchecked' };

  // A workspace in a subfolder of its repo is installed with the repo, wherever its lockfile is.
  const base = installRoot(root, io);
  // Yarn PnP makes no node_modules, in the workspace or at the repo's root: one there is tools' own.
  if (base !== undefined && base !== root && pnp(base)) return { state: 'unchecked' };
  if (!installed) {
    if (base === undefined) return { state: 'unchecked' };
    if (base === root) {
      const lockfile = LOCKFILES.find((name) => io.existsSync(path.join(root, name)))!;
      return { state: 'not-installed', lockfile, command: installCommand(root, given) };
    }
  }

  const found = new Map<string, boolean>();
  /** Undefined once the reads are spent: not looked for. */
  const at = (dir: string, name: string): boolean | undefined => {
    const file = path.join(dir, 'node_modules', name, 'package.json');
    let hit = found.get(file);
    if (hit === undefined) {
      if (spentAll()) return undefined;
      hit = io.existsSync(file);
      found.set(file, hit);
    }
    return hit;
  };
  const resolves = (from: string, name: string): boolean | undefined => {
    for (let dir = from; ; dir = path.dirname(dir)) {
      const hit = at(dir, name);
      if (hit !== false) return hit;
      if (path.dirname(dir) === dir) return false;
    }
  };
  const missing: string[] = [];
  names: for (const [name, from] of declared) {
    for (const dir of from) {
      const hit = resolves(dir, name);
      if (hit === undefined) { stopped = true; break names; }
      if (!hit) { missing.push(name); break; }
    }
  }
  if (missing.length > 0) return { state: 'incomplete', missing, declared: declared.size, command: installCommand(root, given) };
  if (stopped) return { state: 'unchecked' };
  const made = base ?? root;
  const links = harmedLinks(path.join(made, 'node_modules', '.pnpm'), io, spentAll);
  if (links === undefined) return { state: 'unchecked' };
  return links.length > 0 ? { state: 'harmed', at: made, links, command: installCommand(root, given) } : { state: 'whole' };
}

/**
 * The hoisted links of pnpm's `store` that lead nowhere or into a task's
 * worktree, which is how pnpm 12 left them where a worktree led it into the
 * user's store (#756). What a package loads without declaring it is found
 * through them, so every declared name still resolves, and pnpm's own check
 * says the install is up to date. A link to a package of the store costs one
 * read: the store's listing says whether that is there. Undefined once
 * `spent` says the reads ran out.
 */
function harmedLinks(store: string, io: ProbeFs, spent: () => boolean): string[] | undefined {
  const listed = (dir: string): string[] => { try { return io.readdirSync(dir); } catch { return []; } };
  const hoisted = path.join(store, 'node_modules');
  const names = listed(hoisted);
  if (names.length === 0) return [];
  const packages = new Set(listed(store));
  // From the checkout, which may itself be a task's worktree with an install of its own.
  const checkout = path.dirname(path.dirname(store));
  const harmed: string[] = [];
  for (const name of names.flatMap((n) => (n.startsWith('@') ? listed(path.join(hoisted, n)).map((inner) => `${n}/${inner}`) : n === '.bin' ? [] : [n]))) {
    if (spent()) return undefined;
    const at = path.join(hoisted, name);
    let leadsTo: string;
    try { leadsTo = path.resolve(path.dirname(at), io.readlinkSync(at)); } catch { continue; }
    const [entry] = path.relative(store, leadsTo).split(path.sep);
    if (throughWorktree(checkout, leadsTo) || !(packages.has(entry) || io.existsSync(leadsTo))) harmed.push(name);
  }
  return harmed;
}

/** A glob's segments, as `worktreeLinks` patterns have them: `*` and `?` match within one, and `**` in {@link globsInclude} any number. */
const segmentsOf = (glob: string): string[] => glob.replace(/\\/g, '/').split('/').filter((seg) => seg !== '' && seg !== '.');

const segmentPattern = (segment: string): RegExp => new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);

/** Whether workspace globs, a `!` one excluding, take in the folder `rel`, posix-separated. */
function globsInclude(globs: readonly string[], rel: string): boolean {
  const parts = segmentsOf(rel);
  // `**` matches any number of segments, as npm and pnpm read it.
  const from = (segments: readonly string[], i: number, j: number): boolean => {
    if (i === segments.length) return j === parts.length;
    if (segments[i] === '**') return from(segments, i + 1, j) || (j < parts.length && from(segments, i, j + 1));
    return j < parts.length && segmentPattern(segments[i]).test(parts[j]) && from(segments, i + 1, j + 1);
  };
  const matches = (glob: string): boolean => from(segmentsOf(glob), 0, 0);
  return globs.some((g) => !g.startsWith('!') && matches(g)) && !globs.some((g) => g.startsWith('!') && matches(g.slice(1)));
}

/**
 * Where `dir`'s install is made: `dir` when it holds a lockfile, else the
 * nearest folder up holding one whose workspaces take `dir` in. Undefined
 * when that folder's workspaces do not: its lockfile is another project's.
 */
function installRoot(dir: string, io: ProbeFs): string | undefined {
  for (let at = dir; ; at = path.dirname(at)) {
    if (LOCKFILES.some((name) => io.existsSync(path.join(at, name)))) {
      if (at === dir) return at;
      const globs = workspaceGlobs(at, readJson(path.join(at, 'package.json'), io) ?? {}, io);
      return globsInclude(globs, path.relative(at, dir).split(path.sep).join('/')) ? at : undefined;
    }
    if (path.dirname(at) === at) return undefined;
  }
}

/**
 * The command that makes the install of `at` whole, for the user to run there:
 * of the folder its install is made in, as a workspace in a subfolder of its
 * repo is installed with the repo, the manager its `packageManager`
 * names, else the one its lockfile is from, each in
 * the mode that installs what the lockfile says and nothing else.
 */
export function installCommand(at: string, io: ProbeFs = fs): string {
  const root = installRoot(at, io) ?? at;
  const has = (name: string) => io.existsSync(path.join(root, name));
  const yarnBerry = (): boolean => {
    try { return /^__metadata:/m.test(io.readFileSync(path.join(root, 'yarn.lock'), 'utf8')); } catch { return false; }
  };
  const declared = readJson(path.join(root, 'package.json'), io)?.packageManager;
  const named = typeof declared === 'string' ? /^(npm|pnpm|yarn|bun)@(\d+)?/.exec(declared) : null;
  const manager = named?.[1] ?? (has('package-lock.json') || has('npm-shrinkwrap.json') ? 'npm' : has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') || has('bun.lockb') ? 'bun' : 'npm');
  switch (manager) {
    case 'pnpm': return 'pnpm install --frozen-lockfile';
    case 'bun': return 'bun install --frozen-lockfile';
    case 'yarn': return (named ? Number(named[2] ?? 1) >= 2 : yarnBerry()) ? 'yarn install --immutable' : 'yarn install --frozen-lockfile';
    default: return has('package-lock.json') || has('npm-shrinkwrap.json') ? 'npm ci' : 'npm install';
  }
}

const named = (missing: readonly string[]): string => `${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}`;

/**
 * Each repository's install across a run: checked at its start and after each
 * attempt, with one warning each time one goes from whole to incomplete
 * (ADR-0013). Nobody is blamed: a task beside the one that ended, or the
 * user's own install while tasks ran, empties it as well, so the warning
 * lists every task running since it was last seen whole.
 */
export class InstallWatch {
  /** Each repository's last state, `true` for whole; absent until first checked. */
  private readonly whole = new Map<string, boolean>();
  private readonly since = new Map<string, Set<string>>();

  constructor(private readonly probe: (root: string) => InstallHealth = (root) => installHealth(root)) {}

  /** A run starts: every repository is checked afresh, and each install not whole is said again. */
  start(roots: readonly string[], running: readonly string[]): string[] {
    this.whole.clear();
    this.since.clear();
    return this.after(roots, running);
  }

  /**
   * An attempt ended: `running` names every task still running, as
   * `#2 (codex)`, and `ended` the one whose end this is. An install seen
   * whole counts only those still running from then: the one that ended
   * had ended before it could go.
   */
  after(roots: readonly string[], running: readonly string[], ended?: string): string[] {
    const notices: string[] = [];
    for (const root of roots) {
      const health = this.probe(root);
      const was = this.whole.get(root);
      const now = health.state === 'whole' || health.state === 'unchecked';
      const since = new Set(now ? running.filter((task) => task !== ended) : [...this.since.get(root) ?? [], ...running, ...(ended ? [ended] : [])]);
      this.since.set(root, since);
      this.whole.set(root, now);
      if (now || was === false) continue;
      notices.push(was === undefined ? installNotice(root, health) : installNotice(root, health, [...since]));
    }
    return notices;
  }
}

/** The warning for an install not whole; `during` lists the tasks running since it was whole. */
function installNotice(root: string, health: Extract<InstallHealth, { state: 'incomplete' | 'not-installed' | 'harmed' }>, during?: readonly string[]): string {
  const tasks = during?.length ? ` Tasks running since it was last whole: ${during.join(', ')}.` : '';
  if (health.state === 'not-installed') {
    const went = during ? ` It was there earlier in this run.${tasks} An install you ran yourself does this too.` : '';
    return `\`${root}\` has a ${health.lockfile} but no node_modules, so tasks have no dependencies.${went} Run \`${health.command}\` in \`${root}\` (it uses the network).`;
  }
  if (health.state === 'harmed') {
    const dir = path.join(health.at, 'node_modules');
    const one = health.links.length === 1;
    return `\`${dir}\` is damaged: ${health.links.length} ${one ? 'link that pnpm made there leads' : 'links that pnpm made there lead'} nowhere or into a task's worktree (${named(health.links)}).${tasks} To repair it, delete \`${dir}\` and run \`${health.command}\` in \`${health.at}\` (it uses the network) when no task is running.`;
  }
  const dir = path.join(root, 'node_modules');
  if (!during) {
    return `\`${dir}\` is incomplete: ${health.missing.length} of ${health.declared} declared packages are missing (${named(health.missing)}). Tasks build and test against this install, so theirs will fail. Run \`${health.command}\` in \`${root}\` (it uses the network) when no task is running. Ordewell does not install it for you.`;
  }
  return `\`${dir}\` became incomplete during this run (${health.missing.length} of ${health.declared} declared packages missing: ${named(health.missing)}).${tasks} An install you ran yourself does this too. Run \`${health.command}\` in \`${root}\` once no task is running.`;
}
