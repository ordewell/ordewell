import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadSession, saveChildSession, saveSession } from '@ordewell/core';
import { removeSession } from '../orchestratorPool';

/*
 * Deleting a session discards its children's runs, each named only by a
 * file under the root's folder. A child record whose paths are not under
 * this workspace's own run folders is left as it is.
 *
 * The tree sits two levels below a fresh temp directory, so even a record
 * that climbs out of the workspace stays inside it.
 */

const env = () => { const e = { ...process.env }; for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete e[k]; return e; };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const tops: string[] = [];
afterEach(() => {
  for (const top of tops.splice(0)) rmSync(top, { recursive: true, force: true });
});

function tree(): { top: string; ws: string; marker: string } {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-remove-saved-')));
  tops.push(top);
  const ws = join(top, 'a', 'ws');
  mkdirSync(ws, { recursive: true });
  mkdirSync(join(top, 'a', 'beside'));
  const marker = join(top, 'a', 'beside', 'marker.txt');
  writeFileSync(marker, 'beside the workspace\n');
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'config', 'user.name', 'T');
  git(ws, 'config', 'user.email', 't@example.com');
  git(ws, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(ws, 'README.md'), 'hello\n');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'initial');
  saveSession({ tasks: [], generatedAt: '2026-12-01T00:00:00.000Z', lastUpdated: '2026-12-01T00:00:00.000Z', status: 'approved', runners: ['claude-code'], conversationHistory: [] } as never, 'goal', ws, 'root');
  return { top, ws, marker };
}

function child(ws: string, run: Record<string, unknown>): void {
  const codeRoot = join(ws, '.ordewell', 'worktrees', 'parentrun', '1-delegated');
  saveChildSession({
    tasks: [], generatedAt: '2026-12-01T00:00:00.000Z', lastUpdated: '2026-12-01T00:00:00.000Z', status: 'approved', runners: ['claude-code'], conversationHistory: [],
    isolation: { run: { id: 'childrun', workspaceRoot: codeRoot, stateRoot: ws, repos: [], shared: [], sharedRepos: [], tasks: {}, ...run }, resolvers: {} },
  } as never, 'sub goal', { baseDir: ws, rootSessionId: 'root', sessionId: 'child' });
}

const remove = (ws: string) => removeSession('root', ws, async () => undefined, async () => undefined, async () => undefined);

describe('removeSession with a child run record that leads outside the workspace', () => {
  it.each(['../..', '../../..'])('removes nothing of the child run for a run id of %s', async (id) => {
    const { ws, marker } = tree();
    child(ws, { id });
    await remove(ws);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(join(ws, 'README.md'))).toBe(true);
    expect(existsSync(join(ws, '.git'))).toBe(true);
    expect(loadSession('root', ws)).toBeNull();
  });

  it('removes nothing under a state root that is not the root session\'s workspace', async () => {
    const { top, ws, marker } = tree();
    const beside = join(top, 'a');
    const kept = join(beside, '.ordewell', 'worktrees', 'childrun', 'other', 'marker.txt');
    mkdirSync(join(kept, '..'), { recursive: true });
    writeFileSync(kept, 'not this workspace\'s\n');
    child(ws, { stateRoot: beside });
    await remove(ws);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(join(ws, 'README.md'))).toBe(true);
  });
});
