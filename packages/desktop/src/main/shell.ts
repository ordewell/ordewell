import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { realPathOf } from '@ordewell/core';
import { isWindowsPath, remoteJoin } from '@ordewell/core/daemon-client';
import type { ActionResult, RemoteEditorName, ShellTarget } from '../shared/bridge';
import { editorArgs } from './editors/catalog';
import type { EditorChoice } from './editors/EditorChoices';

/**
 * "Open in editor" and "Reveal" for a file of the user's checkout (design W8).
 * A page names a repository and a path from its root, the way the read routes
 * do; this resolves them inside the window's own workspace and refuses
 * anything that leaves it, so the page cannot make main open or reveal a path
 * of its choosing. Electron's calls are injected, so the rules are testable.
 *
 * A folder on another machine is never opened or revealed here (ADR-0084 M10):
 * its one action is a link that has VS Code or Cursor open it over their own
 * Remote-SSH.
 */

export interface ShellActions {
  /** Electron's `shell.openPath`: the OS default (only used where that opens a file as text); resolves to an error text, '' on success. */
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
  /** Starts a program detached; rejects when it cannot start or, unless `watch` is false, stops at once with an error. */
  launch(program: string, args: string[], options?: { watch?: boolean }): Promise<void>;
  /** Hands a link to the app registered for its scheme. */
  openExternal(url: string): Promise<void>;
  /** Whether an app on this computer is registered for a link scheme. */
  handlesScheme(scheme: string): boolean;
}

/** A relative path made of real segments: no root, no `..`, no NUL. */
function plainRelative(value: string): boolean {
  if (value.includes('\0') || isAbsolute(value) || /^[a-zA-Z]:/.test(value)) return false;
  return value.split(/[\\/]/).every((segment) => segment !== '..');
}

/** git's own directory and the daemon's state, in any case, are never the user's files; its skills are (ADR-0024). */
function hiddenSegments(path: string): boolean {
  const segments = path.split(/[\\/]/).filter((segment) => segment !== '' && segment !== '.').map((segment) => segment.toLowerCase());
  if (segments.includes('.git')) return true;
  const state = segments.indexOf('.ordewell');
  return state !== -1 && segments[state + 1] !== 'skills';
}

export type Resolved = { ok: true; path: string } | { ok: false; message: string };

/** The repository and path a target names, checked as text: what holds for a folder on any machine. */
function namedBy(target: unknown): { ok: true; repo: string; path: string | undefined } | { ok: false; message: string } {
  if (typeof target !== 'object' || target === null) return { ok: false, message: 'Name a file.' };
  const { repo, path } = target as Partial<ShellTarget>;
  if (typeof repo !== 'string' || repo === '' || !plainRelative(repo)) return { ok: false, message: 'That repository is not in this workspace.' };
  if (path !== undefined && (typeof path !== 'string' || !plainRelative(path))) return { ok: false, message: 'That path is not inside the repository.' };
  if (hiddenSegments(join(repo, path ?? ''))) return { ok: false, message: 'That path is not one the Explorer shows.' };
  return { ok: true, repo, path };
}

/** The absolute path a target names, only if it exists inside the workspace once links are followed. */
export function resolveTarget(workspace: string, target: unknown): Resolved {
  const named = namedBy(target);
  if (!named.ok) return named;
  try {
    const real = realpathSync(join(workspace, named.repo, named.path ?? ''));
    // Judged as the disk spells it: a link's own text may be in another case, or a Windows short name.
    const rel = relative(realPathOf(workspace), realPathOf(real));
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { ok: false, message: 'That path leads out of the workspace.' };
    // A link may lead to what a path may not name.
    if (hiddenSegments(rel)) return { ok: false, message: 'That path is not one the Explorer shows.' };
    return { ok: true, path: real };
  } catch {
    return { ok: false, message: 'That file is gone from the checkout.' };
  }
}

/**
 * The path a target names in a folder on another machine, written as that
 * folder's own path is. Nothing here can follow its links or tell whether it
 * is there: this machine's file system says nothing about that one.
 */
export function resolveRemoteTarget(workspace: string, target: unknown): Resolved {
  const named = namedBy(target);
  return named.ok ? { ok: true, path: remoteJoin(remoteJoin(workspace, named.repo), named.path ?? '') } : named;
}

/** Split on spaces, keeping a double-quoted run whole: enough for `code --goto "{file}:{line}"`. */
function tokens(command: string): string[] {
  const out: string[] = [];
  for (const match of command.matchAll(/"([^"]*)"|(\S+)/g)) out.push(match[1] ?? match[2] ?? '');
  return out;
}

/**
 * The program and arguments of the configured editor command. `{file}` and
 * `{line}` are filled in where they stand; with no `{file}` the path is
 * appended. No shell reads it, so a file name cannot add a command.
 */
export function editorInvocation(command: string, file: string, line: number | undefined): { program: string; args: string[] } | undefined {
  const [program, ...rest] = tokens(command);
  if (!program) return undefined;
  const placed = rest.some((token) => token.includes('{file}'));
  // In one pass, so that a placeholder in the file's own name stays part of it.
  const args = rest.map((token) => token.replace(/\{(file|line)\}/g, (_, name) => (name === 'file' ? file : String(line ?? 1))));
  if (!placed) args.push(file);
  return { program, args };
}

function lineOf(target: unknown): number | undefined {
  const line = (target as Partial<ShellTarget>).line;
  return typeof line === 'number' && Number.isInteger(line) && line >= 1 && line < 1e7 ? line : undefined;
}

/** The editors that open a folder over SSH from a link, by the command each installs and its id in Settings' list. */
const REMOTE_EDITORS: ReadonlyArray<{ id?: string; command: string; scheme: string; name: RemoteEditorName }> = [
  { id: 'vscode', command: 'code', scheme: 'vscode', name: 'VS Code' },
  { id: 'cursor', command: 'cursor', scheme: 'cursor', name: 'Cursor' },
  { command: 'code-insiders', scheme: 'vscode-insiders', name: 'VS Code' },
];

/**
 * VS Code's link to a path over Remote-SSH, which Cursor reads under its own
 * scheme. VS Code takes the path for a file only when a line ends it, and for
 * a folder otherwise (`getWindowOpenableFromProtocolUrl`).
 */
function remoteLink(scheme: string, host: string, path: string, line: number | undefined): string {
  // A Windows path is `/C:/…` in the link, its drive letter left as it is.
  const slashed = isWindowsPath(path) ? `/${path.replace(/\\/g, '/')}` : path;
  const escaped = slashed.split('/').map((part) => (/^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part))).join('/');
  return `${scheme}://vscode-remote/ssh-remote+${host.replace(/%/g, '%25')}${escaped}${line === undefined ? '' : `:${line}`}`;
}

export class Shell {
  constructor(
    private readonly actions: ShellActions,
    private readonly choice: () => EditorChoice,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  async openInEditor(workspace: string, target: unknown): Promise<ActionResult> {
    const resolved = resolveTarget(workspace, target);
    if (!resolved.ok) return { ok: false, message: resolved.message };
    const file = resolved.path;
    const choice = this.choice();
    if (choice.kind === 'command') {
      const invocation = editorInvocation(choice.command, file, lineOf(target));
      if (!invocation) return { ok: false, message: 'The editor command in the preferences is empty.' };
      // The user's own command may end as it likes: only one that cannot start is said to have failed.
      return this.start(`“${invocation.program}”`, invocation.program, invocation.args, { watch: false });
    }
    if (choice.kind === 'program') {
      if (!choice.start) return { ok: false, message: `${choice.name} was not found on this computer.`, inSettings: true };
      return this.start(choice.name, choice.start.program, editorArgs(choice.start, file, lineOf(target)));
    }
    // With no editor chosen, the OS default action would run a .bat, .js or
    // .command file instead of showing it: ask for a text editor by name.
    if (this.platform === 'darwin') return this.start('Your text editor', 'open', ['-t', file]);
    if (this.platform === 'win32') return this.start('Notepad', 'notepad.exe', [file]);
    const failure = await this.actions.openPath(file);
    return failure ? { ok: false, message: failure, inSettings: true } : { ok: true };
  }

  /** A failure is said, never made good with another program: the user chose this one. */
  private async start(name: string, program: string, args: string[], options?: { watch: boolean }): Promise<ActionResult> {
    try {
      await (options ? this.actions.launch(program, args, options) : this.actions.launch(program, args));
      return { ok: true };
    } catch (err) {
      return { ok: false, message: `${name} could not be started: ${err instanceof Error ? err.message : String(err)}.`, inSettings: true };
    }
  }

  /** The editor a folder on another machine opens in, or undefined when none here can. */
  remoteEditor(): RemoteEditorName | undefined {
    return this.remoteChoice()?.name;
  }

  /**
   * The chosen editor when it is VS Code or Cursor and still here. Any other
   * program chosen in Settings, or one gone, leaves it to whichever of the two is
   * installed, as the system default does, and the action names it; a command
   * of the user's own says what to run, so it offers none.
   */
  private remoteChoice(): (typeof REMOTE_EDITORS)[number] | undefined {
    const choice = this.choice();
    if (choice.kind === 'command') {
      const [program] = tokens(choice.command.trim());
      const command = program?.split(/[\\/]/).pop()?.replace(/\.(cmd|exe)$/i, '').toLowerCase();
      return REMOTE_EDITORS.find((editor) => editor.command === command);
    }
    const chosen = choice.kind === 'program' && choice.id !== undefined ? REMOTE_EDITORS.find((editor) => editor.id === choice.id) : undefined;
    const here = choice.kind === 'program' && chosen && (choice.start !== undefined || this.actions.handlesScheme(chosen.scheme));
    return here ? chosen : REMOTE_EDITORS.find((editor) => this.actions.handlesScheme(editor.scheme));
  }

  async openInRemoteEditor(host: string, workspace: string, target: unknown): Promise<ActionResult> {
    const editor = this.remoteChoice();
    if (!editor) return { ok: false, message: 'Only VS Code and Cursor can open a folder on another machine.' };
    const resolved = resolveRemoteTarget(workspace, target);
    if (!resolved.ok) return { ok: false, message: resolved.message };
    const file = (target as Partial<ShellTarget>).path !== undefined;
    try {
      await this.actions.openExternal(remoteLink(editor.scheme, host, resolved.path, file ? lineOf(target) ?? 1 : undefined));
      return { ok: true };
    } catch (err) {
      return { ok: false, message: `Could not open ${editor.name}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  reveal(workspace: string, target: unknown): ActionResult {
    const resolved = resolveTarget(workspace, target);
    if (!resolved.ok) return { ok: false, message: resolved.message };
    this.actions.showItemInFolder(resolved.path);
    return { ok: true };
  }
}
