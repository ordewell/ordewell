import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUp, CircleX, Folder, FolderGit2, Monitor } from 'lucide-react';
import { Button, Icon } from '@ordewell/ui/design';
import { onMachine, remoteJoin, remoteParent } from '@ordewell/core/plan-utils';
import type { RemoteConnectView, RemoteHost, RemoteInstallView } from '../../shared/bridge';
import { writeClipboardText } from '../clipboard';
import { SetupDialog } from './SetupDialog';

type Phase =
  | { kind: 'host' }
  | { kind: 'setup' }
  | { kind: 'connecting'; target: string }
  | { kind: 'folder'; target: string; path: string; folders: string[]; repos: string[]; problem?: string; busy?: boolean }
  | { kind: 'opening'; target: string; path: string }
  | FailedPhase
  /** Asking first: the host and the exact command, before anything runs there (#374). */
  | { kind: 'confirm'; failed: FailedPhase; install: RemoteInstallView; command: string }
  | { kind: 'installing'; target: string; install: RemoteInstallView; path?: string };

/** `install` is what running `command` there would put right; `path` is the folder being opened when it failed. */
interface FailedPhase { kind: 'failed'; target: string; message: string; command?: string; install?: RemoteInstallView; path?: string }

const failedPhase = (target: string, result: Extract<RemoteConnectView, { ok: false }>, path?: string): FailedPhase => ({
  kind: 'failed',
  target,
  message: result.message,
  ...(result.command !== undefined ? { command: result.command } : {}),
  // An offer is only made beside the command it would run, which the person is shown first.
  ...(result.install !== undefined && result.command !== undefined ? { install: result.install } : {}),
  ...(path !== undefined ? { path } : {}),
});

const verb = (install: RemoteInstallView): string => (install.action === 'install' ? uiText('Install') : uiText('Update'));

/**
 * *Connect to a machine…* (ADR-0084 M2, M5): pick a host, connect over the
 * system's ssh, then pick a folder there, which opens in a window of its own.
 * Main runs ssh and checks every name the page sends; this dialog never sees
 * a password, a token or a prompt.
 */
export function ConnectDialog({ onClose, reopen, platform, offerSetup = true }: {
  onClose(): void;
  /** Whether it offers the setup helper, which main lets only a window on this computer drive (M10, M13). */
  offerSetup?: boolean;
  /** This computer's, for the setup terminal's keys. */
  platform?: string;
  /** A recent remote folder: open it at once, connecting first. */
  reopen?: { target: string; path: string };
}): JSX.Element {
  const [hosts, setHosts] = useState<RemoteHost[]>();
  const [typed, setTyped] = useState('');
  const [phase, setPhase] = useState<Phase>(reopen ? { kind: 'opening', ...reopen } : { kind: 'host' });
  const [folderField, setFolderField] = useState('');
  const [copied, setCopied] = useState(false);
  /** What the install prints there, kept in view after it fails. */
  const [output, setOutput] = useState<string[]>([]);
  const live = useRef(true);
  /** The machine the picker has asked for, from the moment it asks: what a cancel lets go. */
  const asked = useRef<string | undefined>(undefined);
  const opened = useRef(false);
  // A name main would not take was never connected, so its refusal to release it says nothing.
  const letGo = (target: string): void => { void window.ordewell.remote.release(target).catch(() => undefined); };

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      // Taken down with the picker open: nothing will open there now. Asked a moment
      // later, since StrictMode takes every effect down once and puts it straight back.
      queueMicrotask(() => {
        if (!live.current && asked.current !== undefined && !opened.current) letGo(asked.current);
      });
    };
  }, []);

  // Read each time the list shows, so a name the setup just saved is on it.
  const picking = phase.kind === 'host';
  useEffect(() => {
    if (!picking) return;
    void window.ordewell.remote.hosts().then((list) => { if (live.current) setHosts(list); }, () => { if (live.current) setHosts([]); });
  }, [picking]);

  const open = async (target: string, path: string): Promise<void> => {
    asked.current = target;
    setPhase({ kind: 'opening', target, path });
    const result = await window.ordewell.remote.openFolder(target, path);
    if (!live.current) return;
    if (result.ok) {
      opened.current = true;
      onClose();
      return;
    }
    setPhase(failedPhase(target, result, path));
  };

  // Once, for the folder it was opened with.
  const reopened = useRef(false);
  useEffect(() => {
    if (!reopen || reopened.current) return;
    reopened.current = true;
    void open(reopen.target, reopen.path);
  });

  const browse = async (target: string, path: string): Promise<void> => {
    setPhase((now) => (now.kind === 'folder' ? { ...now, busy: true } : now));
    const listed = await window.ordewell.remote.listFolder(target, path);
    if (!live.current) return;
    if (listed.ok) {
      setFolderField(listed.path);
      setPhase({ kind: 'folder', target, path: listed.path, folders: listed.folders, repos: listed.repos });
      return;
    }
    setPhase((now) => (now.kind === 'folder' ? { ...now, busy: false, problem: listed.message } : { kind: 'failed', target, message: listed.message }));
  };

  const connect = async (target: string): Promise<void> => {
    const name = target.trim();
    if (name === '') return;
    // Back, then another machine: the first one's forward is let go.
    if (asked.current !== undefined && asked.current !== name) letGo(asked.current);
    asked.current = name;
    setPhase({ kind: 'connecting', target });
    let result;
    try {
      result = await window.ordewell.remote.connect(name);
    } catch (error) {
      result = { ok: false as const, message: error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '') : String(error) };
    }
    if (!live.current) return;
    if (!result.ok) {
      setPhase(failedPhase(target, result));
      return;
    }
    asked.current = result.target;
    await browse(result.target, result.home);
  };

  /** Confirmed: run the install or update there, then go on as the connect that failed would have. */
  const runInstall = async (failed: FailedPhase, install: RemoteInstallView): Promise<void> => {
    const { target, path } = failed;
    setOutput([]);
    // Listening before asking, so no line is missed; only this machine's lines are kept.
    const unsubscribe = window.ordewell.remote.onInstallOutput((delivery) => {
      if (delivery.target === target) setOutput((lines) => [...lines, delivery.line]);
    });
    setPhase({ kind: 'installing', target, install, ...(path !== undefined ? { path } : {}) });
    let result: RemoteConnectView;
    try {
      result = await window.ordewell.remote.install(target);
    } catch (error) {
      result = { ok: false, message: error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '') : String(error) };
    }
    unsubscribe();
    if (!live.current) return;
    if (!result.ok) {
      setPhase(failedPhase(target, result, path));
      return;
    }
    if (path !== undefined) await open(target, path);
    else await browse(result.target, result.home);
  };

  const close = (): void => {
    if (asked.current !== undefined && !opened.current) letGo(asked.current);
    asked.current = undefined;
    onClose();
  };

  const submitHost = (event: FormEvent): void => {
    event.preventDefault();
    void connect(typed);
  };

  const submitFolder = (event: FormEvent): void => {
    event.preventDefault();
    if (phase.kind === 'folder' && folderField.trim() !== '') void browse(phase.target, folderField.trim());
  };

  const copy = (command: string): void => {
    void writeClipboardText(command).then(() => { if (live.current) setCopied(true); }, () => undefined);
  };

  const parent = phase.kind === 'folder' ? remoteParent(phase.path) : undefined;

  if (phase.kind === 'setup') {
    return (
      <SetupDialog
        platform={platform}
        onBack={() => setPhase({ kind: 'host' })}
        onClose={close}
        onConnect={(alias) => { void connect(alias); }}
      />
    );
  }

  return (
    <div className="frame-scrim welcome-login-scrim">
      <div
        className="welcome-login welcome-connect"
        role="dialog"
        aria-modal="true"
        aria-labelledby="welcome-connect-title"
        onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); close(); } }}
      >
        <p id="welcome-connect-title" className="welcome-login-title">
          {phase.kind === 'host' ? uiText('Connect to a machine') : onMachine(phase.kind === 'confirm' ? phase.failed.target : phase.target, 'path' in phase ? phase.path : undefined)}
        </p>

        {phase.kind === 'host' && (
          <>
            <p className="welcome-login-hint">{uiText('Ordewell uses your ssh, with your keys and ~/.ssh/config. It never asks for a password.')}</p>
            {hosts && hosts.length > 0 && (
              <ul className="welcome-connect-hosts" aria-label={uiText("Machines")}>
                {hosts.map((host) => (
                  <li key={host.target}>
                    <Button size="sm" variant="ghost" icon={Monitor} onClick={() => { void connect(host.target); }}>{host.target}</Button>
                  </li>
                ))}
              </ul>
            )}
            <form className="welcome-connect-row" onSubmit={submitHost}>
              <label className="welcome-connect-field">
                <span>{uiText('Host')}</span>
                <input
                  className="welcome-connect-input"
                  value={typed}
                  placeholder={uiText('user@host or an ssh alias')}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoFocus
                  onChange={(event) => setTyped(event.target.value)}
                />
              </label>
              <Button type="submit" variant="primary" size="sm" disabled={typed.trim() === ''}>{uiText('Connect')}</Button>
            </form>
            {offerSetup && <Button size="sm" variant="ghost" className="welcome-connect-setup" onClick={() => setPhase({ kind: 'setup' })}>{uiText('Set up a new machine…')}</Button>}
          </>
        )}

        {phase.kind === 'connecting' && <p className="welcome-login-status" role="status">{uiText('Connecting to')} {phase.target}…</p>}
        {phase.kind === 'installing' && (
          <p className="welcome-login-status" role="status">{verb(phase.install) === 'Install' ? uiText('Installing') : uiText('Updating')} {uiText('Ordewell on')} {phase.target}…</p>
        )}
        {phase.kind === 'opening' && <p className="welcome-login-status" role="status">{uiText('Opening {path} on {target}…', { path: phase.path, target: phase.target })}</p>}

        {phase.kind === 'failed' && (
          <>
            <p className="welcome-login-status welcome-login-failed" role="alert">
              <Icon icon={CircleX} size={16} />
              <span>{phase.message}</span>
            </p>
            {phase.install !== undefined && (
              <Button size="sm" variant="primary" onClick={() => { if (phase.command !== undefined && phase.install !== undefined) setPhase({ kind: 'confirm', failed: phase, install: phase.install, command: phase.command }); }}>
                {uiText('{verb} Ordewell on {target}', { verb: verb(phase.install), target: phase.target })}
              </Button>
            )}
            {phase.command !== undefined && (
              <div className="welcome-connect-command">
                <code>{phase.command}</code>
                <Button size="sm" variant="ghost" onClick={() => copy(phase.command ?? '')}>{copied ? uiText('Copied') : uiText('Copy command')}</Button>
              </div>
            )}
          </>
        )}

        {phase.kind === 'confirm' && (
          <div role="alertdialog" aria-labelledby="welcome-connect-ask" className="welcome-connect-ask">
            <p id="welcome-connect-ask" className="welcome-login-hint">{uiText('Run this on {target}?', { target: phase.failed.target })}</p>
            <div className="welcome-connect-command"><code>{phase.command}</code></div>
            {phase.install.os === 'windows' && <p className="welcome-login-hint">{uiText('This may need checking on Windows.')}</p>}
            <div className="welcome-login-actions">
              <Button size="sm" onClick={() => setPhase(phase.failed)}>{uiText('Not now')}</Button>
              <Button size="sm" variant="primary" onClick={() => { void runInstall(phase.failed, phase.install); }}>{uiText('Run it')}</Button>
            </div>
          </div>
        )}

        {(phase.kind === 'installing' || phase.kind === 'failed') && output.length > 0 && (
          <pre className="welcome-connect-output" role="log" aria-label={uiText("Output")}>{output.join('\n')}</pre>
        )}

        {phase.kind === 'folder' && (
          <>
            <form className="welcome-connect-row" onSubmit={submitFolder}>
              <label className="welcome-connect-field">
                <span>{uiText('Folder')}</span>
                <input
                  className="welcome-connect-input"
                  value={folderField}
                  spellCheck={false}
                  autoCapitalize="off"
                  onChange={(event) => setFolderField(event.target.value)}
                />
              </label>
              <Button type="submit" size="sm" disabled={phase.busy === true}>{uiText('Go')}</Button>
            </form>
            {phase.problem !== undefined && <p className="welcome-login-status welcome-login-failed" role="alert"><Icon icon={CircleX} size={16} /><span>{phase.problem}</span></p>}
            <p className="welcome-login-hint">{phase.path}</p>
            <ul className="welcome-connect-folders" aria-label={`Folders in ${phase.path}`} aria-busy={phase.busy === true}>
              {parent !== undefined && (
                <li><Button size="sm" variant="ghost" icon={ArrowUp} disabled={phase.busy === true} onClick={() => { void browse(phase.target, parent); }}>{uiText('Up')}</Button></li>
              )}
              {phase.folders.map((name) => (
                <li key={name}>
                  <Button size="sm" variant="ghost" {...(phase.repos.includes(name) ? { icon: FolderGit2, title: uiText('Git repository') } : { icon: Folder })} disabled={phase.busy === true} onClick={() => { void browse(phase.target, remoteJoin(phase.path, name)); }}>{name}</Button>
                </li>
              ))}
            </ul>
          </>
        )}

        <div className="welcome-login-actions">
          {phase.kind === 'failed' && !reopen && <Button size="sm" onClick={() => { setCopied(false); setOutput([]); setPhase({ kind: 'host' }); }}>{uiText('Back')}</Button>}
          {phase.kind !== 'confirm' && <Button size="sm" onClick={close}>{phase.kind === 'failed' ? uiText('Close') : uiText('Cancel')}</Button>}
          {phase.kind === 'folder' && (
            <Button size="sm" variant="primary" disabled={phase.busy === true} onClick={() => { void open(phase.target, phase.path); }}>{uiText('Open this folder')}</Button>
          )}
        </div>
      </div>
    </div>
  );
}
