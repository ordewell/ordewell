import type { AccountsResponse } from '@ordewell/core';
import { ADD_ACCOUNT, picker, pickerItemsFor } from './pickers';
import { fail, step, type Step } from './shared';
import type { Overlay, PromptAction, TuiState } from '../state';

/** `/accounts`: what is held opens at once, and the daemon is asked again as it does. */
export function openAccounts(state: TuiState): Step {
  const action = { kind: 'accounts' as const };
  return step({
    ...state,
    overlay: {
      kind: 'picker',
      picker: picker('Accounts', pickerItemsFor(state, action), action, {
        hint: 'An account is another sign-in for one agent, listed as a runner and a planner of its own. The plain agent keeps your usual sign-in.',
      }),
    },
  }, [{ type: 'loadAccounts' }]);
}

const accountOf = (state: TuiState, runnerId: string) => state.accounts?.accounts.find((a) => a.runnerId === runnerId);

export function chooseAccountRow(state: TuiState, id: string): Step {
  if (!id.startsWith(ADD_ACCOUNT)) return openAccount(state, id);
  const runner = id.slice(ADD_ACCOUNT.length);
  const agent = state.accounts?.agents.find((a) => a.runner === runner);
  if (!agent) return step(state);
  return step({
    ...state,
    overlay: {
      kind: 'prompt',
      title: `Name the new ${agent.label} account`,
      hint: `Such as Work, listed as "${agent.label} · Work"`,
      value: '',
      action: { kind: 'account-name', runner },
    },
  });
}

/** The second question of an add: an existing folder is the exception, so enter alone passes it over. */
export function accountHomePrompt(runner: string, label: string): Overlay {
  return {
    kind: 'prompt',
    title: 'Existing folder (optional)',
    hint: 'Enter alone creates a new one under ~/.ordewell/accounts. Or give a folder the agent already signs in under, such as ~/.claude-work',
    value: '',
    action: { kind: 'account-home', runner, label },
  };
}

export function addAccount(state: TuiState, { runner, label }: Extract<PromptAction, { kind: 'account-home' }>, home: string): Step {
  return step(state, [{ type: 'addAccount', request: { runner, label, ...(home ? { home } : {}) } }]);
}

function openAccount(state: TuiState, runnerId: string): Step {
  const account = accountOf(state, runnerId);
  if (!account) return step(state);
  const action = { kind: 'account' as const, runnerId };
  return step({
    ...state,
    overlay: {
      kind: 'picker',
      picker: picker(account.name, pickerItemsFor(state, action), action, { hint: `Signs in under ${account.homeVariable}=${account.home}` }),
    },
  });
}

export function chooseAccountAction(state: TuiState, runnerId: string, choice: string): Step {
  const account = accountOf(state, runnerId);
  const closed = { ...state, overlay: null };
  // Another surface may have removed it while its actions were open.
  if (!account) return fail(closed, `${runnerId} is no longer an account here: /accounts lists them.`);

  if (choice === 'login') return step(closed, [{ type: 'accountLogin', runner: runnerId, label: account.name }]);
  if (choice === 'rename') {
    return step({
      ...state,
      overlay: { kind: 'prompt', title: `Rename ${account.name}`, hint: `Only the name changes: plans and settings keep ${runnerId}`, value: account.label, action: { kind: 'account-rename', runnerId } },
    });
  }
  return step({
    ...state,
    overlay: {
      kind: 'confirm',
      title: `Remove ${account.name}?`,
      message: `Ordewell forgets this account. Its folder ${account.home} and the sign-in in it are kept.`,
      ...(state.plannerProvider === runnerId ? { note: 'It is your planner: pick another with /planner afterwards.' } : {}),
      action: { kind: 'remove-account', runnerId },
    },
  });
}

/** The open list takes the fresh rows, its highlight staying on the row the user put it on. */
export function refillAccounts(state: TuiState, accounts: AccountsResponse): TuiState {
  const next = { ...state, accounts };
  const overlay = state.overlay;
  if (overlay?.kind !== 'picker' || overlay.picker.action.kind !== 'accounts') return next;
  const items = pickerItemsFor(next, overlay.picker.action);
  const held = overlay.picker.items[overlay.picker.index]?.id;
  const index = Math.max(0, items.findIndex((item) => item.id === held));
  return { ...next, overlay: { kind: 'picker', picker: { ...overlay.picker, items, index } } };
}
