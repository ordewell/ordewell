import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomic } from '../utils/fsHelpers';

/**
 * The run's first look at the runner configuration a directory with no base
 * commit holds (ADR-0028), kept on disk with each file's bytes, so that a
 * run at Act can put back a change no brief asked for, and so that the look
 * survives a restart: a run that spans days keeps the baseline it began with
 * rather than taking a new one from whatever a task left before the restart.
 *
 * One JSON file per session, `config-baseline.json` in the directory beside its saved
 * file (`sessionDataDir`), so it goes when the session does, written only once the run
 * acts for the user (see {@link BaselineCopy}):
 * `dirs` maps each directory's absolute path to its files, by the path the
 * check names them by there, each with its SHA-1 and its bytes in base64, or
 * why no copy was kept (`size` past {@link BASELINE_COPY_CAP}, `unreadable`).
 * `accepted` holds, per repository, the configuration a brief named that a
 * worktree's base commit lacks, by its SHA-1 (see TaskStartConfig.accept).
 * `refused` holds, per directory, what a restore could not put back, as the
 * baseline held it (`absent` where it held none): the end of the run keeps
 * these, so the next run's first look does not take the change as its own.
 * `written` maps each configuration file a task's call of the run wrote, by
 * its absolute path, links resolved, to its SHA-1 as that call left it
 * (`absent` for none): what a restore may put back as a task's, while it
 * still holds that (see TaskStartConfig.noteWritten). It goes with the run.
 */

/** A file past this size is compared by its hash alone: its bytes are not kept, so it cannot be restored. */
export const BASELINE_COPY_CAP = 256 * 1024;

/** Why a file's bytes are not in the baseline. */
export type NotKept = 'size' | 'unreadable';

/** One file as the baseline holds it. */
export interface FileState {
  hash: string;
  bytes?: Buffer;
  notKept?: NotKept;
}

interface StoredFile { sha1: string; content?: string; notKept?: NotKept }

interface Stored {
  version: 1;
  dirs: Record<string, Record<string, StoredFile>>;
  accepted: Record<string, Record<string, string>>;
  refused: Record<string, Record<string, StoredFile>>;
  written: Record<string, string>;
}

const empty = (): Stored => ({ version: 1, dirs: {}, accepted: {}, refused: {}, written: {} });

/** The hash a refusal keeps for a file the baseline did not hold. */
export const ABSENT = 'absent';

const toState = (f: StoredFile): FileState => ({
  hash: f.sha1,
  ...(f.content !== undefined ? { bytes: Buffer.from(f.content, 'base64') } : {}),
  ...(f.notKept ? { notKept: f.notKept } : {}),
});

const toStored = (f: FileState): StoredFile => ({
  sha1: f.hash,
  ...(f.bytes ? { content: f.bytes.toString('base64') } : {}),
  ...(f.notKept ? { notKept: f.notKept } : {}),
});

/** Where a session's baseline copy lives, in the directory it keeps beside its saved file (`sessionDataDir`). */
export function baselineCopyFile(sessionDir: string): string {
  return path.join(sessionDir, 'config-baseline.json');
}

/** Where a restore keeps what it took away, beside the copy, by when it did. */
export function displacedDir(file: string, at: Date): string {
  return path.join(path.dirname(file), `${path.basename(file, '.json')}-displaced`, at.toISOString().replace(/[:.]/g, '-'));
}

/**
 * The file, read once and written through. A copy that cannot be read or is
 * not this format is no baseline: the run takes a new one, as it would have
 * before a copy was kept.
 */
export class BaselineCopy {
  private stored: Stored | undefined;

  /**
   * `persists`: whether a copy not yet on disk is written there now. Only a
   * run at Act puts configuration back, so below it the copy stays in memory,
   * as the baseline always was, and the session's files stay as they were;
   * once written, a copy is kept current until the run ends.
   */
  constructor(private readonly file: () => string | undefined, private readonly persists: () => boolean = () => true) {}

  /** Every directory the copy holds a baseline of. */
  dirs(): string[] {
    return Object.keys(this.load()?.dirs ?? {});
  }

  /** The directory's baseline as the copy holds it, if it holds one. */
  dir(dir: string): Map<string, FileState> | undefined {
    const files = this.load()?.dirs[dir];
    return files ? new Map(Object.entries(files).map(([name, f]) => [name, toState(f)])) : undefined;
  }

  /** Keep `dir`'s baseline, in place of any the copy held for it. */
  keepDir(dir: string, files: ReadonlyMap<string, FileState>): void {
    const stored = this.load() ?? empty();
    stored.dirs[dir] = Object.fromEntries([...files].map(([name, f]) => [name, toStored(f)]));
    this.save(stored);
  }

  /** What a restore could not put back in `dir`, each as the baseline held it ({@link ABSENT} for none). */
  refused(dir: string): Map<string, FileState> {
    return new Map(Object.entries(this.load()?.refused[dir] ?? {}).map(([name, f]) => [name, toState(f)]));
  }

  /** Keep `name` refused in `dir`, as the baseline held it, or lift that with undefined. */
  refuse(dir: string, name: string, was: FileState | undefined): void {
    const stored = this.load() ?? empty();
    const files = { ...(stored.refused[dir] ?? {}) };
    if (was) files[name] = toStored(was);
    else delete files[name];
    if (Object.keys(files).length) stored.refused[dir] = files;
    else delete stored.refused[dir];
    this.save(stored);
  }

  accepted(repo: string): Map<string, string> {
    return new Map(Object.entries(this.load()?.accepted[repo] ?? {}));
  }

  keepAccepted(repo: string, accepted: ReadonlyMap<string, string>): void {
    const stored = this.load() ?? empty();
    stored.accepted[repo] = Object.fromEntries(accepted);
    this.save(stored);
  }

  /** What a task's call of the run wrote, by path, each with its hash as the call left it. */
  written(): Map<string, string> {
    return new Map(Object.entries(this.load()?.written ?? {}));
  }

  keepWritten(written: ReadonlyMap<string, string>): void {
    const stored = this.load() ?? empty();
    stored.written = Object.fromEntries(written);
    this.save(stored);
  }

  /** Write a copy held only in memory to disk, once the run {@link persists}. */
  persist(): void {
    const file = this.file();
    if (this.stored && file && this.persists() && !fs.existsSync(file)) this.save(this.stored);
  }

  /** Where a restore keeps what it took away; undefined where nothing is kept on disk. */
  displaced(at: Date): string | undefined {
    const file = this.file();
    return file ? displacedDir(file, at) : undefined;
  }

  /** The run ended: the next run takes its own baseline (ADR-0028), less what a restore refused. */
  drop(): void {
    const refused = this.load()?.refused ?? {};
    if (Object.keys(refused).length) {
      this.save({ ...empty(), refused });
      return;
    }
    this.stored = undefined;
    const file = this.file();
    if (file) fs.rmSync(file, { force: true });
  }

  private load(): Stored | undefined {
    if (this.stored) return this.stored;
    const file = this.file();
    if (!file) return undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Stored>;
      if (parsed.version !== 1 || typeof parsed.dirs !== 'object' || !parsed.dirs) return undefined;
      this.stored = { version: 1, dirs: parsed.dirs, accepted: parsed.accepted ?? {}, refused: parsed.refused ?? {}, written: parsed.written ?? {} };
      return this.stored;
    } catch {
      return undefined;
    }
  }

  private save(stored: Stored): void {
    this.stored = stored;
    const file = this.file();
    if (!file || (!this.persists() && !fs.existsSync(file))) return;
    try {
      writeFileAtomic(file, JSON.stringify(stored));
    } catch { /* the copy in memory still serves this process; a restart takes a new baseline, as before copies were kept */ }
  }
}
