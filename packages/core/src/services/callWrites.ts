import { realpathSync } from 'fs';
import * as path from 'path';
import { isGranted, type ApprovalDecision } from '../interfaces/IApproval';

/**
 * The files a runner's tool call, or a request it asked, spells out as ones
 * it writes: what a task is shown to have changed, where a mere mention (a
 * `cat`, a Read, a path in prose) is not. What tells a task's write from the
 * user's own edit of the same file (ADR-0020, ADR-0028), so it errs short:
 * a shape it cannot read writes nothing, and that change stays in doubt.
 */
export interface RunnerCall {
  /** The tool's name, as the runner reports it. */
  name: string;
  /** Its arguments: a tool call's, or a request's input. */
  args?: Record<string, unknown>;
  /** A request's own words of what it runs, read where its input has no command. */
  detail?: string;
  /** Files the runner itself reports the call changes, whatever its name: an ACP call's locations, for one of kind edit, delete or move. */
  edits?: readonly string[];
  /** The runner itself reports the call runs a command, whatever its name: an ACP call of kind execute. */
  shell?: boolean;
}

/** Tools whose path argument is the file they write or edit, across the runners Ordewell drives. */
const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'create', 'write_file', 'edit_file', 'create_file', 'str_replace_editor', 'str_replace_based_edit_tool']);
const PATH_ARGS = ['file_path', 'filePath', 'notebook_path', 'path', 'file'];
const SHELL_TOOLS = new Set(['bash', 'shell', 'local_shell', 'exec_command', 'run_shell_command', 'execute', 'terminal']);
/**
 * Codex reports each file of a patch as its own call, named for the change
 * (`CodexAdapter`'s `changeName`), with `path` relative to where it runs or
 * absolute; a move names both ends, `from → to`.
 */
const FILE_CHANGES = new Set(['add', 'update', 'delete', 'file_change']);
const MOVE = / (?:→|->) /;
/** A patch's own header names each file it adds, updates, deletes or moves to. */
const PATCH_HEADER = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;

/**
 * The absolute paths `call` writes, placed against `cwd` (the request's own
 * absolute `cwd` where it gives one); a relative path with no known place
 * names nothing. Links are resolved, so a write through a worktree's linked
 * `.claude` reads as the checkout file it reaches.
 */
export function callWrites(call: RunnerCall, cwd: string | null): string[] {
  const args = call.args ?? {};
  const own = typeof args.cwd === 'string' && path.isAbsolute(args.cwd) ? args.cwd : cwd;
  const tool = call.name.toLowerCase();
  const spelled: Array<{ at: string | null; file: string }> = [];
  for (const file of call.edits ?? []) spelled.push({ at: own, file });
  if (FILE_CHANGES.has(tool) && typeof args.path === 'string') {
    for (const file of args.path.split(MOVE)) spelled.push({ at: own, file: file.trim() });
  } else if (WRITE_TOOLS.has(tool)) {
    for (const key of PATH_ARGS) if (typeof args[key] === 'string') spelled.push({ at: own, file: args[key] });
    if (Array.isArray(args.edits)) {
      for (const edit of args.edits) if (edit && typeof edit === 'object' && typeof (edit as Record<string, unknown>).file_path === 'string') spelled.push({ at: own, file: (edit as Record<string, string>).file_path });
    }
  }
  for (const value of Object.values(args)) {
    if (typeof value !== 'string') continue;
    for (const match of value.matchAll(PATCH_HEADER)) spelled.push({ at: own, file: match[1].trim() });
  }
  if (call.shell || SHELL_TOOLS.has(tool)) {
    const command = typeof args.command === 'string' ? args.command
      : Array.isArray(args.command) && args.command.every((w) => typeof w === 'string') ? args.command.join(' ')
        // Cline runs a list of command lines.
        : Array.isArray(args.commands) && args.commands.every((c) => typeof c === 'string') ? args.commands.join('\n')
          : call.detail;
    if (command) spelled.push(...shellWrites(command, own));
  }
  const out = new Set<string>();
  for (const { at, file } of spelled) {
    const abs = placed(file, at);
    if (abs) out.add(throughLinks(abs));
  }
  return [...out];
}

/** A session event that says what a call asks to do, whether it was let, or how it ended. */
export type CallEvent =
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown>; edits?: readonly string[]; shell?: true }
  | { type: 'tool_result'; id: string; name: string; success: boolean }
  | { type: 'permission_request'; id: string; name: string; detail: string; input?: Record<string, unknown>; toolUseId?: string; decided?: ApprovalDecision }
  | { type: 'permission_decided'; id: string; decision: ApprovalDecision }
  | { type: 'permission_withdrawn'; id: string };

/**
 * What one attempt's calls are shown to have written, each counted only once
 * it settles: a call at its result, a request once it is allowed. A denied or
 * withdrawn request writes nothing, and neither does the call it was for
 * (its `toolUseId`), whatever that call's result says; a file tool whose call
 * failed wrote nothing, where a shell command that failed may have written
 * before it did. A call with no result yet, or ever, counts nothing: the
 * change stays in doubt, as {@link callWrites} errs.
 */
export class WriteLedger {
  /** Each call's writes, by its id, until its result settles them. */
  private readonly pending = new Map<string, { writes: Set<string>; shell: boolean }>();
  /** Each request still open, with its writes and the call it is for. */
  private readonly asked = new Map<string, { writes: string[]; call?: string; shell: boolean }>();
  /** Calls whose request was denied or withdrawn. */
  private readonly refused = new Set<string>();

  /** The files `event` settles as written, by a call placed against `cwd`; none while the call it is about is still open. */
  note(event: CallEvent, cwd: string | null): string[] {
    switch (event.type) {
      case 'tool_call': {
        const shell = event.shell === true || isShell(event.name);
        this.hold(event.id, callWrites({ name: event.name, args: event.args, shell, ...(event.edits ? { edits: event.edits } : {}) }, cwd), shell);
        return [];
      }
      case 'permission_request': {
        const asked = { writes: callWrites({ name: event.name, args: event.input, detail: event.detail }, cwd), call: event.toolUseId, shell: isShell(event.name) };
        if (event.decided) return this.answered(asked, event.decided);
        this.asked.set(event.id, asked);
        return [];
      }
      case 'permission_decided':
      case 'permission_withdrawn': {
        const asked = this.asked.get(event.id);
        this.asked.delete(event.id);
        if (!asked) return [];
        return this.answered(asked, event.type === 'permission_decided' ? event.decision : { decision: 'deny' });
      }
      case 'tool_result': {
        const call = this.pending.get(event.id);
        this.pending.delete(event.id);
        if (!call || this.refused.has(event.id) || (!event.success && !call.shell)) return [];
        return [...call.writes];
      }
    }
  }

  private answered(asked: { writes: string[]; call?: string; shell: boolean }, decision: ApprovalDecision): string[] {
    if (!isGranted(decision)) {
      if (asked.call !== undefined) this.refused.add(asked.call);
      return [];
    }
    // A request no call is linked to has nothing else to settle it.
    if (asked.call === undefined) return asked.writes;
    this.hold(asked.call, asked.writes, asked.shell);
    return [];
  }

  private hold(id: string, writes: readonly string[], shell: boolean): void {
    const call = this.pending.get(id) ?? { writes: new Set<string>(), shell };
    for (const file of writes) call.writes.add(file);
    call.shell ||= shell;
    this.pending.set(id, call);
  }
}

const isShell = (name: string): boolean => SHELL_TOOLS.has(name.toLowerCase());

/**
 * `abs` with every link on its way resolved, as far as the disk has it: the
 * part that does not exist yet is kept as written below the deepest part
 * that does, so a file a call is about to write compares with the same file
 * once it is there.
 */
export function throughLinks(abs: string): string {
  let head = path.resolve(abs);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync.native(head), ...tail.reverse());
    } catch {
      const up = path.dirname(head);
      if (up === head) return path.resolve(abs);
      tail.push(path.basename(head));
      head = up;
    }
  }
}

function placed(file: string, at: string | null): string | undefined {
  if (!file || /[$`*?~]/.test(file[0]) || file.includes('$')) return undefined;
  if (path.isAbsolute(file)) return file;
  return at === null ? undefined : path.resolve(at, file);
}

/** Words that end a simple command, so the next word starts another. */
const CHAIN = /^(?:&&|\|\||;|\||&|\n)$/;
/** Commands whose every operand is a file they write, remove or create. */
const WRITES_OPERANDS = new Set(['rm', 'rmdir', 'unlink', 'touch', 'truncate', 'mkdir', 'shred', 'tee']);
/** Commands whose last operand is where they write; `mv` also takes each source away. */
const WRITES_TARGET = new Set(['cp', 'mv', 'install', 'ln', 'rsync']);
const WRAPPERS = new Set(['sudo', 'command', 'env', 'nohup', 'time', 'exec', 'doas']);
const GIT_WRITES = new Set(['checkout', 'restore', 'rm', 'mv', 'reset']);
/**
 * Shells whose `-c` (in a cluster, as Codex's `/bin/zsh -lc '…'` runs every
 * command) takes the script to run as its next word, read as a command of its
 * own. Code another interpreter runs (`python -c`, `node -e`) is not read:
 * what it writes no word spells, so its change stays in doubt.
 */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);

/** What a shell command writes, as its words spell it, placed where each `cd` before it left the shell. */
function shellWrites(command: string, cwd: string | null): Array<{ at: string | null; file: string }> {
  const out: Array<{ at: string | null; file: string }> = [];
  let at = cwd;
  for (const words of commands(lex(command))) {
    const files: string[] = [];
    const operands: string[] = [];
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const redirect = /^(?:\d*|&)>>?\|?(.*)$/.exec(word);
      if (redirect) {
        const target = redirect[1] || words[++i];
        if (target && !target.startsWith('&')) files.push(target);
        continue;
      }
      if (/^\d*<.*$/.test(word)) {
        if (word.replace(/^\d*<+/, '') === '') i++;
        continue;
      }
      operands.push(word);
    }
    while (operands.length && (WRAPPERS.has(operands[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(operands[0]))) operands.shift();
    const [name, ...rest] = operands;
    const base = name ? path.basename(name) : '';
    const plain = rest.filter((w) => !w.startsWith('-'));
    const script = SHELLS.has(base) ? rest.findIndex((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w)) : -1;
    if (script !== -1 && rest[script + 1] !== undefined) out.push(...shellWrites(rest[script + 1], at));
    else if (base === 'cd') {
      const to = plain[0];
      at = to ? (path.isAbsolute(to) ? to : at === null ? null : path.resolve(at, to)) : at;
    } else if (WRITES_OPERANDS.has(base)) files.push(...plain);
    else if (WRITES_TARGET.has(base) && plain.length >= 2) {
      const target = plain[plain.length - 1];
      const sources = plain.slice(0, -1);
      files.push(target, ...sources.map((source) => path.join(target, path.basename(source))));
      if (base === 'mv') files.push(...sources);
    } else if ((base === 'sed' || base === 'perl') && rest.some((w) => /^-[a-zA-Z]*i/.test(w) || w.startsWith('--in-place'))) files.push(...plain);
    else if (base === 'dd') files.push(...rest.filter((w) => w.startsWith('of=')).map((w) => w.slice(3)));
    else if (base === 'git' && GIT_WRITES.has(plain[0] ?? '')) files.push(...plain.slice(1));
    else if (base === 'chmod' || base === 'chown') files.push(...plain.slice(1));
    for (const file of files) out.push({ at, file });
  }
  return out;
}

function commands(words: string[]): string[][] {
  const out: string[][] = [[]];
  for (const word of words) {
    if (CHAIN.test(word)) out.push([]);
    else out[out.length - 1].push(word);
  }
  return out.filter((c) => c.length > 0);
}

/**
 * The command's words, quotes taken off; operators stand as words of their
 * own. A heredoc's body is no word at all: it is text its command reads, as
 * `cat > notes.sh <<'EOF'` saves it, so a file it names is not one the call
 * writes. That holds where a shell reads the body as its script too
 * (`bash <<'EOF'`): what that runs stays in doubt, as `python -c` does. A
 * `<<` that opens no heredoc, as a shift in `$((1 << 2))`, still skips the
 * lines after it as a body, which errs short too.
 */
function lex(command: string): string[] {
  const words: string[] = [];
  /** The heredocs the line read so far opens, whose bodies follow it in order. */
  const docs: Heredoc[] = [];
  let word = '';
  let quoted = false;
  const flush = () => {
    if (word || quoted) words.push(word);
    word = '';
    quoted = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'" || c === '"') {
      const end = command.indexOf(c, i + 1);
      if (end === -1) return words;
      word += command.slice(i + 1, end);
      quoted = true;
      i = end;
    } else if (c === '\\' && i + 1 < command.length) {
      word += command[++i];
    } else if (c === '<' && command.startsWith('<<<', i)) {
      // A here-string: its word is read as any other.
      word += '<<<';
      i += 2;
    } else if (c === '<' && command[i + 1] === '<') {
      const doc = heredoc(command, i + 2);
      if (!doc) {
        word += '<<';
        i += 1;
        continue;
      }
      // An fd number before the operator is the redirect's own, as in `0<<EOF`.
      const fd = /^\d+$/.test(word) ? word : '';
      if (!fd) flush();
      words.push(`${fd}<<${doc.delimiter}`);
      word = '';
      quoted = false;
      docs.push(doc);
      i = doc.end - 1;
    } else if (c === ' ' || c === '\t') flush();
    else if (c === '>' && !/^(?:\d*|&|>)$/.test(word) && !word.endsWith('>')) {
      // `echo x>file` writes as `echo x > file` does.
      flush();
      word = c;
    }
    else if (c === '\n' || c === ';' || c === '(' || c === ')') {
      flush();
      words.push(c === '(' || c === ')' ? ';' : c);
      if (c === '\n' && docs.length) i = bodiesEnd(command, i + 1, docs.splice(0)) - 1;
    } else if (c === '&' || c === '|') {
      if (c === '&' && command[i + 1] === '>') {
        word += c;
        continue;
      }
      if (word.endsWith('>')) {
        word += c;
        continue;
      }
      flush();
      const pair = command[i + 1] === c ? c + c : c;
      words.push(pair);
      i += pair.length - 1;
    } else word += c;
  }
  flush();
  return words;
}

/** A heredoc's operator: the line that ends its body, and where the operator's word ends in the command. */
interface Heredoc {
  /** The delimiter, quotes taken off, as the shell compares each line with it. */
  delimiter: string;
  /** `<<-`: each line's leading tabs are stripped, the delimiter's own included. */
  tabs: boolean;
  end: number;
}

/** The heredoc whose `<<` ends just before `start`, if a delimiter word follows it. */
function heredoc(command: string, start: number): Heredoc | undefined {
  let i = start;
  const tabs = command[i] === '-';
  if (tabs) i++;
  while (command[i] === ' ' || command[i] === '\t') i++;
  let delimiter = '';
  let spelled = false;
  for (; i < command.length && !/[\s;&|()<>]/.test(command[i]); i++) {
    const c = command[i];
    spelled = true;
    if (c === "'" || c === '"') {
      const end = command.indexOf(c, i + 1);
      if (end === -1) return undefined;
      delimiter += command.slice(i + 1, end);
      i = end;
    } else if (c === '\\' && i + 1 < command.length) delimiter += command[++i];
    else delimiter += c;
  }
  return spelled ? { delimiter, tabs, end: i } : undefined;
}

/**
 * Where the bodies of `docs`, read in order from `from`, end: past the line
 * that is each one's delimiter, or at the command's end where none is, as
 * the shell takes a body the input ends.
 */
function bodiesEnd(command: string, from: number, docs: readonly Heredoc[]): number {
  let at = from;
  for (const doc of docs) {
    for (let found = false; !found; ) {
      if (at >= command.length) return command.length;
      const nl = command.indexOf('\n', at);
      const end = nl === -1 ? command.length : nl;
      const line = command.slice(at, end);
      found = (doc.tabs ? line.replace(/^\t+/, '') : line) === doc.delimiter;
      at = end + 1;
    }
  }
  return Math.min(at, command.length);
}
