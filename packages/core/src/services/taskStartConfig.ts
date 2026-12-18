import * as path from 'path';
import { createHash } from 'crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, type BigIntStats } from 'fs';
import type { IsolationRunController } from './IsolationRunController';
import { asPlumbing, defaultExecFile, submodulesUnread, tryGit, type GitInvoker } from './gitExec';
import { readOnlyGitArgs } from './taskDiffRead';
import { belowPrefix, foldsCase, namesOneFile, repositoryRunnerConfigPaths, RUNNER_CONFIG_ROOTS } from './repositoryRunnerConfig';
import { augmentedPath } from '../utils/shellPath';
import { realPathOf } from '../utils/realPath';
import { throughLinks } from './callWrites';
import type { Task } from '../models/Task';
import { briefNamesPaths } from './briefNames';
import { ABSENT, BASELINE_COPY_CAP, BaselineCopy, type FileState, type NotKept } from './configBaselineCopy';

/** What {@link configLinks} reads below a root: its files, and how deep. */
const MAX_FILES = 2000;
const MAX_DEPTH = 8;

/**
 * What {@link liveConfig} reads below one root before it says it is cut
 * short: runner-configuration files (the rest of what a root holds, as
 * a directory of skills, is not counted), entries of any kind, and directory
 * levels. Past any of them what is left is unread, which the check reports
 * rather than leaves out.
 */
const CONFIG_PER_ROOT = 5000;
const ENTRIES_PER_ROOT = 25000;
const LEVELS_PER_ROOT = 32;

/** The state a root that was cut short is given: it never equals another, so it is always a difference. */
const UNREAD = 'not read in full';
/** What names such a root: `.claude/… (not read in full: why)`, the path a hold says. */
const UNREAD_AT = '/… (not read in full: ';

const isUnreadPath = (name: string): boolean => name.includes(UNREAD_AT);

/**
 * Where Claude Code keeps its own worktrees (`claude --worktree`): whole
 * checkouts, which no runner started here reads configuration from. Left out
 * of the walk, as `node_modules` is, so that their size never holds a start.
 */
const CLAUDE_WORKTREES = '.claude/worktrees';

/**
 * The files a runner loads by name. They are read directly, whatever the walk
 * below them does, so that no amount of other files in a root can hide a
 * change to one.
 */
const NAMED_CONFIG = [
  '.mcp.json',
  'opencode.json',
  'opencode.jsonc',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/plugin.json',
  '.claude/marketplace.json',
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  '.opencode/opencode.json',
  '.opencode/opencode.jsonc',
  '.codex/config.toml',
  '.codex/hooks.json',
  '.pi/settings.json',
  '.pi/mcp.json',
] as const;

/**
 * Content hash of every runner-configuration file under `dir`, with its bytes
 * up to {@link BASELINE_COPY_CAP}, the copy a restore puts back; a missing
 * directory holds none. Read synchronously: the few small files are cheaper
 * than the turns an async walk would add before the spawn.
 *
 * The files a runner loads by name are read first, directly. The roots are
 * then walked in name order, and only configuration counts toward what a root
 * may hold. A root the walk cannot finish is given one more entry that is never
 * equal to any other ({@link UNREAD}), so what it left unread cannot pass as
 * unchanged.
 */
function liveConfig(dir: string): Map<string, FileState> {
  const found = new Map<string, FileState>();
  for (const name of NAMED_CONFIG) {
    const state = stateOf(path.join(dir, name));
    if (state) found.set(name, state);
  }
  for (const root of RUNNER_CONFIG_ROOTS) walkRoot(dir, root, found);
  return found;
}

function walkRoot(dir: string, root: string, found: Map<string, FileState>): void {
  let configs = 0;
  let entries = 0;
  let cut: string | undefined;
  const visit = (rel: string, level: number, above: ReadonlySet<string>): void => {
    if (cut) return;
    if (++entries > ENTRIES_PER_ROOT) {
      cut = `more than ${ENTRIES_PER_ROOT} entries`;
      return;
    }
    const full = path.join(dir, rel);
    try {
      // A link is read through: a group shares its root config live that way,
      // and a worktree reaches the main checkout's `.claude` and `.opencode`
      // through one.
      const info = statSync(full);
      if (info.isFile()) {
        if (!repositoryRunnerConfigPaths([rel]).length) return;
        if (++configs > CONFIG_PER_ROOT) {
          cut = `more than ${CONFIG_PER_ROOT} configuration files`;
          return;
        }
        found.set(rel, fileState(full, info.size));
      } else if (info.isDirectory() && path.basename(rel) !== 'node_modules' && rel !== CLAUDE_WORKTREES) {
        // A link back to a directory it is inside ends there: all it holds is read where it is.
        const real = realPathOf(full);
        if (above.has(real)) return;
        const names = readdirSync(full).sort();
        if (names.length && level >= LEVELS_PER_ROOT) {
          cut = `directories more than ${LEVELS_PER_ROOT} levels deep`;
          return;
        }
        const within = new Set(above).add(real);
        for (const name of names) visit(path.posix.join(rel, name), level + 1, within);
      }
    } catch { /* gone: nothing for the runner to read either */ }
  };
  visit(root, 0, new Set());
  if (cut) found.set(`${root}${UNREAD_AT}${cut})`, { hash: UNREAD });
}

/**
 * What of `now` differs from `before`, both a {@link liveConfig}'s: a file
 * added, changed or gone, from either of the two, and every root that was cut
 * short, whatever the other held. Sorted.
 */
function changedFrom(before: ReadonlyMap<string, FileState>, now: ReadonlyMap<string, FileState>): string[] {
  const changed = [...new Set([...now.keys(), ...before.keys()])].filter((name) => {
    const was = before.get(name)?.hash;
    const is = now.get(name)?.hash;
    // A root that was cut short before and is whole now is not a difference.
    if (is === UNREAD) return true;
    return was !== UNREAD && was !== is;
  });
  return changed.sort();
}

/** A file that is there but cannot be read compares equal to itself only while it stays so, and has no copy. */
const UNREADABLE = 'unreadable';

function fileState(full: string, size: number): FileState {
  let bytes: Buffer;
  try {
    bytes = readFileSync(full);
  } catch {
    return { hash: UNREADABLE, notKept: 'unreadable' };
  }
  const hash = createHash('sha1').update(bytes).digest('hex');
  return size > BASELINE_COPY_CAP || bytes.length > BASELINE_COPY_CAP ? { hash, notKept: 'size' } : { hash, bytes };
}

/** `file` as {@link liveConfig} would read it; undefined where nothing is. */
function stateOf(full: string): FileState | undefined {
  try {
    const info = statSync(full);
    return info.isFile() ? fileState(full, info.size) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The configuration roots `dir` holds as links to the checkout at `checkout`,
 * which is how a worktree reads the `.claude` and `.opencode` directories it
 * did not check out itself, and a group task a root file shared live.
 */
function linkedRoots(dir: string, checkout: string): Set<string> {
  const linked = new Set<string>();
  for (const root of RUNNER_CONFIG_ROOTS) {
    try {
      const here = lstatSync(path.join(dir, root), { bigint: true });
      if (here.isSymbolicLink() || (here.isFile() && here.nlink > 1n && sameFile(here, statSync(path.join(checkout, root), { bigint: true })))) linked.add(root);
    } catch { /* absent: nothing is linked */ }
  }
  return linked;
}

/**
 * A hard link is how Windows links a file without privilege (ADR-0010): no
 * symlink, but the checkout's file itself. Big, as an NTFS file id is past
 * what a Number holds exactly.
 */
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Whether `link` is a link to `target` itself: not to wherever else a task pointed one. */
function linksTo(link: string, target: string): boolean {
  try {
    return lstatSync(link).isSymbolicLink() && realPathOf(link) === realPathOf(target);
  } catch {
    return false;
  }
}

/**
 * The directories the runner reads from when a task starts in `root`, each
 * with the prefix that names it from there: `root` and every level up to the
 * repository's top, because Claude reads the top's `.claude/settings.local.json`
 * and OpenCode and Codex read every level on the way.
 */
function readDirs(root: string): Array<{ dir: string; prefix: string }> {
  const dirs = [{ dir: root, prefix: '' }];
  // Found by walking up, as git does, because a subprocess here would put a
  // wait before the spawn of every task of a plan that never isolates.
  for (let dir = root, prefix = ''; !existsSync(path.join(dir, '.git')); ) {
    const parent = path.dirname(dir);
    if (parent === dir) return [dirs[0]];
    dir = parent;
    prefix += '../';
    dirs.push({ dir, prefix });
  }
  return dirs;
}

const HELD_FOR = 'repository configuration ';
/** What a hold for configuration with no base commit says, as it did before a spent run could be replaced: see {@link configHoldReason}. */
const FROM_CHECKOUT = '; remove it to continue, or start a new run once your branch holds it';
/** What a hold in a folder that is no repository says: it has no branch, and a new run takes the folder as it then is. */
const FROM_FOLDER = '; this folder is no git repository, so no branch or base commit releases it: remove the change or put back what was there to continue, or stop this run and start a new one, which takes the folder as it then is for its baseline';
/** What a subplanner can do of its own with a task held for configuration (ADR-0055 D20). */
const IN_CHILD_PLAN = 'The subplanner can make this task read-only, which loads no project configuration, and start it, or take it out of the plan and say why in its report; a person can ask it to with a message';

/**
 * Where a start's configuration check found what differs from where its run
 * started (ADR-0028): `base`, in a worktree's tree, against the base commit
 * the run recorded; `live`, against what a directory with no base commit
 * held when the run first launched a task: the checkout an ops or shared task
 * runs in, and the `.claude` and `.opencode` a worktree links from it.
 */
export interface StartConfigFound {
  base: readonly string[];
  live: readonly string[];
  /** The task starts in a folder that is no repository (ADR-0071): there is no branch for a run to start from. */
  folder?: boolean;
}

/**
 * Why a start is held for configuration that would reach its launch without
 * a person's consent (ADR-0028), and what releases it, by what tripped it.
 * Configuration in the tree, which the run's base lacks, goes with the run: a
 * run begun from the user's branch, which only a person's own start of a
 * task in a worktree begins from a run that is spent (ADR-0013), has a base
 * that holds it. Configuration found only against a first look at a
 * directory with no base commit is said as it was before: that look is the
 * run's, and the next run takes its own (ADR-0028). In a child plan the
 * subplanner starts the tasks (ADR-0055 D20), and a read-only task loads no
 * project configuration (ADR-0046), so the hold says it can make the task
 * one. In a folder that is no repository there is no branch to hold it, so
 * the hold says what does release it there. Read after "is on hold: ", so it
 * opens in lower case.
 */
export function configHoldReason(found: StartConfigFound, inChildPlan = false): string {
  const unread = [...new Set([...found.base, ...found.live])].filter(isUnreadPath).sort();
  return unread.length ? `${heldFor(found, inChildPlan)}. ${quoted(unread)} could not be read in full, more than a check reads of one root, so Ordewell cannot show that nothing in it changed; remove what the root holds beyond that to release the hold` : heldFor(found, inChildPlan);
}

function heldFor({ base, live, folder }: StartConfigFound, inChildPlan: boolean): string {
  const paths = [...new Set([...base, ...live])].sort();
  const held = `${HELD_FOR}${quoted(paths)} differs from where this run started`;
  if (folder) return inChildPlan ? `${held}${FROM_FOLDER}. ${IN_CHILD_PLAN}` : `${held}${FROM_FOLDER}`;
  if (base.length === 0) return inChildPlan ? `${held}${FROM_CHECKOUT}. ${IN_CHILD_PLAN}` : `${held}${FROM_CHECKOUT}`;
  if (inChildPlan) return `${held}. ${IN_CHILD_PLAN}`;
  return `${held}; remove it to continue, or merge everything this run landed into your branch, with Merge all or a merge of your own (a squash or a rebase does not count), stop the run and start this task yourself: your own start of a task that works in a worktree then begins a new run from your branch, whose base holds this configuration, provided nothing of this run is left: no task running, and no work that never landed, this task's own included, no kept attempt and no delegated task's child plan. Where this task holds such work of its own, a Continue keeps it, and the run with it, so it is held again there; a fresh start (Start now, Retry or Run) discards that work and is held once more, and your next start then begins the new run`;
}

const quoted = (paths: readonly string[]): string => paths.map((p) => JSON.stringify(p)).join(', ');

/**
 * What a launch says that the check found configuration for and that goes
 * ahead (ADR-0028): one in Full whose task runs in its runner's Full mode,
 * whose runner does not ask before a command there.
 */
export function unheldConfigNotice(title: string, paths: readonly string[]): string {
  return `Task "${title}" starts with ${HELD_FOR}${quoted(paths)}, which differs from where this run started. In Full a task in its runner's Full mode is not held for it, so later tasks in Full load it without a hold too when they run in such a mode.`;
}

/**
 * What a task's end says of configuration in the checkout that differs from
 * the run's first look at it (ADR-0028): a write a landing does not carry. The
 * checkout is shared, so the task named is when it was found, not who wrote it.
 */
export function checkoutConfigNotice(title: string, paths: readonly string[]): string {
  return `As task "${title}" ends, ${HELD_FOR}${quoted(paths)} in your checkout differs from where this run started; this task, another task, a script or you may have written it. A later task that starts there, or reads it through a worktree's link, can load it.`;
}

/** What a landing says that added, changed or removed configuration (ADR-0028), in Guarded and in Full. */
export function landedConfigNotice(title: string, paths: readonly string[]): string {
  return `Task "${title}" landed a change to ${HELD_FOR}${quoted(paths)}, which a runner loads as it starts.`;
}

/**
 * Of `paths`, which a brief of a task of the run names (see briefNamesPaths),
 * each with the titles of the tasks whose briefs do: what the user asked the
 * run for, which a run at Act takes as its own.
 */
export function namedInBriefs(tasks: readonly Readonly<Pick<Task, 'title' | 'description' | 'prompt'>>[], paths: readonly string[]): Map<string, string[]> {
  const named = new Map<string, string[]>();
  for (const task of tasks) {
    for (const name of briefNamesPaths({ title: task.title, description: task.description, prompt: task.prompt ?? '' }, paths).named) {
      named.set(name, [...(named.get(name) ?? []), task.title]);
    }
  }
  return named;
}

/** What a launch at Act says of configuration a brief named, which the run takes as its baseline. */
export function acceptedConfigNotice(title: string, named: ReadonlyMap<string, readonly string[]>): string {
  const which = [...named].map(([name, by]) => `${JSON.stringify(name)} (named by ${by.map((t) => `"${t}"`).join(', ')})`).join(', ');
  return `Task "${title}" starts with ${HELD_FOR}${which}, which differs from where this run started. A brief of this run names it, so the run keeps it as it is now and later tasks start with it unheld.`;
}

/**
 * Why a launch at Act failed on configuration no brief of the run names
 * (ADR-0028): a runner loads it as it starts, so what a task planted there
 * would run in every later one. What could be put back was; what could not
 * is said with why. `landedBy` names the tasks whose landing brought what a
 * worktree's tree holds, which the integration branch keeps.
 */
export function restoredConfigReason(found: ConfigRestore, base: readonly string[], landedBy: readonly string[], displacedTo?: string): string {
  const onBranch = found.landed ?? [];
  const all = [...found.restored, ...onBranch, ...found.unrestored.map((u) => u.path)];
  const parts = [`${HELD_FOR}${quoted(all)} differs from where this run started, and no brief of a task of this run names it: a runner loads it as it starts, so it would reach this task and every later one.`];
  const live = found.restored.filter((name) => !base.includes(name));
  const tree = found.restored.filter((name) => base.includes(name));
  if (live.length) parts.push(`Ordewell put ${quoted(live)} back as the run found ${live.length === 1 ? 'it' : 'them'}${displacedTo ? `, and kept what it replaced in ${displacedTo}` : ''}.`);
  const from = landedBy.length ? `, which ${landedBy.map((t) => `"${t}"`).join(', ')} landed` : '';
  if (onBranch.length) {
    const it = onBranch.length === 1 ? 'it' : 'them';
    parts.push(`The run's integration branch holds ${quoted(onBranch)}${from}, and so does every worktree cut from it: a task that starts in a worktree meets ${it} again until a task whose brief names ${onBranch.length === 1 ? 'its path' : 'their paths'} changes ${it} back, or keeps ${it}.`);
  }
  if (tree.length) {
    const it = tree.length === 1 ? 'it' : 'them';
    parts.push(`Ordewell put ${quoted(tree)} back in this task's worktree from the run's base commit, but the run's integration branch still holds ${it}${from}: a task that starts in a worktree meets ${it} again until a task whose brief names ${tree.length === 1 ? 'its path' : 'their paths'} changes ${it} back, or keeps ${it}.`);
  }
  for (const { path: name, why } of found.unrestored) parts.push(`Ordewell could not put ${JSON.stringify(name)} back: ${why}. It is still there, so a later task that starts there meets it again until it is removed or a brief of this run names it.`);
  parts.push('Retry this task to start it again; to keep such a change, name its path in the brief of the task that makes it.');
  return parts.join(' ');
}

/** Whether a hold is {@link configHoldReason}'s. */
export function isConfigHold(reason: string | undefined): boolean {
  return reason?.startsWith(HELD_FOR) === true;
}

/** Whether a hold is {@link configHoldReason}'s in a child plan. */
export function isChildPlanConfigHold(reason: string | undefined): boolean {
  return isConfigHold(reason) && reason!.includes(IN_CHILD_PLAN);
}

/** Whether a hold is {@link configHoldReason}'s for configuration with no base commit alone, whose release is the next run's. */
export function isCheckoutConfigHold(reason: string | undefined): boolean {
  return isConfigHold(reason) && reason!.includes(FROM_CHECKOUT);
}

/** Whether a hold is {@link configHoldReason}'s in a folder that is no repository, whose release is the user's or the next run's. */
export function isFolderConfigHold(reason: string | undefined): boolean {
  return isConfigHold(reason) && reason!.includes(FROM_FOLDER);
}

/** What a check reads of the run: where a task's worktrees are and the base each one started from. */
export type StartConfigRuns = Pick<IsolationRunController, 'taskRepos' | 'workspaceOf'>;

/**
 * Configuration that reaches a task's launch without the user having consented
 * to it (ADR-0028): what differs, in the directories the runner reads, from
 * where the run started.
 *
 * Git trees are compared with the base commit the run recorded, which survives
 * a restart. A directory outside a worktree — the checkout an ops or shared
 * task runs in, a group's loose entries shared live — has no commit to
 * compare with, and its files existed before the run as often as not, so it
 * is compared with its own contents when the run first launched a task of any
 * kind: before a landing can reach it. A worktree is compared that way too
 * for the `.claude` and `.opencode` directories it holds as links into the
 * main checkout, which git sees as one symlink: what a task wrote through one
 * is a difference in the checkout, never a first state of the worktree's own.
 */
export class TaskStartConfig {
  private readonly live = new Map<string, Map<string, FileState>>();
  /** What a notice has said, by run, by where it said it and by path. */
  private readonly told = new Set<string>();
  /** What each {@link check} found against the run's base, by the paths it answered. */
  private readonly againstBase = new WeakMap<readonly string[], readonly string[]>();
  /** Where each path of a {@link check}'s answer was found, which says how to keep it or put it back. */
  private readonly origins = new WeakMap<readonly string[], Map<string, Origin[]>>();
  /** Each {@link check}'s answer found in a folder that is no repository. */
  private readonly inFolder = new WeakSet<readonly string[]>();
  /** What a brief named that a worktree's base commit lacks, by run and repository, by path: its hash as it was kept. */
  private readonly accepted = new Map<string, Map<string, string>>();
  /**
   * What this process has looked at: only a first look in a process reads the
   * copy on disk, which is how a run outlives a restart; a later run in the
   * same process takes its own baseline, as ADR-0028 says.
   */
  private readonly looked = new Set<string>();
  /** What a task's call of each run wrote, by run, as `callWrites` places it, each with its hash as that call left it: what tells a task's write from the user's. */
  private readonly written = new Map<string, Map<string, string>>();
  private readonly copy: BaselineCopy;

  /**
   * `copyFile` is where the checkout's baseline is kept on disk ({@link BaselineCopy}); undefined keeps it in memory only.
   * `persists` is whether the run acts for the user, the only run that puts configuration back from it.
   */
  constructor(copyFile: () => string | undefined = () => undefined, private readonly persists: () => boolean = () => true) {
    this.copy = new BaselineCopy(copyFile, persists);
  }

  /**
   * `epoch` names the run the check belongs to; a new run takes a new
   * baseline. `root` is the workspace root, the checkout a worktree run lands
   * in; `cwd` is where the runner starts, and `worktree` whether that is a
   * worktree prepared for it.
   */
  async check(runs: StartConfigRuns, taskId: string, where: { epoch: number; root: string; cwd: string | null; worktree: boolean }): Promise<string[]> {
    const id = String(where.epoch);
    const origins = new Map<string, Origin[]>();
    const from = (name: string, origin: Origin): string => {
      origins.set(name, [...(origins.get(name) ?? []), origin]);
      return name;
    };
    const base = where.worktree ? await this.gitDifferences(id, runs, taskId, from) : [];
    const found = [...base];
    const checkout = readDirs(where.root).flatMap(({ dir, prefix }) => {
      const key = `${id}:checkout:${dir}`;
      return this.liveDifferences(key, dir, true).map((name) => (where.worktree || isUnreadPath(name) ? `${prefix}${name}` : from(`${prefix}${name}`, { kind: 'live', epoch: id, key, dir, name, kept: true })));
    });
    if (!where.worktree) found.push(...checkout);
    else {
      // The runner's own directory, where the checkout's links land; the
      // worktree root only stands in for a repair, which starts before its
      // directory is resolved.
      const cwd = where.cwd ?? runs.workspaceOf(taskId);
      if (cwd) found.push(...this.worktreeDifferences(id, cwd, where.root, from));
    }
    const paths = [...new Set(found)].sort();
    this.againstBase.set(paths, [...new Set(base)].sort());
    this.origins.set(paths, origins);
    if (!where.worktree && !inRepository(where.root)) this.inFolder.add(paths);
    // A run raised to Act since its first look has a copy only in memory: on disk now, before a restore needs it.
    this.copy.persist();
    return paths;
  }

  /** What a {@link check} answered, by what each path was compared with ({@link StartConfigFound}). */
  found(paths: readonly string[]): StartConfigFound {
    const base = this.againstBase.get(paths) ?? [];
    return { base, live: paths.filter((name) => !base.includes(name)), ...(this.inFolder.has(paths) ? { folder: true } : {}) };
  }

  /**
   * Take `names`, of what a {@link check} answered as `paths`, into the run's
   * baseline as they are now: a later start is not held for them, unless they
   * change again. Kept on disk with the rest of the baseline.
   */
  accept(paths: readonly string[], names: readonly string[]): void {
    const origins = this.origins.get(paths);
    for (const name of names) {
      for (const origin of origins?.get(name) ?? []) {
        if (origin.kind === 'live') {
          const baseline = this.live.get(origin.key);
          if (!baseline) continue;
          const now = stateOf(path.join(origin.dir, origin.name));
          if (now) baseline.set(origin.name, now);
          else baseline.delete(origin.name);
          if (origin.kept) {
            this.copy.keepDir(origin.dir, baseline);
            this.copy.refuse(origin.dir, origin.name, undefined);
          }
        } else {
          const accepted = this.acceptedIn(origin.epoch, origin.repo);
          accepted.set(origin.name, hashAt(path.join(origin.cwd, origin.name)));
          this.copy.keepAccepted(origin.repo, accepted);
        }
      }
    }
  }

  /**
   * Put `names`, of what a {@link check} answered as `paths`, back as the run
   * found them: a directory with no base commit from the baseline's copy, the
   * bytes it takes away kept beside the copy first; a worktree's tree from the
   * run's base commit. A file whose copy was not kept, as one past
   * {@link BASELINE_COPY_CAP} or one that could not be read, cannot be put back,
   * and is said with why rather than taken as it is.
   */
  async restore(paths: readonly string[], names: readonly string[], at = new Date()): Promise<ConfigRestore> {
    const origins = this.origins.get(paths);
    const restored: string[] = [];
    const landed: string[] = [];
    const unrestored: { path: string; why: string }[] = [];
    let displacedTo: string | undefined;
    const displaced = (): string | undefined => (displacedTo ??= this.copy.displaced(at));
    // What a put-back removes goes before anything is written back: where the
    // file system folds names, `.claude/ſettings.json` is the file a put-back
    // of `.claude/settings.json` writes, and its removal after would take that.
    const removals = new Set<string>();
    for (const name of names) {
      const from = origins?.get(name) ?? [];
      if (from.length > 0 && (await Promise.all(from.map((origin) => this.removes(origin)))).every(Boolean)) removals.add(name);
    }
    for (const name of [...names.filter((n) => removals.has(n)), ...names.filter((n) => !removals.has(n))]) {
      const from = origins?.get(name) ?? [];
      let why = from.length ? undefined : 'Ordewell cannot tell where it was found';
      let fromBranch = false;
      for (const origin of from) {
        if (why) break;
        const put = origin.kind === 'live' ? this.restoreLive(origin, name, displaced) : await restoreFromBase(origin);
        if (put === LANDED) fromBranch = true;
        else why = put;
      }
      if (why) unrestored.push({ path: name, why });
      else (fromBranch ? landed : restored).push(name);
    }
    const inOrder = (list: string[]): string[] => names.filter((name) => list.includes(name));
    const unsaid = names.flatMap((name) => unrestored.filter((u) => u.path === name));
    return { restored: inOrder(restored), ...(landed.length ? { landed: inOrder(landed) } : {}), unrestored: unsaid, ...(displacedTo ? { displacedTo } : {}) };
  }

  /**
   * What the checkout's configuration holds that differs from the run's first
   * look at it, at each level {@link check} reads there: what a task wrote
   * that a landing does not carry, in the checkout or through a worktree's link to
   * it. Only where a check took that look, so this never takes one.
   */
  checkoutChanges(epoch: number, root: string): string[] {
    const id = String(epoch);
    return [...new Set(readDirs(root).flatMap(({ dir, prefix }) =>
      this.sinceBaseline(`${id}:checkout:${dir}`, dir).map((name) => `${prefix}${name}`)))].sort();
  }

  /**
   * Of `paths`, those no notice has said yet in run `epoch`, now said: a
   * launch says each once per run, and an end says only what neither a
   * launch nor an earlier end has.
   */
  untold(epoch: number, at: 'launch' | 'end', paths: readonly string[]): string[] {
    const said = (where: 'launch' | 'end', name: string) => this.told.has(`${epoch}:${where}:${name}`);
    const fresh = paths.filter((name) => !said('launch', name) && (at === 'launch' || !said('end', name)));
    for (const name of fresh) this.told.add(`${epoch}:${at}:${name}`);
    return fresh;
  }

  /**
   * Files a task's call in run `epoch` wrote, as `callWrites` reads them,
   * once that call settled: a restore puts such a file back in the user's
   * folder or checkout while it still holds what the call left, and leaves
   * anything else there as it is, the user's later edit of the same file
   * included. Only runner configuration is kept, beside the baseline's copy,
   * so a restart still knows it: a file whose own path names it, or one that
   * a directory the run keeps a baseline of reaches through a link below a
   * configuration root, which is how a `.claude` the user links to a
   * directory of another name holds its settings.
   *
   * The hash is taken as the call's result arrives, and a restore puts back
   * only a file that still holds it, which fails closed on purpose: whatever
   * no settled call is shown to have left stays where it is, and the restore
   * says why, since it may be the user's own edit. So a task's change is left
   * in place and said, never put back, where it was written after its call
   * returned, as a backgrounded `(sleep 2; echo … > .claude/settings.json) &`
   * writes, which reads as changed after the task wrote it; in a shape
   * `callWrites` does not read, as `python3 -c`, `node -e`, `curl -o` or a
   * script a shell reads from a heredoc writes, which is no task's at all; by
   * a call that never settled, killed before its result; or through a link
   * deeper than {@link MAX_DEPTH} below a configuration root.
   */
  noteWritten(epoch: number, files: readonly string[]): void {
    let links: readonly ConfigLink[] | undefined;
    const config = files.filter((file) => mayBeRunnerConfig(file) || reachedAsConfig(file, links ??= this.copy.dirs().flatMap((dir) => configLinks(dir))));
    if (!config.length) return;
    const run = this.writtenIn(String(epoch));
    for (const file of config) run.set(file, hashAt(file));
    this.copy.keepWritten(run);
  }

  /** The baselines go with the plan they belong to, and what was said with them. */
  clear(): void {
    this.live.clear();
    this.told.clear();
    this.accepted.clear();
    this.written.clear();
  }

  /** The run ended, by its close or the user's Stop: its copy on disk goes, and the next run takes its own baseline. */
  runEnded(): void {
    this.copy.drop();
    this.written.clear();
  }

  /**
   * What a worktree's runner reads that differs from where the run started.
   * The `.claude` and `.opencode` directories it links from the checkout are
   * the checkout's own, so they are compared with the checkout's first state,
   * which an earlier task's write there does not move. Anything else is the
   * worktree's, and is compared with its own first state: a setup command's
   * files are trusted, and a task's later write is not.
   */
  private worktreeDifferences(id: string, dir: string, root: string, from: (name: string, origin: Origin) => string): string[] {
    const now = liveConfig(dir);
    const linked = linkedRoots(dir, root);
    const fromCheckout = (name: string) => linked.has(name.split('/')[0]);
    const split = (files: ReadonlyMap<string, FileState>, linkedOnes: boolean) => new Map([...files].filter(([name]) => fromCheckout(name) === linkedOnes));
    const key = `${id}:worktree:${dir}`;
    let local = this.live.get(key);
    if (!local) {
      local = split(now, false);
      this.live.set(key, local);
    }
    const checkoutKey = `${id}:checkout:${root}`;
    // A file the checkout's baseline held under a linked root and the link no longer reaches is a difference too.
    const checkout = split(this.live.get(checkoutKey) ?? new Map(), true);
    return [...changedFrom(local, split(now, false)), ...changedFrom(checkout, split(now, true))]
      .map((name) => (isUnreadPath(name) ? name : from(name, fromCheckout(name) ? { kind: 'live', epoch: id, key: checkoutKey, dir: root, name, kept: true } : { kind: 'live', epoch: id, key, dir, name, kept: false })));
  }

  private liveDifferences(key: string, dir: string, kept: boolean): string[] {
    if (!this.live.has(key)) {
      const reloaded = kept && !this.looked.has(dir) ? this.copy.dir(dir) : undefined;
      this.looked.add(dir);
      if (reloaded) {
        this.live.set(key, reloaded);
        return this.sinceBaseline(key, dir);
      }
      const now = liveConfig(dir);
      const baseline = kept ? this.withRefused(dir, now) : now;
      this.live.set(key, baseline);
      if (kept) this.copy.keepDir(dir, baseline);
      // A root cut short on a first look is a difference from it: what was left unread is not shown unchanged.
      return baseline === now ? changedFrom(new Map(), new Map([...now].filter(([, state]) => state.hash === UNREAD))) : this.sinceBaseline(key, dir);
    }
    return this.sinceBaseline(key, dir);
  }

  /**
   * A new look at `dir`, less what a restore of an earlier run could not put
   * back: at Act that stays as the baseline held it, so a change a run refused
   * is never taken in by the next one. A file back as it was lifts its
   * refusal, and so does a run below Act: a person answers its holds, and it
   * takes the folder as it then is.
   */
  private withRefused(dir: string, now: Map<string, FileState>): Map<string, FileState> {
    const refused = this.copy.refused(dir);
    if (!refused.size) return now;
    if (!this.persists()) {
      for (const name of refused.keys()) this.copy.refuse(dir, name, undefined);
      return now;
    }
    const baseline = new Map(now);
    for (const [name, was] of refused) {
      if ((now.get(name)?.hash ?? ABSENT) === was.hash) {
        this.copy.refuse(dir, name, undefined);
        continue;
      }
      if (was.hash === ABSENT) baseline.delete(name);
      else baseline.set(name, was);
    }
    return baseline;
  }

  /** What `dir` holds that differs from the baseline under `key`; nothing where none was taken. */
  private sinceBaseline(key: string, dir: string): string[] {
    const before = this.live.get(key);
    if (!before) return [];
    return changedFrom(before, liveConfig(dir));
  }

  /** Whether putting `origin`'s file back means removing it: its baseline, or the run's base commit, lacks it. */
  private async removes(origin: Origin): Promise<boolean> {
    if (origin.kind === 'base') return baseLacks(origin);
    const baseline = this.live.get(origin.key);
    return baseline !== undefined && !baseline.has(origin.name);
  }

  /**
   * Put one file of a directory with no base commit back from the baseline;
   * why not, where it cannot be. In the user's folder or checkout only a file
   * a task's call of the run wrote goes back: any other change there may be
   * the user's own, so it is refused as it stands, and stays the baseline's
   * as far as the run is concerned.
   */
  private restoreLive(origin: LiveOrigin, said: string, displaced: () => string | undefined): string | undefined {
    const baseline = this.live.get(origin.key);
    if (!baseline) return 'the run took no baseline of it';
    const was = baseline.get(origin.name);
    const full = path.join(origin.dir, origin.name);
    const left = origin.kept ? this.writtenIn(origin.epoch).get(throughLinks(full)) : undefined;
    if (origin.kept && left !== hashAt(full)) {
      this.copy.refuse(origin.dir, origin.name, was ?? { hash: ABSENT });
      const own = `it is in your own ${inRepository(origin.dir) ? 'checkout' : 'folder'}`;
      return left === undefined
        ? `${own}, and no task of this run is shown to have written it, so Ordewell leaves it as it is`
        : `${own}, and it changed after the task of this run that wrote it, so Ordewell leaves it as it is`;
    }
    const why = this.putBack(origin, was, said, displaced);
    if (why && origin.kept) this.copy.refuse(origin.dir, origin.name, was ?? { hash: ABSENT });
    return why;
  }

  private putBack(origin: LiveOrigin, was: FileState | undefined, said: string, displaced: () => string | undefined): string | undefined {
    if (was && !was.bytes) return notKeptWhy(was.notKept);
    const full = path.join(origin.dir, origin.name);
    try {
      const away = displaced();
      if (away && stateOf(full)) {
        const keep = path.join(away, ...said.split('/').map((part) => (part === '..' ? '_up' : part)));
        mkdirSync(path.dirname(keep), { recursive: true });
        copyFileSync(full, keep);
      }
      if (!was) rmSync(full, { force: true });
      else {
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, was.bytes!);
      }
    } catch (err) {
      return `it could not be written back (${err instanceof Error ? err.message : String(err)})`;
    }
    return stateOf(full)?.hash === was?.hash ? undefined : 'it still differs after it was written back';
  }

  /** What the run's tasks wrote, seeded from the copy on disk at this process's first look, as the baseline is. */
  private writtenIn(epoch: string): Map<string, string> {
    let run = this.written.get(epoch);
    if (!run) {
      run = this.looked.has(WRITTEN) ? new Map<string, string>() : this.copy.written();
      this.looked.add(WRITTEN);
      this.written.set(epoch, run);
    }
    return run;
  }

  /** The run's accepted configuration of a repository, seeded from the copy on disk at this process's first look. */
  private acceptedIn(epoch: string, repo: string): Map<string, string> {
    const key = `${epoch}:${repo}`;
    let accepted = this.accepted.get(key);
    if (!accepted) {
      const look = `accepted:${repo}`;
      accepted = this.looked.has(look) ? new Map<string, string>() : this.copy.accepted(repo);
      this.looked.add(look);
      this.accepted.set(key, accepted);
    }
    return accepted;
  }

  private async gitDifferences(epoch: string, runs: StartConfigRuns, taskId: string, from: (name: string, origin: Origin) => string): Promise<string[]> {
    const invoker = plumbing();
    const found: string[] = [];
    for (const repo of runs.taskRepos(taskId)) {
      const cwd = repo.worktree;
      if (!cwd || !repo.baseRef || !existsSync(cwd)) continue;
      // A workspace below its repository's top starts the runner there, and Claude reads that directory's own config.
      const prefix = repo.path === '.' ? (await tryGit(invoker, repo.root, ['rev-parse', '--show-prefix'])).stdout.trim() : '';
      const roots = [...RUNNER_CONFIG_ROOTS, ...(prefix ? RUNNER_CONFIG_ROOTS.map((r) => `${prefix}${r}`) : [])];
      // A root of the runner's own directory that the worktree links from the
      // checkout's same root holds the checkout's own files, which
      // worktreeDifferences compares. Git elsewhere lists such a link as one
      // entry, but Git for Windows walks into a junction and lists its files.
      // A link anywhere else, or to anywhere else, is what a task left: nothing
      // else compares what it leads to, so git's listing still answers for it.
      const top = path.resolve(repo.root, ...prefix.split('/').filter(Boolean).map(() => '..'));
      const runnerRoots = prefix ? roots.filter((root) => root.startsWith(prefix)) : roots;
      const linked = runnerRoots.filter((root) => linksTo(path.join(cwd, root), path.join(top, root))).map((root) => `${root}/`);
      const common = await readOnlyGitArgs(invoker, cwd).catch(() => null);
      // Old restored runs and test doubles may have no reachable base or diff;
      // without evidence of a difference there is no reason to hold the start.
      if (common === null) continue;
      const diff = await tryGit(invoker, cwd, [...common, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '--diff-filter=ACMRTU', '-z', repo.baseRef, '--']);
      // Git's pathspec matches case, which a file system that ignores it does
      // not: there `.Claude/` and `.MCP.json` are what the runner opens, and
      // so is `.mcp.jſon` on APFS, whose folding git's `icase` does not share.
      // So the names are read off the directory, folded as the runner's open
      // folds them, and given to git as they are. None there, none listed.
      const specs = foldsCase() ? rootsOnDisk(cwd, roots) : roots;
      const untracked = specs.length ? await tryGit(invoker, cwd, ['ls-files', '--others', '-z', '--', ...specs]) : { ok: true, stdout: '', stderr: '' };
      if (!diff.ok || !untracked.ok) continue;
      const accepted = this.acceptedIn(epoch, repo.root);
      for (const name of [...diff.stdout.split('\0'), ...untracked.stdout.split('\0')]) {
        if (linked.some((root) => name.startsWith(root))) continue;
        const here = prefix ? belowPrefix(name, prefix) : undefined;
        if (repositoryRunnerConfigPaths([name]).length || (here !== undefined && repositoryRunnerConfigPaths([here]).length)) {
          // What a brief named is the run's now, as long as it stays as it was taken.
          if (accepted.has(name) && accepted.get(name) === hashAt(path.join(cwd, name))) continue;
          found.push(from(repo.path === '.' ? name : path.posix.join(repo.path, name), { kind: 'base', epoch, repo: repo.root, cwd, baseRef: repo.baseRef, name }));
        }
      }
    }
    return found;
  }
}

/** A file found against a first look at a directory: `kept` where that look is kept on disk, as the checkout's is. */
interface LiveOrigin { kind: 'live'; epoch: string; key: string; dir: string; name: string; kept: boolean }
/** A file of a worktree's tree that its run's base commit lacks or holds otherwise. */
interface BaseOrigin { kind: 'base'; epoch: string; repo: string; cwd: string; baseRef: string; name: string }
type Origin = LiveOrigin | BaseOrigin;

/** What {@link TaskStartConfig.restore} put back, and what it could not. */
export interface ConfigRestore {
  restored: string[];
  /**
   * Left as the task's worktree holds them: the branch it was cut from, the
   * run's integration branch, holds them so, and a put-back there would only
   * leave the never-run worktree with work to keep.
   */
  landed?: string[];
  unrestored: { path: string; why: string }[];
  /** Where the bytes it took away from a directory with no base commit were kept. */
  displacedTo?: string;
}

const hashAt = (full: string): string => stateOf(full)?.hash ?? ABSENT;

/** What {@link TaskStartConfig.looked} holds once this process has read the written set from the copy. */
const WRITTEN = 'written';

/**
 * Whether `abs` is runner configuration below some directory on its way up,
 * as a restore can be asked to put it back: the rest of what a task writes is
 * neither hashed nor kept.
 */
function mayBeRunnerConfig(abs: string): boolean {
  for (let dir = path.dirname(abs); ; dir = path.dirname(dir)) {
    if (repositoryRunnerConfigPaths([path.relative(dir, abs).split(path.sep).join('/')]).length) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

/** A link {@link liveConfig} reads through: what it reaches, links resolved, and its name below the directory it is in. */
interface ConfigLink { to: string; name: string }

/**
 * Each link at or below a configuration root of `dir`, which a check reads
 * through: a file a task wrote through one is the configuration its name
 * says, whatever the path it reaches is called.
 */
function configLinks(dir: string): ConfigLink[] {
  const links: ConfigLink[] = [];
  let visited = 0;
  const visit = (rel: string, depth: number): void => {
    if (visited++ >= MAX_FILES || depth > MAX_DEPTH) return;
    const full = path.join(dir, rel);
    try {
      // Resolved as `callWrites` resolves what it writes, so the two compare.
      if (lstatSync(full).isSymbolicLink()) links.push({ to: throughLinks(full), name: rel });
      if (statSync(full).isDirectory() && path.basename(rel) !== 'node_modules') {
        for (const name of readdirSync(full)) visit(path.posix.join(rel, name), depth + 1);
      }
    } catch { /* gone, or a link to nothing: there is no file of it for a runner to read */ }
  };
  for (const root of RUNNER_CONFIG_ROOTS) visit(root, 0);
  return links;
}

/** Whether `file`, links resolved, is runner configuration by the name one of `links` gives it. */
function reachedAsConfig(file: string, links: readonly ConfigLink[]): boolean {
  return links.some(({ to, name }) => {
    const rel = path.relative(to, file);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
    return repositoryRunnerConfigPaths([rel ? path.posix.join(name, ...rel.split(path.sep)) : name]).length > 0;
  });
}

function notKeptWhy(notKept: NotKept | undefined): string {
  return notKept === 'size'
    ? `the run kept no copy of it: it was over ${BASELINE_COPY_CAP / 1024} KB when the run started`
    : 'the run kept no copy of it: it could not be read when the run started';
}

/** Whether `root` is in a git repository, found by walking up as {@link readDirs} does. */
function inRepository(root: string): boolean {
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

/**
 * Pathspecs, one `:(literal)` per entry in `cwd`, of each of `roots` as the
 * directory names it: every entry a runner's open of the root would reach.
 */
function rootsOnDisk(cwd: string, roots: readonly string[]): string[] {
  const listed = new Map<string, string[]>();
  const entriesOf = (dir: string): string[] => {
    let entries = listed.get(dir);
    if (!entries) {
      try {
        entries = readdirSync(path.join(cwd, dir));
      } catch {
        entries = [];
      }
      listed.set(dir, entries);
    }
    return entries;
  };
  const specs = roots.flatMap((root) => {
    const dir = root.slice(0, root.lastIndexOf('/') + 1);
    const name = root.slice(dir.length);
    return entriesOf(dir).filter((entry) => namesOneFile(entry, name)).map((entry) => `:(literal)${dir}${entry}`);
  });
  return [...new Set(specs)];
}

/** Git for a task's worktree, whose repository's own config may name hooks and an fsmonitor command: neither runs. */
function plumbing(): GitInvoker {
  return { exec: submodulesUnread(asPlumbing(defaultExecFile)), resolvePath: augmentedPath };
}

/** Whether the run's base commit lacks the file, which {@link restoreFromBase} then removes. */
async function baseLacks(origin: BaseOrigin): Promise<boolean> {
  return !(await tryGit(plumbing(), origin.cwd, ['cat-file', '-e', `${origin.baseRef}:${origin.name}`])).ok;
}

/** What {@link restoreFromBase} answers for a file the worktree's own branch holds as it is. */
const LANDED = Symbol('landed');

/**
 * Put one file of a worktree back as the run's base commit holds it, or take
 * it out where the base has none; {@link LANDED}, touching nothing, where the
 * worktree holds it as its own HEAD does.
 */
async function restoreFromBase(origin: BaseOrigin): Promise<string | undefined | typeof LANDED> {
  const invoker = plumbing();
  // No filter the repository's own config names runs on the compare or the put-back: a runner's config file is put back byte for byte.
  const common = await readOnlyGitArgs(invoker, origin.cwd).catch(() => null);
  if (common === null) return 'git could not say which filters its config names';
  const inHead = await tryGit(invoker, origin.cwd, ['cat-file', '-e', `HEAD:${origin.name}`]);
  if (inHead.ok && (await tryGit(invoker, origin.cwd, [...common, 'diff', '--quiet', 'HEAD', '--', origin.name])).ok) return LANDED;
  const inBase = await tryGit(invoker, origin.cwd, ['cat-file', '-e', `${origin.baseRef}:${origin.name}`]);
  const put = inBase.ok
    ? await tryGit(invoker, origin.cwd, [...common, 'restore', `--source=${origin.baseRef}`, '--staged', '--worktree', '--', origin.name])
    : await tryGit(invoker, origin.cwd, ['rm', '-q', '-f', '--ignore-unmatch', '--', origin.name]);
  if (!put.ok) return `git could not put it back (${put.stderr.trim() || 'no reason given'})`;
  if (!inBase.ok) rmSync(path.join(origin.cwd, origin.name), { force: true });
  return undefined;
}
