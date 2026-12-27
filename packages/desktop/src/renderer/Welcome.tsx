import { uiText } from '@ordewell/core/plan-utils';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import { FolderOpen, Monitor } from 'lucide-react';
import { Button, Kbd } from '@ordewell/ui/design';
import type { AppInfo, DaemonStatus, RecentWorkspace } from '../shared/bridge';
import { LogoMark, Wordmark } from './brand/Logo';
import { ConnectDialog } from './welcome/ConnectDialog';
import { MAX_CARDS, modKey } from './welcome/model';
import { ErrorBanner, Skeleton } from './welcome/parts';
import { RecentCard } from './welcome/RecentCard';
import { RunnerRow } from './welcome/RunnerRow';
import { useLiveFacts } from './welcome/useLiveFacts';
import { WelcomeFooter } from './welcome/WelcomeFooter';

type Recents =
  | { kind: 'loading' }
  | { kind: 'ready'; entries: RecentWorkspace[] }
  | { kind: 'error'; message: string };

interface Toast {
  id: number;
  message: string;
  undo?: () => void;
}

/** Long enough to reach Undo after reading the line. */
const TOAST_MS = 8_000;
/** Relative times are minutes at their finest, so redrawing them each minute keeps them true. */
const TICK_MS = 60_000;
const DROP_ONE = uiText('Drop one folder.');

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quitKeys(platform: string | undefined): string | undefined {
  // The menu's quit role: Cmd+Q on macOS, Ctrl+Q on Linux, and none on Windows, where Alt+F4 is the system's.
  if (platform === 'darwin') return '⌘Q';
  if (platform === 'linux') return 'Ctrl+Q';
  return undefined;
}

function SkeletonCard(): JSX.Element {
  return (
    <li className="welcome-card welcome-recent" aria-hidden="true">
      <Skeleton width="medium" />
      <Skeleton width="long" />
      <Skeleton width="short" />
      <Skeleton width="long" />
      <Skeleton width="short" />
    </li>
  );
}

/**
 * The welcome window (design W1): the wordmark, Open folder, the recent
 * projects as cards, the runners this machine has, and the daemon in the
 * footer. Everything it learns from the daemon goes through the bridge's
 * named routes; main holds the token (ADR-0063 H4).
 */
export function Welcome({ status }: { status: DaemonStatus | undefined }): JSX.Element {
  const [info, setInfo] = useState<AppInfo>();
  const [recents, setRecents] = useState<Recents>({ kind: 'loading' });
  const [showAll, setShowAll] = useState(false);
  const [toast, setToast] = useState<Toast>();
  const [dragging, setDragging] = useState(false);
  /** The connect picker, and the recent remote folder it reopens when one was clicked. */
  const [connecting, setConnecting] = useState<{ reopen?: { target: string; path: string } }>();
  const [now, setNow] = useState(() => new Date());
  const dragDepth = useRef(0);
  const toastIds = useRef(0);
  const entries = recents.kind === 'ready' ? recents.entries : undefined;
  const live = useLiveFacts(entries, status);

  const loadRecents = useCallback(async () => {
    try {
      setRecents({ kind: 'ready', entries: await window.ordewell.app.recentWorkspaces() });
    } catch (error) {
      setRecents({ kind: 'error', message: messageOf(error) });
    }
  }, []);

  useEffect(() => {
    void window.ordewell.app.info().then(setInfo, () => undefined);
    void loadRecents();
    // A project window that opens or switches to a folder moves it to the top here too.
    const off = window.ordewell.app.onRecentsChange(() => { void loadRecents(); });
    const timer = setInterval(() => setNow(new Date()), TICK_MS);
    return () => { off(); clearInterval(timer); };
  }, [loadRecents]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast((shown) => (shown?.id === toast.id ? undefined : shown)), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  const say = useCallback((message: string, undo?: () => void) => {
    toastIds.current += 1;
    setToast({ id: toastIds.current, message, ...(undo ? { undo } : {}) });
  }, []);

  const open = useCallback(async (path?: string) => {
    await window.ordewell.app.openWorkspace(path);
    await loadRecents();
  }, [loadRecents]);

  const forget = useCallback(async (entry: RecentWorkspace) => {
    const { app } = window.ordewell;
    const remote = entry.host;
    setRecents({ kind: 'ready', entries: await (remote !== undefined ? app.forgetWorkspace(entry.path, remote) : app.forgetWorkspace(entry.path)) });
    say(uiText('Forgot {name}.', { name: entry.name }), () => {
      setToast(undefined);
      void (remote !== undefined ? app.unforgetWorkspace(entry.path, remote) : app.unforgetWorkspace(entry.path))
        .then((restored) => setRecents({ kind: 'ready', entries: restored }));
    });
  }, [say]);

  const platform = info?.platform;
  // A layout effect, so the key is armed in the commit that names it on the
  // button: a passive one left a moment where the old platform's key opened it.
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const mod = platform === 'darwin' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'o') return;
      event.preventDefault();
      void open();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [platform, open]);

  // Enter and leave fire for every child the drag crosses, so a depth count says when it has left the window.
  const onDragEnter = (event: DragEvent): void => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };
  const onDragOver = (event: DragEvent): void => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (): void => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (event: DragEvent): void => {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const files = event.dataTransfer.files;
    const first = files.item(0);
    if (files.length !== 1 || !first) {
      say(DROP_ONE);
      return;
    }
    // Main checks the path is a folder on disk; the page cannot tell a folder from a file.
    void window.ordewell.app.openDroppedFolder(first).then(async (result) => {
      if (!result.ok) say(result.message ?? DROP_ONE);
      await loadRecents();
    });
  };

  const mod = modKey(platform);
  const quit = quitKeys(platform);
  const shown = entries && !showAll ? entries.slice(0, MAX_CARDS) : entries;

  return (
    <div
      className={dragging ? 'welcome welcome-dragging' : 'welcome'}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <main className="welcome-body">
        <div className="welcome-content">
          <header className="welcome-hero">
            <h1 className="welcome-logo"><Wordmark /></h1>
            <p className="welcome-tagline">{uiText('Turn one goal into an ordered plan of agent tasks')}</p>
            <div className="welcome-open">
              <Button
                variant="primary"
                size="lg"
                icon={FolderOpen}
                aria-keyshortcuts={platform === undefined ? undefined : platform === 'darwin' ? 'Meta+O' : 'Control+O'}
                onClick={() => { void open(); }}
              >
                {uiText('Open folder…')}
                {info && <span className="welcome-button-kbd" aria-hidden="true"><Kbd>{mod}O</Kbd></span>}
              </Button>
              <Button size="lg" icon={Monitor} onClick={() => setConnecting({})}>{uiText('Connect to a machine…')}</Button>
              <span className="welcome-muted">{uiText('or drop a folder on this window')}</span>
            </div>
          </header>

          <section className="welcome-section" aria-labelledby="welcome-recents-heading" aria-busy={recents.kind === 'loading'}>
            <div className="welcome-heading-row">
              <h2 id="welcome-recents-heading" className="welcome-heading">{uiText('Recent projects')}</h2>
            </div>
            {recents.kind === 'error' ? (
              <ErrorBanner
                title={uiText("The recent projects could not be read")}
                message={recents.message}
                route="app.recentWorkspaces"
                busy={false}
                onRetry={() => { setRecents({ kind: 'loading' }); void loadRecents(); }}
              />
            ) : entries && entries.length === 0 ? (
              <div className="welcome-card welcome-empty">
                <LogoMark size={40} />
                <p>{uiText('Open any folder, usually a git repository or a folder of them.')}</p>
              </div>
            ) : (
              <>
                <ul className="welcome-grid welcome-recents">
                  {shown
                    ? shown.map((entry) => (
                      <RecentCard
                        key={`${entry.host ?? ''}\0${entry.path}`}
                        entry={entry}
                        live={entry.host !== undefined ? { state: 'unavailable' } : live(entry.path)}
                        now={now}
                        onOpen={(path) => {
                          if (entry.host !== undefined) setConnecting({ reopen: { target: entry.host, path } });
                          else void open(path);
                        }}
                        onForget={(gone) => { void forget(gone); }}
                      />
                    ))
                    : [0, 1, 2].map((slot) => <SkeletonCard key={slot} />)}
                </ul>
                {entries && entries.length > MAX_CARDS && (
                  <Button size="sm" variant="ghost" className="welcome-show-all" onClick={() => setShowAll((all) => !all)}>
                    {showAll ? uiText('Show fewer') : uiText('Show all ({count})', { count: entries.length })}
                  </Button>
                )}
              </>
            )}
          </section>

          <RunnerRow status={status} platform={info?.platform} />

          {info && (
            <p className="welcome-hints">
              <span><Kbd>Enter</Kbd> {uiText('Open project')}</span>
              {quit && <span><Kbd>{quit}</Kbd> {uiText('Quit')}</span>}
            </p>
          )}
        </div>
      </main>

      {toast && (
        <div className="welcome-toast" role="status">
          <span>{toast.message}</span>
          {toast.undo && <Button size="sm" variant="ghost" onClick={toast.undo}>{uiText('Undo')}</Button>}
        </div>
      )}

      {connecting && <ConnectDialog platform={info?.platform} onClose={() => setConnecting(undefined)} {...(connecting.reopen ? { reopen: connecting.reopen } : {})} />}

      {dragging && (
        <div className="welcome-drop" aria-hidden="true">
          <span>{uiText('Drop a folder to open it')}</span>
        </div>
      )}

      <WelcomeFooter version={info?.version} status={status} />
    </div>
  );
}
