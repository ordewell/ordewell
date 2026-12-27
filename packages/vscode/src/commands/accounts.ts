import { uiText } from '@ordewell/core/plan-utils';
import * as vscode from 'vscode';
import {
  accountRunners, accountSignIn, addRunnerAccount, listRunnerAccounts, removeRunnerAccount, renameRunnerAccount,
  type ModelResolver, type RunnerAccount, type RunnerInstallation, type RunnerRegistry, type Session,
} from '@ordewell/core';
import type { VsCodeConfig } from '../adapters/VsCodeConfig';
import { dropRunner, setRunnerEnabled, windowRunners, type EnabledRunnerDeps } from './enabledRunners';

export interface AccountsDeps extends Pick<EnabledRunnerDeps, 'settingsService'> {
  config: Pick<VsCodeConfig, 'enabledRunners' | 'unsavedEnabledRunners' | 'aiProvider'>;
  session: Pick<Session, 'plannerSettingsChanged' | 'enabledRunnerList' | 'chooseRunners' | 'planState'>;
  runnerRegistry: Pick<RunnerRegistry, 'get' | 'getManifest'>;
  runnerInstallation: Pick<RunnerInstallation, 'refresh' | 'runnerUsability'>;
  /** The chat's own login flow: the agent's login in a terminal under the account's folder. */
  loginRunner: (runnerId: string) => Promise<void>;
  modelResolver: Pick<ModelResolver, 'forgetRunnerModels'>;
  /** The account list changed: read the chat's runners and planners again. */
  accountsChanged: () => void;
}

/** What both ways of switching a runner need; `accountsChanged` does the re-discovery once, after. */
function enabling(deps: AccountsDeps) {
  return {
    session: deps.session,
    settingsService: deps.settingsService,
    config: deps.config,
    runnerRegistry: deps.runnerRegistry,
    sendRunnerAndModels: async () => {},
  };
}

const needsName = (value: string): string | undefined => (value.trim() ? undefined : uiText('An account needs a name, such as Work or Personal.'));

const labelOf = (deps: AccountsDeps, runnerId: string): string => deps.runnerRegistry.getManifest(runnerId)?.displayName ?? runnerId;

async function signIn(deps: AccountsDeps, runnerId: string): Promise<void> {
  await deps.loginRunner(runnerId);
  deps.accountsChanged();
}

/** How to sign the account in by hand, where Ordewell runs no login for its agent (ADR-0082). */
function byHandOf(account: RunnerAccount): string | undefined {
  const signIn = accountSignIn(account);
  return 'byHand' in signIn ? signIn.byHand : undefined;
}

async function addAccount(deps: AccountsDeps): Promise<void> {
  const agent = await vscode.window.showQuickPick(
    accountRunners().map((runner) => ({ label: labelOf(deps, runner), runner })),
    { placeHolder: uiText('Add an account for which agent?') },
  );
  if (!agent) return;
  const label = await vscode.window.showInputBox({
    prompt: uiText('Name the {agent} account', { agent: agent.label }),
    placeHolder: 'Work',
    ignoreFocusOut: true,
    validateInput: needsName,
  });
  if (label === undefined) return;
  const home = await vscode.window.showInputBox({
    prompt: uiText('Optional: an existing sign-in folder. Leave empty and Ordewell creates one.'),
    placeHolder: '~/.claude-personal',
    ignoreFocusOut: true,
  });
  if (home === undefined) return;

  const account = addRunnerAccount({ runner: agent.runner, label, ...(home.trim() ? { home: home.trim() } : {}) });
  const { runnerId } = account;
  // The id may be one removed before, whose catalog came from another folder.
  deps.modelResolver.forgetRunnerModels(runnerId);
  deps.runnerInstallation.refresh();
  await setRunnerEnabled(enabling(deps), runnerId, true);
  deps.accountsChanged();

  const name = labelOf(deps, runnerId);
  const { usable, reason, auth } = await deps.runnerInstallation.runnerUsability(runnerId);
  const byHand = byHandOf(account);
  if (!usable) {
    void vscode.window.showWarningMessage(`Ordewell: added ${name}. ${reason}`);
  } else if (auth?.state === 'signed-in') {
    void vscode.window.showInformationMessage(uiText('Ordewell: added {name}, already signed in.', { name }));
  } else if (byHand) {
    void vscode.window.showInformationMessage(`Ordewell: added ${name}. Sign it in by hand: ${byHand}`);
  } else if (await vscode.window.showInformationMessage(uiText('Ordewell: added {name}, in {home}. It runs once it is signed in.', { name, home: account.home }), uiText('Sign In'))) {
    await signIn(deps, runnerId);
  }
}

async function renameAccount(deps: AccountsDeps, account: RunnerAccount): Promise<void> {
  const label = await vscode.window.showInputBox({
    prompt: uiText('Rename {name}', { name: labelOf(deps, account.runnerId) }),
    value: account.label,
    ignoreFocusOut: true,
    validateInput: needsName,
  });
  if (label === undefined || label === account.label) return;
  renameRunnerAccount(account.runnerId, label);
  deps.accountsChanged();
}

async function removeAccount(deps: AccountsDeps, account: RunnerAccount): Promise<void> {
  const { runnerId, home } = account;
  const name = labelOf(deps, runnerId);
  const plans = deps.config.aiProvider === runnerId;
  const detail = uiText('Ordewell forgets the account. Its folder, and the sign-in in it, stay at {home}.', { home })
    + (plans ? uiText(' It is the current planner: pick another planner afterwards.') : '');
  if (!(await vscode.window.showWarningMessage(uiText('Remove {name}?', { name }), { modal: true, detail }, uiText('Remove')))) return;

  removeRunnerAccount(runnerId);
  await dropRunner(enabling(deps), runnerId);
  deps.modelResolver.forgetRunnerModels(runnerId);
  deps.runnerInstallation.refresh();
  // A planner left running on it would go on spending that account.
  if (plans) deps.session.plannerSettingsChanged();
  deps.accountsChanged();
  const left = windowRunners(deps).some((r) => deps.runnerRegistry.get(r));
  const none = left ? '' : uiText(' No runner is enabled now: switch one on in the Runners list.');
  void vscode.window.showInformationMessage(`Ordewell: removed ${name}. Its folder is still at ${home}.${none}`);
}

async function manageAccount(deps: AccountsDeps, account: RunnerAccount): Promise<void> {
  const byHand = byHandOf(account);
  const action = await vscode.window.showQuickPick(
    [
      byHand
        ? { label: uiText('Sign in by hand'), detail: byHand, run: async () => { void vscode.window.showInformationMessage(`Ordewell: ${byHand}`); } }
        : { label: uiText('Sign in'), description: uiText('Runs the agent\'s login in a terminal'), run: () => signIn(deps, account.runnerId) },
      { label: uiText('Rename…'), run: () => renameAccount(deps, account) },
      { label: uiText('Remove…'), description: uiText('Keeps its folder'), run: () => removeAccount(deps, account) },
    ],
    { placeHolder: labelOf(deps, account.runnerId) },
  );
  await action?.run();
}

interface AccountItem extends vscode.QuickPickItem {
  account?: RunnerAccount;
}

/** How an account reads in the list: its sign-in, or why its agent cannot start. */
async function stateOf(deps: AccountsDeps, runnerId: string): Promise<string | undefined> {
  const { usable, reason, auth } = await deps.runnerInstallation.runnerUsability(runnerId);
  if (!usable) return reason;
  return auth?.state === 'signed-in' ? uiText('signed in') : auth?.state === 'signed-out' ? uiText('signed out') : undefined;
}

async function accountItems(deps: AccountsDeps): Promise<AccountItem[]> {
  const accounts = await Promise.all(listRunnerAccounts().map(async (account) => ({
    label: labelOf(deps, account.runnerId),
    description: await stateOf(deps, account.runnerId),
    detail: account.home,
    account,
  })));
  return [...accounts, { label: uiText('$(add) Add account…') }];
}

/** Ordewell: Manage accounts…, several sign-ins for one coding agent (ADR-0082). */
export async function manageAccounts(deps: AccountsDeps): Promise<void> {
  try {
    // Handed over unresolved: the picker shows itself busy while the agents answer.
    const picked = await vscode.window.showQuickPick(accountItems(deps), { placeHolder: uiText('Pick an account, or add one') });
    if (!picked) return;
    if (picked.account) await manageAccount(deps, picked.account);
    else await addAccount(deps);
  } catch (err) {
    void vscode.window.showErrorMessage(`Ordewell: ${err instanceof Error ? err.message : String(err)}`);
  }
}
