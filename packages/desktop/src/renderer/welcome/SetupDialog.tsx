import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CircleX } from 'lucide-react';
import { Button, Icon } from '@ordewell/ui/design';
import { otherMachineGuide } from '@ordewell/core/plan-utils';
import type { MachineSetupResult, MachineSetupView } from '../../shared/bridge';
import { writeClipboardText } from '../clipboard';
import { SetupTerminal } from './SetupTerminal';

type Problem = { message: string; command?: string };

function ProblemNote({ problem }: { problem: Problem }): JSX.Element {
  const [copied, setCopied] = useState<string>();
  const { message, command } = problem;
  return (
    <>
      <p className="welcome-login-status welcome-login-failed" role="alert">
        <Icon icon={CircleX} size={16} />
        <span>{message}</span>
      </p>
      {command !== undefined && (
        <div className="welcome-connect-command">
          <code>{command}</code>
          <Button size="sm" variant="ghost" onClick={() => { void writeClipboardText(command).then(() => setCopied(command), () => undefined); }}>
            {copied === command ? uiText('Copied') : uiText('Copy command')}
          </Button>
        </div>
      )}
    </>
  );
}

function words(setup: MachineSetupView): string {
  switch (setup.step) {
    case 'key':
      return uiText('You have no SSH key yet, and ssh-keygen makes one now. At its prompt, type a passphrase, or press Enter twice for none.');
    case 'copy':
      return uiText('Copying your public key to {target}. If ssh asks whether to trust the machine, type yes. Then type the password for {target2} at ssh\'s own prompt. Ordewell does not read or keep it.', { target: setup.target, target2: setup.target });
    case 'test':
      return setup.problem ? uiText('{alias} is saved in ~/.ssh/config.', { alias: setup.alias }) : uiText('Testing the connection to {alias}…', { alias: setup.alias });
    case 'done':
      return uiText('It works. {alias} is saved in ~/.ssh/config and logs in without a password.', { alias: setup.alias });
  }
}

/**
 * *Set up a new machine…* (ADR-0084 M13), for a machine ssh cannot log into
 * without a password yet. It does this computer's side only: main makes a key
 * if there is none, copies it, saves the name and tests it. For the other
 * machine and the network it shows steps and does nothing.
 */
export function SetupDialog({ platform, onBack, onClose, onConnect }: {
  platform: string | undefined;
  /** Back to the connect picker. */
  onBack(): void;
  onClose(): void;
  /** Connect to the name just saved. */
  onConnect(alias: string): void;
}): JSX.Element {
  const [machine, setMachine] = useState('');
  const [name, setName] = useState('');
  const [setup, setSetup] = useState<MachineSetupView>();
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  /** Counts each Try again: a terminal step then gets a terminal of its own, and the test runs once more. */
  const [attempt, setAttempt] = useState(0);
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      void window.ordewell.remote.setupCancel();
    };
  }, []);

  const take = (result: MachineSetupResult): void => {
    if (!live.current) return;
    setBusy(false);
    if (result.ok) {
      setSetup(result.setup);
      return;
    }
    setProblem({ message: result.message, ...(result.command !== undefined ? { command: result.command } : {}) });
  };

  const ask = (call: Promise<MachineSetupResult>): void => {
    void call.then(take, (error: unknown) => take({
      ok: false,
      message: error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '') : String(error),
    }));
  };

  const testing = setup?.step === 'test' && !setup.problem;
  useEffect(() => {
    if (testing) ask(window.ordewell.remote.setupTest());
  }, [testing, attempt]);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    setProblem(undefined);
    setBusy(true);
    ask(window.ordewell.remote.setupStart(machine, name));
  };

  const ended = (failure?: string): void => {
    if (failure !== undefined) {
      setProblem({ message: failure });
      return;
    }
    ask(window.ordewell.remote.setupStatus());
  };

  const again = (): void => {
    if (!setup) return;
    setProblem(undefined);
    setAttempt((n) => n + 1);
    const { target, alias, step } = setup;
    setSetup({ target, alias, step });
  };

  const inTerminal = setup?.step === 'key' || setup?.step === 'copy';
  const shown = setup?.problem ?? problem;

  return (
    <div className="frame-scrim welcome-login-scrim">
      <div
        className={`welcome-login welcome-setup${inTerminal ? '' : ' welcome-connect'}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="welcome-setup-title"
        onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}
      >
        <p id="welcome-setup-title" className="welcome-login-title">{uiText('Set up a new machine')}</p>

        {!setup && (
          <>
            <p className="welcome-login-hint">{uiText('For a machine that still asks for a password. Ordewell makes an SSH key if you have none, copies it there and saves a name in ~/.ssh/config.')}</p>
            <div className="welcome-setup-steps">
              <p className="welcome-login-hint">{uiText('Do these first:')}</p>
              {otherMachineGuide().map((section) => (
                <section key={section.title}>
                  <h3>{section.title}</h3>
                  {section.lines.map((line) => ('command' in line
                    ? <code key={line.command}>{line.command}</code>
                    : <p key={line.text}>{line.text}</p>))}
                </section>
              ))}
            </div>
            <form className="welcome-connect-row" onSubmit={submit}>
              <label className="welcome-connect-field">
                <span>{uiText('Machine')}</span>
                <input
                  className="welcome-connect-input"
                  value={machine}
                  placeholder="user@host"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoFocus
                  onChange={(event) => setMachine(event.target.value)}
                />
              </label>
              <label className="welcome-connect-field">
                <span>{uiText('Short name')}</span>
                <input
                  className="welcome-connect-input"
                  value={name}
                  placeholder="devbox"
                  spellCheck={false}
                  autoCapitalize="off"
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <Button type="submit" variant="primary" size="sm" disabled={busy || machine.trim() === '' || name.trim() === ''}>{uiText('Continue')}</Button>
            </form>
          </>
        )}

        {setup && <p className="welcome-login-status" role="status">{words(setup)}</p>}
        {setup && inTerminal && <SetupTerminal key={`${setup.step}-${attempt}`} platform={platform} onEnd={ended} />}
        {shown && <ProblemNote problem={shown} />}

        <div className="welcome-login-actions">
          {setup?.step !== 'done' && <Button size="sm" onClick={onBack}>{uiText('Back')}</Button>}
          <Button size="sm" onClick={onClose}>{setup?.step === 'done' ? uiText('Close') : uiText('Cancel')}</Button>
          {inTerminal && shown && <Button size="sm" variant="primary" onClick={again}>{uiText('Try again')}</Button>}
          {setup?.step === 'test' && shown && <Button size="sm" variant="primary" onClick={again}>{uiText('Test again')}</Button>}
          {setup?.step === 'done' && <Button size="sm" variant="primary" onClick={() => onConnect(setup.alias)}>{uiText('Connect')}</Button>}
        </div>
      </div>
    </div>
  );
}
