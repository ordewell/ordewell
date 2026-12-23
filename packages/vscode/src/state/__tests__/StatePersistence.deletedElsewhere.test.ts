import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createSession, createTask, deleteSession, LeaseHost, RunnerRegistry, BufferedTaskOutputSource, RUN_SETTINGS_DEFAULTS, saveSession, saveState, loadSession } from '@ordewell/core';
import type { IAiService, IRunner, LegacyPlanState, ModelResolver, Session } from '@ordewell/core';
import { fakeConfig, fakeFileSystem } from '@ordewell/core/testing';
import { ChatViewProvider } from '../../providers/ChatViewProvider';
import { persistState, restoreState, saveCurrentSession, type PersistenceDeps } from '../StatePersistence';

const SESSION = 'session-dddd0004';

function plan(): LegacyPlanState {
  const at = '2026-12-01T01:00:00.000Z';
  return {
    tasks: [createTask({ id: 't1', order: 1, title: 'Parse JSON', prompt: 'do it', assignedRunner: 'claude-code' })],
    generatedAt: at,
    status: 'draft',
    runners: ['claude-code'],
    lastUpdated: at,
    conversationHistory: [{ role: 'user', content: 'build me a parser', timestamp: at }],
  };
}

/** A VS Code window opening on the snapshot an earlier one left in this workspace. */
describe('a window whose session was deleted while no window was open', () => {
  let workspace: string;
  const hosts: LeaseHost[] = [];

  beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-deleted-')); });
  afterEach(() => {
    for (const host of hosts.splice(0)) host.releaseAll();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function window() {
    const leaseHost = new LeaseHost({ id: `vscode-${hosts.length}`, alive: () => true, kind: () => ({ kind: 'vscode' }) });
    hosts.push(leaseHost);
    const session: Session = createSession({
      config: fakeConfig(),
      notifications: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), confirm: vi.fn().mockResolvedValue(undefined) },
      runner: { spawn: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 } as unknown as IRunner,
      registry: new RunnerRegistry(),
      workspaceRoot: () => workspace,
      fsAdapter: fakeFileSystem({ getWorkspaceRoot: () => workspace }),
      broadcast: () => {},
      modelResolver: { getCachedRunnerModels: () => [], modelsForRunners: vi.fn().mockResolvedValue({}) } as unknown as ModelResolver,
      settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' } }),
      aiService: { reset: () => {}, hasActiveConversation: () => false } as unknown as IAiService,
      taskOutput: new BufferedTaskOutputSource(),
      saveSession,
      leaseHost,
    });
    const chatProvider = new ChatViewProvider({ toString: () => 'file:///ext' } as unknown as vscode.Uri);
    chatProvider.postMessage = () => {};
    let current: LegacyPlanState = { ...plan(), tasks: [], conversationHistory: [] };
    let goal = '';
    const deps: PersistenceDeps = {
      session, chatProvider,
      getCurrentPlan: () => current,
      setCurrentPlan: (p) => { current = p; },
      getCurrentGoal: () => goal,
      setCurrentGoal: (g) => { goal = g; },
      seedRunners: () => {},
      workspaceRoot: () => workspace,
      log: () => {},
      warn: vi.fn(),
    };
    const close = () => {
      persistState(deps);
      session.destroy();
      leaseHost.releaseAll();
    };
    return { deps, close, titles: () => current.tasks.map((t) => t.title) };
  }

  /** A window that worked on the session, saved it if `saved`, and closed. */
  function earlierWindow({ saved }: { saved: boolean }): void {
    if (saved) saveSession(plan(), 'build me a parser', workspace, SESSION);
    saveState(plan(), workspace, SESSION);
    const w = window();
    restoreState(w.deps);
    expect(w.titles()).toEqual(['Parse JSON']);
    w.close();
  }

  const sessionFiles = () => fs.readdirSync(path.join(workspace, '.ordewell', 'sessions')).filter((f) => f.endsWith('.json')).map((f) => path.join(workspace, '.ordewell', 'sessions', f));

  it('leaves the session deleted, and saves nothing of it back', () => {
    earlierWindow({ saved: true });
    expect(deleteSession(SESSION, workspace)).toBe(true);

    const w = window();
    restoreState(w.deps);
    expect(w.titles()).toEqual([]);
    saveCurrentSession(w.deps);
    w.close();

    expect(loadSession(SESSION, workspace)).toBeNull();
    const again = window();
    restoreState(again.deps);
    expect(again.titles()).toEqual([]);
  });

  it('restores a session that was never saved', () => {
    earlierWindow({ saved: false });
    const w = window();
    restoreState(w.deps);
    expect(w.titles()).toEqual(['Parse JSON']);
  });

  it('restores a snapshot from an Ordewell that did not note whether its session was saved', () => {
    saveSession(plan(), 'build me a parser', workspace, SESSION);
    saveState(plan(), workspace, SESSION);
    const file = path.join(workspace, '.ordewell', 'state.json');
    const older = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete older.sessionSaved;
    fs.writeFileSync(file, JSON.stringify(older));
    deleteSession(SESSION, workspace);

    const w = window();
    restoreState(w.deps);
    expect(w.titles()).toEqual(['Parse JSON']);
  });

  it('restores the snapshot when the session file is there but cannot be parsed', () => {
    earlierWindow({ saved: true });
    fs.writeFileSync(sessionFiles()[0], '{"meta": {"id": "sess');
    const w = window();
    restoreState(w.deps);
    expect(w.titles()).toEqual(['Parse JSON']);
  });

  it('restores the snapshot when that file was moved aside as corrupt', () => {
    earlierWindow({ saved: true });
    const [file] = sessionFiles();
    fs.renameSync(file, `${file}.1764554400000.corrupt`);
    const w = window();
    restoreState(w.deps);
    expect(w.titles()).toEqual(['Parse JSON']);
  });

  it('leaves it deleted when all that is left is the lease of a host that died', () => {
    earlierWindow({ saved: true });
    deleteSession(SESSION, workspace);
    const dir = path.join(workspace, '.ordewell', 'sessions', SESSION);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'lease.json'), '{}');
    const w = window();
    restoreState(w.deps);
    expect(w.titles()).toEqual([]);
  });

  it('restores the snapshot when only the file went and the logs beside it are still there', () => {
    earlierWindow({ saved: true });
    fs.rmSync(sessionFiles()[0]);
    const dir = path.join(workspace, '.ordewell', 'sessions', SESSION, 'task-logs');
    fs.mkdirSync(dir, { recursive: true });
    const w = window();
    restoreState(w.deps);
    expect(w.titles()).toEqual(['Parse JSON']);
  });

  it('restores the snapshot when the sessions folder itself is gone or cannot be listed', () => {
    earlierWindow({ saved: true });
    const sessions = path.join(workspace, '.ordewell', 'sessions');
    fs.renameSync(sessions, `${sessions}-away`);
    const w = window();
    restoreState(w.deps);
    expect(w.titles()).toEqual(['Parse JSON']);
    w.close();

    fs.rmSync(sessions, { recursive: true, force: true });
    fs.writeFileSync(sessions, 'not a folder\n');
    const listed = window();
    restoreState(listed.deps);
    expect(listed.titles()).toEqual(['Parse JSON']);
  });
});
