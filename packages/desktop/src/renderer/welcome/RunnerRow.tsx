import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleCheck, CircleDashed, CircleHelp, CircleSlash, CircleX, ExternalLink, LogIn, KeyRound, RotateCw, TriangleAlert, type LucideIcon } from 'lucide-react';
import { Button, CopyCommandButton, Icon, RunnerBadge, RunnerNamesContext, runnerName, StartWays, useLookForAgents } from '@ordewell/ui/design';
import type { AiProvider } from '@ordewell/core';
import { daemonWaitLine, DETECTING_AGENTS_DETAIL, isProviderRunner } from '@ordewell/core/plan-utils';
import type { DaemonStatus } from '../../shared/bridge';
import { cardFor } from '../DaemonBar';
import { KNOWN_RUNNERS, parseRunners, parseRunnersPlatform, type RunnerLine } from '../runners';
import { askForKey, keyEntryEnv, keyEntryRefusal, unsavedKeyWarning, vendorNowPlansNote, type KeyEntryRequest } from '../session/KeyEntryDialog';
import { DaemonCard, ErrorBanner, Skeleton } from './parts';
import { LoginDialog } from './LoginDialog';
import { RUNNERS_TIMEOUT_MS, agentReady, failureMessage, noRunnerOn, runnerCard, runnerGroups, withTimeout, type RunnerTone } from './model';

type RunnersState =
  | { kind: 'loading' }
  | { kind: 'ready'; lines: RunnerLine[]; keyPlans: boolean; daemonPlatform?: string }
  | { kind: 'error'; message: string; status?: number };

const TONE_ICON: Record<RunnerTone, LucideIcon> = {
  passed: CircleCheck,
  attention: TriangleAlert,
  idle: CircleHelp,
  failed: CircleX,
};

function RunnerCardView({ line, busy, onRetry, onLogin, onKey }: {
  line: RunnerLine;
  busy: boolean;
  onRetry(): void;
  /** Runs the agent's own login: its sign-in, or for a key-less agent its setup (`setsUp`). */
  onLogin(setsUp: boolean): void;
  onKey(provider: AiProvider): void;
}): JSX.Element {
  const name = line.name || runnerName(line.id);
  const card = runnerCard(line, name);
  const icon = line.state === 'off' ? CircleSlash : line.state === 'missing' ? CircleDashed : TONE_ICON[card.tone];
  return (
    <li className="welcome-card welcome-runner" data-runner={line.id} data-state={line.state}>
      <RunnerBadge runner={line.id} />
      <span className={`welcome-runner-state welcome-tone-${card.tone}`}>
        <Icon icon={icon} size={14} />
        <span>{card.word}</span>
      </span>
      {card.version && <span className="welcome-line welcome-muted" title={`version ${card.version}`}>version {card.version}</span>}
      {card.hint && <span className="welcome-line welcome-hint welcome-muted" title={card.hint}>{card.hint}</span>}
      {card.command && (
        <span className="welcome-command">
          <code className="welcome-line welcome-code" title={card.command}>{card.command}</code>
          <CopyCommandButton command={card.command} what={`${name} sign-in command`} />
        </span>
      )}
      {card.tone !== 'passed' && line.state !== 'off' && (
        <span className="welcome-card-actions">
          {card.action === 'login' && (
            <Button size="sm" icon={LogIn} disabled={busy} onClick={() => onLogin(false)}>Log in</Button>
          )}
          {card.action === 'set-up' && (
            <Button size="sm" icon={KeyRound} disabled={busy} onClick={() => onLogin(true)}>Set up {name}</Button>
          )}
          {card.action === 'key' && card.provider && (
            <Button size="sm" icon={KeyRound} disabled={busy} onClick={() => { onKey(card.provider as AiProvider); }}>Set API key…</Button>
          )}
          <Button size="sm" icon={RotateCw} disabled={busy} onClick={onRetry}>Retry</Button>
          {card.docs && (
            <Button
              size="sm"
              variant="ghost"
              icon={ExternalLink}
              title={`Open ${name}'s install page`}
              onClick={() => { if (card.docs) void window.ordewell.shell.openExternal(card.docs); }}
            >
              Docs
            </Button>
          )}
        </span>
      )}
    </li>
  );
}

function SkeletonRunner({ id }: { id: string }): JSX.Element {
  return (
    <li className="welcome-card welcome-runner" aria-hidden="true">
      <RunnerBadge runner={id} />
      <Skeleton width="short" />
      <Skeleton width="medium" />
    </li>
  );
}

/**
 * The installed agents, the working ones first, and the rest folded under
 * *More agents*: a first look should land on what works (F9).
 */
function ReadyRunners({ lines, busy, onRetry, onLogin, onKey }: {
  lines: RunnerLine[];
  busy: boolean;
  onRetry(): void;
  onLogin(line: RunnerLine, setsUp: boolean): void;
  onKey(line: RunnerLine, provider: AiProvider): void;
}): JSX.Element {
  const { shown, more } = runnerGroups(lines);
  const cards = (group: RunnerLine[]): JSX.Element[] => group.map((line) => (
    <RunnerCardView
      key={line.id}
      line={line}
      busy={busy}
      onRetry={onRetry}
      onLogin={(setsUp) => onLogin(line, setsUp)}
      onKey={(provider) => onKey(line, provider)}
    />
  ));
  return (
    // The badges name an account's runner as its line does (ADR-0082).
    <RunnerNamesContext.Provider value={Object.fromEntries(lines.map((line) => [line.id, line.name ?? '']))}>
      {shown.length > 0 && <ul className="welcome-grid welcome-runners">{cards(shown)}</ul>}
      {more.length > 0 && (
        <details className="welcome-more">
          <summary className="welcome-more-summary">More agents ({more.length})</summary>
          <ul className="welcome-grid welcome-runners-more">{cards(more)}</ul>
        </details>
      )}
    </RunnerNamesContext.Provider>
  );
}

/**
 * Whether a key is set that the runner list cannot show: one that plans and
 * adds no runner, such as Perplexity's (ADR-0070). Asked only when the list is
 * empty, of what the daemon holds, so it starts no discovery.
 */
async function planningKeySet(lines: RunnerLine[]): Promise<boolean> {
  if (runnerGroups(lines).shown.length > 0) return false;
  const held = await withTimeout(window.ordewell.daemon.call('models.list', { cached: '1' }), RUNNERS_TIMEOUT_MS, 'The daemon');
  const providers = held.ok ? (held.data as { providers?: unknown } | null | undefined)?.providers : undefined;
  return Array.isArray(providers) && providers.some((provider) => typeof provider === 'string' && !isProviderRunner(provider));
}

/**
 * One card per runner from GET /api/runners. The call is bounded, so a daemon
 * that never answers ends in the error banner rather than a row that checks
 * for ever.
 */
export function RunnerRow({ status, platform }: { status: DaemonStatus | undefined; platform?: string }): JSX.Element {
  const connected = status?.state === 'connected';
  const [state, setState] = useState<RunnersState>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [login, setLogin] = useState<{ runner: string; label: string; setsUp: boolean } | null>(null);
  const [keyError, setKeyError] = useState<string | undefined>(undefined);
  const [keyWarning, setKeyWarning] = useState<string | undefined>(undefined);
  const [keyNext, setKeyNext] = useState<string | undefined>(undefined);
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setBusy(true);
    const result = await withTimeout(window.ordewell.daemon.call('runners.list'), RUNNERS_TIMEOUT_MS, 'The daemon');
    const lines = result.ok ? parseRunners(result.data) : undefined;
    const keyPlans = lines ? await planningKeySet(lines) : false;
    if (mine !== generation.current) return;
    setBusy(false);
    if (!result.ok) {
      setState({ kind: 'error', message: failureMessage(result), ...(result.status !== undefined ? { status: result.status } : {}) });
      return;
    }
    setState(lines ? { kind: 'ready', lines, keyPlans, daemonPlatform: parseRunnersPlatform(result.data) } : { kind: 'error', message: 'The daemon answered with something that is not a runner list.', status: result.status });
  }, []);

  const looking = useRef(false);
  /** {@link load} on the row's own account: nothing is disabled meanwhile, and a look that fails leaves what is shown. */
  const look = useCallback(async () => {
    if (looking.current) return;
    looking.current = true;
    const mine = generation.current;
    const result = await withTimeout(window.ordewell.daemon.call('runners.list'), RUNNERS_TIMEOUT_MS, 'The daemon');
    const lines = result.ok ? parseRunners(result.data) : undefined;
    const keyPlans = lines ? await planningKeySet(lines) : false;
    looking.current = false;
    if (lines && mine === generation.current) setState({ kind: 'ready', lines, keyPlans, daemonPlatform: parseRunnersPlatform(result.data) });
  }, []);
  // A login dialog asks about its own agent while it is open.
  useLookForAgents(connected && state.kind === 'ready' && !agentReady(state.lines) && login === null, () => { void look(); });

  const setKey = useCallback(async (request: KeyEntryRequest): Promise<void> => {
    const answer = await askForKey(request);
    if (!answer) return;
    setKeyWarning(undefined);
    setKeyNext(undefined);
    try {
      // The write a session's key entry sends, so Custom's endpoint is saved here too.
      const saved = await window.ordewell.daemon.call('settings.update', undefined, { env: keyEntryEnv(answer) });
      if (!saved.ok) {
        setKeyError(failureMessage(saved));
        return;
      }
      const refused = keyEntryRefusal(saved.data, answer.provider);
      if (refused) {
        setKeyError(refused);
        return;
      }
      setKeyError(undefined);
      setKeyWarning(unsavedKeyWarning(saved.data, answer.provider));
      // No project is open here to show Settings in, so the welcome names the step.
      setKeyNext(vendorNowPlansNote(saved.data, answer.provider));
      await load();
    } catch (error) {
      setKeyError(error instanceof Error ? error.message : String(error));
    }
  }, [load]);

  useEffect(() => {
    if (connected) void load();
    // A load that outlives its connection is not drawn.
    return () => { generation.current += 1; };
  }, [connected, load]);

  const pending = state.kind === 'loading';
  // A provider with a runner is a line of its own while its key is set (ADR-0070).
  const nothingCanPlan = state.kind === 'ready' && !state.keyPlans && runnerGroups(state.lines).shown.length === 0;
  const card = status && status.state !== 'connecting' ? cardFor(status) : undefined;
  // Named from the first frame: a first probe on a cold machine is long, and
  // skeletons alone read as a window that is stuck.
  const waiting = !pending || card
    ? undefined
    : connected
      ? DETECTING_AGENTS_DETAIL
      : status?.state === 'connecting' ? daemonWaitLine(status.port, status.starting === true) : undefined;
  const retry = (): void => { void load(); };

  return (
    <section className="welcome-section" aria-labelledby="welcome-runners-heading" aria-busy={pending && !card}>
      <div className="welcome-heading-row">
        <h2 id="welcome-runners-heading" className="welcome-heading">Runners</h2>
        {waiting && <span className="welcome-loading" role="status">{waiting}</span>}
      </div>
      {card ? (
        <DaemonCard card={card} />
      ) : state.kind === 'error' ? (
        <ErrorBanner title="The daemon did not list its runners" message={state.message} route="GET /api/runners" status={state.status} busy={busy} onRetry={retry} />
      ) : state.kind === 'ready' && noRunnerOn(state.lines) ? (
        <p className="welcome-empty-line">No runners are on. Turn one on in Settings.</p>
      ) : (
        <>
          {keyError && <p className="welcome-banner welcome-banner-error" role="alert">{keyError}</p>}
          {keyWarning && <p className="welcome-banner welcome-banner-warning" role="status">{keyWarning}</p>}
          {keyNext && <p className="welcome-banner welcome-banner-info" role="status">{keyNext}</p>}
          {state.kind === 'ready' && nothingCanPlan ? (
            // The chat's own start: the list of agents waits behind its first button, the key entry behind its second.
            <StartWays
              platform={state.daemonPlatform}
              disabled={busy}
              onAddKey={() => { void setKey({}); }}
              onOpenLink={(url) => { void window.ordewell.shell.openExternal(url); }}
            />
          ) : state.kind === 'ready' ? (
            <ReadyRunners
              lines={state.lines}
              busy={busy}
              onRetry={retry}
              onLogin={(line, setsUp) => setLogin({ runner: line.id, label: line.name || runnerName(line.id), setsUp })}
              onKey={(line, provider) => { void setKey({ provider, runnerLabel: runnerName(line.id) }); }}
            />
          ) : (
            <ul className="welcome-grid welcome-runners">
              {KNOWN_RUNNERS.map((id) => <SkeletonRunner key={id} id={id} />)}
            </ul>
          )}
          {/* A provider with no key has no card (ADR-0070), so its way in sits under them all, open to every provider. */}
          {state.kind === 'ready' && !nothingCanPlan && (
            <p className="welcome-key-line">
              <span>An API key adds a built-in runner on most providers.</span>
              <Button size="sm" icon={KeyRound} disabled={busy} onClick={() => { void setKey({}); }}>Set API key…</Button>
            </p>
          )}
        </>
      )}
      {login && (
        <LoginDialog
          runner={login.runner}
          label={login.label}
          setsUp={login.setsUp}
          platform={platform}
          onClose={() => setLogin(null)}
          onSignedIn={() => { void load(); }}
        />
      )}
    </section>
  );
}
