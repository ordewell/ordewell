import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createTask, listSessions, pinSession, saveSession, type LegacyPlanState, type PlanStatus, type SessionMeta } from '@ordewell/core';
import { registerCommands, type CommandDeps } from '../CommandRegistry';
import { handleSlashCommand, type SlashDeps } from '../SlashParser';
import { __quickPicks, __resetQuickPicks, __setWorkspaceFolders, type FakeQuickPick } from '../../test/vscode.mock';
import { sessionStatusWord } from '../sessionStatusWord';

/*
 * The VS Code session pickers say each session's status in words, as the TUI
 * and desktop do, and say Running when the session's run is live in a daemon
 * or the Desktop app.
 */

const registerCommand = vscode.commands.registerCommand as unknown as ReturnType<typeof vi.fn>;

function plan(): LegacyPlanState {
  const at = '2026-01-01T00:00:00Z';
  return {
    tasks: [createTask({ id: 't1', order: 1, title: 'Parse JSON', assignedRunner: 'claude-code' })],
    generatedAt: at,
    status: 'approved',
    runners: ['claude-code'],
    lastUpdated: at,
  };
}

const meta = (id: string, status: PlanStatus): SessionMeta => ({
  id,
  goal: 'a goal',
  runners: ['claude-code'],
  taskCount: 1,
  status,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});

type Row = vscode.QuickPickItem & { sessionId: string };

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-status-'));
  __setWorkspaceFolders([workspace]);
  __resetQuickPicks();
});
afterEach(() => {
  for (const pick of __quickPicks) pick.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function register() {
  registerCommand.mockClear();
  const session = { loadPlan: vi.fn(), runSnapshot: vi.fn(), sessionId: 'window', enabledRunnerList: () => undefined };
  registerCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
    session,
    chatProvider: { restoreChat: vi.fn(), showPlan: vi.fn(), adoptRun: vi.fn() },
    fsAdapter: { getWorkspaceRoot: () => workspace },
    setCurrentPlan: vi.fn(),
    setCurrentGoal: vi.fn(),
    persistState: vi.fn(),
    sendRunSettings: vi.fn(),
    sendRunners: vi.fn(),
    settingsService: { getEnabledRunners: () => undefined, updateEnabledRunners: vi.fn() },
    config: { enabledRunners: [] },
    log: vi.fn(),
  } as unknown as CommandDeps);
  const command = (id: string) => registerCommand.mock.calls.find(([name]) => name === id)![1] as () => Promise<void>;
  return { session, command };
}

async function opened(count: number): Promise<FakeQuickPick> {
  await vi.waitFor(() => expect(__quickPicks.at(-1)?.items.length).toBe(count));
  return __quickPicks.at(-1)!;
}

function writeLease(sessionId: string, runLive: boolean): void {
  const dir = path.join(workspace, '.ordewell', 'sessions', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(dir, 'lease.json'), JSON.stringify(
    { hostId: 'h', pid: process.pid, host: { kind: 'daemon', port: 4000 }, since: now, heartbeatAt: now, runnerGroups: [], runLive }));
}

describe('sessionStatusWord', () => {
  it('words an approved plan as started, a completed one as settled, and leaves other statuses alone', () => {
    expect(sessionStatusWord(meta('s1', 'approved'), new Set())).toBe('started');
    expect(sessionStatusWord(meta('s2', 'completed'), new Set())).toBe('settled');
    expect(sessionStatusWord(meta('s3', 'running'), new Set())).toBe('running');
    expect(sessionStatusWord(meta('s4', 'draft'), new Set())).toBe('draft');
  });

  it('says Running for a session with a live run, whatever its saved status says', () => {
    expect(sessionStatusWord(meta('s1', 'approved'), new Set(['s1']))).toBe('Running');
    expect(sessionStatusWord(meta('s2', 'completed'), new Set(['s2']))).toBe('Running');
  });
});

describe('the VS Code session pickers\' status words', () => {
  it('says Running in both pickers when a saved session has a live runLive lease', async () => {
    saveSession(plan(), 'ran goal', workspace);
    const id = listSessions(workspace)[0]!.id;
    writeLease(id, true);

    const h = register();
    const loading = h.command('ordewell.loadSession')();
    const fromCommand = await opened(1);
    const commandDetail = (fromCommand.items[0] as Row).detail ?? '';
    expect(commandDetail).not.toMatch(/approved/);
    expect(commandDetail).toMatch(/Running/);
    fromCommand.__escape();
    await loading;

    __resetQuickPicks();
    const handling = handleSlashCommand('/sessions', {} as unknown as SlashDeps);
    const fromSlash = await opened(1);
    const slashDetail = (fromSlash.items[0] as Row).detail ?? '';
    expect(slashDetail).not.toMatch(/approved/);
    expect(slashDetail).toMatch(/Running/);
    fromSlash.__escape();
    await handling;
  });

  it('words an approved session started and a completed one settled when no lease is live', async () => {
    saveSession(plan(), 'started goal', workspace);
    saveSession({ ...plan(), status: 'completed' }, 'settled goal', workspace);
    const listed = listSessions(workspace);
    const approvedId = listed.find((session) => session.goal === 'started goal')!.id;
    const completedId = listed.find((session) => session.goal === 'settled goal')!.id;

    const h = register();
    const loading = h.command('ordewell.loadSession')();
    const fromCommand = await opened(2);
    const commandRows = new Map((fromCommand.items as Row[]).map((row) => [row.sessionId, row.detail ?? '']));
    expect(commandRows.get(approvedId)).toMatch(/Status: started\b/);
    expect(commandRows.get(approvedId)).not.toMatch(/approved/);
    expect(commandRows.get(approvedId)).toMatch(/\| Updated: /);
    expect(commandRows.get(completedId)).toMatch(/Status: settled\b/);
    expect(commandRows.get(completedId)).not.toMatch(/completed/);
    fromCommand.__escape();
    await loading;

    __resetQuickPicks();
    const handling = handleSlashCommand('/sessions', {} as unknown as SlashDeps);
    const fromSlash = await opened(2);
    const slashRows = new Map((fromSlash.items as Row[]).map((row) => [row.sessionId, row.detail ?? '']));
    expect(slashRows.get(approvedId)).toMatch(/Status: started\b/);
    expect(slashRows.get(approvedId)).not.toMatch(/approved/);
    expect(slashRows.get(approvedId)).toMatch(/· Runners: claude-code$/);
    expect(slashRows.get(completedId)).toMatch(/Status: settled\b/);
    expect(slashRows.get(completedId)).not.toMatch(/completed/);
    fromSlash.__escape();
    await handling;
  });

  it('leaves a holder with no live run as started, and reads leases again on the picker\'s list refresh', async () => {
    saveSession(plan(), 'idle holder', workspace);
    const id = listSessions(workspace)[0]!.id;
    writeLease(id, false);
    const h = register();
    const loading = h.command('ordewell.loadSession')();
    const pick = await opened(1);
    expect((pick.items[0] as Row).detail).toMatch(/Status: started\b/);

    writeLease(id, true);
    pinSession(workspace, id);
    await vi.waitFor(() => expect((pick.items[0] as Row).detail).toMatch(/Status: Running\b/));
    pick.__escape();
    await loading;
  });
});
