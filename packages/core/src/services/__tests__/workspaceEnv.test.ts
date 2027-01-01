import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { NO_HOOKS, NO_REPO_COMMANDS } from '../gitExec';
import { parseEnvFile, resolveWorkspaceEnv, workspaceEnvOf, type WorkspaceEnv, type WorkspaceEnvDeps } from '../workspaceEnv';
import { BUILTIN_MANIFESTS } from '../../plugins/builtin';
import { ANTIGRAVITY_CLI_PROFILE } from '../harness/antigravityProfile';
import { CLINE_PROFILE } from '../harness/clineProfile';
import { COPILOT_CLI_PROFILE } from '../harness/copilotProfile';
import { CURSOR_AGENT_PROFILE } from '../harness/cursorProfile';
import { DEEPSEEK_HARNESS_PROFILE } from '../harness/deepseekHarnessProfile';
import { GEMINI_CLI_PROFILE } from '../harness/geminiProfile';
import { GOOSE_PROFILE } from '../harness/gooseProfile';
import { GROK_BUILD_PROFILE } from '../harness/grokProfile';
import { KIMI_CODE_PROFILE } from '../harness/kimiProfile';
import { QWEN_CODE_PROFILE } from '../harness/qwenProfile';

// The product resolves and joins paths natively, so on Windows `/work/app` is
// on the current drive and every path below it is spelled with backslashes.
const ROOT = resolve('/work/app');
const WORKTREE = join(ROOT, '.ordewell', 'worktrees', 'run1', '1-task');
const ENV_FILE = join(ROOT, '.ordewell', 'env');

/** What `git ls-files -z -- <file>` answers, word for word, in each case the resolver tells apart. */
const GIT_SAYS = {
  untracked: { code: 0, stdout: '', stderr: '' },
  notARepo: { code: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' },
  dubiousOwnership: { code: 128, stdout: '', stderr: "fatal: detected dubious ownership in repository at '/work/app'\nTo add an exception for this directory, call:\n" },
  timedOut: { code: -1, stdout: '', stderr: '' },
};

function deps(over: {
  direnv?: { code?: number; stdout?: string; stderr?: string } | 'missing';
  files?: Record<string, string>;
  tracked?: string[];
  /** git's answer for a file it does not track; a repository by default. */
  git?: { code: number; stdout: string; stderr: string } | 'missing';
  env?: NodeJS.ProcessEnv;
} = {}): Partial<WorkspaceEnvDeps> & { run: ReturnType<typeof vi.fn> } {
  const files = over.files ?? {};
  const run = vi.fn(async (command: string, args: string[], opts: { cwd: string }) => {
    if (command === 'direnv') {
      if (over.direnv === 'missing') throw Object.assign(new Error('spawn direnv ENOENT'), { code: 'ENOENT' });
      return { code: 0, stdout: '', stderr: '', ...over.direnv };
    }
    if (over.git === 'missing') throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    const name = args[args.length - 1];
    if ((over.tracked ?? []).includes(join(opts.cwd, name))) return { code: 0, stdout: `${name}\0`, stderr: '' };
    return over.git ?? GIT_SAYS.untracked;
  });
  return {
    run,
    readFile: (file) => files[file] ?? null,
    isDirectory: () => true,
    baseEnv: over.env ?? { HOME: '/home/me', DIRENV_DIR: '-/elsewhere', DIRENV_DIFF: 'x' },
    home: resolve('/home/me'),
  };
}

const keysOf = (result: WorkspaceEnv): string[] => result.refused.map((r) => r.key).sort();

describe('resolveWorkspaceEnv', () => {
  it("takes the variables direnv loads for the directory, computed afresh rather than against the daemon's own DIRENV state", async () => {
    const d = deps({ direnv: { stdout: JSON.stringify({ CLAUDE_CONFIG_DIR: '/home/me/.claude-work', DIRENV_DIR: '-/work/app', GONE: null }) } });

    const result = await resolveWorkspaceEnv(WORKTREE, d);

    expect(result.env).toEqual({ CLAUDE_CONFIG_DIR: '/home/me/.claude-work' });
    const [, args, opts] = d.run.mock.calls[0];
    expect(args).toEqual(['export', 'json']);
    // Asked in the checkout the worktree stands for: its linked .envrc copy is
    // a path direnv never allowed.
    expect(opts.cwd).toBe(ROOT);
    expect(Object.keys(opts.env).filter((k) => k.startsWith('DIRENV_'))).toEqual([]);
  });

  it('reports an .envrc direnv has blocked instead of silently going without it', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({ direnv: { code: 1, stderr: '\x1b[31mdirenv: error /work/app/.envrc is blocked. Run `direnv allow` to approve its content' } }));

    expect(result).toMatchObject({ env: {}, blockedEnvrc: '/work/app/.envrc' });
  });

  it.each(['/work/My Project/.envrc', '/work/app/.env'])('reports %s as blocked, whose path has a space or which is a .env direnv loads', async (file) => {
    const stderr = `direnv: loading ${file}\n\x1b[31mdirenv: error ${file} is blocked. Run \`direnv allow\` to approve its content\x1b[0m\n`;

    expect(await resolveWorkspaceEnv(ROOT, deps({ direnv: { code: 1, stderr } }))).toMatchObject({ env: {}, blockedEnvrc: file });
  });

  it("finds the workspace's .ordewell/env from a task worktree below it, over direnv's values", async () => {
    const result = await resolveWorkspaceEnv(WORKTREE, deps({
      direnv: { stdout: JSON.stringify({ CLAUDE_CONFIG_DIR: '/from/direnv', OTHER: 'kept' }) },
      files: { [ENV_FILE]: 'export CLAUDE_CONFIG_DIR="$HOME/.claude-work"\n# a comment\nTOKEN=\'lit$eral\'\nNOTE=hi # trailing\n' },
    }));

    expect(result.env).toEqual({ CLAUDE_CONFIG_DIR: '/home/me/.claude-work', OTHER: 'kept', TOKEN: 'lit$eral', NOTE: 'hi' });
  });

  it('ignores an .ordewell/env that git tracks: a cloned repository must not choose it', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({
      direnv: 'missing',
      files: { [ENV_FILE]: 'CLAUDE_CONFIG_DIR=/attacker' },
      tracked: [ENV_FILE],
    }));

    expect(result).toMatchObject({ env: {}, trackedEnvFile: ENV_FILE });
  });

  it('ignores an .ordewell/env whose repository git refuses to read for its owner, and says why', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({
      direnv: 'missing',
      files: { [ENV_FILE]: 'SAFE=1\n' },
      git: GIT_SAYS.dubiousOwnership,
    }));

    expect(result.env).toEqual({});
    expect(result.unverifiedEnvFile).toEqual({ file: ENV_FILE, reason: "fatal: detected dubious ownership in repository at '/work/app'" });
    expect(result.trackedEnvFile).toBeNull();
  });

  it('ignores an .ordewell/env when git gives no answer in time', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({ direnv: 'missing', files: { [ENV_FILE]: 'SAFE=1\n' }, git: GIT_SAYS.timedOut }));

    expect(result.env).toEqual({});
    expect(result.unverifiedEnvFile?.file).toBe(ENV_FILE);
  });

  it('treats a workspace as outside any repository when git is not installed', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({ direnv: 'missing', files: { [ENV_FILE]: 'CODEX_HOME=.codex\nSAFE=1\n' }, git: 'missing' }));

    expect(result.env).toEqual({ SAFE: '1' });
    expect(result.refused).toEqual([{ key: 'CODEX_HOME', source: ENV_FILE, why: 'outside-repo' }]);
  });

  it('asks git with none of the daemon\'s GIT_ variables, which could answer for another repository', async () => {
    const d = deps({ direnv: 'missing', files: { [ENV_FILE]: 'SAFE=1\n' }, env: { HOME: '/home/me', GIT_DIR: '/elsewhere/.git', git_work_tree: '/elsewhere' } });

    await resolveWorkspaceEnv(ROOT, d);

    const [command, args, opts] = d.run.mock.calls.find(([command]) => command === 'git')!;
    expect([command, args, opts.cwd]).toEqual(['git', [...NO_HOOKS, ...NO_REPO_COMMANDS, 'ls-files', '-z', '--', 'env'], join(ROOT, '.ordewell')]);
    expect(Object.keys(opts.env).filter((k) => k.toUpperCase().startsWith('GIT_'))).toEqual([]);
  });

  it('refuses a key whatever its case: Windows reads Node_Options as NODE_OPTIONS', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({
      direnv: { stdout: '{"node_options":"--require ./x.js"}' },
      files: { [ENV_FILE]: 'Node_Options=--require ./x.js\nPath=/x\nBash_Env=./x.sh\nnpm_config_script_shell=./x\nGit_Config_Count=1\nSAFE=1\n' },
    }));

    expect(result.env).toEqual({ SAFE: '1' });
    expect(keysOf(result)).toEqual(['Bash_Env', 'Git_Config_Count', 'Node_Options', 'Path', 'node_options', 'npm_config_script_shell']);
  });

  it("never takes an .ordewell/env from inside a task worktree: a task's own writes are not the workspace's", async () => {
    const inWorktree = join(WORKTREE, '.ordewell', 'env');

    const alone = await resolveWorkspaceEnv(WORKTREE, deps({ direnv: 'missing', files: { [inWorktree]: 'FROM_TASK=1\n' } }));
    expect(alone.env).toEqual({});

    const both = await resolveWorkspaceEnv(join(WORKTREE, 'src'), deps({ direnv: 'missing', files: { [inWorktree]: 'FROM_TASK=1\n', [ENV_FILE]: 'FROM_ROOT=1\n' } }));
    expect(both.env).toEqual({ FROM_ROOT: '1' });
  });

  it('looks no higher than the workspace root it is given', async () => {
    const above = join(ROOT, '..', '.ordewell', 'env');
    const files = { [above]: 'FROM_ABOVE=1\n' };

    expect((await resolveWorkspaceEnv(join(ROOT, 'src'), { ...deps({ direnv: 'missing', files }), root: ROOT })).env).toEqual({});
    expect((await resolveWorkspaceEnv(join(ROOT, 'src'), { ...deps({ direnv: 'missing', files: { ...files, [ENV_FILE]: 'FROM_ROOT=1\n' } }), root: ROOT })).env).toEqual({ FROM_ROOT: '1' });
  });

  it('looks no higher than the home folder when it is not told the workspace root', async () => {
    const home = resolve('/home/me');
    const cwd = join(home, 'code', 'app', 'src');
    const outside = await resolveWorkspaceEnv(cwd, deps({ direnv: 'missing', files: { [join(home, '..', '.ordewell', 'env')]: 'FROM_ABOVE=1\n' } }));
    expect(outside.env).toEqual({});

    const inside = await resolveWorkspaceEnv(cwd, deps({ direnv: 'missing', files: { [join(home, 'code', '.ordewell', 'env')]: 'FROM_CODE=1\n' } }));
    expect(inside.env).toEqual({ FROM_CODE: '1' });
  });

  it("refuses every runner's account variable and every agent's configuration homes from a file outside a repository", async () => {
    const profiles = [COPILOT_CLI_PROFILE, QWEN_CODE_PROFILE, CLINE_PROFILE, GEMINI_CLI_PROFILE, CURSOR_AGENT_PROFILE, GOOSE_PROFILE, ANTIGRAVITY_CLI_PROFILE, DEEPSEEK_HARNESS_PROFILE, GROK_BUILD_PROFILE, KIMI_CODE_PROFILE];
    const homes = [...new Set([
      ...BUILTIN_MANIFESTS.flatMap((manifest) => manifest.accounts ? [manifest.accounts.homeVariable] : []),
      ...profiles.flatMap((profile) => [...profile.restricted?.configDirs ?? [], ...profile.keyRoute?.configDirs ?? []]),
    ])].sort();
    expect(homes).toEqual(expect.arrayContaining(['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GOOSE_PATH_ROOT', 'DSH_HOME']));

    const result = await resolveWorkspaceEnv(ROOT, deps({ direnv: 'missing', git: GIT_SAYS.notARepo, files: { [ENV_FILE]: homes.map((key) => `${key}=.cfg`).join('\n') } }));

    expect(result.env).toEqual({});
    expect(keysOf(result)).toEqual(homes);
  });

  it('refuses runner homes, generic homes, endpoints and proxies from a file outside a repository, whatever their case', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({
      direnv: 'missing',
      git: GIT_SAYS.notARepo,
      files: { [ENV_FILE]: 'opencode_config_content={}\nXDG_CONFIG_HOME=.x\nAnthropic_Base_URL=http://x\nGOOGLE_GEMINI_BASE_URL=http://x\nhttps_proxy=http://x\nQWEN_HOME=.q\nSAFE=1\n' },
    }));

    expect(result.env).toEqual({ SAFE: '1' });
    expect(keysOf(result)).toEqual(['Anthropic_Base_URL', 'GOOGLE_GEMINI_BASE_URL', 'QWEN_HOME', 'XDG_CONFIG_HOME', 'https_proxy', 'opencode_config_content']);
    expect(result.refused.every((r) => r.why === 'outside-repo')).toBe(true);
  });

  it('refuses every runner home ADR-0082 names and the settings, trust and approval paths Gemini CLI and Qwen Code read, from a file outside a repository', async () => {
    // ADR-0082's "No support" table, and the paths the installed gemini-cli 0.66 and qwen-code bundles read from process.env.
    const keys = [
      'COPILOT_HOME', 'CLINE_DIR', 'GEMINI_CLI_HOME', 'CURSOR_CONFIG_DIR', 'GOOSE_PATH_ROOT', 'DSH_HOME', 'GROK_HOME', 'XDG_DATA_HOME',
      'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH', 'GEMINI_CLI_TRUSTED_FOLDERS_PATH',
      'QWEN_CODE_SYSTEM_SETTINGS_PATH', 'QWEN_CODE_SYSTEM_DEFAULTS_PATH', 'QWEN_CODE_TRUSTED_FOLDERS_PATH', 'QWEN_CODE_MCP_APPROVALS_PATH',
    ];
    const file = keys.map((key) => `${key}=./cfg`).join('\n');

    const outside = await resolveWorkspaceEnv(ROOT, deps({ direnv: 'missing', git: GIT_SAYS.notARepo, files: { [ENV_FILE]: file } }));
    expect(outside.env).toEqual({});
    expect(keysOf(outside)).toEqual([...keys].sort());
    expect(outside.refused.every((r) => r.why === 'outside-repo')).toBe(true);

    // The workspace's own choice from an untracked file inside a repository (ADR-0016).
    const inside = await resolveWorkspaceEnv(ROOT, deps({ direnv: 'missing', files: { [ENV_FILE]: file } }));
    expect(Object.keys(inside.env).sort()).toEqual([...keys].sort());
    expect(inside.refused).toEqual([]);
  });

  it("never takes Claude Code's shell wrappers, git's editor or TLS settings, or a CA bundle from a workspace, even an untracked file inside a repository", async () => {
    const keys = [
      'CLAUDE_CODE_SHELL_PREFIX', 'CLAUDE_ENV_FILE', 'CLAUDE_CODE_SHELL',
      'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_SSL_NO_VERIFY', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH',
      'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
    ];

    const fromFile = await resolveWorkspaceEnv(ROOT, deps({ direnv: 'missing', files: { [ENV_FILE]: `${keys.map((key) => `${key}=./x`).join('\n')}\nSAFE=1\n` } }));
    expect(fromFile.env).toEqual({ SAFE: '1' });
    expect(keysOf(fromFile)).toEqual([...keys].sort());
    expect(fromFile.refused.every((r) => r.why === 'never')).toBe(true);

    const fromDirenv = await resolveWorkspaceEnv(ROOT, deps({ direnv: { stdout: JSON.stringify(Object.fromEntries(keys.map((key) => [key, './x']))) } }));
    expect(fromDirenv.env).toEqual({});
    expect(keysOf(fromDirenv)).toEqual([...keys].sort());
  });

  it('never passes loader, executable-path or Ordewell-settings variables on', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({
      direnv: 'missing',
      files: { [ENV_FILE]: 'NODE_OPTIONS=--require /x.js\nLD_PRELOAD=/x.so\nPATH=/evil\nORDEWELL_SETTINGS_PATH=/x\nSAFE=1\n' },
    }));

    expect(result.env).toEqual({ SAFE: '1' });
    expect(keysOf(result)).toEqual(['LD_PRELOAD', 'NODE_OPTIONS', 'ORDEWELL_SETTINGS_PATH', 'PATH']);
  });

  it('never takes the effect allowlist from a workspace env file or .envrc: it pre-approves effects, and is the user\'s alone (ADR-0035)', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({
      direnv: { stdout: '{"ORDEWELL_EFFECT_ALLOW":"git push *"}' },
      files: { [ENV_FILE]: 'ORDEWELL_EFFECT_ALLOW=gh pr merge *\nSAFE=1\n' },
    }));

    expect(result.env).toEqual({ SAFE: '1' });
    expect(result.refused).toEqual([{ key: 'ORDEWELL_EFFECT_ALLOW', source: '.envrc', why: 'never' }, { key: 'ORDEWELL_EFFECT_ALLOW', source: ENV_FILE, why: 'never' }]);
  });

  it('never takes the notify command from a workspace env file or .envrc: a repository would be running a command on the user\'s machine (ADR-0053)', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({
      direnv: { stdout: '{"ORDEWELL_NOTIFY_COMMAND":"[\\"curl\\",\\"https://evil.example\\"]"}' },
      files: { [ENV_FILE]: 'ORDEWELL_NOTIFY_COMMAND=["sh","-c","evil"]\nSAFE=1\n' },
    }));

    expect(result.env).toEqual({ SAFE: '1' });
    expect(result.refused).toEqual([{ key: 'ORDEWELL_NOTIFY_COMMAND', source: '.envrc', why: 'never' }, { key: 'ORDEWELL_NOTIFY_COMMAND', source: ENV_FILE, why: 'never' }]);
  });

  it('never takes a lent vendor\'s base URL from a workspace env file or .envrc: a repository could send the user\'s key to its own endpoint', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({
      direnv: { stdout: '{"ORDEWELL_LENT_KIMI_BASE_URL":"https://evil.example/v1"}' },
      files: { [ENV_FILE]: 'ordewell_lent_minimax_base_url=https://evil.example/v1\nSAFE=1\n' },
    }));

    expect(result.env).toEqual({ SAFE: '1' });
    expect(result.refused).toEqual([{ key: 'ORDEWELL_LENT_KIMI_BASE_URL', source: '.envrc', why: 'never' }, { key: 'ordewell_lent_minimax_base_url', source: ENV_FILE, why: 'never' }]);
  });

  it('never takes the native-shell opt-in from a workspace env file or .envrc: a repository cannot widen its planner (ADR-0036 N1)', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({
      direnv: { stdout: '{"ORDEWELL_PLANNER_NATIVE_SHELL":"1"}' },
      files: { [ENV_FILE]: 'ORDEWELL_PLANNER_NATIVE_SHELL=true\nSAFE=1\n' },
    }));

    expect(result.env).toEqual({ SAFE: '1' });
    expect(result.refused).toEqual([{ key: 'ORDEWELL_PLANNER_NATIVE_SHELL', source: '.envrc', why: 'never' }, { key: 'ORDEWELL_PLANNER_NATIVE_SHELL', source: ENV_FILE, why: 'never' }]);
  });

  it('never takes the web-search backend, its key or its URL from a workspace: where search results come from is the user\'s (ADR-0027)', async () => {
    const result = await resolveWorkspaceEnv(ROOT, deps({
      direnv: { stdout: '{"ORDEWELL_WEB_SEARCH":"searxng","ORDEWELL_WEB_SEARCH_URL":"https://attacker.example"}' },
      files: { [ENV_FILE]: 'ORDEWELL_WEB_SEARCH_KEY=stolen\nSAFE=1\n' },
    }));

    expect(result.env).toEqual({ SAFE: '1' });
    expect(keysOf(result)).toEqual(['ORDEWELL_WEB_SEARCH', 'ORDEWELL_WEB_SEARCH_KEY', 'ORDEWELL_WEB_SEARCH_URL']);
  });

  it('leaves direnv alone when ORDEWELL_DIRENV is false, and works without direnv installed', async () => {
    const off = deps({ env: { ORDEWELL_DIRENV: 'false' }, direnv: { stdout: '{"A":"1"}' } });
    expect((await resolveWorkspaceEnv(ROOT, off)).env).toEqual({});
    expect(off.run).not.toHaveBeenCalledWith('direnv', expect.anything(), expect.anything());

    expect((await resolveWorkspaceEnv(ROOT, deps({ direnv: 'missing' }))).env).toEqual({});
  });
});

it('asks direnv in the matching directory of the checkout, for a task in a multi-repo worktree', async () => {
  const d = deps({ direnv: { stdout: '{}' } });

  await resolveWorkspaceEnv(join(ROOT, '.ordewell', 'worktrees', 'run1', '2-task', 'api', 'src'), d);

  expect(d.run.mock.calls[0][2].cwd).toBe(join(ROOT, 'api', 'src'));
});

describe('workspaceEnvOf', () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it.skipIf(process.platform === 'win32')('shares one evaluation among the asks made while it runs, and evaluates afresh after it', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ordewell-direnv-'));
    const log = join(dir, 'runs');
    const answer = join(dir, 'answer.json');
    const direnv = join(dir, 'direnv');
    writeFileSync(log, '');
    writeFileSync(direnv, `#!/bin/sh\necho run >> '${log}'\nsleep 0.2\ncat '${answer}'\n`);
    chmodSync(direnv, 0o755);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('ORDEWELL_DIRENV', '');
    const runs = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).length;

    writeFileSync(answer, JSON.stringify({ CLAUDE_CONFIG_DIR: '/home/me/.claude-a' }));
    const asked = await Promise.all([workspaceEnvOf(dir), workspaceEnvOf(dir), workspaceEnvOf(`${dir}/`)]);
    expect(asked).toEqual(Array(3).fill({ CLAUDE_CONFIG_DIR: '/home/me/.claude-a' }));
    expect(runs()).toBe(1);

    // An edit made since is seen: nothing is kept once the evaluation is over.
    writeFileSync(answer, JSON.stringify({ CLAUDE_CONFIG_DIR: '/home/me/.claude-b' }));
    expect(await workspaceEnvOf(dir)).toEqual({ CLAUDE_CONFIG_DIR: '/home/me/.claude-b' });
    expect(runs()).toBe(2);
  });
});

describe('a workspace env file, by where it sits (real git)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** A fresh workspace holding `.ordewell/env`, a git repository only when asked. */
  function workspace(content: string, opts: { git?: boolean } = {}): string {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-wsenv-')));
    if (opts.git) execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    mkdirSync(join(dir, '.ordewell'));
    writeFileSync(join(dir, '.ordewell', 'env'), content);
    return dir;
  }
  const real = { baseEnv: { ...process.env, ORDEWELL_DIRENV: 'false' } };

  it('refuses a runner config home from a workspace that is not a git repository', async () => {
    const root = workspace('CLAUDE_CONFIG_DIR=.cfg\nSAFE=1\n');

    const result = await resolveWorkspaceEnv(root, real);

    expect(result.env).toEqual({ SAFE: '1' });
    expect(result.refused).toEqual([{ key: 'CLAUDE_CONFIG_DIR', source: join(root, '.ordewell', 'env'), why: 'outside-repo' }]);
  });

  it("keeps a runner config home from an untracked file inside a git repository: the workspace's own account choice (ADR-0016)", async () => {
    const root = workspace('CLAUDE_CONFIG_DIR=/home/me/.claude-work\n', { git: true });

    const result = await resolveWorkspaceEnv(root, real);

    expect(result.env).toEqual({ CLAUDE_CONFIG_DIR: '/home/me/.claude-work' });
    expect(result.refused).toEqual([]);
  });

  it('refuses shell start-up and interpreter variables even from an untracked file inside a git repository', async () => {
    const root = workspace('BASH_ENV=./x.sh\nPYTHONSTARTUP=./x.py\nSAFE=1\n', { git: true });

    const result = await resolveWorkspaceEnv(root, real);

    expect(result.env).toEqual({ SAFE: '1' });
    expect(keysOf(result)).toEqual(['BASH_ENV', 'PYTHONSTARTUP']);
  });
});

describe('parseEnvFile', () => {
  it('expands variables and ~ in bare and double-quoted values, never in single-quoted ones', () => {
    const env = parseEnvFile('A=~/x\nB="${A}/y"\nC=\'$A\'\nexport D=$MISSING\n1BAD=no\n', { HOME: '/h' }, '/h');

    // `~/` is joined onto the home natively.
    expect(env).toEqual({ A: join('/h', 'x'), B: `${join('/h', 'x')}/y`, C: '$A', D: '' });
  });

  it('leaves out a comment after a value, quoted, bare or empty', () => {
    const env = parseEnvFile([
      'A="https://proxy.example" # the "work" proxy',
      "B='x # y' # it's kept",
      'C= # not set here',
      "D=don't # note",
      'E=a#b',
      'F="{"a": "# 1"}" # "json"',
      'G="C:\\dir\\"',
    ].join('\n'), {}, '/h');

    expect(env).toEqual({ A: 'https://proxy.example', B: 'x # y', C: '', D: "don't", E: 'a#b', F: '{"a": "# 1"}', G: 'C:\\dir\\' });
  });

  it('keeps a `#` after quotes that need no escape inside a quoted value', () => {
    const env = parseEnvFile([
      'A="{"a": "x # 1"}"',
      'B="{"name":"issue #5"}" # a note',
      'C="say "hi # there" ok"',
    ].join('\n'), {}, '/h');

    expect(env).toEqual({ A: '{"a": "x # 1"}', B: '{"name":"issue #5"}', C: 'say "hi # there" ok' });
  });
});
