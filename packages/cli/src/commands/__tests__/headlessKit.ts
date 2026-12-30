import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'fs';
import { build } from 'esbuild';
import { tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { homeEnv, pathWithFake, patient, removeDir, unusedPort } from '@ordewell/core/testing';

/*
 * Ordewell as a script or a CI job uses it: a real daemon and a real `ordewell`
 * process per command, with no terminal, in a home of their own. The only thing
 * faked is the model: the stand-in `claude` of bench/pipeline plans and works.
 */

const REPO = resolve(__dirname, '../../../../..');
const SOURCES = { cli: resolve(__dirname, '../../main.ts'), daemon: join(REPO, 'packages/web/server/main.ts') };
const FAKE_CLAUDE = join(REPO, 'bench/pipeline/fake-claude');

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

export const cue = (spec: unknown): string => `<fake-claude>${JSON.stringify(spec)}</fake-claude>`;

/** One planner turn of the stand-in: the tool calls it makes, then what it says. */
export type PlannerTurn = { calls?: [string, unknown][]; text?: string; limit?: string };

export const submits = (tasks: unknown[], text = 'The plan is ready.'): PlannerTurn => ({ calls: [['submit_plan', { tasks }]], text });

/** Claude Code's words for a limit that resets in three hours, to the minute, and when that is; read from the clock, so the hour never matters. */
export function limitInThreeHours(): { says: string; resetsAt: string } {
  const at = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 3 * 3_600_000);
  const hour = at.getUTCHours();
  return { says: `You've hit your session limit · resets ${hour % 12 || 12}:${String(at.getUTCMinutes()).padStart(2, '0')}${hour < 12 ? 'am' : 'pm'} (UTC)`, resetsAt: at.toISOString() };
}

export const aiTask = (id: string, order: number, over: Record<string, unknown> = {}) => ({
  id, order, title: `Write ${id}`, description: `Write ${id}`, type: 'ai', prompt: `write ${id}`, sliceType: 'AFK', autonomy: 'AFK', dependencies: [], ...over,
});

/**
 * What the daemon finds its tools on: this Node and the system's own, so a
 * coding agent really installed here is neither probed nor started. Windows
 * keeps the host's, whose git and shims have no one folder.
 */
function toolsPath(root: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  const tools = join(root, 'tools');
  mkdirSync(tools);
  symlinkSync(process.execPath, join(tools, 'node'));
  return [tools, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter);
}

/** The server package a command starts its daemon from, standing for the bundled daemon. */
function shimWebPackage(root: string): void {
  const web = join(root, 'node_modules', '@ordewell', 'web');
  mkdirSync(join(web, 'dist', 'server'), { recursive: true });
  writeFileSync(join(web, 'package.json'), JSON.stringify({ name: '@ordewell/web', version: '0.0.0' }));
  writeFileSync(join(web, 'dist', 'server', 'main.js'), `require(${JSON.stringify(join(root, 'app', 'daemon.js'))});\n`);
}

export class Headless {
  private daemon?: ChildProcess;

  private constructor(readonly root: string, readonly port: number, private readonly env: NodeJS.ProcessEnv) {}

  /** With `daemon: false` none is started: the first command that needs one starts it, as on a fresh machine. */
  static async start({ daemon = true }: { daemon?: boolean } = {}): Promise<Headless> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-headless-')));
    const state = join(root, 'state');
    mkdirSync(state);
    // Bundled once: started from the sources, each command would first compile them for seconds.
    await build({ entryPoints: SOURCES, outdir: join(root, 'app'), bundle: true, platform: 'node', format: 'cjs', external: ['@ordewell/core', '@ordewell/core/*', 'ws', 'hono', 'hono/*'], logLevel: 'error' });
    const env: NodeJS.ProcessEnv = {
      ...process.env, ...homeEnv(root), PATH: pathWithFake(FAKE_CLAUDE, 'claude', toolsPath(root)),
      AI_PROVIDER: 'claude-code', ORDEWELL_ENABLED_RUNNERS: 'claude-code', ORDEWELL_NO_VERSION_CHECK: '1', ORDEWELL_DIRENV: 'false',
      FAKE_CLAUDE_STATE: state, FAKE_CLAUDE_LOG: join(root, 'said.jsonl'), NODE_PATH: join(REPO, 'node_modules'), NO_COLOR: '1',
    };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[name];
    const ordewell = new Headless(root, await unusedPort(), env);
    if (daemon) await ordewell.startDaemon();
    else shimWebPackage(root);
    return ordewell;
  }

  private async startDaemon(): Promise<void> {
    const pidFile = join(this.root, 'daemon.pid');
    const daemon = spawn(process.execPath, [join(this.root, 'app', 'daemon.js'), '--port', String(this.port), '--pid-file', pidFile], { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.daemon = daemon;
    let said = '';
    for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', (chunk: Buffer) => { said = (said + chunk.toString()).slice(-4000); });
    const until = Date.now() + patient(45_000);
    for (;;) {
      if (daemon.exitCode !== null || Date.now() > until) {
        daemon.kill('SIGKILL');
        throw new Error(`the daemon did not start: ${said}`);
      }
      try {
        if (readFileSync(pidFile, 'utf8').trim() === String(daemon.pid)) return;
      } catch { /* not listening yet */ }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  private async killDaemon(): Promise<void> {
    const { daemon } = this;
    if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
    const gone = new Promise((r) => daemon.once('exit', r));
    daemon.kill('SIGKILL');
    await gone;
  }

  /** The daemon gone and another in its place, as between two jobs on the same files. */
  async restart(): Promise<void> {
    await this.killDaemon();
    await this.startDaemon();
  }

  /** A repository with one commit, for one test's sessions. */
  workspace(name: string): string {
    const dir = join(this.root, name);
    mkdirSync(dir);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'T');
    git('config', 'user.email', 't@example.com');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'README.md'), 'hello\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'initial');
    return dir;
  }

  /** A goal whose planner makes `turns` in order. */
  goal(name: string, turns: PlannerTurn[]): string {
    const file = join(this.root, `${name}-turns.json`);
    writeFileSync(file, JSON.stringify(turns.map((turn) => ({ calls: [], ...turn }))));
    return `Do ${name}. ${cue({ turnsFrom: file })}`;
  }

  /** `ordewell <args>` in `cwd`, with `input` piped in, to its end. */
  run(cwd: string, args: string[], { input = '', timeout = patient(60_000) }: { input?: string; timeout?: number } = {}): Promise<Ran> {
    return new Promise((done) => {
      const child = spawn(process.execPath, [join(this.root, 'app', 'cli.js'), ...args, '--port', String(this.port)], { cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
      const out = { stdout: '', stderr: '' };
      child.stdout.on('data', (chunk: Buffer) => { out.stdout += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { out.stderr += chunk.toString(); });
      const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
      child.on('close', (code) => { clearTimeout(timer); done({ code, ...out }); });
      child.stdin.end(input);
    });
  }

  /** `ordewell resume-run`, and the run followed to its end, which a quick stand-in may reach before the follower is there. */
  async resumeToTheEnd(cwd: string): Promise<void> {
    const resumed = await this.run(cwd, ['resume-run'], { timeout: patient(25_000) });
    if (resumed.code !== 0) throw new Error(`resume-run exited ${resumed.code}: ${resumed.stderr}`);
    const done = await this.run(cwd, ['run', '--unattended', '--stop-on-limit'], { timeout: patient(25_000) });
    if (done.code !== 0 && !done.stderr.includes('Every task has already completed')) throw new Error(`run exited ${done.code}: ${done.stderr}`);
  }

  async stop(): Promise<void> {
    await this.killDaemon();
    await removeDir(this.root);
  }
}
