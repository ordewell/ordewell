import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { FakeWorktreeIsolation } from '@ordewell/core/testing';
import { LeftoverSweep, listSessions, saveSession, sessionDataDir, type LegacyPlanState } from '@ordewell/core';
import { registerCommands, type CommandDeps } from '../CommandRegistry';
import { __quickPicks, __resetQuickPicks, __setWorkspaceFolders, type FakeQuickPick } from '../../test/vscode.mock';

/*
 * VS Code lists sessions from core in its own process: each row says what the
 * session's data dir holds on disk, and a session whose logs the sweep
 * trimmed after 60 days unopened still loads, its conversation whole, and the
 * chat says where its logs went.
 */

const registerCommand = vscode.commands.registerCommand as unknown as ReturnType<typeof vi.fn>;
const DAY = 24 * 60 * 60 * 1000;
const CONVERSATION = [{ role: 'user' as const, content: 'Make the thing', timestamp: '2026-01-01T00:00:00Z' }];

function plan(createdDaysAgo: number): LegacyPlanState {
  const at = new Date(Date.now() - createdDaysAgo * DAY).toISOString();
  return { tasks: [], generatedAt: at, status: 'draft', runners: ['claude-code'], lastUpdated: at, conversationHistory: CONVERSATION };
}

/** Save as the clock read 90 days ago: a save stamps `updatedAt` from the clock, and the sweep counts a save as use. */
function savedLongAgo(save: () => void): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() - 90 * DAY);
    save();
  } finally {
    vi.useRealTimers();
  }
}

function withLog(workspace: string, id: string, bytes: number): void {
  const dir = path.join(sessionDataDir(id, workspace), 'tasks', 'task-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '1.jsonl'), 'x'.repeat(bytes));
}

type Row = vscode.QuickPickItem & { sessionId: string };

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-trimmed-'));
  __setWorkspaceFolders([workspace]);
  __resetQuickPicks();
});
afterEach(() => {
  for (const pick of __quickPicks) pick.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function register() {
  registerCommand.mockClear();
  const chatProvider = { restoreChat: vi.fn(), showPlan: vi.fn(), adoptRun: vi.fn() };
  registerCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
    session: { loadPlan: vi.fn(), runSnapshot: vi.fn(), sessionId: 'window', activity: { starting: false }, enabledRunnerList: () => undefined },
    chatProvider,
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
  return { chatProvider, command };
}

async function opened(count: number): Promise<FakeQuickPick> {
  await vi.waitFor(() => expect(__quickPicks.at(-1)?.items.length).toBe(count));
  return __quickPicks.at(-1)!;
}

describe('the VS Code session picker on sizes and trimmed logs', () => {
  it('says what each session holds on disk', async () => {
    saveSession(plan(1), 'With logs', workspace, 'session-aaaaaaaaaaaaaaaa');
    withLog(workspace, 'session-aaaaaaaaaaaaaaaa', 2048);
    const h = register();
    const loading = h.command('ordewell.loadSession')();
    const pick = await opened(1);

    await vi.waitFor(() => expect((pick.items[0] as Row).description).toMatch(/ · 2\.0 KB$/));

    pick.__escape();
    await loading;
  });

  it('loads a trimmed session\'s conversation, and tells the chat its logs went', async () => {
    savedLongAgo(() => saveSession(plan(90), 'Old goal', workspace, 'session-aaaaaaaaaaaaaaaa'));
    withLog(workspace, 'session-aaaaaaaaaaaaaaaa', 2048);
    await new LeftoverSweep({ workspace, isolation: new FakeWorktreeIsolation(), held: () => false }).run();
    const trimmedAt = listSessions(workspace)[0]!.trimmedAt;
    expect(trimmedAt).toBeDefined();
    const h = register();
    const loading = h.command('ordewell.loadSession')();

    (await opened(1)).__accept(0);
    await loading;

    expect(h.chatProvider.restoreChat).toHaveBeenCalledWith(expect.objectContaining({ conversationHistory: CONVERSATION, trimmedAt }));
  });
});
