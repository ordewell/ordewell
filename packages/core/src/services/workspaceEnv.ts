import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { STATE_DIR } from '../utils/fsHelpers';
import { withoutComment } from '../utils/globalEnvFile';
import { BUILTIN_MANIFESTS } from '../plugins/builtin';
import { VENDORS } from './apiProviders';
import { NO_HOOKS, NO_REPO_COMMANDS } from './gitExec';
import { WORKSPACE_ENV_REFUSED, WORKSPACE_ENV_REFUSED_PREFIXES } from './settingsEnvAllowlist';

/** `.ordewell/env`: the workspace's own variables for its planner and agents, never committed. */
export const WORKSPACE_ENV_FILE = 'env';

const DIRENV_TIMEOUT_MS = 5_000;
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The variables one workspace's planner and agents run with, on top of the
 * daemon's own environment (ADR-0016).
 *
 * The daemon and the VS Code host inherit whatever environment they were
 * started from, once. Started anywhere but the project's shell — a desktop
 * launcher, another directory, a daemon already up for another project — they
 * miss what the project sets for itself, like a `CLAUDE_CONFIG_DIR` choosing
 * the account the agents run under. So each spawn asks for it by its own cwd:
 * a task worktree lives under the workspace, so walking up finds the same
 * `.envrc` and `.ordewell/env` the workspace root does.
 */
export interface WorkspaceEnv {
  env: Record<string, string>;
  /** An `.envrc`, or a `.env` it loads, that direnv refuses until the user allows it. */
  blockedEnvrc: string | null;
  /** Keys dropped, each with the file it came from: see {@link RefusedVariable}. */
  refused: RefusedVariable[];
  /** An `.ordewell/env` ignored because git tracks it — a cloned repository must not choose these. */
  trackedEnvFile: string | null;
  /** An `.ordewell/env` ignored because git could not say whether it tracks it, with git's reason. */
  unverifiedEnvFile?: { file: string; reason: string } | null;
}

export interface RefusedVariable {
  key: string;
  /** The `.ordewell/env` or `.envrc` that set it. */
  source: string;
  /**
   * `never`: it changes how processes load or start, what git or an
   * interpreter runs, which certificates are trusted, or Ordewell's own
   * settings, and no workspace file sets it. `outside-repo`: it moves where a
   * runner reads its configuration, a home, an endpoint or a proxy, which only
   * an `.ordewell/env` inside a git repository may do.
   */
  why: 'never' | 'outside-repo';
}

/**
 * What git says of an `.ordewell/env`. Only `untracked` lets the file choose
 * runner homes and endpoints; `tracked` and `unknown` ignore it whole.
 */
export type EnvFileProvenance =
  | { kind: 'tracked' }
  | { kind: 'untracked' }
  | { kind: 'not-a-repo' }
  | { kind: 'unknown'; reason: string };

export interface WorkspaceEnvDeps {
  run(command: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): Promise<{ code: number; stdout: string; stderr: string }>;
  readFile(file: string): string | null;
  isDirectory(dir: string): boolean;
  baseEnv: NodeJS.ProcessEnv;
  home: string;
}

/**
 * The real dependencies; `run` opens no console window on Windows, and
 * rejects with the spawn error when the command is not installed, so a
 * missing git is told apart from one that failed. Exported for its test.
 */
export function defaultDeps(): WorkspaceEnvDeps {
  return {
    run: (command, args, opts) => new Promise((resolve, reject) => {
      execFile(command, args, { ...opts, timeout: DIRENV_TIMEOUT_MS, encoding: 'utf8', windowsHide: true }, (err, stdout, stderr) => {
        const code = (err as NodeJS.ErrnoException & { code?: unknown } | null)?.code;
        if (code === 'ENOENT') { reject(err); return; }
        resolve({ code: err ? (typeof code === 'number' ? code : -1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    }),
    readFile: (file) => {
      try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
    },
    isDirectory: (dir) => {
      try { return fs.statSync(dir).isDirectory(); } catch { return false; }
    },
    baseEnv: process.env,
    home: os.homedir(),
  };
}

const REFUSED = new Set(WORKSPACE_ENV_REFUSED.map((key) => key.toUpperCase()));

/**
 * What each runner reads its configuration from, beyond its account variable:
 * the ACP profiles' `configDirs` among them, which their test holds to this.
 */
const RUNNER_CONFIG_ENV = [
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
  'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT',
  'QWEN_HOME', 'PI_CODING_AGENT_DIR', 'KIMI_CODE_HOME', 'GROK_HOME', 'CURSOR_CONFIG_DIR',
  'CLINE_DIR', 'CLINE_DATA_DIR', 'CLINE_MCP_SETTINGS_PATH', 'CLINE_PROVIDER_SETTINGS_PATH',
  'GOOSE_PATH_ROOT', 'GOOSE_ADDITIONAL_CONFIG_FILES',
  'ANTIGRAVITY_APP_DATA_DIR', 'DSH_HOME', 'DSH_AGENTS_HOME',
  // The homes ADR-0082 names, and the settings, trusted-folder and MCP-approval files Gemini CLI and Qwen Code read from these.
  'COPILOT_HOME', 'GEMINI_CLI_HOME',
  'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH', 'GEMINI_CLI_TRUSTED_FOLDERS_PATH',
  'QWEN_CODE_SYSTEM_SETTINGS_PATH', 'QWEN_CODE_SYSTEM_DEFAULTS_PATH', 'QWEN_CODE_TRUSTED_FOLDERS_PATH', 'QWEN_CODE_MCP_APPROVALS_PATH',
];

const GENERIC_HOME_ENV = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_DIRS'];

/** Where requests, and the keys they carry, go; every `*_BASE_URL` besides. */
const ENDPOINT_ENV = ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'OPENROUTER_HOST', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];

/**
 * Variables that move where a runner reads its configuration, the homes
 * agents and their tools read settings from, and where requests go: an
 * agent started with one of them pointed into the workspace reads settings,
 * helpers and hooks the workspace wrote, before anything is approved. Built
 * on first use, from each built-in manifest's account variable and each
 * provider's base-URL variable besides the lists above.
 */
let outsideRepoRefused: ReadonlySet<string> | undefined;
function refusedOutsideRepo(): ReadonlySet<string> {
  outsideRepoRefused ??= new Set([
    ...BUILTIN_MANIFESTS.flatMap((manifest) => manifest.accounts ? [manifest.accounts.homeVariable] : []),
    ...RUNNER_CONFIG_ENV,
    ...GENERIC_HOME_ENV,
    ...Object.values(VENDORS).flatMap((meta) => meta.baseUrlEnvVar ? [meta.baseUrlEnvVar] : []),
    ...ENDPOINT_ENV,
  ].map((key) => key.toUpperCase()));
  return outsideRepoRefused;
}

function refusal(key: string, fromFile: EnvFileProvenance | null): RefusedVariable['why'] | null {
  const upper = key.toUpperCase();
  if (REFUSED.has(upper) || WORKSPACE_ENV_REFUSED_PREFIXES.some((prefix) => upper.startsWith(prefix))) return 'never';
  if (fromFile?.kind === 'not-a-repo' && (refusedOutsideRepo().has(upper) || upper.endsWith('_BASE_URL'))) return 'outside-repo';
  return null;
}

export interface WorkspaceEnvOptions extends Partial<WorkspaceEnvDeps> {
  /**
   * The workspace root Ordewell opened: the search for `.ordewell/env` goes
   * no higher. Without it, a task worktree's own workspace root, else the
   * home folder.
   */
  root?: string;
}

export async function resolveWorkspaceEnv(cwd: string, options: WorkspaceEnvOptions = {}): Promise<WorkspaceEnv> {
  const { root, ...overrides } = options;
  const deps = { ...defaultDeps(), ...overrides };
  const result: WorkspaceEnv = { env: {}, blockedEnvrc: null, refused: [], trackedEnvFile: null, unverifiedEnvFile: null };
  if (!deps.isDirectory(cwd)) return result;

  const take = (vars: Record<string, string>, source: string, fromFile: EnvFileProvenance | null) => {
    for (const [key, value] of Object.entries(vars)) {
      // Only names pass: a key is handed on as an environment variable name.
      if (!KEY.test(key)) continue;
      const why = refusal(key, fromFile);
      if (why) result.refused.push({ key, source, why });
      else result.env[key] = value;
    }
  };

  const direnv = await fromDirenv(checkoutDirOf(cwd, deps), deps);
  result.blockedEnvrc = direnv.blocked;
  take(direnv.env, direnv.file ?? '.envrc', null);

  const file = findEnvFile(cwd, root ?? worktreeOwnerOf(cwd) ?? deps.home, deps);
  const content = file ? deps.readFile(file) : null;
  if (file && content !== null) {
    const provenance = await provenanceOf(file, deps);
    if (provenance.kind === 'tracked') result.trackedEnvFile = file;
    else if (provenance.kind === 'unknown') result.unverifiedEnvFile = { file, reason: provenance.reason };
    else take(parseEnvFile(content, { ...deps.baseEnv, ...direnv.env }, deps.home), file, provenance);
  }
  return result;
}

const evaluating = new Map<string, Promise<Record<string, string>>>();

/**
 * Just the variables, for a spawn path that has nowhere to report the rest.
 * Asks for one directory made while its evaluation runs share it — the
 * account-limit collectors ask together on every poll, and an `.envrc` can
 * be costly to evaluate — but nothing is kept once it is over, so the next
 * ask evaluates afresh and sees any edit.
 */
export async function workspaceEnvOf(cwd: string, options: { root?: string } = {}): Promise<Record<string, string>> {
  const key = `${path.resolve(cwd)}\0${options.root === undefined ? '' : path.resolve(options.root)}`;
  let running = evaluating.get(key);
  if (!running) {
    running = resolveWorkspaceEnv(cwd, options.root === undefined ? {} : { root: options.root }).then((result) => result.env).finally(() => evaluating.delete(key));
    evaluating.set(key, running);
  }
  // Each asker gets its own copy to build its spawn's environment on.
  return { ...(await running) };
}

/**
 * The directory in the user's own checkout a task worktree stands for:
 * `<root>/.ordewell/worktrees/<run>/<task>/<rest>` is `<root>/<rest>`. direnv
 * is asked there, not in the worktree, because an allowed `.envrc` is allowed
 * at its own path only — the worktree's linked copy is a path direnv has never
 * been told about, and it would report it blocked. A worktree inside a
 * worktree maps through both, and a path into the worktrees folder that names
 * no task is its root.
 */
function checkoutDirOf(cwd: string, deps: WorkspaceEnvDeps): string {
  let dir = path.resolve(cwd);
  for (;;) {
    const parts = dir.split(path.sep);
    const at = parts.findIndex((part, i) => part === STATE_DIR && parts[i + 1] === 'worktrees');
    if (at < 0) return dir;
    const root = parts.slice(0, at).join(path.sep) || path.sep;
    const rest = parts.slice(at + 4);
    const mapped = path.join(root, ...rest);
    dir = rest.length > 0 && deps.isDirectory(mapped) ? mapped : root;
  }
}

/** `<root>` for a path under `<root>/.ordewell/worktrees/`, else null. */
function worktreeOwnerOf(dir: string): string | null {
  const parts = path.resolve(dir).split(path.sep);
  const at = parts.findIndex((part, i) => part === STATE_DIR && parts[i + 1] === 'worktrees');
  if (at < 0) return null;
  return parts.slice(0, at).join(path.sep) || path.sep;
}

/**
 * direnv's own answer for this directory, computed afresh: the daemon's
 * environment may carry a DIRENV_* state from wherever it was started, and
 * against that direnv would answer with a diff, or with nothing at all.
 */
async function fromDirenv(cwd: string, deps: WorkspaceEnvDeps): Promise<{ env: Record<string, string>; blocked: string | null; file?: string }> {
  const setting = deps.baseEnv.ORDEWELL_DIRENV;
  if (setting === 'false' || setting === '0') return { env: {}, blocked: null };
  const baseEnv = Object.fromEntries(Object.entries(deps.baseEnv).filter(([key]) => !key.startsWith('DIRENV_')));
  let out: { code: number; stdout: string; stderr: string };
  try {
    out = await deps.run('direnv', ['export', 'json'], { cwd, env: baseEnv });
  } catch {
    return { env: {}, blocked: null };
  }
  // Its path may hold spaces. With `load_dotenv` set, direnv loads a `.env` too.
  const blocked = out.stderr.match(/error (.*\.env(?:rc)?) is blocked/);
  if (blocked) return { env: {}, blocked: blocked[1] };
  if (out.code !== 0 || !out.stdout.trim()) return { env: {}, blocked: null };
  let parsed: unknown;
  try { parsed = JSON.parse(out.stdout); } catch { return { env: {}, blocked: null }; }
  if (!parsed || typeof parsed !== 'object') return { env: {}, blocked: null };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'string' && !key.startsWith('DIRENV_')) env[key] = value;
  }
  const file = (parsed as Record<string, unknown>).DIRENV_FILE;
  return { env, blocked: null, ...(typeof file === 'string' && file ? { file } : {}) };
}

/**
 * The nearest `.ordewell/env` from the checkout directory `cwd` stands for up
 * to `top`, the workspace root, both included. A directory not below `top`
 * is searched alone. Never one in a task worktree: a task writes there, and
 * its file would choose the environment of the agents that follow it.
 */
function findEnvFile(cwd: string, top: string, deps: WorkspaceEnvDeps): string | null {
  let dir = checkoutDirOf(cwd, deps);
  const bound = checkoutDirOf(top, deps);
  const rel = path.relative(bound, dir);
  const below = rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
  for (;;) {
    const candidate = path.join(dir, STATE_DIR, WORKSPACE_ENV_FILE);
    if (deps.readFile(candidate) !== null) return candidate;
    const parent = path.dirname(dir);
    if (!below || dir === bound || parent === dir) return null;
    dir = parent;
  }
}

/**
 * Whether git tracks the file, asked in its own directory with the daemon's
 * `GIT_*` variables removed, which could otherwise point git at another
 * repository, and in the C locale, so git's reason reads the same on every
 * machine. Only an answer git gives plainly counts: anything else (a
 * repository git refuses to read for its owner, a timeout, an error) is
 * `unknown`, and the file is not used.
 */
export async function provenanceOf(file: string, deps: Pick<WorkspaceEnvDeps, 'run' | 'baseEnv'>): Promise<EnvFileProvenance> {
  const env = Object.fromEntries(Object.entries(deps.baseEnv).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  const name = path.basename(file);
  let out: { code: number; stdout: string; stderr: string };
  try {
    out = await deps.run('git', [...NO_HOOKS, ...NO_REPO_COMMANDS, 'ls-files', '-z', '--', name], { cwd: path.dirname(file), env: { ...env, LC_ALL: 'C' } });
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { kind: 'not-a-repo' };
    return { kind: 'unknown', reason: err instanceof Error ? err.message : String(err) };
  }
  if (out.code === 128 && /not a git repository/i.test(out.stderr)) return { kind: 'not-a-repo' };
  if (out.code === 0 && out.stdout.split('\0').includes(name)) return { kind: 'tracked' };
  if (out.code === 0 && out.stdout === '') return { kind: 'untracked' };
  const said = out.stderr.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  return { kind: 'unknown', reason: said ?? `git exited with ${out.code}` };
}

/**
 * dotenv lines: `KEY=value`, optionally `export`ed. Single quotes are literal;
 * double-quoted and bare values expand `$VAR`, `${VAR}` and a leading `~/`.
 */
export function parseEnvFile(content: string, context: NodeJS.ProcessEnv, home: string): Record<string, string> {
  const env: Record<string, string> = {};
  const lookup = (name: string): string => env[name] ?? context[name] ?? '';
  const expand = (value: string): string => {
    const tilde = value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
    return tilde.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced, bare) => lookup(braced ?? bare));
  };
  for (const text of content.split(/\r?\n/)) {
    const line = text.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!KEY.test(key)) continue;
    const raw = line.slice(eq + 1);
    const rest = withoutComment(raw);
    if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      env[key] = end > 0 ? rest.slice(1, end) : rest.slice(1);
    } else if (rest.startsWith('"')) {
      // Quotes inside need no escape here (`"{"a": "x # 1"}"`), so a `#` starts
      // a comment only right after a quote; any other is the value's own.
      const quoted = rest.endsWith('"') ? rest : raw.trim();
      const end = quoted.lastIndexOf('"');
      env[key] = expand((end > 0 ? quoted.slice(1, end) : quoted.slice(1)).replace(/\\n/g, '\n').replace(/\\"/g, '"'));
    } else {
      // Read apart from quotes: in `don't # note` one is never closed.
      env[key] = expand(raw.replace(/\s#.*$/, '').trim());
    }
  }
  return env;
}
