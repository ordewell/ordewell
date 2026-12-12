import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as vscode from 'vscode';
import { listSessions, readSession } from '@ordewell/core';
import { handleSlashCommand, isKnownSlashCommand, type SlashDeps } from '../SlashParser';
import { resolveSlashAlias, isBuiltinSlashCommand, slashHelp } from '@ordewell/ui/protocol';
import { __quickPicks, __quickPickScript, __resetQuickPicks } from '../../test/vscode.mock';

vi.mock('@ordewell/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ordewell/core')>();
  return { ...actual, listSessions: vi.fn(), readSession: vi.fn() };
});

const showInformationMessage = vscode.window.showInformationMessage as unknown as ReturnType<typeof vi.fn>;
const executeCommand = vscode.commands.executeCommand as unknown as ReturnType<typeof vi.fn>;

// The /sessions branch touches none of SlashDeps; an empty stub keeps the
// alias test about routing, not the planner wizard.
const deps = {} as unknown as SlashDeps;

const SESSION = {
  id: 's1',
  goal: 'Ship it',
  taskCount: 2,
  createdAt: 1700000000000,
  status: 'active',
  runners: ['codex'],
};

beforeEach(() => {
  vi.mocked(listSessions).mockReturnValue([] as never);
  __resetQuickPicks();
  showInformationMessage.mockReset();
  executeCommand.mockClear();
});

describe('/resume alias for /sessions (VS Code)', () => {
  it('is a built-in that resolves to /sessions and is listed in /help as an alias', () => {
    expect(isBuiltinSlashCommand('/resume')).toBe(true);
    expect(isBuiltinSlashCommand('/RESUME')).toBe(true);
    expect(isKnownSlashCommand('/resume')).toBe(true);
    expect(resolveSlashAlias('/resume')).toBe('/sessions');
    expect(resolveSlashAlias('/sessions')).toBe('/sessions');

    const line = slashHelp().split('\n').find((l) => l.startsWith('/resume'));
    expect(line).toBeDefined();
    expect(line).toContain('Alias for /sessions');
    expect(line).toMatch(/saved session/i);
  });

  it('shows the same "No saved sessions." note as /sessions', async () => {
    vi.mocked(listSessions).mockReturnValue([] as never);

    await handleSlashCommand('/sessions', deps);
    await handleSlashCommand('/resume', deps);

    expect(showInformationMessage.mock.calls.map((c) => c[0])).toEqual([
      'No saved sessions.',
      'No saved sessions.',
    ]);
  });

  it('opens the same saved-session picker and does nothing on cancel', async () => {
    vi.mocked(listSessions).mockReturnValue([SESSION] as never);
    __quickPickScript.push((pick) => pick.__escape(), (pick) => pick.__escape());

    await handleSlashCommand('/sessions', deps);
    await handleSlashCommand('/resume', deps);

    expect(executeCommand).not.toHaveBeenCalled();
    const [fromSessions, fromResume] = __quickPicks;
    expect(fromResume!.placeholder).toEqual(fromSessions!.placeholder);
    expect(fromSessions!.items.map((o) => (o as unknown as { sessionId: string }).sessionId)).toEqual(['s1']);
    expect(fromResume!.items.map((o) => (o as unknown as { sessionId: string }).sessionId)).toEqual(['s1']);
  });

  it('loads the picked session through the same command path', async () => {
    vi.mocked(listSessions).mockReturnValue([SESSION] as never);
    __quickPickScript.push((pick) => pick.__accept(0), (pick) => pick.__accept(0));
    vi.mocked(readSession).mockReturnValue({ plan: {} } as never);

    await handleSlashCommand('/sessions', deps);
    await handleSlashCommand('/resume', deps);

    expect(executeCommand.mock.calls).toEqual([
      ['ordewell.loadSessionById', 's1'],
      ['ordewell.loadSessionById', 's1'],
    ]);
  });
});
