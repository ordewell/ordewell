import { useEffect, useRef, useState } from 'react';
import { agentInstallChoices, type AgentInstallChoice } from '@ordewell/core/plan-utils';
import { copyText } from '../shared/copyText';

/*
 * What a first screen says while no coding agent is ready, drawn alike by the
 * chat's and the desktop's welcome window. No icon here: the chat bundles none.
 */

/**
 * The system the commands are pasted into: the one the host says it runs its
 * agents on, which over WSL, SSH or a daemon on another machine is not the one
 * the view is drawn on. A host that says nothing leaves the view's own.
 */
function installPlatform(host: string | undefined): 'windows' | 'posix' {
  if (host) return host === 'win32' ? 'windows' : 'posix';
  return typeof navigator !== 'undefined' && /Windows/.test(navigator.userAgent) ? 'windows' : 'posix';
}

/** The Desktop film on the site: what a run looks like, for someone with no agent to try it with. */
const FILM_URL = 'https://ordewell.ai/#run';

/** How often a screen that waits for an agent asks again. */
const LOOK_MS = 5_000;

/**
 * Asks again while `waiting`: an install and a sign-in end in a terminal, which
 * tells this window nothing. At once when the person comes back to the window,
 * and not at all while nobody can see it.
 */
export function useLookForAgents(waiting: boolean, look: () => void): void {
  const latest = useRef(look);
  latest.current = look;
  useEffect(() => {
    if (!waiting) return undefined;
    const now = (): void => { if (document.visibilityState !== 'hidden') latest.current(); };
    const timer = setInterval(now, LOOK_MS);
    window.addEventListener('focus', now);
    document.addEventListener('visibilitychange', now);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', now);
      document.removeEventListener('visibilitychange', now);
    };
  }, [waiting]);
}

/** Copies one command. `what` completes "Copy the …" for a reader who hears the button alone. */
export function CopyCommandButton({ command, what, label = 'Copy' }: { command: string; what: string; label?: string }): JSX.Element {
  const [copied, setCopied] = useState<boolean>();
  return (
    <button type="button" className="copy-command" aria-label={copied ? undefined : `Copy the ${what}`} onClick={() => setCopied(copyText(command))}>
      {copied === undefined ? label : copied ? 'Copied' : 'Select it to copy'}
    </button>
  );
}

/** One agent of the list. Chosen, it shows how to install it: Ordewell runs no installer itself. */
function AgentChoice({ agent, chosen, onChoose, onOpenLink }: {
  agent: AgentInstallChoice;
  chosen: boolean;
  onChoose: () => void;
  onOpenLink: (url: string) => void;
}): JSX.Element {
  const item = useRef<HTMLLIElement>(null);
  // The last ones open below the edge of the list, where nothing would seem to have happened.
  useEffect(() => { if (chosen) item.current?.scrollIntoView({ block: 'nearest' }); }, [chosen]);
  return (
    <li className="agent-choice" ref={item}>
      <button type="button" className="agent-choice-button" aria-expanded={chosen} onClick={onChoose}>
        <span className="agent-choice-name">{agent.label}</span>
        <span className="agent-choice-account">{agent.account}</span>
      </button>
      {chosen && (
        <div className="agent-choice-install">
          {agent.note && <p>{agent.note}</p>}
          {agent.command && <code>{agent.command}</code>}
          <div className="agent-choice-actions">
            {agent.command && <CopyCommandButton command={agent.command} what={`${agent.label} install command`} />}
            <a href={agent.docs} aria-label={`${agent.label} install guide`} onClick={(event) => { event.preventDefault(); onOpenLink(agent.docs); }}>Install guide</a>
            {agent.needs && <span>{agent.needs}</span>}
          </div>
          <p>{agent.next}</p>
        </div>
      )}
    </li>
  );
}

/**
 * The start of someone with no coding agent and no API key: what is missing in
 * one sentence, and two ways to get it, neither above the other (ADR-0009).
 * The agents wait behind the first, so nobody reads a list they did not ask for.
 */
export function StartWays({ platform, disabled, onAddKey, onOpenLink }: {
  /** The host's `process.platform`, when it said. */
  platform?: string;
  disabled?: boolean;
  onAddKey: () => void;
  /** Opens a web page in the user's browser: a desktop window does not follow a link itself. */
  onOpenLink: (url: string) => void;
}): JSX.Element {
  const [choosing, setChoosing] = useState(false);
  const [chosen, setChosen] = useState<string>();
  // The button pressed is gone with its view, so the focus goes to the one that leads back.
  const landing = useRef<HTMLButtonElement>(null);
  const moved = useRef(false);
  useEffect(() => { if (moved.current) landing.current?.focus(); }, [choosing]);
  const turn = (to: boolean): void => { moved.current = true; setChoosing(to); };

  if (choosing) {
    return (
      <div className="start-ways start-ways-agents">
        <button type="button" className="start-back" ref={landing} onClick={() => turn(false)}>Back</button>
        <h2>Choose a coding agent</h2>
        <ul className="agent-choices">
          {agentInstallChoices(installPlatform(platform)).map((agent) => (
            <AgentChoice
              key={agent.runner}
              agent={agent}
              chosen={chosen === agent.runner}
              onChoose={() => setChosen((now) => (now === agent.runner ? undefined : agent.runner))}
              onOpenLink={onOpenLink}
            />
          ))}
        </ul>
      </div>
    );
  }
  return (
    <div className="start-ways">
      <h2>Ordewell needs a coding agent or an API key to start.</h2>
      <div className="start-ways-actions">
        <button type="button" className="start-way" ref={landing} onClick={() => turn(true)}>Choose a coding agent</button>
        <button type="button" className="start-way" disabled={disabled} onClick={onAddKey}>Add an API key</button>
      </div>
      <a className="start-film" href={FILM_URL} onClick={(event) => { event.preventDefault(); onOpenLink(FILM_URL); }}>Watch the film</a>
    </div>
  );
}
