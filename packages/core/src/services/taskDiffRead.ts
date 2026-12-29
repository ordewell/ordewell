import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { IsolationRun } from '../interfaces/IWorktreeIsolation';
import { filtersOff, git, isAncestor, NO_REPO_COMMANDS, plainDiff, submodulesUnread, tryGit, type GitInvoker } from './gitExec';
import { branchRepairOf, integratedIn, tookBaseIn } from './LandingLedger';
import { runRecordFault } from './savedRunCheck';
import { stateRootOf } from './stateRoot';
import { realPathOf } from '../utils/realPath';
import type { HandoffChange, HandoffLanding, HandoffPatch } from '../models/Handoff';
import { runsAsOps, type Task } from '../models/Task';

export interface TaskDiffRead {
  /**
   * Only the changed paths, joined by NUL: what a verdict reads (ADR-0055 D6). It
   * holds every path the task's work changes, Ordewell state and `.git`-named
   * paths included, as a landing takes them: `allowedPath` decides what a person
   * is shown, and a path hidden from a verdict would land past a protected path.
   * A commit takes the whole worktree, so that reaches past a workspace that is a
   * folder of its repository: see {@link changeNames}. `'both'` asks for both of a
   * path's names, for a read that goes by a protected path alone (D7).
   */
  names?: boolean | 'both';
  repo?: string;
  path?: string;
}

/**
 * Why a task has no diff to read, so a surface can tell what is expected from
 * what failed without reading the prose:
 * - `no-record`: the saved run holds no worktree record for the task. One that
 *   has not started has none, nor one still preparing its worktree, whose
 *   record is saved only once it has spawned, nor one whose record went as its
 *   work was merged in.
 * - `no-run`: the session has no isolated run saved at all.
 * - `not-attributable`: the task's changes cannot be told apart as its own: an
 *   ops task works in the checkout, and an older run kept no starting commit.
 * - `read-only`: the task lands nothing, and no git runs in its worktree (ADR-0046).
 * - `error`: a read that should have worked did not.
 *
 * A daemon from before this field sends none; a reader takes that as `error`.
 */
export type TaskDiffCause = 'no-record' | 'no-run' | 'not-attributable' | 'read-only' | 'error';

/** The whole file before and after the change one path's patch shows; empty on the side where there is no file. */
export interface TaskDiffSides {
  before: string;
  after: string;
}

export type TaskDiffResult = { available: true; text: string; sides?: TaskDiffSides } | { available: false; reason: string; cause: TaskDiffCause };

/**
 * A file at a commit as text, named from its repository's top: null where the
 * commit holds none there, undefined where it holds what is not shown as text.
 * A host that draws whole files passes one to a read of a path; the planner and
 * a verdict pass none.
 */
export type SideReader = (cwd: string, commit: string, file: string) => Promise<string | null | undefined>;

export const TASK_DIFF_NO_RECORD = 'Task diff is not available yet: the saved run holds no worktree record for this task. A task has one once it has started in its own worktree, and loses it when its work is merged.';

export const TASK_DIFF_NO_RUN = 'Task diff is not available: this session has no isolated run, so no task has a worktree of its own to read.';

/** A live run that shares the checkout among its tasks. */
export const TASK_DIFF_SHARED = 'Task diff is not available: this run shares the checkout among its tasks, so their changes cannot be told apart by task.';

export const TASK_DIFF_RUN_MERGED = 'Task diff is not available: this session\'s run was merged and closed, and its task records went with it. See the change in your branch with: git log --first-parent --stat';

export const TASK_DIFF_RUN_CLOSED = 'Task diff is not available: the run that landed this task has closed, and its task records went with it. If its work reached your branch, see it with: git log --first-parent --stat';

export const TASK_DIFF_READ_ONLY = 'Task diff is not available for a read-only task: it lands nothing, and Ordewell runs no git in its worktree. Its report is its result.';

export const taskDiffUnavailable = (cause: TaskDiffCause, reason: string): TaskDiffResult => ({ available: false, reason, cause });

interface DiffFile {
  repo: string;
  path: string;
  added: string;
  removed: string;
  patch(): Promise<string>;
  /** The commits its patches are between, oldest first, where all of its change is committed. */
  spans?: Span[];
}

interface Span {
  cwd: string;
  from: string;
  to: string;
  /** From the repository's top. */
  file: string;
}

/**
 * The global options a read of a repository's files runs git with: no pager, no
 * fsmonitor, no submodule recursion, and every configured filter emptied, since
 * a worktree comparison may run clean filters even with textconv disabled. The
 * caller still passes `--no-ext-diff` and `--no-textconv` to a diff, and reads
 * through {@link submodulesUnread}, as a submodule's own config names filters
 * no option here can empty.
 */
export async function readOnlyGitArgs(invoker: GitInvoker, cwd: string): Promise<string[]> {
  return ['--no-pager', ...NO_REPO_COMMANDS, ...await filtersOff(invoker, cwd, 'all')];
}

/** Git's and Ordewell's folders are refused in any case: macOS and Windows find `.git` under `.GIT` too. */
export function allowedPath(file: string): boolean {
  return file.length > 0 && !path.isAbsolute(file) && !/^[A-Za-z]:/.test(file)
    && !file.split(/[\\/]/).some((part) => part === '..' || /^\.(git|ordewell)$/i.test(part));
}

/**
 * What a change is called, given its path from the repository's root and the
 * folder of the repository the workspace is: its place in the workspace, or its
 * path from the root where it lies beside that folder. A planner reads the
 * workspace and D7 says a rule is read from the root, so a rule may name a change
 * in the folder either way, and `both` gives each name.
 */
export function changeNames(file: string, prefix: string, both: boolean): string[] {
  if (!file.startsWith(prefix)) return [file];
  const place = file.slice(prefix.length);
  return both && prefix ? [place, file] : [place];
}

function stats(raw: string): Array<{ path: string; added: string; removed: string }> {
  return raw.split('\0').flatMap((row) => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
    return match ? [{ path: match[3], added: match[1], removed: match[2] }] : [];
  });
}

/**
 * What a task's landing merge brought onto a repository's integration branch,
 * against the tip it merged onto (its first parent: a landing is always a merge
 * of its own): the count a surface shows of a done task, from git and never
 * from its runner's words.
 */
export async function landedChange(invoker: GitInvoker, root: string, merge: string): Promise<HandoffChange> {
  return (await landedFiles(invoker, root, merge)).change;
}

/**
 * {@link landedChange}, with the paths it counted from the repository's top:
 * every one the landing added, changed or removed, in the one read of git
 * the count takes. `from`: what else it is counted against, where its first
 * parent would count the user's own commits as its work.
 */
export async function landedFiles(invoker: GitInvoker, root: string, merge: string, from = `${merge}^1`): Promise<{ change: HandoffChange; paths: string[] }> {
  const common = await readOnlyGitArgs(invoker, root);
  const files = stats(await git(invoker, root, [...common, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z', from, merge]));
  const binary = files.filter((file) => file.added === '-').length;
  const lines = (count: (file: { added: string; removed: string }) => string) => files.reduce((sum, file) => sum + (file.added === '-' ? 0 : Number(count(file))), 0);
  return { change: { files: files.length, added: lines((f) => f.added), removed: lines((f) => f.removed), binary }, paths: files.map((file) => file.path) };
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/** A C-quoted path as git writes one with special characters (`"a\tb"`, `"caf\303\251"`), read back. */
export function unquoted(quoted: string): string {
  const bytes: number[] = [];
  const escapes: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, '\\': 92 };
  for (let i = 1; i < quoted.length - 1; i++) {
    const ch = quoted[i];
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
    } else if (/[0-7]/.test(quoted[i + 1] ?? '')) {
      bytes.push(parseInt(quoted.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(escapes[quoted[i + 1]] ?? quoted.charCodeAt(i + 1));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The path one `diff --git` section of a patch changes: where a rename goes, else the path it names twice. */
function sectionPath(section: string): string {
  const renamed = /^rename to (.*)$/m.exec(section)?.[1];
  if (renamed !== undefined) return renamed.startsWith('"') ? unquoted(renamed) : renamed;
  const header = section.slice('diff --git '.length, section.indexOf('\n') === -1 ? undefined : section.indexOf('\n'));
  if (header.startsWith('"')) {
    const second = header.slice(header.indexOf('" ') + 2);
    return (second.startsWith('"') ? unquoted(second) : second).replace(/^b\//, '');
  }
  return header.slice(2, 2 + (header.length - 5) / 2);
}

/** Lines a section adds and removes, or `-` for a binary one, as `--numstat` writes them. */
function sectionStats(section: string): { added: string; removed: string } {
  if (/^GIT binary patch$/m.test(section) || /^Binary files /m.test(section)) return { added: '-', removed: '-' };
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of section.split('\n')) {
    if (line.startsWith('@@')) inHunk = true;
    else if (inHunk && line.startsWith('+')) added += 1;
    else if (inHunk && line.startsWith('-')) removed += 1;
  }
  return { added: String(added), removed: String(removed) };
}

/** The sum of two sections' counts for one path, or `-` when either change is binary. */
function summed(a: string, b: string): string {
  return a === '-' || b === '-' ? '-' : String(Number(a) + Number(b));
}

/**
 * The files a patch changes, each with its own part and line counts (`-` for
 * a binary change). A file whose type changes is two sections of a patch, a
 * removal and an addition, and one file: its parts are joined.
 */
export function patchFiles(patch: Buffer): Array<{ path: string; section: string; added: string; removed: string }> {
  // A section starts at the beginning of a line: only a newline ends one for git, where `^` also takes a carriage return.
  const sections = patch.toString('utf8').split(/(?<![^\n])(?=diff --git )/).filter((section) => section.startsWith('diff --git '));
  const files = new Map<string, { path: string; section: string; added: string; removed: string }>();
  for (const section of sections) {
    const path = sectionPath(section);
    const counts = sectionStats(section);
    const earlier = files.get(path);
    files.set(path, earlier
      ? { path, section: earlier.section + section, added: summed(earlier.added, counts.added), removed: summed(earlier.removed, counts.removed) }
      : { path, section, ...counts });
  }
  return [...files.values()];
}

/**
 * A read-only task's saved patch as `task_diff` reads it (ADR-0050): its
 * worktree is gone and Ordewell ran no git in it, so the patch it saved is
 * what it changed. The file list with stats, or one file's part, in the
 * shape a change task's diff has.
 */
export function readSavedPatch(patch: Buffer | undefined, saved: Pick<HandoffPatch, 'attempt' | 'base' | 'bytes' | 'sha256'>, options: TaskDiffRead): TaskDiffResult {
  if (!patch) return taskDiffUnavailable('error', `Task diff is not available: the patch attempt ${saved.attempt} saved is no longer in this session's task logs.`);
  // A change task's commands can write the session's directory, so the file is the task's work only while it is the bytes its artifact records, as apply_patch checks.
  if (patch.length !== saved.bytes || createHash('sha256').update(patch).digest('hex') !== saved.sha256) {
    return taskDiffUnavailable('error', `Task diff is not available: the patch file has changed since attempt ${saved.attempt} saved it: its size or hash is not the one its artifact records. It is not that task's work, and apply_patch refuses it too.`);
  }
  if (options.repo !== undefined && options.repo !== '.') return taskDiffUnavailable('error', `No repository matches "${options.repo}" in this task's saved patch: it has one, ".".`);
  const files = patchFiles(patch);
  if (options.path !== undefined) {
    const selected = files.filter((f) => f.path === options.path);
    if (selected.length === 0) return taskDiffUnavailable('error', `No changed file matches "${options.path}" in this task's saved patch. Read the file list first.`);
    return { available: true, text: selected.map((f) => `[repo .] ${f.path}\n${f.section}`).join('\n') };
  }
  const head = `The patch attempt ${saved.attempt} saved, against commit ${saved.base.slice(0, 12)}; the task's worktree is gone.\n`;
  return { available: true, text: head + files.map((f) => `[repo .] ${f.path}: ${f.added === '-' ? 'binary change' : `+${f.added} -${f.removed}`}\n`).join('') };
}

/** What a task's fork point is read from in one repository: where it started, where its work is now, and what it lands on. */
export interface ForkPointOf {
  /** The integration tip its worktree was cut from, as its record holds it. */
  start: string;
  /** Its work: `HEAD` in its live worktree, else its branch's tip. */
  head: string;
  /**
   * The integration commits the run recorded in this repository, the merges
   * that landed its tasks and the commits its reverts made (`integratedIn`):
   * a take-in past a revert holds one. Never the integration branch itself:
   * a runner shares the repository's refs and can move it.
   */
  integrated?: readonly string[];
  /** The integration tip right after it landed here, once it has. */
  landedTip?: string;
}

/**
 * Where a task's own work starts in a repository: the newest commit of the
 * integration branch its branch holds. That is the commit its worktree was cut
 * from, unless it merged the branch in since, taking in what landed beside it
 * or a repair's merge (ADR-0013, ADR-0015): that work is its siblings', and is
 * never read as its own. Once it landed, the branch holds its own landing, so
 * it is read against the tip that landing merged onto. Before it lands, the
 * newest commit it holds of those the run recorded, and only one past where it
 * was cut: a fork point read from a ref its runner can move would let it hide
 * its own work from the verdict's protected-path check (ADR-0055 D7). The
 * recorded starting commit when git cannot say. The one reading for every
 * view of a task's own work: its diff, which a verdict checks, and the host's
 * (ADR-0064).
 */
export async function taskForkPoint(invoker: GitInvoker, cwd: string, common: readonly string[], of: ForkPointOf): Promise<string> {
  const sha = /^[a-f0-9]{40,64}$/;
  const onto = of.landedTip ? [`${of.landedTip}^1`] : (of.integrated ?? []).filter((commit) => sha.test(commit));
  if (onto.length === 0) return of.start;
  // With several commits after the first, git answers for the first against any of them: the newest it holds.
  const found = await tryGit(invoker, cwd, [...common, 'merge-base', of.head, ...onto]);
  const base = found.ok ? found.stdout.trim() : '';
  if (!sha.test(base) || base === of.start) return of.start;
  if (of.landedTip) return base;
  // gitExec owns the ancestry query; this read's own git options ride along on it. An unanswered query keeps the recorded start, as a no does.
  const reading: GitInvoker = { ...invoker, exec: (file, args, opts) => invoker.exec(file, [...common, ...args], opts) };
  return (await isAncestor(reading, cwd, of.start, base)) === 'yes' ? base : of.start;
}

const REFUSED_PATH = 'Refused task_diff path: use a literal repo-relative file path from the file list, without traversal or Ordewell state paths.';

const failed = (err: unknown): TaskDiffResult => taskDiffUnavailable('error', `Task diff is not available: ${err instanceof Error ? err.message : String(err)}`);

/**
 * Both sides of a file as its spans changed it. Undefined where a side is not
 * text, or where the file changed between two spans: that is another's work,
 * which whole files would show as the task's.
 */
async function sidesOf(spans: readonly Span[], read: SideReader): Promise<TaskDiffSides | undefined> {
  let before: string | null | undefined;
  let after: string | null | undefined;
  for (const [index, { cwd, from, to, file }] of spans.entries()) {
    const start = await read(cwd, from, file);
    if (start === undefined || (index > 0 && start !== after)) return undefined;
    if (index === 0) before = start;
    after = await read(cwd, to, file);
    if (after === undefined) return undefined;
  }
  return { before: before ?? '', after: after ?? '' };
}

/** What `task_diff` answers of the files a task changed: their list, their names, or the patch of the one `path` names. */
async function answered(files: DiffFile[], options: TaskDiffRead, read?: SideReader): Promise<TaskDiffResult> {
  if (options.path !== undefined) {
    const selected = files.filter((f) => f.path === options.path);
    if (selected.length === 0) return taskDiffUnavailable('error', `No changed file matches "${options.path}"${options.repo ? ` in repository ${options.repo}` : ''}. Read the file list first.`);
    const patches: string[] = [];
    for (const file of selected) patches.push(`[repo ${file.repo}] ${file.path}\n${await file.patch()}`);
    const spans = selected.length === 1 ? selected[0].spans : undefined;
    // The patch stands without them, so a side git cannot give is no failed read.
    const sides = read && spans ? await sidesOf(spans, read).catch(() => undefined) : undefined;
    return { available: true, text: patches.join('\n'), ...(sides ? { sides } : {}) };
  }
  // NUL-joined for a reader that is no person, since a path can hold anything else.
  if (options.names) return { available: true, text: files.map((f) => (f.repo === '.' ? f.path : `${f.repo}/${f.path}`)).join('\0') };
  return { available: true, text: files.length ? files.map((f) => `[repo ${f.repo}] ${f.path}: ${f.added === '-' ? 'binary change' : `+${f.added} -${f.removed}`}\n`).join('') : 'No files changed since this task started.\n' };
}

/** A read of git that takes no lock a person's own git command would then wait on. */
const lockFree = (invoker: GitInvoker): GitInvoker => ({
  ...invoker,
  exec: submodulesUnread((file, args, opts) => invoker.exec(file, args, { ...opts, env: { ...opts.env, GIT_OPTIONAL_LOCKS: '0' } })),
});

/** Each landing with the folder git reads it in. The plan is a file a task's commands can write, so what it names is checked before git is handed it: throws for what is no commit, or lies outside `workspace`. */
export function placedLandings(workspace: string, landings: readonly HandoffLanding[]): (HandoffLanding & { cwd: string })[] {
  const root = fs.realpathSync(workspace);
  return landings.map(({ repo, merge }) => {
    if (!/^[a-f0-9]{40,64}$/.test(merge)) throw new Error('Invalid recorded landing commit.');
    const cwd = fs.realpathSync(path.resolve(root, repo));
    if (!inside(root, cwd)) throw new Error('The recorded task repository is outside the workspace.');
    return { repo, merge, cwd };
  });
}

/**
 * What a task changed, read from the merges that landed it, in the checkout
 * under `workspace`: each against the tip it merged onto, which is its first
 * parent. A file two of its landings changed counts both and shows both
 * patches. `belowRoot`: a child plan's task, whose merge is in the plan above
 * it, so in the checkout only once that plan's work is merged there.
 */
export async function readLandedDiff(invoker: GitInvoker, workspace: string, landings: readonly HandoffLanding[], options: TaskDiffRead, sides?: SideReader, belowRoot = false): Promise<TaskDiffResult> {
  if (options.path !== undefined && !allowedPath(options.path)) return taskDiffUnavailable('error', REFUSED_PATH);
  const wanted = landings.filter((landing) => options.repo === undefined || landing.repo === options.repo);
  if (wanted.length === 0) return taskDiffUnavailable('error', `No repository matches "${options.repo}" in this task's landed work.`);
  const reader = lockFree(invoker);
  try {
    const merges = placedLandings(workspace, wanted);
    // A landing discarded, reset away or left on another branch is not what the person's files hold, so it is named, not shown as theirs.
    const absent: typeof merges = [];
    for (const landing of merges) {
      const held = await isAncestor(reader, landing.cwd, landing.merge, 'HEAD');
      if (held === 'no' && !belowRoot) absent.push(landing);
      else if (held === 'unknown') {
        const kept = await tryGit(reader, landing.cwd, ['cat-file', '-e', `${landing.merge}^{commit}`]);
        if (kept.ok) throw new Error('git could not say whether the checkout holds the landing.');
        return taskDiffUnavailable('not-attributable', `Task diff is not available: the run that landed this task has closed, and git no longer has the merge commit that landed it, ${landing.merge.slice(0, 12)}.`);
      }
    }
    if (absent.length > 0) {
      // Copied into a shell, so a repository with a space is double-quoted: single quotes are literal in Windows `cmd`.
      const at = (repo: string) => (repo === '.' ? '' : `-C ${/^[\w./-]+$/.test(repo) ? repo : `"${repo}"`} `);
      const shown = absent.map(({ repo, merge }) => `git ${at(repo)}show -m --first-parent ${merge.slice(0, 12)}`);
      return taskDiffUnavailable('not-attributable', `Task diff is not available: the run that landed this task has closed, and its merge is not in the branch you have checked out. See it with: ${shown.join(' and ')}`);
    }
    const files = new Map<string, DiffFile>();
    for (const { repo, merge, cwd } of merges) {
      const common = await readOnlyGitArgs(reader, cwd);
      const prefix = (await git(reader, cwd, ['rev-parse', '--show-prefix'])).trim();
      const diffArgs = [...common, ...plainDiff('--no-renames', `--relative=${prefix}`, `${merge}^1`, merge)];
      for (const file of stats(await git(reader, cwd, [...diffArgs, '--numstat', '-z'])).filter((f) => allowedPath(f.path))) {
        const key = `${repo}\0${file.path}`;
        const patch = () => git(reader, cwd, [...diffArgs, '--', `:(top,literal)${prefix}${file.path}`]);
        const span = { cwd, from: `${merge}^1`, to: merge, file: `${prefix}${file.path}` };
        const earlier = files.get(key);
        files.set(key, earlier
          ? { ...earlier, added: summed(earlier.added, file.added), removed: summed(earlier.removed, file.removed), patch: async () => `${await earlier.patch()}${await patch()}`, spans: [...earlier.spans ?? [], span] }
          : { ...file, repo, patch, spans: [span] });
      }
    }
    return await answered([...files.values()], options, sides);
  } catch (err: unknown) {
    return failed(err);
  }
}

/** The merges a completed task landed as, where its plan kept them. A later attempt clears them with its handoff. */
export function landingsKept(task: Readonly<Task>): readonly HandoffLanding[] {
  return task.status === 'completed' ? task.handoff?.change?.landings ?? [] : [];
}

/**
 * A task's diff where the run holds no record of it, or why there is none, by
 * what the plan says of the task: what tells one that works in the checkout, or
 * lands nothing, from one whose worktree is not saved yet, or whose run has
 * closed. A task's status cannot tell a preparing task from an ended one:
 * loading a session fails every task that was running, so a surface judges
 * that by the live status. `landed` reads merges, where the host can.
 */
export async function diffWithoutRecord(
  task: Readonly<Task>,
  at: { runOpen: boolean; merged: boolean },
  landed?: (landings: readonly HandoffLanding[]) => Promise<TaskDiffResult>,
): Promise<TaskDiffResult> {
  if (runsAsOps(task)) return taskDiffUnavailable('not-attributable', 'Task diff is not available for an ops task: it works in the checkout, where its changes are not told apart from anyone else\'s.');
  if (task.readOnly) return taskDiffUnavailable('read-only', TASK_DIFF_READ_ONLY);
  const landings = landingsKept(task);
  if (landings.length > 0 && landed) return landed(landings);
  const merged = at.merged && !at.runOpen;
  if (task.status === 'completed' && task.handoff?.change && !merged) return taskDiffUnavailable('not-attributable', TASK_DIFF_RUN_CLOSED);
  if (at.runOpen) return taskDiffUnavailable('no-record', TASK_DIFF_NO_RECORD);
  if (merged) return taskDiffUnavailable('not-attributable', TASK_DIFF_RUN_MERGED);
  return taskDiffUnavailable('no-run', TASK_DIFF_NO_RUN);
}

export async function readTaskDiff(invoker: GitInvoker, run: IsolationRun, taskId: string, options: TaskDiffRead, sides?: SideReader): Promise<TaskDiffResult> {
  const record = run.tasks[taskId];
  if (!record) return taskDiffUnavailable('no-record', TASK_DIFF_NO_RECORD);
  // A read-only task's sealed runs may write its worktree, `.git` file
  // included: git run there could load a repository the task planted. Ordewell
  // runs no git in such a worktree (ADR-0046); the task's report is its result.
  if (record.readOnly) return taskDiffUnavailable('read-only', TASK_DIFF_READ_ONLY);
  // What is read below is anchored to the record's roots: a record whose paths are not where Ordewell puts them is read nowhere.
  const fault = runRecordFault(run);
  if (fault) return taskDiffUnavailable('error', `Task diff is not available: the run's record is not one this workspace made (${fault}).`);
  if (options.path !== undefined && !allowedPath(options.path)) {
    return taskDiffUnavailable('error', REFUSED_PATH);
  }
  if (options.repo !== undefined && !run.repos.some((r) => r.path === options.repo)) {
    return taskDiffUnavailable('error', `No repository matches "${options.repo}" in this run.`);
  }
  const reader = lockFree(invoker);
  try {
    const files: DiffFile[] = [];
    // A child's worktrees and its code root both sit under the state root (ADR-0055 D11).
    const workspaceRoot = fs.realpathSync(stateRootOf(run));
    // How it settled a conflict with the user's branch: see `readAgainstGitsMerge`. One that landed without the user's commits is read as any landing.
    const tookBase = branchRepairOf(run, taskId) !== undefined && (record.status !== 'merged' || tookBaseIn(run, taskId));
    for (const repo of run.repos) {
      if (options.repo !== undefined && repo.path !== options.repo) continue;
      const entry = record.repos[repo.path];
      // A repo the task read through the run's snapshot, not declaring it, holds none of its changes (ADR-0014).
      if (!entry) continue;
      if (!entry.baseRef) return taskDiffUnavailable('not-attributable', `Task diff is not available for repository ${repo.path}: this older run did not record the task's starting commit.`);
      if (!/^[a-f0-9]{40,64}$/.test(entry.baseRef)) throw new Error('Invalid recorded starting commit.');
      const live = record.status !== 'merged' && fs.existsSync(entry.worktree);
      const cwd = live ? entry.worktree : repo.root;
      if (!inside(workspaceRoot, fs.realpathSync(cwd))) throw new Error('The recorded task repository moved outside the workspace.');
      if (live) {
        const toplevel = (await git(reader, cwd, ['rev-parse', '--show-toplevel'])).trim();
        // git names the worktree in long form with forward slashes, and on
        // Windows the record may hold an 8.3 short name or a lower-case drive
        // letter: only the file system's own name for both compares them.
        if (realPathOf(toplevel) !== realPathOf(entry.worktree)) throw new Error('The recorded task worktree is no longer a repository.');
      }
      const prefix = (await git(reader, repo.root, ['rev-parse', '--show-prefix'])).trim();
      const common = await readOnlyGitArgs(reader, cwd);
      let target: string[] = [];
      if (!live) {
        const tip = (tookBase ? entry.landedTip : undefined) ?? entry.taskTip ?? (await git(reader, repo.root, [...common, 'rev-parse', '--verify', `refs/heads/${record.branch}^{commit}`])).trim();
        if (!/^[a-f0-9]{40,64}$/.test(tip)) throw new Error('Invalid task commit.');
        target = [tip];
      }
      // A merged task's branch is in the integration branch, which no longer says where it began: a record from before landed tips were kept is read from its start.
      const base = tookBase ? entry.baseRef : await taskForkPoint(reader, cwd, common, { start: entry.baseRef, head: live ? 'HEAD' : target[0], landedTip: entry.landedTip, ...(record.status === 'merged' ? {} : { integrated: integratedIn(run, repo.path) }) });
      const ordewells = (file: string) => entry.linked.some((linked) => file === linked || file.startsWith(`${linked}/`))
        || run.shared.some((shared) => repo.path === '.' && (file === shared || file.startsWith(`${shared}/`)));
      if (options.names) {
        const tracked = stats(await git(reader, cwd, [...common, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative=', base, ...target, '--numstat', '-z']));
        const fresh = live ? (await git(reader, cwd, [...common, 'ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean) : [];
        const work = fresh.filter((f) => !(f.startsWith(prefix) && ordewells(f.slice(prefix.length))));
        for (const file of [...tracked.map((f) => f.path), ...work]) {
          for (const name of changeNames(file, prefix, options.names === 'both')) files.push({ repo: repo.path, path: name, added: '-', removed: '-', patch: async () => '' });
        }
        continue;
      }
      const scope = prefix ? [`:(top,literal)${prefix.replace(/\/$/, '')}`] : [];
      const diffArgs = [...common, ...plainDiff('--no-renames', `--relative=${prefix}`, base, ...target)];
      const listed = stats(await git(reader, cwd, [...diffArgs, '--numstat', '-z', '--', ...scope]));
      const allowed = (file: string) => allowedPath(file) && !ordewells(file);
      // A tracked path is in the diff only because the task put it there: Ordewell's links are never committed.
      for (const file of listed.filter((f) => allowed(f.path))) {
        // A live worktree's after side is on disk, where the host reads it as a file of the task's scope.
        const spans = live ? undefined : [{ cwd, from: base, to: target[0], file: `${prefix}${file.path}` }];
        files.push({ ...file, repo: repo.path, patch: () => git(reader, cwd, [...diffArgs, '--', `:(top,literal)${prefix}${file.path}`]), spans });
      }
      if (live) {
        const workspace = path.join(entry.worktree, prefix);
        const others = await git(reader, workspace, [...common, 'ls-files', '--others', '--exclude-standard', '-z', '--', '.']);
        for (const file of others.split('\0').filter((f) => f && allowed(f))) {
          const full = path.join(workspace, file);
          if (!inside(fs.realpathSync(workspace), fs.realpathSync(path.dirname(full)))) continue;
          // Git's own name for the empty side, on every platform: it cannot open Windows' `os.devNull`.
          const untracked = async (numstat: boolean): Promise<string> => {
            const result = await tryGit(reader, workspace, [...common, ...plainDiff('--no-index', '--no-renames', ...(numstat ? ['--numstat', '-z'] : []), '--', '/dev/null', file)]);
            if (!result.ok && result.code !== 1) throw new Error(result.stderr.trim() || 'Could not read an untracked file diff.');
            return result.stdout;
          };
          const counts = /^(\d+|-)\t(\d+|-)\t/.exec(await untracked(true));
          if (counts) files.push({ repo: repo.path, path: file, added: counts[1], removed: counts[2], patch: () => untracked(false) });
        }
      }
    }
    return await answered(files, options, sides);
  } catch (err: unknown) {
    return failed(err);
  }
}
