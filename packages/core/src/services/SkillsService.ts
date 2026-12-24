import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { STATE_DIR } from '../utils/fsHelpers';
import { SELF_REPO } from './isolationRecord';
import { globalDataDir } from '../utils/globalDataDir';
import { builtinSkillsDir } from './builtinSkills';
import { isSkillName } from '../models/Task';
import { workspaceRepoGroup } from './repoGroup';

export const BUILTIN_SKILL_NAMES = ['grilling', 'to-spec', 'improve-codebase-architecture', 'tdd', 'diagnose', 'explore', 'land-pr'] as const;

/** Built-in skills that were renamed/removed; their stale seeds are pruned from ~/.ordewell/skills. */
export const RETIRED_BUILTIN_SKILL_NAMES = ['grill-me'] as const;

/**
 * SKILL.md hashes of superseded built-ins, for installs seeded before the
 * seed manifest existed: without a recorded hash, an unedited old seed is
 * indistinguishable from a user's edit. Seeds written from now on are tracked
 * by the manifest, so a new built-in revision never needs an entry here.
 */
const PRIOR_BUILTIN_HASHES: Readonly<Record<string, readonly string[]>> = {
  grilling: ['d5d4cb8589fbb4a0f3296bae15033f2297ef682aaf5615a3dee258451f96e5c3'],
  'improve-codebase-architecture': ['b5154b5e3baca9a5f244634453e83706d742011c31163648c2b8395a2524dd9c'],
};

const SEED_MANIFEST = '.seeded.json';

export interface SkillMetadata {
  name: string;
  description: string;
  disableModelInvocation?: boolean;
}

/** Who a skill is for: the planner's conversation, or a runner's task prompt. */
export type SkillAppliesTo = 'planner' | 'task';

/** `global` is ~/.ordewell/skills/ (built-in seeds included); `workspace` is a `.ordewell/skills/` of the workspace's (see {@link workspaceSkillRoots}). */
export type SkillSource = 'global' | 'workspace';

export interface SkillInfo {
  name: string;
  description: string;
  metadata: SkillMetadata;
  /** Full content of SKILL.md with frontmatter stripped */
  content: string;
  /** Absolute path to the SKILL.md file */
  path: string;
  source: SkillSource;
  /** Frontmatter `applies-to`; absent or unrecognised reads as `planner`. */
  appliesTo: SkillAppliesTo;
  /** False when frontmatter sets `disable-model-invocation: true`. */
  modelInvocable: boolean;
  /** Frontmatter `user-invocable`; false makes the skill model-only. */
  userInvocable: boolean;
}

/** A workspace skill hidden because a global skill, or a workspace one read before it, has the same name. */
export interface ShadowedSkill {
  skill: SkillInfo;
  shadowedBy: SkillInfo;
}

/**
 * The most words a skill body may have. A skill's body is put whole into a
 * runner's prompt or the planner's context, so one large skill bloats every
 * task it is attached to.
 * An oversize skill is refused wherever it would be used, never truncated.
 */
export const SKILL_WORD_CAP = 2000;

export function skillWords(skill: Pick<SkillInfo, 'content'>): number {
  return skill.content.split(/\s+/).filter(Boolean).length;
}

/** Why a skill cannot be used, or undefined when its body is within {@link SKILL_WORD_CAP}. */
export function skillTooLarge(skill: Pick<SkillInfo, 'name' | 'content'>): string | undefined {
  const words = skillWords(skill);
  return words > SKILL_WORD_CAP ? `"${skill.name}" is ${words} words, over the ${SKILL_WORD_CAP}-word cap for a skill; shorten it` : undefined;
}

/**
 * A skills-folder entry that is listed nowhere: a name no skill can have (`/name`,
 * a plan and a spawn all use the folder name), or a link that leads nowhere.
 */
export interface InvalidSkill {
  name: string;
  /** Absolute path to the folder's SKILL.md. */
  path: string;
  source: SkillSource;
  reason: string;
}

export const INVALID_SKILL_NAME_REASON = 'not a valid skill name: lowercase letters, digits, "-" and "_", starting with a letter or digit';

/** A skills folder's catalog: what wins, what a winner hides, and the folders skipped for their name. */
export interface SkillCatalog {
  skills: SkillInfo[];
  shadowed: ShadowedSkill[];
  invalid: InvalidSkill[];
}

interface Frontmatter {
  name?: string;
  description?: string;
  'disable-model-invocation'?: boolean;
  'user-invocable'?: boolean;
  'applies-to'?: string;
}

/**
 * A SKILL.md's text with what an editor or a checkout may add stripped: a
 * UTF-8 BOM, and the CRLF line ends git's autocrlf gives a committed skill on
 * Windows — either one would hide the frontmatter.
 */
function readSkillText(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

/**
 * A frontmatter scalar as YAML reads the common cases: a quoted value is
 * what is inside its quotes, `''` and `\"` unescaped, and an unquoted one
 * ends before ` # comment`.
 */
function scalar(raw: string): string {
  const value = raw.trim();
  const single = /^'((?:[^']|'')*)'/.exec(value);
  if (single) return single[1].replace(/''/g, "'");
  const double = /^"((?:[^"\\]|\\.)*)"/.exec(value);
  if (double) return double[1].replace(/\\(["\\])/g, '$1');
  return value.replace(/\s+#.*$/, '');
}

/** YAML 1.1's spellings of a boolean, any case; undefined for anything else. */
function boolean(value: string): boolean | undefined {
  const lower = value.toLowerCase();
  if (lower === 'true' || lower === 'yes' || lower === 'on') return true;
  if (lower === 'false' || lower === 'no' || lower === 'off') return false;
  return undefined;
}

/** What a block scalar opens with: `>` or `|`, its indicators, and maybe a comment. */
const BLOCK_SCALAR = /^[|>][-+\d]{0,2}(?:\s+#.*)?$/;

const TEXT_FIELDS = ['name', 'description', 'applies-to'] as const;
const FLAG_FIELDS = ['disable-model-invocation', 'user-invocable'] as const;
const FIELD_LINE = new RegExp(`^(?:${[...TEXT_FIELDS, ...FLAG_FIELDS].join('|')})\\s*:(?:\\s|$)`);

/**
 * A value no `key: value` line can belong to: plain text, or a quote or a
 * bracket closed on its own line. An empty value, a block, an open quote or
 * bracket and a tag or an anchor can all have one under them.
 */
const CLOSED_VALUE = /^(?:[^\s'"[{|>&!].*|(?:'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[[{](?:[^[\]{}'"#]|'[^']*'|"(?:[^"\\]|\\.)*")*[\]}])(?:\s+#.*)?)$/;

/**
 * The frontmatter's `key: value` lines and the body after it; null when the file has none.
 * Lines indented under a key belong to its value, joined with spaces since every
 * surface shows a field on one line; a key nested in `metadata` is no field either.
 * A field Ordewell reads, indented by mistake under a finished value, is still a
 * field: read as text, a `disable-model-invocation` there would be lost.
 */
function splitFrontmatter(raw: string): { fields: Map<string, string>; body: string } | null {
  if (!raw.startsWith('---\n')) return null;
  const end = raw.indexOf('\n---', 4);
  if (end === -1) return null;
  const entries: { key: string; indent: number; value: string[]; closed: boolean }[] = [];
  for (const line of raw.slice(4, end).split('\n')) {
    const text = line.trim();
    const indent = line.search(/\S/);
    const open = entries.at(-1);
    if (open && indent > open.indent && !(open.closed && FIELD_LINE.test(text))) {
      // A block's sign may stand on the line under its key.
      if (open.value.length === 1 && open.value[0] === '' && BLOCK_SCALAR.test(text)) { open.value = [text]; continue; }
      // A `#` line is a comment, but text in a block scalar.
      if (!text.startsWith('#') || BLOCK_SCALAR.test(open.value[0])) open.value.push(text);
      continue;
    }
    const idx = text.indexOf(':');
    if (idx === -1) continue;
    const value = text.slice(idx + 1).replace(/^\s+#.*$/, '').trim();
    entries.push({ key: text.slice(0, idx).trim(), indent, value: [value], closed: CLOSED_VALUE.test(value) });
  }
  const fields = new Map(entries.map(({ key, value: [first, ...rest] }) => [key, BLOCK_SCALAR.test(first) ? rest.join(' ') : scalar([first, ...rest].join(' '))]));
  return { fields, body: raw.slice(end + 4).replace(/^\n+/, '') };
}

function parseSkillFile(filePath: string, name: string, source: SkillSource): SkillInfo {
  const raw = readSkillText(filePath);
  const split = splitFrontmatter(raw);
  const frontmatter: Frontmatter = {};
  if (split) {
    const { fields } = split;
    for (const key of TEXT_FIELDS) {
      const value = fields.get(key);
      if (value !== undefined) frontmatter[key] = value;
    }
    for (const key of FLAG_FIELDS) {
      const value = fields.get(key);
      const flag = value === undefined ? undefined : boolean(value);
      if (flag !== undefined) frontmatter[key] = flag;
    }
  }
  const content = split ? split.body : raw;

  const metadata: SkillMetadata = {
    name: frontmatter.name ?? name,
    description: frontmatter.description ?? '',
    ...(frontmatter['disable-model-invocation'] !== undefined
      ? { disableModelInvocation: frontmatter['disable-model-invocation'] }
      : {}),
  };

  return {
    name,
    description: metadata.description,
    metadata,
    content,
    path: filePath,
    source,
    appliesTo: frontmatter['applies-to']?.toLowerCase() === 'task' ? 'task' : 'planner',
    modelInvocable: frontmatter['disable-model-invocation'] !== true,
    userInvocable: frontmatter['user-invocable'] !== false,
  };
}

/** A skill as lookup sees it: one that cannot be read is not there, as the catalog has it ({@link readDir}). */
function readableSkill(filePath: string, name: string, source: SkillSource): SkillInfo | undefined {
  try {
    return parseSkillFile(filePath, name, source);
  } catch {
    return undefined;
  }
}

function copyDirSync(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirSync(srcPath, destPath);
    else fs.copyFileSync(srcPath, destPath);
  }
}

/** Seeding is retried on every read, so one warning per built-in is enough. */
const warnedSeedFailures = new Set<string>();

function warnSeedFailure(name: string, err: unknown): void {
  if (warnedSeedFailures.has(name)) return;
  warnedSeedFailures.add(name);
  console.warn(`Could not seed built-in skill ${name}; reading it from the package instead: ${String(err)}`);
}

function fileHash(file: string): string | undefined {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return undefined;
  }
}

/**
 * What a skills-folder entry leads to. A link is judged by its target, so a
 * skill folder may live elsewhere. `stat` fails on a link that loops, as on
 * one whose target is gone, and only a skill folder's own SKILL.md is read, so
 * a link back up the tree is never walked.
 */
function followEntry(dir: string, entry: fs.Dirent): 'folder' | 'other' | { unfollowable: string } {
  if (entry.isDirectory()) return 'folder';
  if (!entry.isSymbolicLink()) return 'other';
  try {
    return fs.statSync(path.join(dir, entry.name)).isDirectory() ? 'folder' : 'other';
  } catch (err) {
    return { unfollowable: errorCode(err) };
  }
}

function errorCode(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? String(err);
}

function isLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function unfollowableReason(code: string): string {
  return `symlink cannot be followed (${code}): its target is missing or unreadable, or the link loops`;
}

/**
 * Why `file`, which was to be opened and could not be, is reported; undefined
 * when nothing is there at all, which is no fault: no skills folder, or a
 * folder that is no skill's.
 */
function brokenReason(file: string, err: unknown): string | undefined {
  const code = errorCode(err);
  if (isLink(file)) return unfollowableReason(code);
  return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : `cannot be read (${code})`;
}

function readDir(dir: string, source: SkillSource): { skills: SkillInfo[]; invalid: InvalidSkill[] } {
  const skills: SkillInfo[] = [];
  const invalid: InvalidSkill[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    const reason = brokenReason(dir, err);
    if (reason) invalid.push({ name: path.basename(dir), path: dir, source, reason });
    return { skills, invalid };
  }
  for (const entry of entries) {
    const kind = followEntry(dir, entry);
    if (kind === 'other') continue;
    const skillFile = path.join(dir, entry.name, 'SKILL.md');
    const skip = (reason: string): void => { invalid.push({ name: entry.name, path: skillFile, source, reason }); };
    if (kind !== 'folder') {
      // A dot name is no skill's: an editor's lock file is a dangling link too.
      if (!entry.name.startsWith('.')) skip(unfollowableReason(kind.unfollowable));
      continue;
    }
    try {
      fs.statSync(skillFile);
    } catch (err) {
      const reason = brokenReason(skillFile, err);
      if (reason && !entry.name.startsWith('.')) skip(reason);
      continue;
    }
    if (!isSkillName(entry.name)) {
      skip(INVALID_SKILL_NAME_REASON);
      continue;
    }
    try {
      skills.push(parseSkillFile(skillFile, entry.name, source));
    } catch (err) {
      skip(`cannot be read (${errorCode(err)})`);
    }
  }
  return { skills, invalid };
}

/**
 * `name`'s SKILL.md in `dir`, matched against the folder names as listed: a
 * case-insensitive filesystem would open `TDD/` for `tdd`, a folder
 * {@link readDir} reports as invalid, and lookup must agree with the catalog.
 */
function skillFileIn(dir: string, name: string): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  if (!entries.some((entry) => entry.name === name && followEntry(dir, entry) === 'folder')) return undefined;
  const skillFile = path.join(dir, name, 'SKILL.md');
  return fs.existsSync(skillFile) ? skillFile : undefined;
}

export function skillsDirOf(root: string): string {
  return path.join(root, STATE_DIR, 'skills');
}

/**
 * The roots whose `.ordewell/skills/` hold a workspace's skills, in the order
 * they win (global wins over all of them). A workspace that is one repository
 * (`.`) reads its own, as checked out at `checkout`. A repo group (ADR-0014)
 * has no repository at its root: the group root's own folder comes first —
 * the user writes it, it is in no repo, so it is always read from the main
 * checkout — then each repo's committed folder as checked out under
 * `checkout`, in layout order.
 */
export function workspaceSkillRoots(workspaceRoot: string, repos: readonly string[], checkout = workspaceRoot): string[] {
  if (repos.length === 0 || repos.includes(SELF_REPO)) return [checkout];
  return [workspaceRoot, ...repos.map((repo) => path.join(checkout, repo))];
}

export class SkillsService {
  private readonly workspaceRoots: readonly string[];

  /** `workspaceRoots` in the order they win, as {@link workspaceSkillRoots} gives them. */
  constructor(workspaceRoots?: string | readonly string[]) {
    this.workspaceRoots = workspaceRoots === undefined ? [] : typeof workspaceRoots === 'string' ? [workspaceRoots] : [...workspaceRoots];
  }

  /**
   * The same global skills, with the workspace ones read from `roots` instead —
   * a task's worktrees, whose `.ordewell/skills/` are their own committed copies.
   */
  forRoot(roots: string | readonly string[]): SkillsService {
    return new SkillsService(roots);
  }

  /** Where {@link findSkill} looks, in the order it looks — global first. */
  searchedDirs(): string[] {
    return [this.globalDir(), ...this.workspaceDirs()];
  }

  private workspaceDirs(): string[] {
    return this.workspaceRoots.map(skillsDirOf);
  }

  private globalDir(): string {
    return path.join(globalDataDir(), 'skills');
  }

  private readSeedManifest(): Record<string, string> {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(this.globalDir(), SEED_MANIFEST), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return Object.fromEntries(
          Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
        );
      }
    } catch {
      // Missing or corrupt: treated as "nothing recorded", which only makes refreshes more conservative.
    }
    return {};
  }

  private recordSeed(name: string, hash: string): void {
    const manifest = this.readSeedManifest();
    if (manifest[name] === hash) return;
    manifest[name] = hash;
    try {
      fs.mkdirSync(this.globalDir(), { recursive: true });
      fs.writeFileSync(path.join(this.globalDir(), SEED_MANIFEST), JSON.stringify(manifest, null, 2));
    } catch (err) {
      console.warn(`Could not record seeded skill ${name}: ${String(err)}`);
    }
  }

  /** A seed the user never edited: safe to replace with a newer built-in. */
  private isUntouchedSeed(name: string, currentHash: string | undefined): boolean {
    if (currentHash === undefined) return false;
    return this.readSeedManifest()[name] === currentHash || (PRIOR_BUILTIN_HASHES[name] ?? []).includes(currentHash);
  }

  private seed(name: string): boolean {
    const dest = path.join(this.globalDir(), name);
    const exists = fs.existsSync(dest);
    let srcDir: string;
    try {
      srcDir = path.join(builtinSkillsDir(), name);
    } catch (err) {
      if (!exists) console.warn(`Could not locate built-in skills dir: ${String(err)}`);
      return false;
    }
    if (!fs.existsSync(srcDir)) {
      if (!exists) console.warn(`Built-in skill not found in package: ${name}`);
      return false;
    }
    const srcHash = fileHash(path.join(srcDir, 'SKILL.md'));
    if (exists) {
      const currentHash = fileHash(path.join(dest, 'SKILL.md'));
      if (currentHash !== undefined && currentHash === srcHash) {
        this.recordSeed(name, currentHash);
        return false;
      }
      if (!this.isUntouchedSeed(name, currentHash)) return false;
    }
    try {
      copyDirSync(srcDir, dest);
    } catch (err) {
      // A read-only home or a full disk must not take the TUI or the planner
      // down: a built-in that cannot be seeded is read from the package instead.
      warnSeedFailure(name, err);
      return false;
    }
    if (srcHash) this.recordSeed(name, srcHash);
    return true;
  }

  /**
   * A built-in read where it ships, for a home that cannot hold the seed. It is
   * reported as `global` because that is the precedence a built-in has — it
   * still shadows a workspace copy of the same name.
   */
  private packagedBuiltin(name: string): SkillInfo | undefined {
    let file: string | undefined;
    try {
      file = skillFileIn(builtinSkillsDir(), name);
    } catch {
      return undefined;
    }
    return file ? readableSkill(file, name, 'global') : undefined;
  }

  seedBuiltinSkill(name: string): boolean {
    return this.seed(name);
  }

  /** Removes a retired built-in's seed from the global dir, but only if it's untouched by the user. */
  private isUnmodifiedRetiredSeed(dir: string, expectedName: string): boolean {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    if (entries.length !== 1 || entries[0].name !== 'SKILL.md' || !entries[0].isFile()) return false;

    let raw: string;
    try {
      raw = readSkillText(path.join(dir, 'SKILL.md'));
    } catch {
      return false;
    }
    return splitFrontmatter(raw)?.fields.get('name') === expectedName;
  }

  private pruneRetired(): void {
    for (const name of RETIRED_BUILTIN_SKILL_NAMES) {
      const dest = path.join(this.globalDir(), name);
      if (!fs.existsSync(dest)) continue;
      if (!this.isUnmodifiedRetiredSeed(dest, name)) continue;
      try {
        fs.rmSync(dest, { recursive: true, force: true });
      } catch (err) {
        console.warn(`Could not prune retired skill ${name}: ${String(err)}`);
      }
    }
  }

  /** A name no skill could have resolves to nothing: it is joined into a path, so `../x` would read outside the skill dirs. */
  findSkill(name: string): SkillInfo | undefined {
    if (!isSkillName(name)) return undefined;
    this.pruneRetired();
    const builtin = (BUILTIN_SKILL_NAMES as readonly string[]).includes(name);
    if (builtin) this.seed(name);
    const read = (dir: string, source: SkillSource): SkillInfo | undefined => {
      const file = skillFileIn(dir, name);
      return file ? readableSkill(file, name, source) : undefined;
    };
    // The seed is only a copy for the user to edit: when it cannot be made,
    // the built-in still resolves, and still outranks a workspace copy.
    const global = read(this.globalDir(), 'global') ?? (builtin ? this.packagedBuiltin(name) : undefined);
    if (global) return global;
    for (const workspaceDir of this.workspaceDirs()) {
      const skill = read(workspaceDir, 'workspace');
      if (skill) return skill;
    }
    return undefined;
  }

  listSkills(): SkillInfo[] {
    return this.catalog().skills;
  }

  /** Workspace skills skipped by `listSkills` and `findSkill` because one that wins has the same name. */
  listShadowed(): ShadowedSkill[] {
    return this.catalog().shadowed;
  }

  /**
   * Global wins a name clash: a repository's committed skill must not be able
   * to silently replace one the user installed, built-ins included. Among
   * workspace folders the first read wins, the same way.
   */
  private catalog(): SkillCatalog {
    this.pruneRetired();
    for (const name of BUILTIN_SKILL_NAMES) this.seed(name);
    return this.readCatalog();
  }

  /**
   * Inspect installed skills without seeding, refreshing or pruning global
   * files. A built-in that is not seeded here still ships with Ordewell, so it
   * is listed at global precedence: this is the catalog the planner uses even
   * on a home that cannot hold the seeds.
   */
  readCatalog(): SkillCatalog {
    const byName = new Map<string, SkillInfo>();
    const global = readDir(this.globalDir(), 'global');
    for (const skill of global.skills) {
      byName.set(skill.name, skill);
    }
    // A read-only home cannot hold the seed, but the built-in is still there
    // in the package, and still outranks a workspace copy of its name.
    for (const name of BUILTIN_SKILL_NAMES) {
      if (byName.has(name)) continue;
      const packaged = this.packagedBuiltin(name);
      if (packaged) byName.set(name, packaged);
    }
    const shadowed: ShadowedSkill[] = [];
    const invalid = [...global.invalid];
    for (const workspaceDir of this.workspaceDirs()) {
      const read = readDir(workspaceDir, 'workspace');
      invalid.push(...read.invalid);
      for (const skill of read.skills) {
        const winner = byName.get(skill.name);
        if (winner) shadowed.push({ skill, shadowedBy: winner });
        else byName.set(skill.name, skill);
      }
    }
    return { skills: [...byName.values()], shadowed, invalid };
  }

  getSkillContent(name: string): string | undefined {
    return this.findSkill(name)?.content;
  }
}

/**
 * The skills a workspace sees outside any task — every listing, picker and
 * catalog before a task worktree exists: global, then the folders a spawn
 * reads (see {@link workspaceSkillRoots}), each repo's as checked out in the
 * workspace. `workspaceRepos` is the setting that names a repo group.
 */
export function createSkillsService(workspaceRoot?: string, workspaceRepos: readonly string[] = []): SkillsService {
  if (workspaceRoot === undefined) return new SkillsService();
  return new SkillsService(workspaceSkillRoots(workspaceRoot, workspaceRepoGroup(workspaceRoot, workspaceRepos)));
}
