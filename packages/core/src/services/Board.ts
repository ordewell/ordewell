import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { BOARD_LIMITS, BOARD_REF, boardEntryLines, boardMapLines, boardRef, contestedKeys, namedFew, parseBoardPage, PASSED_UP, passedUpLine, parseBoardRef, pinChanges, pinChars, pinLines, pinReachLine, pinsBefore, says, standingPins, type BoardAuthor, type BoardDraft, type BoardEntry, type BoardFile, type BoardMarks, type BoardPost, type PinReach } from '../models/Board';
import type { CheckWord } from '../models/Delegation';
import type { DecisionRecordEntry } from '../models/Task';
import { isWithin, parentPath, type NodePath } from '../models/TreeEvent';
import { live } from './decisionRecord';
import type { McpToolReply } from './mcp/tools';
import { escapeRegex } from './symbolPatterns';
import { allowedPath } from './taskDiffRead';

/** Where the board's `file` evidence is compared (ADR-0057 R9). */
export interface BoardGit {
  /** The branch this node's plan lands on; undefined with no run yet. */
  branch(): string | undefined;
  /** The blob `file` holds on `branch`: null where it holds none, undefined where the branch cannot be read. */
  blob(branch: string, file: string): Promise<string | null | undefined>;
}

/** The log's side of a board. */
export interface BoardLog {
  post(node: NodePath, draft: BoardDraft): BoardEntry | null;
  board(node: NodePath): readonly BoardEntry[];
  /** The same for a node under this one, or none where the tree has no such node. */
  boardBelow?(node: NodePath): readonly BoardEntry[];
  /** The pins above it `node`'s planner was told, by reference (R12). */
  pinsTold(node: NodePath): ReadonlySet<string>;
  tellPins(node: NodePath, refs: readonly string[]): void;
  /** Every plan ever opened under `node`. */
  below(node: NodePath): readonly { path: NodePath; sessionId: string; taskId?: string; open: boolean }[];
}

export interface NodeBoardDeps {
  log: BoardLog;
  node: NodePath;
  git: BoardGit;
  /** What this plan's checks read and run: what no pin may hold (R10). */
  checks?(): readonly CheckWord[];
}

/** The blob of a file where its author works, as git would name it; undefined for what cannot be read, which goes unpinned. */
export type WorkBlobs = (file: string) => Promise<string | undefined>;

/** Past this a file is not read: a claim on it goes unpinned, and is never stale. */
const BLOB_READ_MAX = 16 * 1024 * 1024;

/**
 * The blob of `file` in `cwd`, as git would name it, read with no git: a
 * read-only task's sealed runs may have planted a repository in its worktree
 * (ADR-0046). A file a clean filter rewrites hashes as it stands, so it can read
 * stale once landed, which a scope's being advisory covers.
 */
async function workBlob(cwd: string, file: string): Promise<string | undefined> {
  try {
    const root = await fs.promises.realpath(cwd);
    const full = await fs.promises.realpath(path.join(root, file));
    if (!full.startsWith(`${root}${path.sep}`)) return undefined;
    // A run chose what is at this path: a pipe there would never end the read.
    const stat = await fs.promises.stat(full);
    if (!stat.isFile() || stat.size > BLOB_READ_MAX) return undefined;
    const bytes = await fs.promises.readFile(full);
    return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  } catch {
    return undefined;
  }
}

/** An author's files in a directory of this host. */
export const blobsIn = (cwd: string): WorkBlobs => (file) => workBlob(cwd, file);

/** A running task is told no pin after its start, so its planner tells it. */
const OLD_PIN_HELD = 'A task already running holds to the old one until its own planner has it `read` that pin again.';

/** How a text stands for a match: case and spacing are not what makes a check the same check. */
const folded = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();

/** Shorter than this, a check's prose is too common to say a pin holds it. */
const CHECK_TEXT_MIN = 12;

/** Whether folded text holds a check: a command whole at any length, so `make` is in "run make first" and not in "remake". */
function holdsCheck(said: string, { text, command }: CheckWord): boolean {
  const words = folded(text);
  if (command) return new RegExp(`(?<![\\w-])${escapeRegex(words)}(?![\\w-])`).test(said);
  return words.length >= CHECK_TEXT_MIN && said.includes(words);
}

/**
 * One node's view of the tree's boards (ADR-0057 R8 to R10): it posts to its
 * own, and reads that and its ancestors' by pull. Nothing here wakes anyone, and
 * only a subplanner's own `contract` or `scope_change` is told, to the plan above
 * in one line, so it is no channel between siblings (R7). What is stale or contested
 * is worked out here, as a reader asks, from what the log and git hold.
 */
export class NodeBoard {
  constructor(private readonly deps: NodeBoardDeps) {}

  get node(): NodePath {
    return this.deps.node;
  }

  /** Nearest first: this node, then each ancestor. */
  private chain(): NodePath[] {
    const nodes: NodePath[] = [];
    for (let at: NodePath | null = this.deps.node; at !== null; at = parentPath(at)) nodes.push(at);
    return nodes;
  }

  private readable(): BoardEntry[] {
    return this.chain().flatMap((node) => this.deps.log.board(node));
  }

  /** The file evidence an entry pins, read now: what its author saw and what the branch held. */
  private async pinned(files: readonly string[], work: WorkBlobs | undefined, branch: string | undefined): Promise<BoardFile[]> {
    return Promise.all(files.map(async (file): Promise<BoardFile> => {
      const sha = await work?.(file);
      const tip = branch === undefined ? undefined : await this.deps.git.blob(branch, file);
      return { kind: 'file', path: file, ...(sha ? { sha } : {}), ...(tip ? { tip } : {}) };
    }));
  }

  /** Why this may not be posted, or null. */
  private refusal({ type, title, detail, files, why, replaces }: BoardPost): string | null {
    const unsafe = files?.find((file) => !allowedPath(file));
    if (unsafe !== undefined) return `files: ${JSON.stringify(unsafe)} is not a path in this workspace: give one relative to it, with no "..".`;
    if (type !== 'pin' && type !== 'lift') return replaces === undefined ? null : 'Only a "pin" or a "lift" replaces another entry. Nothing was posted.';
    if (type === 'lift' && replaces === undefined) return `A lift names the pin of yours it ends in "replaces", and why in its title: read "${BOARD_REF}". Nothing was posted.`;
    if (type === 'pin' && !says(why)) return 'A pin needs "why", its reason in a few words: all below are held to it, and only its reason tells them, and you, when it is due to go. Nothing was posted.';
    const standing = standingPins(this.deps.log.board(this.deps.node));
    const replaced = standing.find((pin) => boardRef(pin) === replaces);
    if (replaces !== undefined && !replaced) return `replaces: ${JSON.stringify(replaces)} is no pin that stands on this plan's own board: read "${BOARD_REF}". Nothing was posted.`;
    if (replaced?.said) return `${replaces} is the user's own words, which no pin replaces: it ends as your decision record closes ${replaced.said}. Nothing was posted.`;
    const held = standing.filter((pin) => !pin.said && pin !== replaced).reduce((sum, pin) => sum + pinChars(pin), 0);
    const asked = pinChars({ title, why, ...(detail !== undefined ? { detail } : {}) });
    if (type === 'pin' && held + asked > BOARD_LIMITS.pinChars) {
      return `Every plan and task below is told each pin whole, so a board's pins stop at ${BOARD_LIMITS.pinChars} characters: those standing hold ${held} and this one is ${asked}. Shorten it, or give "replaces" with a pin it takes the place of. Nothing was posted.`;
    }
    const said = [folded(`${title}\n${detail ?? ''}`), folded(why ?? '')];
    return (this.deps.checks?.() ?? []).some((check) => said.some((text) => holdsCheck(text, check)))
      ? 'A check never goes in a pin or a lift: both reach the tasks a check judges, and a check they can read is one they can pass without the work. Nothing was posted.'
      : null;
  }

  /** `tellAbove`: a subplanner's own post, whose changes of scope or of a shared interface its parent hears of. `work` reads where the author works: its files are pinned from there (R9). */
  async post(entry: BoardPost, by: Omit<BoardAuthor, 'node'>, work?: WorkBlobs, tellAbove?: (line: string) => void): Promise<McpToolReply> {
    const refused = this.refusal(entry);
    if (refused) return { text: refused, isError: true };
    // Named one by one: what only Ordewell writes, `said` first, is never taken from an author.
    const { type, title, detail, key, value, why, replaces, files } = entry;
    const branch = this.deps.git.branch();
    const draft: BoardDraft = {
      type: type === 'lift' ? 'pin' : type, title,
      ...(detail !== undefined ? { detail } : {}), ...(key !== undefined ? { key } : {}), ...(value !== undefined ? { value } : {}),
      ...(why !== undefined ? { why } : {}), ...(replaces !== undefined ? { replaces } : {}), ...(type === 'lift' ? { ends: true } : {}),
      by: { ...by, node: this.deps.node },
      ...(files?.length ? { files: await this.pinned(files, work, branch), ...(branch ? { branch } : {}) } : {}),
    };
    const posted = this.deps.log.post(this.deps.node, draft);
    if (!posted) return { text: `This board is full, at ${BOARD_LIMITS.entries} entries: nothing was posted.`, isError: true };
    if (posted.ends) return { text: this.lifted(posted) };
    if (posted.type === 'pin') return { text: `Posted ${boardRef(posted)}. ${this.reaching(posted)}` };
    if (tellAbove && PASSED_UP.has(posted.type)) {
      tellAbove(passedUpLine(posted));
      return { text: `Posted ${boardRef(posted)}. The plan above reads its title in one line on its next turn, which this does not open.` };
    }
    return { text: `Posted ${boardRef(posted)}. Nobody was told: it waits for whoever reads the board.` };
  }

  /** Whom a pin of this board has reached of the plans below, and who runs without it (R12). */
  private reach(pin: BoardEntry): PinReach {
    const ref = boardRef(pin);
    const below = this.childrenBelow().map((node) => ({ ...node, told: this.deps.log.pinsTold(node.path).has(ref) }));
    const paths = (of: typeof below) => of.map((node) => node.path);
    return { told: paths(below.filter(({ told }) => told)), waiting: paths(below.filter(({ told, open }) => open && !told)), ended: paths(below.filter(({ told, open }) => !open && !told)) };
  }

  /** Each child plan under this node by its newest opening: a Continue opens another node for the same child (ADR-0055 D17). */
  private childrenBelow(): ReturnType<BoardLog['below']> {
    return [...new Map(this.deps.log.below(this.deps.node).map((node) => [node.sessionId, node])).values()];
  }

  /** What its author is answered of a pin it lifted: who still holds to it. */
  private lifted({ replaces = '' }: BoardEntry): string {
    const refs = pinsBefore(this.deps.log.board(this.deps.node), replaces);
    const told = this.childrenBelow().filter(({ path: node, open }) => open && refs.some((ref) => this.deps.log.pinsTold(node).has(ref))).map((node) => node.path);
    const running = told.length === 0 ? '' : ` Running now: ${namedFew(told)}. Each reads so with its planner's next turn, which this does not open, and before it can report done.`;
    return `${replaces} binds nothing below from now on.${running} ${OLD_PIN_HELD}`;
  }

  /** What its author is answered: how it gets there, since nothing here wakes anyone. */
  private reaching(pin: BoardEntry): string {
    const { waiting } = this.reach(pin);
    const later = `Each plan${pin.said ? '' : ' and task'} that starts below is told it.${pin.replaces && !pin.said ? ` ${OLD_PIN_HELD}` : ''}`;
    return waiting.length === 0 ? `${later} No plan below runs now.`
      : `${later} Running now: ${namedFew(waiting)}. Each reads it with its planner's next turn, which this does not open, and before it can report done; until then its new tasks are told it. If one must change course now, send it a message. Read "${boardRef(pin)}" to see who has read it.`;
  }

  /**
   * The user's words as this node's decision record holds them, kept as pins of
   * this board (R12): a constraint that stands and is not here is posted, and one
   * closed there ends here. Nothing else posts a pin as the user's. Idempotent,
   * so it is called wherever the record may have moved; answers what it changed.
   */
  holdUserWords(record: readonly DecisionRecordEntry[]): string[] {
    const { log, node } = this.deps;
    const constraints = record.filter((entry) => entry.kind === 'constraint');
    const standing = new Map(live(constraints).map((entry) => [entry.id, entry]));
    const same = (pin: BoardEntry) => standing.get(pin.said ?? '')?.text === pin.title;
    const said = standingPins(log.board(node)).filter((pin) => pin.said);
    const posted: BoardEntry[] = [];
    const post = (draft: Pick<BoardDraft, 'title' | 'said' | 'replaces' | 'ends'>) => {
      const entry = log.post(node, { type: 'pin', by: { node }, ...draft });
      if (entry) posted.push(entry);
    };
    const held = new Set(said.filter(same).map((pin) => pin.said));
    const replaced = new Set<BoardEntry>();
    for (const entry of standing.values()) {
      if (held.has(entry.id)) continue;
      // What it supersedes, through any constraint that came and went between.
      const before = new Set([entry.id]);
      for (let at = entry.supersedes; at !== undefined && !before.has(at); at = constraints.find(({ id }) => id === at)?.supersedes) before.add(at);
      const old = said.find((pin) => !same(pin) && !replaced.has(pin) && before.has(pin.said ?? ''));
      if (old) replaced.add(old);
      post({ title: entry.text, said: entry.id, ...(old ? { replaces: boardRef(old) } : {}) });
    }
    for (const pin of said) {
      if (same(pin) || replaced.has(pin)) continue;
      const closed = constraints.find(({ id, text }) => id === pin.said && text === pin.title);
      post({ title: closed?.retired?.reason ?? 'The message that said it was taken back.', replaces: boardRef(pin), ends: true });
    }
    return posted.map((entry) => (entry.ends ? `${entry.replaces} binds the plans below no more.` : `${entry.said} binds the plans below, as ${boardRef(entry)}. ${this.reaching(entry)}`));
  }

  /**
   * What the context of this node's planner does not hold of what binds it: the
   * pins on the boards above, nearest first (R12). `held` is a `state` it was
   * brought to. `unheard` is when the newest it never read, in any context, was
   * decided, and `endedWithout` the delegated tasks of its plan whose child ended
   * without one.
   */
  above(held: ReadonlySet<string>): { lines: string[]; standing: string[]; state: string[]; unheard?: string; endedWithout: string[] } {
    const { log, node } = this.deps;
    const heard = log.pinsTold(node);
    const { fresh, ...changed } = pinChanges(this.chain().slice(1).flatMap((above) => log.board(above)), held, heard);
    const news = fresh.filter((pin) => !heard.has(boardRef(pin)));
    const unheard = news.map(({ at }) => at).sort().at(-1);
    const endedWithout = news.length === 0 ? [] : this.childrenBelow()
      .filter((child) => !child.open && parentPath(child.path) === node && news.some((pin) => !log.pinsTold(child.path).has(boardRef(pin))))
      .flatMap((child) => child.taskId ?? []);
    return { ...changed, endedWithout, ...(unheard ? { unheard } : {}) };
  }

  /** This node's planner read these pins of the boards above it. */
  heardPins(refs: readonly string[]): void {
    this.deps.log.tellPins(this.deps.node, refs);
  }

  /** Whether a pinned file has moved past what its entry was written on. */
  private async stale(entry: BoardEntry, blobs: Map<string, Promise<string | null | undefined>>): Promise<boolean> {
    const { branch, files } = entry;
    if (!branch || !files) return false;
    for (const { path: file, sha, tip } of files) {
      if (sha === undefined && tip === undefined) continue;
      const at = `${branch}\0${file}`;
      const read = blobs.get(at) ?? this.deps.git.blob(branch, file);
      blobs.set(at, read);
      const now = await read;
      if (now === undefined) continue;
      // Still what the branch held, or what its author wrote: nothing else has moved it, landed or not.
      if ((now ?? undefined) !== tip && now !== sha) return true;
    }
    return false;
  }

  private async marked(entries: readonly BoardEntry[], among: readonly BoardEntry[] = this.readable()): Promise<{ entry: BoardEntry; marks: BoardMarks }[]> {
    const contested = contestedKeys(this.readable());
    const standing = new Set(standingPins(among));
    const blobs = new Map<string, Promise<string | null | undefined>>();
    return Promise.all(entries.map(async (entry) => ({
      entry,
      marks: { stale: await this.stale(entry, blobs), contested: entry.key !== undefined && contested.has(entry.key), over: entry.type === 'pin' && !standing.has(entry) },
    })));
  }

  /** `read` of `board`, of a later page of its map, or of one entry by its reference. Entries are only ever added, so a page that moves repeats one and loses none. */
  async read(written: string): Promise<McpToolReply> {
    const from = parseBoardPage(written);
    if (from !== null) {
      const all = this.readable();
      return { text: boardMapLines(this.chain(), await this.marked(all.slice(from - 1, from - 1 + BOARD_LIMITS.mapped)), from, all.length).join('\n') };
    }
    const ref = parseBoardRef(written);
    // One entry of a board below is read by the reference that rose here; the map stays this node's and those above.
    const held = ref && isWithin(ref.node, this.node) && ref.node !== this.node ? this.deps.log.boardBelow?.(ref.node) ?? [] : this.readable();
    const entry = ref && held.find((one) => one.node === ref.node && one.id === ref.id);
    if (!entry) return { text: `${JSON.stringify(written)} names no entry of this board or the boards above it: read "${BOARD_REF}" for what they hold.`, isError: true };
    const [{ marks }] = await this.marked([entry], held || undefined);
    const reach = entry.type === 'pin' && !marks.over && this.deps.log.board(this.deps.node).includes(entry) ? [pinReachLine(this.reach(entry))] : [];
    return { text: [...boardEntryLines(entry, marks), ...reach].join('\n') };
  }

  /**
   * The pins a task of this node is told as it starts (R10). The user's words
   * are its planner's to write into its prompt, so it is told only those its
   * planner has not read yet: none, but for one that came since its last turn.
   */
  pins(): string[] {
    const { log, node } = this.deps;
    const own = log.board(node);
    const told = log.pinsTold(node);
    return pinLines(standingPins(this.readable()).filter((pin) => !pin.said || !(own.includes(pin) || told.has(boardRef(pin)))));
  }

  /**
   * A delegated task's `contract`s for what it provides, onto this board as it
   * lands (R6), which is how a sibling reads them: a node reads its ancestors'
   * boards and never another's. Each keeps its author, and is read again against
   * the branch it has landed on. Only what the plan declared rises, and only once.
   */
  async raise(from: readonly BoardEntry[], provides: readonly string[]): Promise<void> {
    const branch = this.deps.git.branch();
    const held = this.deps.log.board(this.deps.node);
    for (const entry of from) {
      if (entry.type !== 'contract' || entry.key === undefined || !provides.includes(entry.key)) continue;
      if (held.some(({ raisedFrom }) => raisedFrom?.node === entry.node && raisedFrom.id === entry.id)) continue;
      const { type, title, detail, key, value, by, files } = entry;
      const repinned = files && await Promise.all(files.map(async (file) => {
        const tip = branch === undefined ? undefined : await this.deps.git.blob(branch, file.path);
        return { ...file, ...(tip ? { tip } : {}) };
      }));
      this.deps.log.post(this.deps.node, {
        type, title, key, by,
        ...(detail !== undefined ? { detail } : {}),
        ...(value !== undefined ? { value } : {}),
        raisedFrom: { node: entry.node, id: entry.id },
        ...(repinned ? { files: repinned, ...(branch ? { branch } : {}) } : {}),
      });
    }
  }
}
