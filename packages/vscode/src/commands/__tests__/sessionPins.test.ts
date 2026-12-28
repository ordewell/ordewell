import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createTask, lastOpenedTimes, listPins, listSessions, pinSession, saveSession, unpinSession, type LegacyPlanState } from '@ordewell/core';
import { registerCommands, type CommandDeps } from '../CommandRegistry';
import { handleSlashCommand, type SlashDeps } from '../SlashParser';
import { __quickPicks, __resetQuickPicks, __setWorkspaceFolders, type FakeQuickPick } from '../../test/vscode.mock';

/*
 * VS Code runs core in its own process and holds no daemon socket: its
 * session picker reads the workspace's one pin list from core, pins and
 * unpins through it, and hears another surface's pin from the list's file, so
 * a pin made in the desktop or the TUI moves the row while the picker is open.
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

type Row = vscode.QuickPickItem & { sessionId: string };
const ids = (pick: FakeQuickPick): string[] => (pick.items as unknown as Row[]).map((item) => item.sessionId);

let workspace: string;
let listed: string[];
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-pins-'));
  __setWorkspaceFolders([workspace]);
  __resetQuickPicks();
  for (const goal of ['first goal', 'second goal', 'third goal']) saveSession(plan(), goal, workspace);
  // Today's order, which every unpinned row keeps.
  listed = listSessions(workspace).map((meta) => meta.id);
});
afterEach(() => {
  for (const pick of __quickPicks) pick.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function register() {
  registerCommand.mockClear();
  const session = { loadPlan: vi.fn(), runSnapshot: vi.fn(), sessionId: 'window', activity: { starting: false }, enabledRunnerList: () => undefined };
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

async function opened(): Promise<FakeQuickPick> {
  await vi.waitFor(() => expect(__quickPicks.at(-1)?.items.length).toBe(3));
  return __quickPicks.at(-1)!;
}

describe('the VS Code session picker with pins', () => {
  it('re-orders, pinned first, when another surface pins or unpins while it is open', async () => {
    const [newest, middle, oldest] = listed;
    pinSession(workspace, middle!);
    const h = register();
    const loading = h.command('ordewell.loadSession')();
    const pick = await opened();
    expect(ids(pick)).toEqual([middle, newest, oldest]);

    // The desktop pins the oldest, through the daemon, which writes the same list.
    pinSession(workspace, oldest!);
    await vi.waitFor(() => expect(ids(pick)).toEqual([middle, oldest, newest]));

    // And the TUI unpins the middle one.
    unpinSession(workspace, middle!);
    await vi.waitFor(() => expect(ids(pick)).toEqual([oldest, newest, middle]));

    pick.__escape();
    await loading;
  });

  it('pins and unpins a row from its button, in the list every surface shares', async () => {
    const [newest, middle, oldest] = listed;
    const h = register();
    const loading = h.command('ordewell.loadSession')();
    const pick = await opened();

    pick.__triggerItemButton(2);
    expect(listPins(workspace)).toEqual([oldest]);
    expect(ids(pick)).toEqual([oldest, newest, middle]);
    expect(((pick.items[0] as unknown as Row).buttons?.[0] as { tooltip?: string }).tooltip).toBe('Unpin');

    pick.__triggerItemButton(0);
    expect(listPins(workspace)).toEqual([]);
    expect(ids(pick)).toEqual(listed);

    pick.__escape();
    await loading;
  });

  it('records the open when the user picks a session, and only then', async () => {
    const h = register();
    const cancelled = h.command('ordewell.loadSession')();
    (await opened()).__escape();
    await cancelled;
    expect(lastOpenedTimes(workspace)).toEqual({});

    const loading = h.command('ordewell.loadSession')();
    (await opened()).__accept(1);
    await loading;
    expect(h.session.loadPlan).toHaveBeenCalledWith(expect.anything(), expect.anything(), workspace, { sessionId: listed[1] });
    expect(Object.keys(lastOpenedTimes(workspace))).toEqual([listed[1]]);
  });

  it('stops hearing the list once the picker closes', async () => {
    const h = register();
    const loading = h.command('ordewell.loadSession')();
    const pick = await opened();
    pick.__escape();
    await loading;
    pinSession(workspace, listed[2]!);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ids(pick)).toEqual(listed);
  });
});

describe('/sessions with pins', () => {
  it('shows the pinned sessions first and loads the picked one', async () => {
    pinSession(workspace, listed[2]!);
    const executeCommand = vscode.commands.executeCommand as unknown as ReturnType<typeof vi.fn>;
    executeCommand.mockClear();
    executeCommand.mockResolvedValueOnce(true);
    const handling = handleSlashCommand('/sessions', {} as unknown as SlashDeps);
    const pick = await opened();
    expect(ids(pick)).toEqual([listed[2], listed[0], listed[1]]);
    pick.__accept(0);
    await handling;
    expect(executeCommand).toHaveBeenCalledWith('ordewell.loadSessionById', listed[2]);
    expect(Object.keys(lastOpenedTimes(workspace))).toEqual([listed[2]]);
  });
});
