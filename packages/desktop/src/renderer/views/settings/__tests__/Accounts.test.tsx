import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS, type AccountAgent, type RunnerAccountEntry, type SettingsResponse } from '@ordewell/core';
import type { DaemonCallResult, TerminalEvent, TerminalOpenResult, TerminalOpenSpec } from '../../../../shared/bridge';
import { registerFrameCommands } from '../../../frame/commands';
import { Frame } from '../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../frame/store';
import { daemonHost, resetDaemonHosts } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan } from '../../../session/__tests__/fakeDaemon';
import { register } from '../SettingsTab';

vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());
vi.mock('../../terminal/xterm', async () => (await import('../../../test/xtermMock')).fakeXtermModule());

/**
 * Runner accounts in Settings (ADR-0082): each agent that takes accounts lists
 * its own under it, with Add, Sign in, Rename and Remove, over the daemon's
 * accounts routes. The daemon here keeps the accounts in memory, as its store would.
 */
const WORKSPACE = '/work/acme';
const HOME = '/home/me';

const SETTINGS: SettingsResponse = {
  orchestratorModel: 'claude-sonnet',
  aiProvider: 'claude-code',
  plannerThinkingEffort: '',
  autonomousMode: false,
  maxParallel: 3,
  modelAllowlist: {},
  plannerModels: undefined,
  run: { ...RUN_SETTINGS_DEFAULTS },
};

const AGENTS: AccountAgent[] = [
  { runner: 'claude-code', label: 'Claude Code', homeVariable: 'CLAUDE_CONFIG_DIR', defaultHome: `${HOME}/.claude` },
  { runner: 'codex', label: 'Codex', homeVariable: 'CODEX_HOME', defaultHome: `${HOME}/.codex` },
];

const BASE_RUNNERS = [
  { id: 'claude-code', name: 'Claude Code', enabled: true, plans: true, auth: { state: 'signed-in' } },
  { id: 'codex', name: 'Codex', enabled: true, plans: true, auth: { state: 'signed-in' } },
  { id: 'opencode', name: 'OpenCode', enabled: true, plans: true, auth: { state: 'signed-in' } },
];

const AGENT_LABEL: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' };

function account(runner: string, id: string, label: string, fields: Partial<RunnerAccountEntry> = {}): RunnerAccountEntry {
  return {
    runner,
    id,
    runnerId: `${runner}:${id}`,
    label,
    agentLabel: AGENT_LABEL[runner] ?? runner,
    name: `${AGENT_LABEL[runner] ?? runner} · ${label}`,
    home: `${HOME}/.ordewell/accounts/${runner}/${id}`,
    homeVariable: runner === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR',
    enabled: true,
    plans: true,
    auth: { state: 'signed-out' },
    ...fields,
  };
}

const refused = (status: number, error: string, code = 'refused'): DaemonCallResult => ({ ok: false, status, error, data: { error, code } });

interface Options {
  accounts?: RunnerAccountEntry[];
  /** Answer accounts.list with this failure. */
  listFails?: string;
  /** Refuse accounts.add with this sentence, as a 409. */
  addRefused?: string;
}

function world(options: Options = {}) {
  let accounts = options.accounts ?? [];
  let listFails = options.listFails;
  const answer = (changed: RunnerAccountEntry) => ok({ accounts, agents: AGENTS, account: changed });
  const daemon = fakeDaemon({
    'settings.get': () => ok({ ...SETTINGS }),
    'runners.list': () => ok({
      runners: BASE_RUNNERS.flatMap((runner) => [
        runner,
        ...accounts.filter((entry) => entry.runner === runner.id).map((entry) => ({
          id: entry.runnerId, name: entry.name, enabled: entry.enabled, plans: entry.plans,
          ...(entry.auth ? { auth: entry.auth } : {}),
          account: { runner: entry.runner, id: entry.id, runnerId: entry.runnerId, label: entry.label },
        })),
      ]),
    }),
    'models.list': () => ok({ models: [], modelsByRunner: {}, modesByRunner: {}, orchestratorModel: 'claude-sonnet', providers: [], orchestratorModels: [], providerErrors: {}, runnerErrors: {} }),
    'accounts.list': () => (listFails ? refused(500, listFails, 'internal') : ok({ accounts, agents: AGENTS })),
    'accounts.add': (_params, body) => {
      if (options.addRefused) return refused(409, options.addRefused);
      const { runner, label, home } = body as { runner: string; label: string; home?: string };
      const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const added = account(runner, id, label, home ? { home } : {});
      accounts = [...accounts, added];
      return answer(added);
    },
    'accounts.rename': (params, body) => {
      const { label } = body as { label: string };
      const found = accounts.find((entry) => entry.runnerId === params?.id);
      if (!found) return refused(404, 'No such account', 'account_not_found');
      const renamed = { ...found, label, name: `${found.agentLabel} · ${label}` };
      accounts = accounts.map((entry) => (entry.runnerId === found.runnerId ? renamed : entry));
      return answer(renamed);
    },
    'accounts.remove': (params) => {
      const found = accounts.find((entry) => entry.runnerId === params?.id);
      if (!found) return refused(404, 'No such account', 'account_not_found');
      accounts = accounts.filter((entry) => entry.runnerId !== found.runnerId);
      return answer(found);
    },
  });
  const prefs = { theme: 'dark', layouts: {}, notifications: true, keepRunningInTray: false, settingsAdvancedOpen: false, editorCommand: '' };
  Object.assign(window.ordewell, { prefs: { get: vi.fn(async () => prefs), set: vi.fn(async () => prefs) } });
  return {
    daemon,
    /** Another surface (the CLI, say) changed the accounts behind this window's back. */
    elsewhere(next: RunnerAccountEntry[]): void { accounts = next; },
    recover(): void { listFails = undefined; },
  };
}

let offs: Array<() => void> = [];
afterEach(() => {
  for (const off of offs) off();
  offs = [];
  vi.restoreAllMocks();
  resetDaemonHosts();
});

async function mount(options: Options = {}) {
  const w = world(options);
  const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
  offs.push(registerFrameCommands(store), register(store.api));
  render(<FrameProvider value={store}><Frame daemon={{ state: 'connected', port: 3700, owned: true, daemon: { version: '0.12.3', contract: 1 } }} /></FrameProvider>);
  act(() => store.api.openTab({ kind: 'settings', id: 'settings', title: 'Settings' }));
  await screen.findByRole('heading', { name: 'Runners' });
  return w;
}

/** One agent's accounts group, as a screen reader finds it. */
const accountsOf = (agent: string): Promise<HTMLElement> => screen.findByRole('group', { name: `${agent} accounts` });

describe('runner accounts in Settings', () => {
  it("lists each agent's accounts under it with their sign-in, and offers no accounts where the agent takes none", async () => {
    await mount({
      accounts: [
        account('claude-code', 'work', 'Work', { auth: { state: 'signed-in' } }),
        account('claude-code', 'personal', 'Personal'),
      ],
    });
    const claude = await accountsOf('Claude Code');
    const work = within(claude).getByRole('listitem', { name: 'Work' });
    expect(work).toHaveTextContent('Signed in');
    const personal = within(claude).getByRole('listitem', { name: 'Personal' });
    expect(personal).toHaveTextContent('Signed out');
    expect(within(claude).getByRole('button', { name: 'Add account' })).toBeInTheDocument();

    // An account is its agent's, not a runner row of its own beside the agents.
    expect(screen.queryByRole('checkbox', { name: /Claude Code · Work/ })).toBeNull();
    const opencode = screen.getByRole('checkbox', { name: /OpenCode/ }).closest('li') as HTMLElement;
    expect(within(opencode).queryByRole('button', { name: 'Add account' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'OpenCode accounts' })).toBeNull();
  });

  it("shows each account's folder from the home as ~, cut at its start so the account's own folder stays, the whole path in its title", async () => {
    const home = `${HOME}/.ordewell/accounts/claude-code/work`;
    await mount({ accounts: [account('claude-code', 'work', 'Work', { home, shownHome: '~/.ordewell/accounts/claude-code/work' })] });
    const work = within(await accountsOf('Claude Code')).getByRole('listitem', { name: 'Work' });
    const folder = within(work).getByTitle(home);
    expect(folder).toHaveTextContent(/^~\/\.ordewell\/accounts\/claude-code\/work$/);
    const rules = readFileSync(resolve(__dirname, '../settings.css'), 'utf8');
    expect(rules).toMatch(/\.settings-account-home \{[^}]*direction: rtl;/);
  });

  it('says what an agent with no accounts offers, and adds one from its name alone, at once in the planner picker', async () => {
    const w = await mount();
    const codex = await accountsOf('Codex');
    expect(codex).toHaveTextContent('Add another Codex sign-in');
    expect(within(codex).queryByRole('list')).toBeNull();

    const add = within(codex).getByRole('button', { name: 'Add account' });
    add.focus();
    fireEvent.click(add);
    const dialog = screen.getByRole('dialog', { name: 'Add a Codex account' });
    const name = within(dialog).getByRole('textbox', { name: 'Name' });
    expect(name).toHaveFocus();
    // The folder is an option folded away: only the name is asked.
    const disclosure = within(dialog).getByRole('button', { name: 'Use an existing folder' });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    expect(within(dialog).queryByRole('textbox', { name: 'Folder' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Add' })).toBeDisabled();

    fireEvent.change(name, { target: { value: 'Personal' } });
    expect(dialog).toHaveTextContent('Shown as Codex · Personal');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // Named with the open session, whose own list switches the new account on (ADR-0086).
    expect(w.daemon.calls('accounts.add')).toEqual([[{ workspace: WORKSPACE }, { runner: 'codex', label: 'Personal', sessionId: daemonHost(WORKSPACE).sessionId }]]);
    const personal = within(await accountsOf('Codex')).getByRole('listitem', { name: 'Personal' });
    expect(personal).toHaveTextContent('Signed out');
    expect(personal).toHaveTextContent(`${HOME}/.ordewell/accounts/codex/personal`);
    const planner = screen.getByRole('combobox', { name: 'Planner' });
    const offered = within(planner).getAllByRole('option').map((option) => option.textContent);
    expect(offered.slice(0, 3)).toEqual(['Claude Code', 'Codex', 'Codex · Personal']);
    // Focus goes back to where the person was.
    await waitFor(() => expect(within(screen.getByRole('group', { name: 'Codex accounts' })).getByRole('button', { name: 'Add account' })).toHaveFocus());
    // The chat's own pickers read the runners again too.
    await waitFor(() => expect(daemonHost(WORKSPACE).getSnapshot().state.planner.backends.map((b) => b.id)).toContain('codex:personal'));
  });

  it('adds an account on an existing folder when that choice is opened', async () => {
    const w = await mount();
    fireEvent.click(within(await accountsOf('Claude Code')).getByRole('button', { name: 'Add account' }));
    const dialog = screen.getByRole('dialog', { name: 'Add a Claude Code account' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Work' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use an existing folder' }));
    const folder = within(dialog).getByRole('textbox', { name: 'Folder' });
    expect(folder).toHaveFocus();
    fireEvent.change(folder, { target: { value: '~/.claude-work' } });
    fireEvent.submit(dialog);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(w.daemon.calls('accounts.add')).toEqual([[{ workspace: WORKSPACE }, { runner: 'claude-code', label: 'Work', home: '~/.claude-work', sessionId: daemonHost(WORKSPACE).sessionId }]]);
  });

  it("keeps the form open with the daemon's reason when an add is refused, on the folder in error, and Escape closes it", async () => {
    const reason = '/home/me/.claude is Claude Code\'s default sign-in, which the plain Claude Code runner already uses: choose another folder.';
    await mount({ addRefused: reason });
    const add = within(await accountsOf('Claude Code')).getByRole('button', { name: 'Add account' });
    add.focus();
    fireEvent.click(add);
    const dialog = screen.getByRole('dialog', { name: 'Add a Claude Code account' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Default' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use an existing folder' }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Folder' }), { target: { value: '~/.claude' } });
    const submit = within(dialog).getByRole('button', { name: 'Add' });
    submit.focus();
    fireEvent.click(submit);

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(reason);
    // Focus is on the field the reason is about, said as its description, so the keyboard is still in the form.
    const folder = within(dialog).getByRole('textbox', { name: 'Folder' });
    await waitFor(() => expect(folder).toHaveFocus());
    expect(folder).toHaveAttribute('aria-invalid', 'true');
    expect(folder).toHaveAccessibleDescription(reason);
    expect(within(dialog).getByRole('button', { name: 'Add' })).toBeEnabled();

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(await accountsOf('Claude Code')).queryByRole('list')).toBeNull();
    await waitFor(() => expect(within(screen.getByRole('group', { name: 'Claude Code accounts' })).getByRole('button', { name: 'Add account' })).toHaveFocus());
  });

  it('keeps the keyboard in the form while an add is saving, so Escape closes it then too', async () => {
    const w = await mount();
    let answer: (result: DaemonCallResult) => void = () => undefined;
    w.daemon.answers['accounts.add'] = () => new Promise<DaemonCallResult>((resolve) => { answer = resolve; });
    fireEvent.click(within(await accountsOf('Codex')).getByRole('button', { name: 'Add account' }));
    const dialog = screen.getByRole('dialog', { name: 'Add a Codex account' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Work' } });
    const submit = within(dialog).getByRole('button', { name: 'Add' });
    submit.focus();
    fireEvent.click(submit);
    await waitFor(() => expect(submit).toBeDisabled());

    // A browser drops focus from a control as it is disabled: it must land on something in the form that keeps it.
    const focused = document.activeElement as HTMLElement;
    expect(dialog).toContainElement(focused);
    expect(focused).not.toBeDisabled();
    fireEvent.keyDown(focused, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    // The add still lands: the list draws the daemon's answer.
    const added = account('codex', 'work', 'Work');
    w.elsewhere([added]);
    await act(async () => { answer(ok({ accounts: [added], agents: AGENTS, account: added })); });
    expect(await within(await accountsOf('Codex')).findByRole('listitem', { name: 'Work' })).toBeInTheDocument();
  });

  it('sends one add however often Enter is pressed while it saves', async () => {
    const w = await mount();
    let answer: (result: DaemonCallResult) => void = () => undefined;
    w.daemon.answers['accounts.add'] = () => new Promise<DaemonCallResult>((resolve) => { answer = resolve; });
    fireEvent.click(within(await accountsOf('Codex')).getByRole('button', { name: 'Add account' }));
    const dialog = screen.getByRole('dialog', { name: 'Add a Codex account' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Work' } });
    fireEvent.submit(dialog);
    fireEvent.submit(dialog);
    fireEvent.submit(dialog);
    expect(w.daemon.calls('accounts.add')).toHaveLength(1);

    const added = account('codex', 'work', 'Work');
    w.elsewhere([added]);
    await act(async () => { answer(ok({ accounts: [added], agents: AGENTS, account: added })); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(w.daemon.calls('accounts.add')).toHaveLength(1);
  });

  it('keeps Tab inside the dialog, both ways, and gives focus back to the button that opened it', async () => {
    await mount();
    const add = within(await accountsOf('Claude Code')).getByRole('button', { name: 'Add account' });
    add.focus();
    fireEvent.click(add);
    const dialog = screen.getByRole('dialog', { name: 'Add a Claude Code account' });
    const name = within(dialog).getByRole('textbox', { name: 'Name' });
    fireEvent.change(name, { target: { value: 'Work' } });
    const tab = (shiftKey = false): void => { fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Tab', shiftKey }); };

    // Forward: name, the folder choice, Cancel, Add, and round to the name again.
    const order = ['Name', 'Use an existing folder', 'Cancel', 'Add'];
    expect(name).toHaveFocus();
    for (const next of [...order.slice(1), order[0]]) {
      tab();
      expect(document.activeElement).toBe(within(dialog).getByRole(next === 'Name' ? 'textbox' : 'button', { name: next }));
    }
    // Back from the name lands on Add.
    tab(true);
    expect(within(dialog).getByRole('button', { name: 'Add' })).toHaveFocus();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(add).toHaveFocus());

    // Escape gives it back as Cancel does.
    fireEvent.click(add);
    fireEvent.keyDown(within(screen.getByRole('dialog')).getByRole('textbox', { name: 'Name' }), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(add).toHaveFocus());
  });

  it('renames an account, its id and folder unchanged', async () => {
    const w = await mount({ accounts: [account('claude-code', 'work', 'Work')] });
    const work = within(await accountsOf('Claude Code')).getByRole('listitem', { name: 'Work' });
    fireEvent.click(within(work).getByRole('button', { name: 'Rename' }));
    const dialog = screen.getByRole('dialog', { name: 'Rename Claude Code · Work' });
    const name = within(dialog).getByRole('textbox', { name: 'Name' });
    expect(name).toHaveValue('Work');
    // The same name is no change to send.
    expect(within(dialog).getByRole('button', { name: 'Rename' })).toBeDisabled();
    fireEvent.change(name, { target: { value: 'Office' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(w.daemon.calls('accounts.rename')).toEqual([[{ id: 'claude-code:work', workspace: WORKSPACE }, { label: 'Office' }]]);
    const office = within(await accountsOf('Claude Code')).getByRole('listitem', { name: 'Office' });
    expect(office).toHaveTextContent(`${HOME}/.ordewell/accounts/claude-code/work`);
    const planner = screen.getByRole('combobox', { name: 'Planner' });
    expect(within(planner).getByRole('option', { name: 'Claude Code · Office' })).toHaveValue('claude-code:work');
  });

  it('removes an account only once confirmed, saying where its folder stays', async () => {
    const w = await mount({ accounts: [account('claude-code', 'work', 'Work')] });
    const work = within(await accountsOf('Claude Code')).getByRole('listitem', { name: 'Work' });
    fireEvent.click(within(work).getByRole('button', { name: 'Remove' }));
    let ask = await screen.findByRole('dialog', { name: 'Remove Claude Code · Work?' });
    expect(ask).toHaveTextContent(`Its sign-in folder is kept, at ${HOME}/.ordewell/accounts/claude-code/work`);
    // Focus starts on Cancel: a stray Enter keeps the account.
    expect(within(ask).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(w.daemon.calls('accounts.remove')).toEqual([]);

    fireEvent.click(within(await accountsOf('Claude Code')).getByRole('button', { name: 'Remove' }));
    ask = await screen.findByRole('dialog', { name: 'Remove Claude Code · Work?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(within(screen.getByRole('group', { name: 'Claude Code accounts' })).queryByRole('listitem')).toBeNull());
    expect(w.daemon.calls('accounts.remove')).toEqual([[{ id: 'claude-code:work', workspace: WORKSPACE }, undefined]]);
    const planner = screen.getByRole('combobox', { name: 'Planner' });
    expect(within(planner).queryByRole('option', { name: 'Claude Code · Work' })).toBeNull();
  });

  it("runs a signed-out account's own login and reads its sign-in in this workspace", async () => {
    const w = await mount({ accounts: [account('claude-code', 'work', 'Work'), account('claude-code', 'home', 'Home', { auth: { state: 'signed-in' } })] });
    const events: Array<(event: TerminalEvent) => void> = [];
    const open = vi.fn(async (_spec: TerminalOpenSpec, onEvent: (event: TerminalEvent) => void): Promise<TerminalOpenResult> => {
      events.push(onEvent);
      return { ok: true, id: 4, cwd: WORKSPACE, shell: 'claude' };
    });
    Object.assign(window.ordewell, {
      terminal: { open, write: vi.fn(async () => undefined), resize: vi.fn(async () => undefined), close: vi.fn(async () => undefined), openLink: vi.fn(async () => ({ ok: true })) },
    });
    const group = await accountsOf('Claude Code');
    // A signed-in account has nothing to sign in to.
    expect(within(within(group).getByRole('listitem', { name: 'Home' })).queryByRole('button', { name: 'Sign in' })).toBeNull();
    fireEvent.click(within(within(group).getByRole('listitem', { name: 'Work' })).getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('dialog', { name: 'Sign in to Claude Code · Work' })).toBeInTheDocument();
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ login: { runner: 'claude-code:work' } }), expect.any(Function)));
    // A login that exits cleanly is rechecked where Settings reads the sign-in.
    act(() => events[0]!({ kind: 'exit', exitCode: 0 }));
    await waitFor(() => expect(w.daemon.calls('runners.list')).toContainEqual([{ workspace: WORKSPACE, recheck: 'claude-code:work' }, undefined]));
  });

  it('says how to sign in by hand, with no Sign in button, where the daemon runs no login for the agent', async () => {
    // As the daemon lists a Pi or Qwen Code account; the view reads only the field.
    const byHand = `With CLAUDE_CONFIG_DIR=${HOME}/w set, run the agent and sign in there.`;
    await mount({ accounts: [account('claude-code', 'work', 'Work', { byHand })] });
    const work = within(await accountsOf('Claude Code')).getByRole('listitem', { name: 'Work' });
    expect(within(work).queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(work).toHaveTextContent(byHand);
  });

  it('re-reads the accounts when another surface changes them, on the session socket', async () => {
    const w = await mount();
    const host = daemonHost(WORKSPACE);
    w.daemon.answers['sessions.load'] = ok({ ok: true, plan: { tasks: [], generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'] }, goal: 'Ship' });
    await act(() => host.open('s1'));
    await act(async () => { w.daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
    expect(within(await accountsOf('Claude Code')).queryByRole('list')).toBeNull();

    w.elsewhere([account('claude-code', 'work', 'Work')]);
    await act(async () => { w.daemon.push('s1', { type: 'accounts_changed', accounts: [{ runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Work' }] }); });

    expect(await within(await accountsOf('Claude Code')).findByRole('listitem', { name: 'Work' })).toBeInTheDocument();
  });

  it('says why the accounts could not be read, and Retry reads them again', async () => {
    const w = await mount({ listFails: 'the accounts file is not valid JSON' });
    expect(await screen.findByText(/Couldn't load accounts: the accounts file is not valid JSON/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Claude Code accounts' })).toBeNull();
    // The rest of Settings still works.
    expect(screen.getByRole('checkbox', { name: /Claude Code/ })).toBeChecked();

    w.recover();
    fireEvent.click(screen.getByRole('button', { name: 'Retry accounts' }));
    expect(await accountsOf('Claude Code')).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load accounts/)).toBeNull();
  });

  it('keeps a long account name on one line, whole in its title', async () => {
    const long = 'A very long account name for the consulting client we bill by the hour';
    await mount({ accounts: [account('codex', 'client', long)] });
    const item = within(await accountsOf('Codex')).getByRole('listitem', { name: long });
    const name = within(item).getByText(long);
    expect(name).toHaveClass('settings-account-name');
    expect(name).toHaveAttribute('title', `Codex · ${long}`);
  });

  it("says on the page why a confirmed removal was refused, and keeps the account", async () => {
    const w = await mount({ accounts: [account('codex', 'work', 'Work')] });
    w.daemon.answers['accounts.remove'] = refused(404, 'No account "work" for Codex on this machine', 'account_not_found');
    fireEvent.click(within(await accountsOf('Codex')).getByRole('button', { name: 'Remove' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Remove Codex · Work?' })).getByRole('button', { name: 'Remove' }));

    expect(await screen.findByText('No account "work" for Codex on this machine')).toBeInTheDocument();
    expect(within(await accountsOf('Codex')).getByRole('listitem', { name: 'Work' })).toBeInTheDocument();
  });

  it("switches an account's runner off and on as any runner's", async () => {
    const w = await mount({ accounts: [account('codex', 'work', 'Work')] });
    // A session the daemon holds, whose own list the switch changes (ADR-0086).
    w.daemon.answers['sessions.load'] = ok({ ok: true, plan: surfacePlan([]), goal: 'Add SSO login' });
    await act(() => daemonHost(WORKSPACE).open('s1'));
    await waitFor(() => expect(screen.queryByText('Checking coding agents…')).toBeNull());
    const work = within(await accountsOf('Codex')).getByRole('listitem', { name: 'Work' });
    const toggle = within(work).getByRole('checkbox', { name: /Work/ });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(w.daemon.calls('runners.setEnabled')).toEqual([[{ id: 'codex:work', workspace: WORKSPACE }, { enabled: false, sessionId: 's1' }]]));
  });

  it('holds the page still while an account change is out: no Saving line, the account controls waiting', async () => {
    const w = await mount({ accounts: [account('codex', 'work', 'Work')] });
    let answer: (result: DaemonCallResult) => void = () => undefined;
    w.daemon.answers['accounts.rename'] = () => new Promise<DaemonCallResult>((resolve) => { answer = resolve; });
    const group = await accountsOf('Codex');
    fireEvent.click(within(within(group).getByRole('listitem', { name: 'Work' })).getByRole('button', { name: 'Rename' }));
    const dialog = screen.getByRole('dialog', { name: 'Rename Codex · Work' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Office' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename' }));

    await waitFor(() => expect(within(group).getByRole('button', { name: 'Add account' })).toBeDisabled());
    expect(screen.queryByText('Saving…')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Rename' })).toBeDisabled();

    const renamed = account('codex', 'work', 'Office');
    w.elsewhere([renamed]);
    await act(async () => { answer(ok({ accounts: [renamed], agents: AGENTS, account: renamed })); });
    expect(await within(group).findByRole('listitem', { name: 'Office' })).toBeInTheDocument();
    expect(within(group).getByRole('button', { name: 'Add account' })).toBeEnabled();
  });
});
