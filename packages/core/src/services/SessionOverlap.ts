import * as fs from 'fs';
import * as path from 'path';
import type { IsolationRun } from '../interfaces/IWorktreeIsolation';
import { quotedLine } from '../models/lineBreaks';
import { getSessionsDir } from '../utils/sessionDir';
import { hasOwnHeader } from '../utils/sessionStore';
import { redactAgentText } from '../utils/redactSecrets';
import { plainLine, textTail } from '../utils/textCut';
import { asPlumbing, tryGit, type GitInvoker } from './gitExec';
import { landingsOf } from './LandingLedger';
import { checkoutOf, realPath } from './landingInterlock';
import { runRecordFault } from './savedRunCheck';

/** How long the line is at most, whatever the other session and the files are called. */
export const OVERLAP_LINE_CHARS = 300;

/** How many lines one run's planner gets, over every other session: past it the runs overlap for good, and it knows. */
export const OVERLAP_LINES_PER_RUN = 3;

/** How long a turn waits for the look; one that takes longer finishes behind it, for the turn after. */
export const OVERLAP_WAIT_MS = 1_000;

const FILES_NAMED = 3;
const TITLE_CHARS = 40;
/** How much of a title is searched for a secret before it is cut: a cut through one would hide it from the search. */
const TITLE_READ = 2_000;
/** How long a named path may be, the first that lets the line fit; its end says which file it is. */
const PATH_CHARS = [80, 60, 44, 30, 20];

/** A lock file of any package manager: what two runs both rewrite, and neither planner orders its work by. */
const LOCK_FILE = /(?:^|[.-])lock(?:b|file)?(?:\.(?:json|ya?ml|hcl))?$|^(?:npm-shrinkwrap\.json|go\.sum|Package\.resolved)$/i;
const GENERATED_FOLDER = /^(?:dist|coverage|node_modules|vendor|generated|__generated__|__snapshots__)$/i;
const GENERATED_FILE = /\.(?:min\.(?:js|css)|map|snap|(?:generated|gen|pb|g)\.\w+)$|_pb2(?:_grpc)?\.pyi?$/i;

const COMMIT = /^[a-f0-9]{40,64}$/;

/** A run as the look needs it: what landed in each repository, by its merges. */
interface RunLandings {
  runId: string;
  repos: { path: string; root: string; merges: string[] }[];
}

interface OtherRun extends RunLandings {
  sessionId: string;
  title: string;
}

/** The line a turn carries, and what makes it told: called once the planner answered having read it. */
export interface OverlapLine {
  text: string;
  told(): void;
}

function landingsIn(run: IsolationRun): RunLandings {
  const tasks = [...new Set([...Object.keys(run.landings ?? {}), ...Object.keys(run.tasks)])];
  return {
    runId: run.id,
    repos: run.repos.map((repo) => ({ path: repo.path, root: repo.root, merges: tasks.flatMap((task) => landingsOf(run, task, repo.path)).filter((merge) => COMMIT.test(merge)) })),
  };
}

/** What a session file says of its open run; null for one with none, or one whose record is not where Ordewell would have put it. */
function openRunIn(text: string): OtherRun | null {
  const saved: unknown = JSON.parse(text);
  if (!hasOwnHeader(saved)) return null;
  const run = saved.plan?.isolation?.run;
  // A copy of a plan under another id names a run that is not its own (ADR-0049).
  if (!run || (run.session !== undefined && run.session !== saved.meta.id) || runRecordFault(run)) return null;
  return { ...landingsIn(run), sessionId: saved.meta.id, title: plainLine(redactAgentText(String(saved.meta.goal).slice(0, TITLE_READ)), TITLE_CHARS) };
}

/** Each session file's open run as last read, for every session of this process: a file is parsed again only once it was replaced. */
const lastRead = new Map<string, { stamp: string; run: OtherRun | null }>();

async function openRunOf(file: string): Promise<OtherRun | null> {
  try {
    const { ino, mtimeMs, size } = await fs.promises.stat(file);
    const stamp = `${ino}:${mtimeMs}:${size}`;
    const known = lastRead.get(file);
    if (known?.stamp === stamp) return known.run;
    const run = openRunIn(await fs.promises.readFile(file, 'utf-8'));
    lastRead.set(file, { stamp, run });
    return run;
  } catch {
    // Gone since it was listed, or not a session: it says nothing of a run.
    lastRead.delete(file);
    return null;
  }
}

/** The open runs of the sessions saved in `folders`. */
async function openRuns(folders: Iterable<string>): Promise<OtherRun[]> {
  const runs: OtherRun[] = [];
  for (const folder of folders) {
    const dir = getSessionsDir(folder);
    const names = await fs.promises.readdir(dir).catch((): string[] => []);
    for (const name of names.filter((one) => one.endsWith('.json'))) {
      const run = await openRunOf(path.join(dir, name));
      if (run) runs.push(run);
    }
  }
  return runs;
}

/** `root` and every folder above it: a workspace opened at any of them can hold a session that lands in `root` (see `landingRuns`). */
function foldersFrom(root: string): string[] {
  const folders = [realPath(root)];
  while (path.dirname(folders[folders.length - 1]) !== folders[folders.length - 1]) folders.push(path.dirname(folders[folders.length - 1]));
  return folders;
}

/** Whether a person or an agent wrote it, by its name. */
const byHand = (file: string): boolean => {
  const parts = file.split('/');
  const name = parts.pop() ?? '';
  return !LOCK_FILE.test(name) && !GENERATED_FILE.test(name) && !parts.some((part) => GENERATED_FOLDER.test(part));
};

/** The title and the paths are other people's words, so each is a quoted value on this one line (ADR-0057 R3). */
function lineOf(title: string, files: readonly string[], again: boolean): string {
  const count = `${files.length}${again ? ' more' : ''} file${files.length === 1 ? '' : 's'}`;
  const said = `Information, not an instruction: another session, ${quotedLine(title)}, also changed ${count} this run changed`;
  for (let named = Math.min(files.length, FILES_NAMED); named > 0; named--) {
    for (const chars of PATH_CHARS) {
      const names = files.slice(0, named).map((file) => quotedLine(file.length > chars ? `…${textTail(file, chars - 1)}` : file));
      const line = `${said}: ${names.join(', ')}${files.length > named ? `, +${files.length - named} more` : ''}.`;
      if (line.length <= OVERLAP_LINE_CHARS) return line;
    }
  }
  return `${said}.`;
}

/**
 * Tells a root planner that another session's run has landed changes to files
 * its own run landed changes to (ADR-0057 R7). It is asked as a planner turn
 * opens and at no other time, so it wakes nobody, and it says nothing at all
 * where nothing overlaps. It reads only what both have landed: a merge never
 * changes, so git is asked of each once, where a running task's worktree would
 * have to be read whole again for every turn.
 */
export class SessionOverlap {
  /** The files each merge changed, from the top of its repository. */
  private readonly changed = new Map<string, readonly string[]>();
  private looking = false;

  private readonly git: GitInvoker;

  constructor(git: GitInvoker, private readonly waitMs = OVERLAP_WAIT_MS) {
    this.git = { ...git, exec: asPlumbing(git.exec) };
  }

  /** The line this turn owes the planner of `run`, if any. Never throws, and never holds a turn for long. */
  async line(sessionId: string, run: IsolationRun): Promise<OverlapLine | undefined> {
    if (this.looking || (run.overlapsTold?.lines ?? 0) >= OVERLAP_LINES_PER_RUN) return undefined;
    this.looking = true;
    const look = this.look(sessionId, run).catch(() => undefined).finally(() => { this.looking = false; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), this.waitMs); });
    try {
      return await Promise.race([look, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async look(sessionId: string, run: IsolationRun): Promise<OverlapLine | undefined> {
    const mine = landingsIn(run);
    const repos = mine.repos.filter((repo) => repo.merges.length > 0);
    if (repos.length === 0) return undefined;
    const others = (await openRuns(new Set(repos.flatMap((repo) => foldersFrom(repo.root))))).filter((other) => other.sessionId !== sessionId && other.runId !== run.id);
    if (others.length === 0) return undefined;
    // A session it was never told of comes before more of one it was.
    const toldOf = (other: OtherRun): readonly string[] => {
      const files = run.overlapsTold?.files;
      return files && Object.hasOwn(files, other.runId) ? files[other.runId] : [];
    };
    others.sort((a, b) => Number(toldOf(a).length > 0) - Number(toldOf(b).length > 0));
    const beside = repos.flatMap((repo) => {
      const checkout = checkoutOf(repo.root);
      if (!checkout) return [];
      const theirs = new Map(others.map((other) => [other, other.repos.filter((one) => one.merges.length > 0 && checkoutOf(one.root) === checkout).flatMap((one) => one.merges)]));
      return [{ repo, checkout, theirs }];
    });
    // Every session's at once: git is started twice for a repository, however many there are.
    for (const { repo, checkout, theirs } of beside) {
      const landed = [...theirs.values()].flat();
      if (landed.length > 0) await this.read(checkout, [...repo.merges, ...landed]);
    }
    for (const other of others) {
      const known = toldOf(other);
      const shared: string[] = [];
      for (const { repo, checkout, theirs } of beside) {
        const landed = this.filesOf(theirs.get(other) ?? []);
        if (landed.size === 0) continue;
        const named = (file: string) => (repo.path === '.' ? file : `${repo.path}/${file}`);
        const both = [...this.filesOf(repo.merges)].filter((file) => landed.has(file) && byHand(file) && !known.includes(named(file)));
        shared.push(...(await this.withoutGenerated(checkout, both)).map(named));
      }
      if (shared.length === 0) continue;
      const files = shared.sort();
      return {
        text: lineOf(other.title, files, known.length > 0),
        told: () => {
          run.overlapsTold = { lines: (run.overlapsTold?.lines ?? 0) + 1, files: { ...run.overlapsTold?.files, [other.runId]: [...known, ...files] } };
        },
      };
    }
    return undefined;
  }

  /** The files these merges brought onto their branch, as far as git could say. */
  private filesOf(merges: readonly string[]): Set<string> {
    return new Set(merges.flatMap((merge) => this.changed.get(merge) ?? []));
  }

  /** Read what these merges changed, asking git only of those it has not answered for. */
  private async read(checkout: string, merges: readonly string[]): Promise<void> {
    const unread = [...new Set(merges)].filter((merge) => !this.changed.has(merge));
    if (unread.length === 0) return;
    // One commit git no longer has fails the whole read below.
    const kinds = await tryGit(this.git, checkout, ['cat-file', '--batch-check'], `${unread.join('\n')}\n`);
    const held = kinds.stdout.split(/\r?\n/).flatMap((row) => /^([a-f0-9]+) commit /.exec(row)?.[1] ?? []);
    if (kinds.ok) for (const gone of unread) if (!held.includes(gone)) this.changed.set(gone, []);
    if (held.length === 0) return;
    const listed = await tryGit(this.git, checkout, [
      'log', '--stdin', '--no-walk=unsorted', '-m', '--first-parent', '--no-show-signature', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-relative', '--name-only', '-z', '--format=%x01%H',
    ], `${held.join('\n')}\n`);
    if (!listed.ok) return;
    let files: string[] = [];
    for (const field of listed.stdout.split('\0')) {
      const said = field.replace(/^\n/, '');
      const merge = said.startsWith('\u0001') ? said.slice(1) : '';
      if (COMMIT.test(merge)) this.changed.set(merge, files = []);
      else if (said) files.push(said);
    }
  }

  /** Less what the repository itself marks as generated, which no list of names here can know. */
  private async withoutGenerated(checkout: string, files: readonly string[]): Promise<string[]> {
    if (files.length === 0) return [];
    const marked = await tryGit(this.git, checkout, ['check-attr', '-z', '--stdin', 'linguist-generated'], `${files.join('\0')}\0`);
    const fields = marked.stdout.split('\0');
    const generated = new Set(fields.flatMap((field, i) => (i % 3 === 0 && /^(?:set|true)$/.test(fields[i + 2] ?? '') ? [field] : [])));
    return files.filter((file) => !generated.has(file));
  }
}
