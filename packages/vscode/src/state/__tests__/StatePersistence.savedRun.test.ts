import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createSession, createTask, LeaseHost, RunnerRegistry, BufferedTaskOutputSource, RUN_SETTINGS_DEFAULTS, saveState } from '@ordewell/core';
import type { IAiService, IRunner, LegacyPlanState, ModelResolver } from '@ordewell/core';
import { fakeConfig, fakeFileSystem } from '@ordewell/core/testing';
import { ChatViewProvider } from '../../providers/ChatViewProvider';
import { restoreState, type PersistenceDeps } from '../StatePersistence';

/*
 * A window reload restores `.ordewell/state.json`, a file in the workspace a
 * repository can ship. A run record in it whose paths are not this
 * workspace's own run folder is not adopted, and nothing of it is removed.
 *
 * The tree sits two levels below a fresh temp directory, so even a record
 * that climbs out of the workspace stays inside it.
 */

const SESSION = 'session-state01';

const env = () => { const e = { ...process.env }; for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete e[k]; return e; };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const tops: string[] = [];
const hosts: LeaseHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.releaseAll();
  for (const top of tops.splice(0)) fs.rmSync(top, { recursive: true, force: true });
});

function tree(): { top: string; ws: string; marker: string } {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-saved-')));
  tops.push(top);
  const ws = path.join(top, 'a', 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(top, 'a', 'beside'));
  const marker = path.join(top, 'a', 'beside', 'marker.txt');
  fs.writeFileSync(marker, 'beside the workspace\n');
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'config', 'user.name', 'T');
  git(ws, 'config', 'user.email', 't@example.com');
  git(ws, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(ws, 'README.md'), 'hello\n');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'initial');
  return { top, ws, marker };
}

function plan(run: Record<string, unknown>): LegacyPlanState {
  const at = '2026-12-01T01:00:00.000Z';
  return {
    tasks: [createTask({ id: 't1', order: 1, title: 'Parse JSON', prompt: 'do it', assignedRunner: 'claude-code' })],
    generatedAt: at,
    status: 'draft',
    runners: ['claude-code'],
    lastUpdated: at,
    conversationHistory: [{ role: 'user', content: 'build me a parser', timestamp: at }],
    isolation: { run: { id: 'run00001', session: SESSION, repos: [], shared: [], sharedRepos: [], tasks: {}, ...run }, resolvers: {} },
  } as unknown as LegacyPlanState;
}

async function restore(ws: string): Promise<void> {
  const leaseHost = new LeaseHost({ id: 'vscode', alive: () => true, kind: () => ({ kind: 'vscode' }) });
  hosts.push(leaseHost);
  const session = createSession({
    config: fakeConfig({ worktreeIsolation: true }),
    notifications: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), confirm: vi.fn().mockResolvedValue(undefined) },
    runner: { spawn: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 } as unknown as IRunner,
    registry: new RunnerRegistry(),
    workspaceRoot: () => ws,
    fsAdapter: fakeFileSystem({ getWorkspaceRoot: () => ws }),
    broadcast: () => {},
    modelResolver: { getCachedRunnerModels: () => [], modelsForRunners: vi.fn().mockResolvedValue({}) } as unknown as ModelResolver,
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' } }),
    aiService: { reset: () => {}, hasActiveConversation: () => false } as unknown as IAiService,
    taskOutput: new BufferedTaskOutputSource(),
    leaseHost,
  });
  const chatProvider = new ChatViewProvider({ toString: () => 'file:///ext' } as unknown as vscode.Uri);
  chatProvider.postMessage = () => {};
  let current = { ...plan({}), tasks: [], isolation: undefined } as LegacyPlanState;
  const deps: PersistenceDeps = {
    session,
    chatProvider,
    getCurrentPlan: () => current,
    setCurrentPlan: (p) => { current = p; },
    getCurrentGoal: () => 'build me a parser',
    setCurrentGoal: () => {},
    seedRunners: () => {},
    workspaceRoot: () => ws,
    log: () => {},
    warn: vi.fn(),
  };
  restoreState(deps);
  // The adoption's prune runs in the background, git and the file system awaited.
  await new Promise((r) => setTimeout(r, 1500));
  session.destroy();
}

describe('VS Code restoring a state file whose run record leads outside the workspace', () => {
  it.each(['../..', '../../..'])('removes nothing for a run id of %s', async (id) => {
    const { ws, marker } = tree();
    saveState(plan({ id, workspaceRoot: ws }), ws, SESSION);
    await restore(ws);
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.existsSync(path.join(ws, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(ws, '.git'))).toBe(true);
  });

  it('removes nothing under a state root the record names', async () => {
    const { top, ws, marker } = tree();
    const beside = path.join(top, 'a');
    const kept = path.join(beside, '.ordewell', 'worktrees', 'run00001', 'other', 'marker.txt');
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    fs.writeFileSync(kept, 'not this workspace\'s\n');
    saveState(plan({ workspaceRoot: ws, stateRoot: beside }), ws, SESSION);
    await restore(ws);
    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.existsSync(path.join(ws, 'README.md'))).toBe(true);
  });
});
