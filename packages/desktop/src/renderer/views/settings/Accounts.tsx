import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight, LogIn, Pencil, Plus, Trash2 } from 'lucide-react';
import { Button, Icon } from '@ordewell/ui/design';
import type { AccountAgent, RunnerAccountEntry } from '@ordewell/core';
import { confirm } from '../../session/ConfirmDialog';
import { LoginDialog } from '../../welcome/LoginDialog';
import type { AccountChange, RunnerSetting } from './useSettings';

/** The longest name the daemon's store takes (`MAX_LABEL`, RunnerAccounts.ts): a longer one is refused, so it is never typed. */
const ACCOUNT_NAME_MAX = 40;

/** An account's sign-in, worded as a runner row's is. */
function signInWords(auth: RunnerAccountEntry['auth']): string | undefined {
  if (!auth) return undefined;
  return auth.state === 'signed-in' ? uiText('Signed in') : auth.state === 'signed-out' ? uiText('Signed out') : uiText('Sign-in unknown');
}

/**
 * One agent's runner accounts (ADR-0082), under its runner row: each a sign-in
 * folder of its own, offered as the runner and planner `<Agent> · <Account>`.
 * Rows are the daemon's answer as it stands; a change draws the list it
 * answers with, so nothing here holds a copy that could disagree.
 */
export function AgentAccounts({ agent, accounts, runners, busy, saving = [], workspace, platform, onAdd, onRename, onRemove, onEnable, onSignedIn }: {
  agent: AccountAgent;
  accounts: readonly RunnerAccountEntry[];
  /** The runner list, fresher than the accounts list for a runner's switch and sign-in. */
  runners: readonly RunnerSetting[];
  busy: boolean;
  /** The runners whose switch is being saved, each held still until its write answers. */
  saving?: readonly string[];
  workspace: string;
  platform: string;
  onAdd(label: string, home?: string): AccountChange;
  onRename(runnerId: string, label: string): AccountChange;
  /** A refusal is the view's error to show: the confirmation is closed by then. */
  onRemove(runnerId: string): AccountChange;
  onEnable(runnerId: string, enabled: boolean): void;
  onSignedIn(): void;
}): JSX.Element {
  const [dialog, setDialog] = useState<{ kind: 'add' } | { kind: 'rename'; account: RunnerAccountEntry } | null>(null);
  const [login, setLogin] = useState<RunnerAccountEntry | null>(null);
  // The control that opened a dialog takes focus back when it closes (checklist A4).
  const opener = useRef<HTMLElement | null>(null);
  const open = (next: () => void): void => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    next();
  };
  const closed = (): void => {
    const back = opener.current;
    opener.current = null;
    // After the change's answer is drawn: until then the busy page holds the control disabled.
    setTimeout(() => { if (back?.isConnected) back.focus(); }, 0);
  };

  const remove = async (account: RunnerAccountEntry): Promise<void> => {
    const choice = await confirm({
      kind: 'remove_account',
      destructive: true,
      message: uiText('Remove {name}?', { name: account.name }),
      detail: uiText('Ordewell forgets this account and stops offering it as a runner and a planner. Its sign-in folder is kept, at {home}', { home: account.home }),
      choices: [{ id: 'remove', label: uiText('Remove') }],
    });
    if (choice === 'remove') await onRemove(account.runnerId);
  };

  return (
    <div className="settings-accounts" role="group" aria-label={uiText('{label} accounts', { label: agent.label })}>
      <div className="settings-accounts-head">
        <span className="settings-label">{uiText('Accounts')}</span>
        <Button size="sm" variant="ghost" icon={Plus} disabled={busy} onClick={() => open(() => setDialog({ kind: 'add' }))}>{uiText('Add account')}</Button>
      </div>
      {accounts.length === 0 ? (
        <p className="settings-hint">{uiText('Add another {label} sign-in, such as a work and a personal one, to run tasks or plan on either.', { label: agent.label })}</p>
      ) : (
        <ul className="settings-accounts-list">
          {accounts.map((account) => {
            const runner = runners.find((candidate) => candidate.id === account.runnerId);
            const enabled = runner?.enabled ?? account.enabled;
            const auth = runner?.auth ?? account.auth;
            const status = [signInWords(auth), account.reason].filter(Boolean).join(' · ');
            // Where Ordewell runs no login for the agent, the account says how to sign in by hand (ADR-0082).
            const canSignIn = auth?.state !== 'signed-in' && !account.reason && !account.byHand;
            return (
              <li key={account.runnerId} className="settings-account" aria-label={account.label}>
                <label className="settings-toggle settings-account-toggle">
                  <input
                    type="checkbox"
                    checked={enabled}
                    disabled={busy || saving.includes(account.runnerId) || account.reason !== undefined}
                    onChange={(event) => onEnable(account.runnerId, event.target.checked)}
                  />
                  <span className="settings-account-name" title={account.name}>{account.label}</span>
                  <span className="settings-hint settings-account-detail">
                    {status && <span>{status}</span>}
                    <span className="settings-account-home" title={account.home}><bdi>{account.shownHome ?? account.home}</bdi></span>
                    {account.byHand && auth?.state !== 'signed-in' && <span className="settings-account-by-hand">{account.byHand}</span>}
                  </span>
                </label>
                <span className="settings-account-actions">
                  {canSignIn && (
                    <Button size="sm" icon={LogIn} disabled={busy} onClick={() => open(() => setLogin(account))}>{uiText('Sign in')}</Button>
                  )}
                  <Button size="sm" variant="ghost" icon={Pencil} disabled={busy} onClick={() => open(() => setDialog({ kind: 'rename', account }))}>{uiText('Rename')}</Button>
                  <Button size="sm" variant="ghost" icon={Trash2} disabled={busy} onClick={() => { void remove(account); }}>{uiText('Remove')}</Button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {dialog?.kind === 'add' && (
        <AccountDialog
          title={uiText('Add a {agent} account', { agent: agent.label })}
          detail={uiText('Another {label} sign-in, kept in a folder of its own.', { label: agent.label })}
          shownAs={(label) => `${agent.label} · ${label}`}
          submit="Add"
          folder
          onSubmit={(label, home) => onAdd(label, home)}
          onClose={() => { setDialog(null); closed(); }}
        />
      )}
      {dialog?.kind === 'rename' && (
        <AccountDialog
          title={uiText('Rename {name}', { name: dialog.account.name })}
          detail={uiText('Plans and settings that use this account keep using it.')}
          shownAs={(label) => `${dialog.account.agentLabel} · ${label}`}
          submit="Rename"
          initial={dialog.account.label}
          onSubmit={(label) => onRename(dialog.account.runnerId, label)}
          onClose={() => { setDialog(null); closed(); }}
        />
      )}
      {login && (
        <LoginDialog
          runner={login.runnerId}
          label={login.name}
          platform={platform}
          workspace={workspace}
          onClose={() => { setLogin(null); closed(); }}
          onSignedIn={onSignedIn}
        />
      )}
    </div>
  );
}

/**
 * Add or rename one account: a name, and for a new one an existing folder if
 * the person has one, which stays folded away since most never do. A refusal
 * (a name or folder taken) is said in the form, which stays open to fix it.
 */
export function AccountDialog({ title, detail, shownAs, submit, initial = '', folder = false, onSubmit, onClose }: {
  title: string;
  detail: string;
  /** How a runner list and the planner picker will name it. */
  shownAs(label: string): string;
  submit: string;
  initial?: string;
  /** Offer "Use an existing folder". */
  folder?: boolean;
  /** Resolves to nothing once made, else the daemon's reason. */
  onSubmit(label: string, home?: string): AccountChange;
  onClose(): void;
}): JSX.Element {
  const [name, setName] = useState(initial);
  const [existing, setExisting] = useState(false);
  const [home, setHome] = useState('');
  const [saving, setSaving] = useState(false);
  // The daemon's reason, and the field it is about: the folder when one was given, else the name.
  const [problem, setProblem] = useState<{ reason: string; folder: boolean } | undefined>(undefined);
  const panel = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const folderField = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const detailId = useId();
  const folderId = useId();
  const problemId = useId();
  const shownId = useId();
  const label = name.trim();
  const ready = label !== '' && label !== initial.trim() && !saving;

  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  useEffect(() => { if (existing) folderField.current?.focus(); }, [existing]);

  const send = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!ready) return;
    setSaving(true);
    setProblem(undefined);
    // Saving disables the submit button, which would drop focus out of the form and Escape with it: the form holds it, as a popover does.
    panel.current?.focus();
    const chosen = existing ? home.trim() : '';
    const refused = await onSubmit(label, chosen || undefined);
    if (refused === undefined) { onClose(); return; }
    setSaving(false);
    setProblem({ reason: refused, folder: chosen !== '' });
    // Back on the field to fix.
    (chosen !== '' ? folderField : field).current?.focus();
  };

  return (
    <div className="frame-scrim session-confirm-scrim">
      <form
        ref={panel}
        className="session-confirm key-entry account-entry"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={detailId}
        tabIndex={-1}
        onSubmit={(event) => { void send(event); }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
          // A modal keeps Tab inside it: the window behind cannot be acted on until it is answered.
          if (event.key !== 'Tab') return;
          const controls = [...(panel.current?.querySelectorAll<HTMLElement>('input, button') ?? [])]
            .filter((el) => !el.hasAttribute('disabled') && !el.closest('[hidden]'));
          const at = controls.indexOf(document.activeElement as HTMLElement);
          const next = event.shiftKey ? (at <= 0 ? controls.length - 1 : at - 1) : (at + 1) % controls.length;
          event.preventDefault();
          controls[next]?.focus();
        }}
      >
        <p id={titleId} className="session-confirm-message">{title}</p>
        <p id={detailId} className="session-confirm-detail">{detail}</p>
        <label className="key-entry-field">
          <span>{uiText('Name')}</span>
          <input
            ref={field}
            className="key-entry-input"
            aria-label={uiText("Name")}
            autoComplete="off"
            spellCheck={false}
            placeholder="Work"
            maxLength={ACCOUNT_NAME_MAX}
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-invalid={problem?.folder === false || undefined}
            aria-describedby={problem?.folder === false ? `${shownId} ${problemId}` : shownId}
          />
          <span id={shownId} className="settings-hint account-entry-shown">{uiText('Shown as {shownAs}', { shownAs: shownAs(label || 'Work') })}</span>
        </label>
        {folder && (
          <div className="account-entry-folder">
            <button
              type="button"
              className="settings-disclosure"
              aria-expanded={existing}
              aria-controls={folderId}
              onClick={() => setExisting(!existing)}
            >
              <Icon icon={existing ? ChevronDown : ChevronRight} size={16} />
              <span>{uiText('Use an existing folder')}</span>
            </button>
            <div id={folderId} hidden={!existing}>
              <label className="key-entry-field">
                <span>{uiText('Folder')}</span>
                <input
                  ref={folderField}
                  className="key-entry-input"
                  aria-label={uiText("Folder")}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="~/.claude-work"
                  value={home}
                  onChange={(event) => setHome(event.target.value)}
                  aria-invalid={problem?.folder === true || undefined}
                  aria-describedby={problem?.folder ? problemId : undefined}
                />
              </label>
              <p className="settings-hint account-entry-hint">{uiText('A folder the agent already signed in under. Left empty, Ordewell makes one in ~/.ordewell/accounts.')}</p>
            </div>
          </div>
        )}
        {problem && <p id={problemId} className="key-entry-problem" role="alert">{problem.reason}</p>}
        <div className="session-confirm-actions">
          <Button className="session-confirm-cancel" onClick={onClose}>{uiText('Cancel')}</Button>
          <Button type="submit" variant="primary" disabled={!ready} busy={saving}>{submit}</Button>
        </div>
      </form>
    </div>
  );
}
