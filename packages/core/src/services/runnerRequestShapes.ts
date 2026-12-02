import * as fs from 'fs';
import * as path from 'path';

/**
 * The shapes of runner permission request the Act supervisor may allow
 * without a person, and the hard boundary around them.
 *
 * Every request that waited in recorded runs was a shell prompt of a handful
 * of shapes: removing a path, writing a file from a here-document, staging in
 * git, and privileged or inline-script work. The first three are allowed here
 * when what they touch is the task's own (its worktree, its temp folders);
 * everything else is denied with a hint the runner can act on.
 *
 * It fails closed. The command is read by a tokenizer that knows a deliberately
 * small part of the shell: plain words, quotes holding nothing the shell would
 * expand, `>`/`>>` and one quoted here-document. Anything outside that — an
 * operator, an expansion, an escape, a character it does not list — is a
 * denial, never a guess at what the shell would do.
 */

export type RunnerRequestShape = 'remove' | 'write-file' | 'git-index';

export interface RunnerRequest {
  /** The runner's tool name; only a shell tool's request can be read. */
  tool: string;
  /** The shell text the runner asked to run. */
  command: string;
  /**
   * Where the command runs; absolute. Null when the runner did not say: a
   * shell that keeps its directory between calls (Claude Code keeps a `cd`)
   * may be anywhere below where it started, so a relative path cannot be
   * placed and only absolute ones are read.
   */
  cwd: string | null;
  /**
   * The task's own git worktree, or null when the task has none (a non-git
   * folder, an ops task in the user's checkout): there nothing can be undone,
   * so only {@link tempRoots} may be touched.
   */
  worktreeRoot: string | null;
  /** The task's own `mktemp -d` folders, under its temp dir. */
  tempRoots: readonly string[];
}

export interface RunnerRequestVerdict {
  verdict: 'allow' | 'deny';
  /** Set on an allow: which shape it is. */
  shape?: RunnerRequestShape;
  /** For a denial, what the runner can do instead; for an allow, what was allowed. */
  hint: string;
}

/**
 * Where an absolute path really is: every symlink along it followed, its final
 * component included, and a tail that does not exist yet joined as spelled to
 * the real place of its deepest existing ancestor. Undefined when that cannot
 * be told (a loop, a dangling link, an unreadable folder). {@link realpathOnDisk}
 * is the one that reads the disk.
 */
export type Realpath = (abs: string) => string | undefined;

/** The tool names whose request is shell text. */
export const SHELL_TOOLS: readonly string[] = ['Bash', 'bash', 'shell'];

export const HINT_SCRIPT = 'write the script to a file inside the worktree, then run it';
export const HINT_PRIVILEGED = 'run privileged and system-level work (docker --privileged, sysctl, bind mounts) as a script task';
const HINT_ONE_COMMAND = 'send one plain command: no pipes, ;, &&, ||, subshells, newlines or extra redirections';
const HINT_LITERAL = 'spell each path out literally: no variables, globs, ~, =, backslashes or command substitution';
const HINT_ABSOLUTE = 'spell each path as an absolute path: where the shell is now is not known';
const HINT_ASCII = 'spell the command in plain ASCII, with no control characters';
const HINT_TOO_LONG = 'the command is too long to read; write it to a script file inside the worktree';
const HINT_NOT_SHELL = 'only a shell command can be allowed without a person';
const HINT_HEREDOC = "write the file from one here-document with a quoted delimiter (cat > path <<'EOF'), and nothing after its closing line";
const HINT_DOTDOT = 'write the path without `..` after a folder name';
const HINT_ROOT = 'never remove the worktree root, its parents or anything named .git';
const HINT_GIT = 'git index operations (git add, git rm --cached, git restore --staged) are allowed only inside the task\'s own worktree, with no other options';
const HINT_SHAPES = 'not a shape allowed without a person: rm/rmdir of literal paths, writing a file from a quoted here-document, or git index operations in the worktree';

const MAX_COMMAND = 64 * 1024;
const MAX_HEADER = 4096;

/**
 * Characters denied anywhere on the command line, quoted or not. Inside quotes
 * most are literal to the shell, but a rule that holds everywhere has no quoting
 * trick around it, and nothing the allowed shapes need is lost.
 */
const CHAIN = new Set(['|', ';', '&', '(', ')']);
// `=`: zsh (EQUALS, on by default) expands a word starting `=cmd` to that
// command's path on PATH, so `cat > =git` would write outside every root.
const EXPANDS = new Set(['$', '`', '\\', '*', '?', '[', ']', '{', '}', '~', '!', '#', '^', '=']);

const INTERPRETER = /^(?:.*\/)?(?:python[0-9.]*|pypy[0-9.]*|node|nodejs|deno|bun|bash|sh|zsh|dash|ksh|fish|perl|ruby|php|osascript|pwsh|powershell|lua|Rscript|awk|gawk)$/;
const INLINE_FLAG = new Set(['-c', '-e', '-', '--eval', '-p', '--print', '-E', '-r']);
const PRIVILEGED = /^(?:.*\/)?(?:sudo|doas|su|docker|podman|nerdctl|sysctl|mount|umount|nsenter|chroot|unshare|systemctl|launchctl|modprobe|insmod|mknod|setcap)$/;

const deny = (hint: string): RunnerRequestVerdict => ({ verdict: 'deny', hint });

export function classifyRunnerRequest(request: RunnerRequest, realpath: Realpath): RunnerRequestVerdict {
  if (!SHELL_TOOLS.includes(request.tool)) return deny(HINT_NOT_SHELL);
  const { command } = request;
  if (command.length > MAX_COMMAND) return deny(HINT_TOO_LONG);
  const newline = command.indexOf('\n');
  const header = newline < 0 ? command : command.slice(0, newline);
  if (header.length > MAX_HEADER) return deny(HINT_TOO_LONG);

  // The hints that matter most come from the first word alone, before
  // anything that would make the rest unreadable.
  const words = header.trim().split(/[ \t]+/);
  const first = words.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) ?? '';
  if (INTERPRETER.test(first) && (header.includes('<<') || words.some((w) => INLINE_FLAG.has(w)))) return deny(HINT_SCRIPT);
  if (PRIVILEGED.test(first) || words.includes('--privileged')) return deny(HINT_PRIVILEGED);

  if (!/^[\x20-\x7e\t]*$/.test(header)) return deny(HINT_ASCII);
  const lexed = lex(header);
  if (typeof lexed === 'string') return deny(lexed);

  const parts = splitRedirections(lexed);
  if (typeof parts === 'string') return deny(parts);
  const { argv, writes, heredoc } = parts;
  if (heredoc === undefined && newline >= 0) return deny(HINT_ONE_COMMAND);
  if (argv.length === 0) return deny(HINT_SHAPES);

  const ctx = context(request, realpath);
  if (typeof ctx === 'string') return deny(ctx);

  const name = argv[0].text;
  if (name === 'rm' || name === 'rmdir') {
    if (writes.length > 0 || heredoc) return deny(HINT_ONE_COMMAND);
    return remove(name, argv.slice(1).map((w) => w.text), ctx);
  }
  if (name === 'cat' || name === 'tee') return writeFile(name, argv, writes, heredoc, newline < 0 ? '' : command.slice(newline + 1), ctx);
  if (name === 'git') {
    if (writes.length > 0 || heredoc) return deny(HINT_ONE_COMMAND);
    return gitIndex(argv.slice(1).map((w) => w.text), ctx);
  }
  if (INTERPRETER.test(name)) return deny(HINT_SCRIPT);
  return deny(HINT_SHAPES);
}

// --- the tokenizer --------------------------------------------------------

interface Word {
  kind: 'word';
  text: string;
  /** The word was one quoted run and nothing else: what a here-document delimiter must be. */
  wholeQuoted: boolean;
}
type Token = Word | { kind: 'op'; op: '>' | '>>' | '<<' };

function lex(line: string): Token[] | string {
  const tokens: Token[] = [];
  let i = 0;
  const offending = (c: string): string | undefined => {
    if (CHAIN.has(c)) return HINT_ONE_COMMAND;
    if (EXPANDS.has(c)) return HINT_LITERAL;
    return undefined;
  };
  while (i < line.length) {
    const c = line[i];
    if (c === ' ' || c === '\t') { i++; continue; }
    if (c === '>') {
      const op = line[i + 1] === '>' ? '>>' : '>';
      i += op.length;
      if (line[i] === '>' || line[i] === '<') return HINT_ONE_COMMAND;
      tokens.push({ kind: 'op', op });
      continue;
    }
    if (c === '<') {
      // `<`, `<<<`, `<<-` and `<>` are each a redirection none of the shapes needs.
      if (line[i + 1] !== '<' || line[i + 2] === '<' || line[i + 2] === '-' || line[i + 2] === '>') return HINT_ONE_COMMAND;
      i += 2;
      tokens.push({ kind: 'op', op: '<<' });
      continue;
    }
    let text = '';
    let runs = 0;
    let quotedRuns = 0;
    while (i < line.length && line[i] !== ' ' && line[i] !== '\t') {
      const d = line[i];
      // `a>b` and `2>b` read differently to the shell; a redirection must stand apart.
      if (d === '<' || d === '>') return HINT_ONE_COMMAND;
      const bad = offending(d);
      if (bad) return bad;
      runs++;
      if (d === "'" || d === '"') {
        const end = line.indexOf(d, i + 1);
        if (end < 0) return HINT_LITERAL;
        const inner = line.slice(i + 1, end);
        for (const e of inner) {
          const bad = e === '<' || e === '>' ? HINT_ONE_COMMAND : offending(e);
          if (bad) return bad;
        }
        text += inner;
        quotedRuns++;
        i = end + 1;
        continue;
      }
      let j = i;
      while (j < line.length && !' \t\'"<>'.includes(line[j])) {
        const bad = offending(line[j]);
        if (bad) return bad;
        j++;
      }
      text += line.slice(i, j);
      i = j;
    }
    tokens.push({ kind: 'word', text, wholeQuoted: runs === 1 && quotedRuns === 1 });
  }
  return tokens;
}

interface Parts {
  argv: Word[];
  writes: { op: '>' | '>>'; target: Word }[];
  heredoc?: Word;
}

function splitRedirections(tokens: Token[]): Parts | string {
  const parts: Parts = { argv: [], writes: [] };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'word') { parts.argv.push(t); continue; }
    const next = tokens[i + 1];
    if (next?.kind !== 'word') return HINT_ONE_COMMAND;
    i++;
    if (t.op === '<<') {
      if (parts.heredoc) return HINT_HEREDOC;
      parts.heredoc = next;
    } else {
      parts.writes.push({ op: t.op, target: next });
    }
  }
  return parts;
}

// --- where a path lands ---------------------------------------------------

interface Context {
  cwd: string | null;
  worktree: string | null;
  temps: string[];
  realpath: Realpath;
}

function context(request: RunnerRequest, realpath: Realpath): Context | string {
  let cwd: string | null = null;
  if (request.cwd !== null) {
    if (!path.isAbsolute(request.cwd)) return HINT_SHAPES;
    const real = realpath(path.resolve(request.cwd));
    if (real === undefined) return HINT_SHAPES;
    cwd = real;
  }
  const real = (root: string) => (path.isAbsolute(root) ? realpath(path.resolve(root)) : undefined);
  const worktree = request.worktreeRoot === null ? null : real(request.worktreeRoot) ?? null;
  // A worktree that cannot be placed is no worktree: what it would have allowed is denied.
  if (request.worktreeRoot !== null && worktree === null) return HINT_SHAPES;
  const temps = request.tempRoots.map(real).filter((r): r is string => r !== undefined);
  return { cwd, worktree, temps, realpath };
}

/** `child` is `root` or below it; `rel` is the way down. */
function under(root: string, child: string): string | undefined {
  const rel = path.relative(root, child);
  if (rel === '') return rel;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
  return rel;
}

const touchesGit = (rel: string) => rel.split(path.sep).some((s) => s.toLowerCase() === '.git');

/** The real place of a literal operand, or the hint for why it has none. */
function place(operand: string, ctx: Context): string | { hint: string } {
  if (operand === '') return { hint: HINT_LITERAL };
  // Git Bash reads `/c/x` and `/tmp` by its own mounts, which `path` cannot follow.
  if (process.platform === 'win32' && operand.startsWith('/')) return { hint: HINT_LITERAL };
  if (ctx.cwd === null && !path.isAbsolute(operand)) return { hint: HINT_ABSOLUTE };
  // `a/..` is the parent of wherever `a` really leads, so it cannot be
  // normalised by spelling. A leading `..` is safe: the cwd is already real.
  let named = path.isAbsolute(operand);
  for (const seg of operand.split(/[\\/]/)) {
    if (seg === '..' && named) return { hint: HINT_DOTDOT };
    if (seg !== '' && seg !== '.' && seg !== '..') named = true;
  }
  const real = ctx.realpath(ctx.cwd === null ? path.resolve(operand) : path.resolve(ctx.cwd, operand));
  return real ?? { hint: HINT_LITERAL };
}

function outsideHint(ctx: Context): string {
  return ctx.worktree === null
    ? 'with no worktree, only the task\'s own temp folders can be changed without a person'
    : 'only paths inside the task\'s worktree or its own temp folders can be changed without a person';
}

/**
 * Whether the real path `abs` may be removed (`allowRoot` for a temp root
 * itself, which is the throwaway the task made) or written.
 */
function permitted(abs: string, ctx: Context, allowTempRoot: boolean): true | string {
  if (ctx.worktree !== null) {
    const rel = under(ctx.worktree, abs);
    if (rel !== undefined) return rel === '' || touchesGit(rel) ? HINT_ROOT : true;
    if (under(abs, ctx.worktree) !== undefined) return HINT_ROOT;
  }
  for (const temp of ctx.temps) {
    const rel = under(temp, abs);
    if (rel !== undefined && (rel !== '' || allowTempRoot)) return true;
  }
  return outsideHint(ctx);
}

function checkPaths(operands: string[], ctx: Context, allowTempRoot: boolean): string | undefined {
  for (const operand of operands) {
    const abs = place(operand, ctx);
    if (typeof abs !== 'string') return abs.hint;
    const ok = permitted(abs, ctx, allowTempRoot);
    if (ok !== true) return ok;
  }
  return undefined;
}

// --- the shapes -----------------------------------------------------------

const RM_LONG = new Set(['--recursive', '--force', '--dir', '--verbose']);
const RMDIR_OPTIONS = new Set(['-v', '--verbose', '--ignore-fail-on-non-empty']);

/** Options before `--`, operands after it or once one is seen; undefined on an option not listed. */
function options(args: string[], known: (opt: string) => boolean): { opts: string[]; operands: string[] } | undefined {
  const opts: string[] = [];
  const operands: string[] = [];
  let ended = false;
  for (const a of args) {
    if (!ended && a === '--') { ended = true; continue; }
    // Utilities and git alike take an option after an operand, so `-x` is one wherever it stands.
    if (!ended && a.startsWith('-')) {
      if (!known(a)) return undefined;
      opts.push(a);
      continue;
    }
    operands.push(a);
  }
  return { opts, operands };
}

function remove(name: 'rm' | 'rmdir', args: string[], ctx: Context): RunnerRequestVerdict {
  const known = name === 'rm'
    ? (o: string) => /^-[rRfdv]+$/.test(o) || RM_LONG.has(o)
    : (o: string) => RMDIR_OPTIONS.has(o);
  const parsed = options(args, known);
  if (!parsed) return deny(`${name} takes only ${name === 'rm' ? '-r, -f, -d, -v' : '-v'} and -- here`);
  if (parsed.operands.length === 0) return deny(HINT_SHAPES);
  const bad = checkPaths(parsed.operands, ctx, true);
  if (bad) return deny(bad);
  return { verdict: 'allow', shape: 'remove', hint: 'removes literal paths inside the task\'s own folders' };
}

const DELIMITER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function writeFile(
  name: 'cat' | 'tee',
  argv: Word[],
  writes: Parts['writes'],
  heredoc: Word | undefined,
  rest: string,
  ctx: Context,
): RunnerRequestVerdict {
  if (!heredoc) return deny(HINT_SHAPES);
  if (!heredoc.wholeQuoted || !DELIMITER.test(heredoc.text)) return deny(HINT_HEREDOC);
  let target: string;
  if (name === 'cat') {
    if (argv.length !== 1 || writes.length !== 1) return deny(HINT_HEREDOC);
    target = writes[0].target.text;
  } else {
    const args = argv.slice(1).map((w) => w.text);
    const parsed = options(args, (o) => o === '-a' || o === '--append');
    if (!parsed || parsed.operands.length !== 1 || writes.length !== 0) return deny(HINT_HEREDOC);
    target = parsed.operands[0];
  }
  // The body ends at the first line that is the delimiter exactly; whatever
  // follows it would be read as commands.
  const lines = rest.split('\n');
  const end = lines.indexOf(heredoc.text);
  if (end < 0) return deny(HINT_HEREDOC);
  const after = lines.slice(end + 1);
  if (after.length > 1 || (after.length === 1 && after[0] !== '')) return deny(HINT_ONE_COMMAND);
  // The body is data, but a CR or NUL is where the shell and this reader would part ways.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(lines.slice(0, end).join('\n'))) return deny(HINT_ASCII);
  const bad = checkPaths([target], ctx, false);
  if (bad) return deny(bad);
  return { verdict: 'allow', shape: 'write-file', hint: 'writes one file inside the task\'s own folders from a quoted here-document' };
}

const GIT_OPTIONS: Record<string, { known: ReadonlySet<string>; required?: readonly string[] }> = {
  add: { known: new Set(['-A', '--all', '-u', '--update', '-N', '--intent-to-add', '-v', '--verbose']) },
  rm: { known: new Set(['--cached', '-r', '-q', '--quiet']), required: ['--cached'] },
  restore: { known: new Set(['--staged', '-S', '-q', '--quiet']), required: ['--staged', '-S'] },
};

function gitIndex(args: string[], ctx: Context): RunnerRequestVerdict {
  const rule = Object.hasOwn(GIT_OPTIONS, args[0] ?? '') ? GIT_OPTIONS[args[0]] : undefined;
  if (!rule) return deny(HINT_GIT);
  // The index is the task's own only in its own worktree: the user's checkout, or
  // an ops task's, holds staging the person meant.
  if (ctx.worktree === null) return deny(HINT_GIT);
  if (ctx.cwd === null) {
    // Which repository git reads is the shell's to say; with absolute paths
    // named, any other repository refuses them as outside it.
    if (args.slice(1).every((a) => a.startsWith('-'))) return deny(HINT_ABSOLUTE);
  } else {
    const rel = under(ctx.worktree, ctx.cwd);
    if (rel === undefined || touchesGit(rel)) return deny(HINT_GIT);
  }
  const parsed = options(args.slice(1), (o) => rule.known.has(o));
  if (!parsed) return deny(HINT_GIT);
  if (rule.required && !parsed.opts.some((o) => rule.required!.includes(o))) return deny(HINT_GIT);
  if (args[0] !== 'add' && parsed.operands.length === 0) return deny(HINT_GIT);
  for (const spec of parsed.operands) {
    // `:(top)` and friends are pathspec magic, read by git's rules, not a path's.
    if (spec.startsWith(':')) return deny(HINT_GIT);
    const abs = place(spec, ctx);
    if (typeof abs !== 'string') return deny(abs.hint);
    const inside = under(ctx.worktree, abs);
    if (inside === undefined || touchesGit(inside)) return deny(HINT_GIT);
  }
  return { verdict: 'allow', shape: 'git-index', hint: 'changes only the index of the task\'s own worktree' };
}

// --- the disk -------------------------------------------------------------

/**
 * {@link Realpath} on the real disk. A path that does not exist yet is placed
 * by its deepest existing ancestor; a dangling symlink is not, because writing
 * through it creates its target, wherever that is.
 */
export function realpathOnDisk(abs: string): string | undefined {
  let existing = path.resolve(abs);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(existing), ...tail);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
    try {
      fs.lstatSync(existing);
      return undefined;
    } catch {
      // Absent, and not a dangling link: its parent decides.
    }
    const parent = path.dirname(existing);
    if (parent === existing) return undefined;
    tail.unshift(path.basename(existing));
    existing = parent;
  }
}
