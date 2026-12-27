import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useRef, useState } from 'react';
import { agentInstallRoutes } from '@ordewell/core/plan-utils';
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

/** The Desktop film on the site: what a run looks like, for someone with no agent, no Node and no terminal. */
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
      {copied === undefined ? label : copied ? uiText("Copied") : uiText("Select it to copy")}
    </button>
  );
}

function WebLink({ href, label, onOpenLink, children }: { href: string; label?: string; onOpenLink: (url: string) => void; children: string }): JSX.Element {
  return <a href={href} aria-label={label} onClick={(event) => { event.preventDefault(); onOpenLink(href); }}>{children}</a>;
}

/** How to install an agent, and where to look first for someone who will not yet. */
export function InstallAgent({ platform, onOpenLink }: {
  /** The host's `process.platform`, when it said. */
  platform?: string;
  /** Opens a web page in the user's browser: a desktop window does not follow a link itself. */
  onOpenLink: (url: string) => void;
}): JSX.Element {
  return (
    <div className="install-agent">
      <ul className="get-started-installs">
        {agentInstallRoutes(installPlatform(platform)).map((route) => (
          <li key={route.runner} className="get-started-install">
            <strong>{route.label}</strong>
            <code className="get-started-command">{route.command}</code>
            <CopyCommandButton command={route.command} what={uiText('{label} install command', { label: route.label })} />
            <WebLink href={route.docs} label={uiText('{label} install guide', { label: route.label })} onOpenLink={onOpenLink}>{uiText("Install guide")}</WebLink>
          </li>
        ))}
      </ul>
      <p className="get-started-signin">{uiText("Paste one into a terminal. This screen then moves on by itself.")}</p>
      <p className="get-started-signin">
        {uiText("Just looking?")} <WebLink href={FILM_URL} onOpenLink={onOpenLink}>{uiText("Watch the film")}</WebLink>{uiText(", or run")} <code>npx ordewell demo</code> {uiText("(needs Node and git).")}
      </p>
    </div>
  );
}
