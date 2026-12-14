import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  addRunnerAccount, defaultAccountHome, listRunnerAccounts, runnerAccountsFile, RunnerRegistry, SettingsService,
} from '@ordewell/core';
import { registerCommands, type CommandDeps } from '../CommandRegistry';

const fn = (mock: unknown) => mock as ReturnType<typeof vi.fn>;
const registerCommand = fn(vscode.commands.registerCommand);
const showQuickPick = fn(vscode.window.showQuickPick);
const showInputBox = fn(vscode.window.showInputBox);
const showInformationMessage = fn(vscode.window.showInformationMessage);
const showWarningMessage = fn(vscode.window.showWarningMessage);
const showErrorMessage = fn(vscode.window.showErrorMessage);

type Item = { label: string; description?: string; detail?: string };

/** The items of each quick pick shown, in order. */
let shownPicks: Item[][] = [];

/** Answer the next quick pick with the item whose label holds `text`; with nothing, dismiss it. */
function pick(text?: string): void {
  showQuickPick.mockImplementationOnce(async (items: Item[] | Promise<Item[]>) => {
    const list = await items;
    shownPicks.push(list);
    if (text === undefined) return undefined;
    const found = list.find((item) => item.label.includes(text));
    if (!found) throw new Error(`No item "${text}" among ${list.map((item) => item.label).join(' | ')}`);
    return found;
  });
}

function type(...values: (string | undefined)[]): void {
  for (const value of values) showInputBox.mockImplementationOnce(async () => value);
}

/** `held`: the window's session's own runner list (ADR-0086); it holds none otherwise. */
function harness(options: { planner?: string; auth?: 'signed-in' | 'signed-out'; unusable?: string; held?: string[] } = {}) {
  registerCommand.mockClear();
  let held = options.held;
  const settingsService = new SettingsService();
  settingsService.updateEnabledRunners(() => ['claude-code']);
  const deps = {
    settingsService,
    config: {
      get enabledRunners() { return settingsService.getEnabledRunners() ?? []; },
      aiProvider: options.planner ?? 'claude-code',
    },
    runnerRegistry: new RunnerRegistry(),
    runnerInstallation: {
      refresh: vi.fn(),
      runnerUsability: vi.fn(async () => (options.unusable
        ? { usable: false, reason: options.unusable }
        : { usable: true, auth: { state: options.auth ?? 'signed-out' } })),
    },
    modelResolver: { forgetRunnerModels: vi.fn() },
    session: {
      plannerSettingsChanged: vi.fn(),
      enabledRunnerList: () => held && [...held],
      chooseRunners: (list: readonly string[]) => { held = [...list]; },
    },
    loginRunner: vi.fn(async () => {}),
    accountsChanged: vi.fn(),
  };
  registerCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext, deps as unknown as CommandDeps);
  const command = registerCommand.mock.calls.find(([id]) => id === 'ordewell.manageAccounts')?.[1] as () => Promise<void>;
  return { command, deps, enabled: () => settingsService.getEnabledRunners(), held: () => held };
}

afterEach(() => {
  fs.rmSync(runnerAccountsFile(), { recursive: true, force: true });
  shownPicks = [];
  vi.resetAllMocks();
  registerCommand.mockImplementation(() => ({ dispose: vi.fn() }));
});

/** The folder variable as the hint sets it on this host: plain on Windows, a POSIX assignment elsewhere. */
function setTo(variable: string, folder: string): string {
  return process.platform === 'win32' ? `${variable} set to ${folder}` : `${variable}=${folder} set`;
}

describe('Ordewell: Manage accounts…, adding one', () => {
  it('takes an agent and a name, makes the folder, and switches the account on', async () => {
    const h = harness();
    pick('Add account');
    pick('Claude Code');
    type('Work', '');

    await h.command();

    expect(listRunnerAccounts()).toEqual([
      { runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Work', home: defaultAccountHome('claude-code', 'work') },
    ]);
    expect(fs.statSync(defaultAccountHome('claude-code', 'work')).isDirectory()).toBe(true);
    expect(h.enabled()).toEqual(['claude-code', 'claude-code:work']);
    // The id may be one removed before, whose catalog came from another folder.
    expect(h.deps.modelResolver.forgetRunnerModels).toHaveBeenCalledWith('claude-code:work');
    expect(h.deps.accountsChanged).toHaveBeenCalledOnce();
    expect(showErrorMessage).not.toHaveBeenCalled();
  });

  // ADR-0086: adding one is a change the user makes in this window.
  it("switches the account on in this window's own list, which becomes the default", async () => {
    const h = harness({ held: ['codex'] });
    pick('Add account');
    pick('Claude Code');
    type('Work', '');

    await h.command();

    expect(h.held()).toEqual(['codex', 'claude-code:work']);
    expect(h.enabled()).toEqual(['codex', 'claude-code:work']);
  });

  it('offers only the agents that take accounts', async () => {
    const h = harness();
    pick('Add account');
    pick();

    await h.command();

    expect(shownPicks[1].map((item) => item.label)).toEqual(['Claude Code', 'Codex', 'Pi', 'Qwen Code', 'Kimi Code']);
    expect(listRunnerAccounts()).toEqual([]);
  });

  it('signs in under an existing folder when one is named', async () => {
    const h = harness();
    const existing = path.join(os.homedir(), '.claude-personal');
    fs.mkdirSync(existing, { recursive: true });
    pick('Add account');
    pick('Claude Code');
    type('Personal', '  ~/.claude-personal ');

    await h.command();

    expect(listRunnerAccounts()[0]).toMatchObject({ runnerId: 'claude-code:personal', home: existing });
  });

  it('says why an account cannot be added, and changes nothing', async () => {
    const h = harness();
    pick('Add account');
    pick('Codex');
    type('Work', '~/.codex');

    await h.command();

    expect(showErrorMessage).toHaveBeenCalledWith(
      "Ordewell: ~/.codex is Codex's default sign-in, which the plain Codex runner already uses: choose another folder.",
    );
    expect(listRunnerAccounts()).toEqual([]);
    expect(h.enabled()).toEqual(['claude-code']);
    expect(h.deps.accountsChanged).not.toHaveBeenCalled();
  });

  it('says so when the accounts file cannot be written', async () => {
    const h = harness();
    fs.mkdirSync(runnerAccountsFile(), { recursive: true });
    pick('Add account');
    pick('Claude Code');
    type('Work', '');

    await h.command();

    expect(showErrorMessage).toHaveBeenCalledWith(expect.stringMatching(/^Ordewell: .*accounts\.json/));
    expect(h.enabled()).toEqual(['claude-code']);
  });

  it('refuses an empty name where it is typed', async () => {
    const h = harness();
    pick('Add account');
    pick('Claude Code');
    type(undefined);

    await h.command();

    const { validateInput } = showInputBox.mock.calls[0][0] as vscode.InputBoxOptions;
    expect(validateInput!('  ')).toBe('An account needs a name, such as Work or Personal.');
    expect(validateInput!('Work')).toBeUndefined();
  });

  it.each([['the name'], ['the folder']])('adds nothing when the box for %s is dismissed', async (box) => {
    const h = harness();
    pick('Add account');
    pick('Claude Code');
    if (box === 'the name') type(undefined);
    else type('Work', undefined);

    await h.command();

    expect(listRunnerAccounts()).toEqual([]);
    expect(h.deps.accountsChanged).not.toHaveBeenCalled();
  });

  it('offers to sign the new account in, and runs its login when asked', async () => {
    const h = harness();
    pick('Add account');
    pick('Claude Code');
    type('Work', '');
    showInformationMessage.mockImplementationOnce(async () => 'Sign In');

    await h.command();

    expect(showInformationMessage).toHaveBeenCalledWith(
      `Ordewell: added Claude Code · Work, in ${defaultAccountHome('claude-code', 'work')}. It runs once it is signed in.`,
      'Sign In',
    );
    expect(h.deps.loginRunner).toHaveBeenCalledWith('claude-code:work');
    // The login's verdict is read into the runner list too.
    expect(h.deps.accountsChanged).toHaveBeenCalledTimes(2);
  });

  it('offers no sign-in for a folder already signed in', async () => {
    const h = harness({ auth: 'signed-in' });
    pick('Add account');
    pick('Claude Code');
    type('Work', '');

    await h.command();

    expect(showInformationMessage).toHaveBeenCalledWith('Ordewell: added Claude Code · Work, already signed in.');
    expect(h.deps.loginRunner).not.toHaveBeenCalled();
  });

  it('says how to sign in by hand, offering no login, for an agent Ordewell runs none for', async () => {
    const h = harness();
    pick('Add account');
    pick('Qwen Code');
    type('Work', '');

    await h.command();

    const folder = defaultAccountHome('qwen-code', 'work');
    expect(showInformationMessage).toHaveBeenCalledWith(`Ordewell: added Qwen Code · Work. Sign it in by hand: With ${setTo('QWEN_HOME', folder)}, run qwen and sign in there.`);
    expect(h.deps.loginRunner).not.toHaveBeenCalled();
  });

  it('says why an account of an agent that cannot start was added but cannot be used', async () => {
    const h = harness({ unusable: 'codex is not installed or is not on PATH.' });
    pick('Add account');
    pick('Codex');
    type('Work', '');

    await h.command();

    expect(showWarningMessage).toHaveBeenCalledWith('Ordewell: added Codex · Work. codex is not installed or is not on PATH.');
  });
});

describe('Ordewell: Manage accounts…, an account held', () => {
  const held = (label = 'Work') => addRunnerAccount({ runner: 'claude-code', label });

  it('lists each account by its runner label, with its sign-in and folder', async () => {
    const work = held();
    const h = harness();
    pick();

    await h.command();

    expect(shownPicks[0]).toEqual([
      expect.objectContaining({ label: 'Claude Code · Work', description: 'signed out', detail: work.home }),
      expect.objectContaining({ label: '$(add) Add account…' }),
    ]);
  });

  it('shows why an account cannot be used', async () => {
    held();
    const h = harness({ unusable: 'claude is not installed or is not on PATH.' });
    pick();

    await h.command();

    expect(shownPicks[0][0]).toMatchObject({ description: 'claude is not installed or is not on PATH.' });
  });

  it('signs it in, then reads the runners again', async () => {
    held();
    const h = harness();
    pick('Claude Code · Work');
    pick('Sign in');

    await h.command();

    expect(shownPicks[1].map((item) => item.label)).toEqual(['Sign in', 'Rename…', 'Remove…']);
    expect(h.deps.loginRunner).toHaveBeenCalledWith('claude-code:work');
    expect(h.deps.accountsChanged).toHaveBeenCalledOnce();
  });

  it('says how to sign it in by hand where Ordewell runs no login for its agent', async () => {
    const qwen = addRunnerAccount({ runner: 'qwen-code', label: 'Work' });
    const h = harness();
    pick('Qwen Code · Work');
    pick('Sign in by hand');

    await h.command();

    const byHand = `With ${setTo('QWEN_HOME', qwen.home)}, run qwen and sign in there.`;
    expect(shownPicks[1]).toEqual([
      expect.objectContaining({ label: 'Sign in by hand', detail: byHand }),
      expect.objectContaining({ label: 'Rename…' }),
      expect.objectContaining({ label: 'Remove…' }),
    ]);
    expect(showInformationMessage).toHaveBeenCalledWith(`Ordewell: ${byHand}`);
    expect(h.deps.loginRunner).not.toHaveBeenCalled();
  });

  it('renames it, keeping its id', async () => {
    held();
    const h = harness();
    pick('Claude Code · Work');
    pick('Rename');
    type('Client A');

    await h.command();

    const box = showInputBox.mock.calls[0][0] as vscode.InputBoxOptions;
    expect(box.value).toBe('Work');
    expect(box.validateInput!('')).toBe('An account needs a name, such as Work or Personal.');
    expect(listRunnerAccounts()[0]).toMatchObject({ runnerId: 'claude-code:work', label: 'Client A' });
    expect(h.deps.accountsChanged).toHaveBeenCalledOnce();
  });

  it('says why a name is refused', async () => {
    held();
    const h = harness();
    pick('Claude Code · Work');
    pick('Rename');
    type('x'.repeat(41));

    await h.command();

    expect(showErrorMessage).toHaveBeenCalledWith("Ordewell: An account's name is at most 40 characters.");
    expect(listRunnerAccounts()[0].label).toBe('Work');
  });

  it('removes it once confirmed, switches it off, keeps its folder and says where that is', async () => {
    const work = held();
    const h = harness();
    h.deps.settingsService.updateEnabledRunners(() => ['claude-code', 'claude-code:work']);
    pick('Claude Code · Work');
    pick('Remove');
    showWarningMessage.mockImplementationOnce(async () => 'Remove');

    await h.command();

    expect(showWarningMessage).toHaveBeenCalledWith(
      'Remove Claude Code · Work?',
      { modal: true, detail: `Ordewell forgets the account. Its folder, and the sign-in in it, stay at ${work.home}.` },
      'Remove',
    );
    expect(listRunnerAccounts()).toEqual([]);
    expect(h.enabled()).toEqual(['claude-code']);
    expect(fs.statSync(work.home).isDirectory()).toBe(true);
    expect(showInformationMessage).toHaveBeenCalledWith(`Ordewell: removed Claude Code · Work. Its folder is still at ${work.home}.`);
    expect(h.deps.modelResolver.forgetRunnerModels).toHaveBeenCalledWith('claude-code:work');
    expect(h.deps.session.plannerSettingsChanged).not.toHaveBeenCalled();
    expect(h.deps.accountsChanged).toHaveBeenCalledOnce();
  });

  it('keeps it when the removal is not confirmed', async () => {
    held();
    const h = harness();
    pick('Claude Code · Work');
    pick('Remove');

    await h.command();

    expect(listRunnerAccounts()).toHaveLength(1);
    expect(h.deps.accountsChanged).not.toHaveBeenCalled();
  });

  // ADR-0082: the planner setting is not rewritten, so a start with it is refused.
  it('says so before removing the account that plans, and lets its planner go', async () => {
    const work = held();
    const h = harness({ planner: 'claude-code:work' });
    pick('Claude Code · Work');
    pick('Remove');
    showWarningMessage.mockImplementationOnce(async () => 'Remove');

    await h.command();

    expect(showWarningMessage.mock.calls[0][1]).toMatchObject({
      detail: `Ordewell forgets the account. Its folder, and the sign-in in it, stay at ${work.home}. It is the current planner: pick another planner afterwards.`,
    });
    expect(h.deps.session.plannerSettingsChanged).toHaveBeenCalledOnce();
  });

  it('switches off the only enabled runner too, and says none is left', async () => {
    held();
    const h = harness();
    h.deps.settingsService.updateEnabledRunners(() => ['claude-code:work']);
    pick('Claude Code · Work');
    pick('Remove');
    showWarningMessage.mockImplementationOnce(async () => 'Remove');

    await h.command();

    expect(h.enabled()).toEqual([]);
    expect(showInformationMessage.mock.calls[0][0]).toContain('No runner is enabled now: switch one on in the Runners list.');
  });

  // ADR-0086: a removal changes the default alone; a list keeps the id, left out wherever it is read.
  it("takes the account out of the default and leaves this window's list as it was", async () => {
    held();
    const h = harness({ held: ['claude-code', 'claude-code:work'] });
    h.deps.settingsService.updateEnabledRunners(() => ['claude-code', 'claude-code:work']);
    pick('Claude Code · Work');
    pick('Remove');
    showWarningMessage.mockImplementationOnce(async () => 'Remove');

    await h.command();

    expect(h.enabled()).toEqual(['claude-code']);
    expect(h.held()).toEqual(['claude-code', 'claude-code:work']);
    expect(showInformationMessage.mock.calls[0][0]).not.toContain('No runner is enabled now');
  });

  it('says no runner is left when this window had only the account on', async () => {
    held();
    const h = harness({ held: ['claude-code:work'] });
    pick('Claude Code · Work');
    pick('Remove');
    showWarningMessage.mockImplementationOnce(async () => 'Remove');

    await h.command();

    expect(h.enabled()).toEqual(['claude-code']);
    expect(showInformationMessage.mock.calls[0][0]).toContain('No runner is enabled now: switch one on in the Runners list.');
  });
});
