import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GrepOptions, ToolOutcome } from '../../interfaces/IFileSystem';
import { withPath } from '../../utils/shellPath';
import { BaseFileSystem } from '../BaseFileSystem';
import { ordewellTools, runTool } from '../harness/ordewell/tools';
import { pathWithoutRg } from '../harness/ordewell/tools/__tests__/helpers';
import { plannerGlob, plannerGrep } from '../plannerSearch';
import { createWorkspaceReader } from '../workspaceReader';
import { git, haveRg, plannerHost, put, scratch } from './searchKit';

/*
 * Every tool that searches, by where it searches, with ripgrep and without:
 * each finds the one file there is to find, and never one that is ignored.
 * Each of these tools has once found nothing, or an ignored file, in one of
 * these places while it worked in the others.
 */

// With CRLF line ends, as a checkout on Windows has them.
const NEEDLE = 'export function needle() {}\r\n';

function project(root: string): void {
  put(root, '.gitignore', 'private/\n*.env\n');
  put(root, 'src/find-me.ts', NEEDLE);
  put(root, 'private/find-me.ts', NEEDLE);
  put(root, 'src/find-me.env', NEEDLE);
}

/** A file that a person keeps out of git by `info/exclude`, as `checkout` has it. */
const excluded = (root: string) => put(root, 'own/find-me.ts', NEEDLE);

/** Ordewell's own folder in a workspace, which hides itself. */
function state(root: string): void {
  put(root, '.ordewell/.gitignore', '*\n');
  put(root, '.ordewell/sessions/find-me.ts', NEEDLE);
}

/** A folder whose own name, and the one it lies in, are names a search leaves out below it. */
const home = () => path.join(scratch(), 'dist', 'build');

function checkout(root: string): string {
  project(root);
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'x');
  put(root, '.git/info/exclude', 'own/\n');
  excluded(root);
  state(root);
  return root;
}

function worktree(from: string, repo: string, ...at: string[]): string {
  const root = path.join(repo, '.ordewell', 'worktrees', ...at);
  git(from, 'worktree', 'add', '-q', '-b', at.join('-'), root);
  project(root);
  excluded(root);
  return root;
}

interface Place { workspace: string; /** The project's folder in it. */ at?: string; /** The app names a folder that is no repository so. */ repo?: string }

const PLACES: Record<string, () => Place> = {
  'the main checkout': () => ({ workspace: checkout(home()) }),
  'a task\'s worktree': () => {
    const repo = checkout(home());
    return { workspace: worktree(repo, repo, 'run', 'task') };
  },
  'a subplanner\'s worktree': () => {
    const repo = checkout(home());
    return { workspace: worktree(worktree(repo, repo, 'run', 'task'), repo, 'child', 'task') };
  },
  'a repo group': () => {
    const workspace = home();
    checkout(path.join(workspace, 'api'));
    state(workspace);
    return { workspace, at: 'api/', repo: '.' };
  },
  'a plain folder': () => {
    const workspace = home();
    project(workspace);
    state(workspace);
    return { workspace, repo: '.' };
  },
};

/** The planner's tools as a host has them, over core's search. */
class Planner extends BaseFileSystem {
  constructor(private readonly root: string, private readonly rg: boolean) { super(); }
  getWorkspaceRoot() { return this.root; }
  protected globImpl(pattern: string, abs: string, limit: number) { return plannerGlob(plannerHost(this.root, this.rg), pattern, abs, limit); }
  protected grepImpl(pattern: string, abs: string, opts: GrepOptions) { return plannerGrep(plannerHost(this.root, this.rg), pattern, abs, opts); }
  protected readFileImpl(): Promise<ToolOutcome> { throw new Error('not a search'); }
  protected listDirImpl(): Promise<ToolOutcome> { throw new Error('not a search'); }
  protected execBashImpl(): Promise<ToolOutcome> { throw new Error('not a search'); }
}

/** The files an answer names, each once: what stands before `:<number>` in a row, or the whole row. */
const filesIn = (answer: string) => [...new Set(answer.split('\n').filter((row) => row !== '' && !row.startsWith('===')).map((row) => row.replace(/:\d+(:.*)?$/s, '')))].sort();

type Tools = Record<string, () => Promise<string[]>>;

function agentTools({ workspace }: Place, rg: boolean): Tools {
  const env = rg ? process.env : withPath(process.env, pathWithoutRg(scratch()));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await runTool(ordewellTools.find((tool) => tool.name === name)!, args, { worktree: workspace, outputDir: path.join(scratch(), 'out'), signal: new AbortController().signal, env });
    expect(String(result.details?.engine).startsWith('ripgrep'), result.text).toBe(rg);
    return filesIn(result.text);
  };
  return {
    'agent glob': () => call('glob', { pattern: '**/find-me*' }),
    'agent grep': () => call('grep', { pattern: 'needle' }),
  };
}

function plannerTools({ workspace }: Place, rg: boolean): Tools {
  const planner = new Planner(workspace, rg);
  const files = async (answer: Promise<ToolOutcome>) => filesIn((await answer).output);
  return {
    'planner glob': () => files(planner.glob('**/find-me*')),
    'planner grep': () => files(planner.grep('needle', { outputMode: 'content' })),
    'planner find_symbol': () => files(planner.findSymbol('needle')),
  };
}

function appTools({ workspace, repo }: Place): Tools {
  const reader = createWorkspaceReader({ config: { workspaceRepos: [] } });
  const target = { workspace, repo };
  // The tree shows an ignored entry marked as one.
  const tree = async (dir: string): Promise<string[]> => (await Promise.all((await reader.tree(target, dir)).entries
    .filter((entry) => !entry.ignored)
    .map((entry) => (entry.kind === 'file' ? [entry.path] : tree(entry.path))))).flat();
  return {
    'app file list': async () => (await tree('')).filter((file) => file.includes('find-me')),
    'app file search': async () => (await reader.find(target, { query: 'find-me' })).matches.map((match) => match.path),
    'app text search': async () => (await reader.find(target, { query: 'needle', text: true })).matches.map((match) => match.path),
  };
}

describe.each(Object.keys(PLACES))('a search in %s', (name) => {
  const ENGINES: Record<string, (place: Place) => Tools> = {
    ...(haveRg ? { 'with ripgrep': (place: Place) => ({ ...agentTools(place, true), ...plannerTools(place, true) }) } : {}),
    'without ripgrep': (place) => ({ ...agentTools(place, false), ...plannerTools(place, false) }),
    'in the app, which uses git': appTools,
  };

  it.each(Object.keys(ENGINES))('finds the file, and none that is ignored, %s', async (engine) => {
    const place = PLACES[name]();
    const tools = Object.entries(ENGINES[engine](place));
    const found = await Promise.all(tools.map(async ([tool, search]) => [tool, await search()]));
    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(tools.map(([tool]) => [tool, [`${place.at ?? ''}src/find-me.ts`]])));
  });
});
