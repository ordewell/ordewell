import { describe, it, expect, vi } from 'vitest';
import { DaemonRefusal, type AccountsResponse, type RunnerAccountEntry } from '@ordewell/core';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { initialState, reduce, type Action, type Step } from '../reducer';
import type { TuiState } from '../state';
import { lastMessage } from './chat';
import { createInbound } from '../inbound';
import { plannerItems } from '../reducers/pickers';

/**
 * `/accounts` (ADR-0082): several sign-ins for one coding agent, each its own
 * runner and planner, managed from the keyboard.
 */

const WORK: RunnerAccountEntry = {
  runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Work',
  agentLabel: 'Claude Code', name: 'Claude Code · Work', home: '/home/me/.claude-work',
  homeVariable: 'CLAUDE_CONFIG_DIR', enabled: true, plans: true,
  auth: { state: 'signed-out', loginCommand: ['claude', 'auth', 'login'] },
};

const LISTED: AccountsResponse = {
  accounts: [WORK],
  agents: [
    { runner: 'claude-code', label: 'Claude Code', homeVariable: 'CLAUDE_CONFIG_DIR', defaultHome: '/home/me/.claude' },
    { runner: 'codex', label: 'Codex', homeVariable: 'CODEX_HOME', defaultHome: '/home/me/.codex' },
  ],
};

function run(text: string, overrides: Partial<TuiState> = {}): Step {
  const base = initialState(overrides);
  return reduce({ ...base, editor: { ...base.editor, text, cursor: text.length } }, { type: 'key', key: { name: 'enter' } });
}

const press = (state: TuiState, name: string): Step => reduce(state, { type: 'key', key: { name } });
const type = (state: TuiState, text: string): TuiState =>
  [...text].reduce((s, char) => reduce(s, { type: 'key', key: { name: 'char', char } }).state, state);

function pickerOf(state: TuiState) {
  if (state.overlay?.kind !== 'picker') throw new Error('expected a picker');
  return state.overlay.picker;
}

/** Move the picker's cursor onto `id`, then press enter. */
function choose(state: TuiState, id: string): Step {
  const picker = pickerOf(state);
  const index = picker.items.findIndex((item) => item.id === id);
  if (index < 0) throw new Error(`no row for "${id}"`);
  return press({ ...state, overlay: { kind: 'picker', picker: { ...picker, index } } }, 'enter');
}

/** `/accounts` with the daemon's list already answered. */
const opened = (listed: AccountsResponse = LISTED, overrides: Partial<TuiState> = {}): TuiState =>
  reduce(run('/accounts', overrides).state, { type: 'accountsLoaded', accounts: listed }).state;

describe('/accounts', () => {
  it('asks the daemon for the accounts as it opens', () => {
    const { state, effects } = run('/accounts');

    expect(pickerOf(state).title).toBe('Accounts');
    expect(effects).toEqual([{ type: 'loadAccounts' }]);
  });

  it('lists each agent that takes accounts: its accounts, then a row to add one', () => {
    expect(pickerOf(opened()).items.map((item) => [item.label, item.detail])).toEqual([
      ['Claude Code · Work', 'not signed in · /home/me/.claude-work'],
      ['Add a Claude Code account', undefined],
      ['Add a Codex account', undefined],
    ]);
  });

  it("keeps the highlight on its row when the daemon's fresh list lands", () => {
    const moved = press(opened(), 'down').state;
    const grown = { ...LISTED, accounts: [WORK, { ...WORK, id: 'two', runnerId: 'claude-code:two', name: 'Claude Code · Two' }] };

    const { state } = reduce(moved, { type: 'accountsLoaded', accounts: grown });

    expect(pickerOf(state).items[pickerOf(state).index].id).toBe('+claude-code');
  });

  describe('adding one', () => {
    const naming = () => choose(opened(), '+codex').state;

    it('asks the name, then offers an existing folder, which enter alone passes over', () => {
      const named = press(type(naming(), 'Day job'), 'enter').state;
      expect(named.overlay).toMatchObject({ kind: 'prompt', title: 'Existing folder (optional)' });

      const { state, effects } = press(named, 'enter');

      expect(effects).toEqual([{ type: 'addAccount', request: { runner: 'codex', label: 'Day job' } }]);
      expect(state.overlay).toBeNull();
    });

    it('signs in under the folder given', () => {
      const named = press(type(naming(), 'Home'), 'enter').state;

      const { effects } = press(type(named, '~/.codex-home'), 'enter');

      expect(effects).toEqual([{ type: 'addAccount', request: { runner: 'codex', label: 'Home', home: '~/.codex-home' } }]);
    });

    it('adds nothing for an empty name or an escape from either question', () => {
      expect(press(naming(), 'enter')).toMatchObject({ state: { overlay: null }, effects: [] });
      expect(press(naming(), 'escape').effects).toEqual([]);
      expect(press(press(type(naming(), 'x'), 'enter').state, 'escape')).toMatchObject({ state: { overlay: null }, effects: [] });
    });
  });

  describe('an account', () => {
    const actionsFor = (account: RunnerAccountEntry = WORK, overrides: Partial<TuiState> = {}) =>
      choose(opened({ ...LISTED, accounts: [account] }, overrides), account.runnerId).state;

    it('offers sign in, rename and remove, under the folder it signs in under', () => {
      const picker = pickerOf(actionsFor());

      expect(picker.title).toBe('Claude Code · Work');
      expect(picker.hint).toContain('CLAUDE_CONFIG_DIR=/home/me/.claude-work');
      expect(picker.items.map((item) => item.label)).toEqual(['Sign in', 'Rename', 'Remove']);
    });

    it('signs in with the agent', () => {
      const { state, effects } = choose(actionsFor(), 'login');

      expect(effects).toEqual([{ type: 'accountLogin', runner: 'claude-code:work', label: 'Claude Code · Work' }]);
      expect(state.overlay).toBeNull();
    });

    it('says why an account whose agent is not installed cannot sign in', () => {
      const { state, effects } = choose(actionsFor({ ...WORK, auth: undefined, reason: 'Claude Code is not installed' }), 'login');

      expect(effects).toEqual([]);
      expect(lastMessage(state)?.text).toBe('Sign in: Claude Code is not installed');
    });

    it('says how to sign in by hand, and runs no login, for an agent Ordewell runs none for', () => {
      const byHand = 'With QWEN_HOME=/home/me/.qwen-work set, run qwen and sign in there.';
      const qwen: RunnerAccountEntry = { ...WORK, runner: 'qwen-code', runnerId: 'qwen-code:work', agentLabel: 'Qwen Code', name: 'Qwen Code · Work', homeVariable: 'QWEN_HOME', home: '/home/me/.qwen-work', byHand };
      const agents = [...LISTED.agents, { runner: 'qwen-code', label: 'Qwen Code', homeVariable: 'QWEN_HOME', defaultHome: '/home/me/.qwen' }];
      const actions = choose(opened({ accounts: [qwen], agents }), qwen.runnerId).state;
      expect(pickerOf(actions).items.find((item) => item.id === 'login')).toMatchObject({ label: 'Sign in by hand', detail: byHand, disabled: true });

      const { state, effects } = choose(actions, 'login');
      expect(effects).toEqual([]);
      expect(lastMessage(state)?.text).toBe(`Sign in by hand: ${byHand}`);
    });

    it('renames from the name it has', () => {
      const asked = choose(actionsFor(), 'rename').state;
      expect(asked.overlay).toMatchObject({ kind: 'prompt', value: 'Work' });

      const { effects } = press(type(press(asked, 'ctrl-u').state, 'Day job'), 'enter');

      expect(effects).toEqual([{ type: 'renameAccount', runner: 'claude-code:work', label: 'Day job' }]);
    });

    it('asks before removing, saying the folder is kept and where it is', () => {
      const asked = choose(actionsFor(), 'remove').state;

      expect(asked.overlay).toMatchObject({
        kind: 'confirm',
        title: 'Remove Claude Code · Work?',
        message: 'Ordewell forgets this account. Its folder /home/me/.claude-work and the sign-in in it are kept.',
      });
      expect(press(asked, 'enter').effects).toEqual([{ type: 'removeAccount', runner: 'claude-code:work' }]);
      expect(press(asked, 'escape').effects).toEqual([]);
    });

    it('warns that the planner it removes needs a successor', () => {
      const asked = choose(actionsFor(WORK, { plannerProvider: 'claude-code:work' }), 'remove').state;

      expect(asked.overlay).toMatchObject({ note: 'It is your planner: pick another with /planner afterwards.' });
    });
  });
});

function effectDeps(api: Partial<OrdewellApi>, over: Partial<EffectDeps> = {}) {
  const actions: Action[] = [];
  const harness: EffectDeps = {
    api: {
      getRunners: vi.fn(async () => ({ runners: [], orchestratorModel: '' })),
      getModels: vi.fn(async () => ({ models: [] })),
      ...api,
    } as unknown as OrdewellApi,
    workspace: '/ws', port: 3742,
    dispatch: (action) => actions.push(action),
    newSessionId: () => 'session-new',
    setEnvVar: vi.fn(), saveAutonomy: () => ({ overridden: false }), setMouseCapture: vi.fn(),
    login: vi.fn(async () => ({ kind: 'exited' as const, code: 0 })),
    writeTerminal: vi.fn(), reviveDaemon: vi.fn(async () => true), exit: vi.fn(),
    ...over,
  };
  const notices = () => actions.flatMap((a) => (a.type === 'notice' || a.type === 'failed' ? [a.message] : []));
  return { deps: harness, actions, notices };
}

describe('account effects', () => {
  const deps = effectDeps;

  const changed = (account: RunnerAccountEntry) => ({ ...LISTED, accounts: [account], account });

  it('reads the list', async () => {
    const h = deps({ listAccounts: vi.fn(async () => LISTED) });

    await runEffect({ type: 'loadAccounts' }, h.deps);

    expect(h.actions).toEqual([{ type: 'accountsLoaded', accounts: LISTED }]);
  });

  it('adds an account, reads the runners and models again, and says how to sign it in', async () => {
    const addAccount = vi.fn(async () => changed(WORK));
    const h = deps({ addAccount });

    await runEffect({ type: 'addAccount', request: { runner: 'claude-code', label: 'Work' } }, h.deps);

    expect(addAccount).toHaveBeenCalledWith({ runner: 'claude-code', label: 'Work' });
    expect(h.actions.map((a) => a.type)).toEqual(['accountsLoaded', 'runnersLoaded', 'notice', 'modelsLoaded', 'modelsLoaded']);
    expect(h.notices()).toEqual(['Added Claude Code · Work (claude-code:work), signing in under /home/me/.claude-work. Sign it in with /login claude-code:work.']);
  });

  it('says a folder that is already signed in needs no login', async () => {
    const h = deps({ addAccount: vi.fn(async () => changed({ ...WORK, auth: { state: 'signed-in' } })) });

    await runEffect({ type: 'addAccount', request: { runner: 'claude-code', label: 'Work' } }, h.deps);

    expect(h.notices()[0]).toContain('It is already signed in.');
  });

  it("shows the daemon's own words when it refuses", async () => {
    const h = deps({ addAccount: vi.fn(async () => { throw new DaemonRefusal('Claude Code already has an account "work"', 409, { code: 'refused' }); }) });

    await runEffect({ type: 'addAccount', request: { runner: 'claude-code', label: 'Work' } }, h.deps);

    expect(h.notices()).toEqual(['Claude Code already has an account "work"']);
  });
});

describe('planning with an account', () => {
  it('refuses one this machine does not hold, naming it as an account', async () => {
    const updateSettings = vi.fn();
    const h = effectDeps({ updateSettings, getRunners: vi.fn(async () => ({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }], orchestratorModel: '' })) });

    await runEffect({ type: 'setPlanner', provider: 'claude-code:gone' }, h.deps);

    expect(updateSettings).not.toHaveBeenCalled();
    expect(h.notices()).toEqual(['No account "gone" for Claude Code on this machine. Switch planner with /planner.']);
  });
});

describe('accounts changed elsewhere', () => {
  it('reads the runners and models again, and the list while it is open', () => {
    const closed = reduce(initialState(), { type: 'accountsChanged' });
    expect(closed.effects).toEqual([{ type: 'loadRunners' }, { type: 'loadModels' }]);

    expect(reduce(opened(), { type: 'accountsChanged' }).effects).toEqual([{ type: 'loadRunners' }, { type: 'loadModels' }, { type: 'loadAccounts' }]);
  });

  it('hears the frame every session socket carries', () => {
    const actions: Action[] = [];
    const inbound = createInbound((action) => actions.push(action), 's1');

    inbound.receive({ type: 'accounts_changed', accounts: [] });

    expect(actions).toEqual([{ type: 'accountsChanged' }]);
  });
});

describe('account change effects', () => {
  const work = (over: Partial<RunnerAccountEntry> = {}) => ({ ...LISTED, accounts: [{ ...WORK, ...over }], account: { ...WORK, ...over } });
  const deps = effectDeps;

  it('renames, the id unchanged', async () => {
    const renameAccount = vi.fn(async () => work({ label: 'Day job', name: 'Claude Code · Day job' }));
    const h = deps({ renameAccount });

    await runEffect({ type: 'renameAccount', runner: 'claude-code:work', label: 'Day job' }, h.deps);

    expect(renameAccount).toHaveBeenCalledWith('claude-code:work', 'Day job');
    expect(h.notices()).toEqual(['claude-code:work is now Claude Code · Day job.']);
  });

  it('removes, saying where the folder it keeps is', async () => {
    const removeAccount = vi.fn(async () => ({ ...LISTED, accounts: [], account: WORK }));
    const h = deps({ removeAccount });

    await runEffect({ type: 'removeAccount', runner: 'claude-code:work' }, h.deps);

    expect(removeAccount).toHaveBeenCalledWith('claude-code:work');
    expect(h.notices()).toEqual(['Removed Claude Code · Work. Its folder /home/me/.claude-work and the sign-in in it are left as they are.']);
  });

  const LOGIN = { runner: 'claude-code:work', label: 'Claude Code · Work', argv: ['claude', 'auth', 'login'], env: { CLAUDE_CONFIG_DIR: '/home/me/.claude-work' } };
  const row = (state: 'signed-in' | 'signed-out') => ({ id: 'claude-code:work', name: 'Claude Code · Work', enabled: true, auth: { state, loginCommand: LOGIN.argv } });

  it("runs the agent's login under the account's folder, then rechecks that runner", async () => {
    const getRunners = vi.fn(async () => ({ runners: [row('signed-in')], orchestratorModel: '' }));
    const login = vi.fn(async () => ({ kind: 'exited' as const, code: 0 }));
    const h = deps({ accountLogin: vi.fn(async () => LOGIN), getRunners }, { login });

    await runEffect({ type: 'accountLogin', runner: 'claude-code:work', label: 'Claude Code · Work' }, h.deps);

    expect(login).toHaveBeenCalledWith(['claude', 'auth', 'login'], { CLAUDE_CONFIG_DIR: '/home/me/.claude-work' });
    expect(getRunners).toHaveBeenCalledWith(undefined, { recheck: 'claude-code:work' });
    expect(h.notices()).toEqual(['Claude Code · Work is signed in.']);
  });

  it('says why when the login cannot start', async () => {
    const h = deps({ accountLogin: vi.fn(async () => LOGIN) }, { login: vi.fn(async () => { throw new Error('Could not run claude: spawn claude ENOENT'); }) });

    await runEffect({ type: 'accountLogin', runner: 'claude-code:work', label: 'Claude Code · Work' }, h.deps);

    expect(h.actions).toEqual([{ type: 'notice', message: 'Could not run claude: spawn claude ENOENT' }]);
  });

  it('says how to try again when the account is still signed out', async () => {
    const h = deps(
      { accountLogin: vi.fn(async () => LOGIN), getRunners: vi.fn(async () => ({ runners: [row('signed-out')], orchestratorModel: '' })) },
      { login: vi.fn(async () => ({ kind: 'exited' as const, code: 1 })) },
    );

    await runEffect({ type: 'accountLogin', runner: 'claude-code:work', label: 'Claude Code · Work' }, h.deps);

    expect(h.notices()).toEqual(['The Claude Code · Work login exited with code 1. Try again with /login claude-code:work.']);
  });
});

/** The daemon's runner rows with one account each of two agents, as `runners.list` answers (ADR-0082). */
const ACCOUNT_ROWS: Partial<TuiState> = {
  runnersKnown: true,
  runners: [
    { id: 'claude-code', name: 'Claude Code', enabled: true, auth: { state: 'signed-in', loginCommand: ['claude', 'auth', 'login'] } },
    {
      id: 'claude-code:work', name: 'Claude Code · Work', enabled: true, auth: { state: 'signed-out', loginCommand: ['claude', 'auth', 'login'] },
      account: { runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Work' },
    },
    {
      id: 'codex:home', name: 'Codex · Home', enabled: true, auth: { state: 'signed-in' },
      account: { runner: 'codex', id: 'home', runnerId: 'codex:home', label: 'Home' },
    },
    { id: 'codex', name: 'Codex', enabled: true, auth: { state: 'signed-in' } },
  ],
};

describe('an account as a runner and planner', () => {
  it("offers each account's planner after its agent's, a signed-out one with its way in", () => {
    const rows = plannerItems(initialState(ACCOUNT_ROWS)).filter((item) => item.id && !item.disabled);

    expect(rows.map((item) => item.label)).toEqual(['Claude Code', 'Codex', 'Codex · Home']);
    const blocked = plannerItems(initialState(ACCOUNT_ROWS)).find((item) => item.id === 'claude-code:work');
    expect(blocked).toMatchObject({ label: 'Claude Code · Work', warn: true });
    expect(blocked?.detail).toContain('/login claude-code:work');
  });

  it('signs an account in under its own folder, whether it is named or plans', () => {
    const signIn = [{ type: 'accountLogin', runner: 'claude-code:work', label: 'Claude Code · Work' }];

    expect(run('/login claude-code:work', ACCOUNT_ROWS).effects).toEqual(signIn);
    expect(run('/login', { ...ACCOUNT_ROWS, plannerProvider: 'claude-code:work' }).effects).toEqual(signIn);
  });

  it('names a planner account this machine no longer holds as one', () => {
    const { state, effects } = run('/login', { ...ACCOUNT_ROWS, plannerProvider: 'claude-code:gone' });

    expect(effects).toEqual([]);
    expect(lastMessage(state)?.text).toBe('No account "gone" for Claude Code on this machine. /accounts lists them.');
  });
});


describe('/accounts in a session (ADR-0086)', () => {
  it('marks an account off by the session\'s list, not the default the listing answers with', () => {
    const accounts = { accounts: [{ ...WORK, enabled: true }], agents: [{ runner: 'claude-code', label: 'Claude Code' }] };
    let state: TuiState = initialState({ sessionId: 's1' });
    state = reduce(state, { type: 'runnersLoaded', runners: [{ id: WORK.runnerId, name: WORK.name, enabled: false }] as TuiState['runners'], sessionId: 's1' }).state;
    state = run('/accounts', state).state;

    state = reduce(state, { type: 'accountsLoaded', accounts: accounts as unknown as AccountsResponse }).state;

    expect(state.overlay).toMatchObject({ kind: 'picker', picker: { items: [expect.objectContaining({ detail: expect.stringContaining('off, see /runners') }), expect.anything()] } });
  });
});
