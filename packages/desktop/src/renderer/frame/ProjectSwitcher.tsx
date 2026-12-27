import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Folder } from 'lucide-react';
import { Icon, LoadingState } from '@ordewell/ui/design';
import type { RecentWorkspace } from '../../shared/bridge';
import { middleEllipsis } from '../welcome/model';
import { formatChord, isMac, parseChord } from './keys';
import { onMenuKey, Popover } from './Popover';
import { useFrameState, useFrameStore } from './store';

export function workspaceName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** The File menu's chord: main's accelerator owns it, so the frame only names it. */
const OPEN_FOLDER_KEYS = 'Mod+O';

interface Destination extends RecentWorkspace {
  /** What assistive technology reads: the name alone, or with its path where another folder shares the name. */
  spoken: string;
}

/** Where the switcher can go: not this window's own folder, and not a folder that is gone. */
function destinations(recents: readonly RecentWorkspace[], here: string): Destination[] {
  const others = recents.filter((entry) => !entry.missing && entry.path !== here);
  const shared = new Set(others.map((entry) => entry.name).filter((name, i, names) => names.indexOf(name) !== i));
  // Two folders with one name are told apart by their paths, as the File menu does. The row already shows the
  // path beside the name, so only the spoken name carries it: printing it in both put the path on screen twice.
  return others.map((entry) => ({ ...entry, spoken: shared.has(entry.name) ? `${entry.name} — ${entry.displayPath}` : entry.name }));
}

/**
 * The project name at the head of the title bar, as a menu button: the recent
 * folders, Open Folder…, Connect to a machine… and whether a choice opens a new window. Main decides
 * what a choice does (ADR-0063 H6), so this only says which folder.
 */
export function ProjectSwitcher(): JSX.Element {
  const store = useFrameStore();
  const { overlay } = useFrameState();
  const { projects } = store;
  const here = store.api.workspace;
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLUListElement>(null);
  const awaitingFocus = useRef(false);
  const interacted = useRef(false);
  const [recents, setRecents] = useState<readonly RecentWorkspace[]>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  // Kept while the window lives: someone who opens projects side by side opens several.
  const [newWindow, setNewWindow] = useState(false);
  const open = overlay === 'project';
  const name = workspaceName(here);

  useEffect(() => {
    if (!open) { awaitingFocus.current = false; interacted.current = false; return; }
    if (!recents) { awaitingFocus.current = true; return; }
    // Preserve the menu's first-folder focus when its list arrives, unless the person has already moved on.
    if (awaitingFocus.current && !interacted.current && menu.current?.contains(document.activeElement)) menu.current.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    awaitingFocus.current = false;
  }, [open, recents]);

  // The Connect dialog it opened gives focus back here when it closes, as the menu does.
  const connecting = overlay === 'connect';
  const wasConnecting = useRef(false);
  useEffect(() => {
    if (wasConnecting.current && !connecting && (!document.activeElement || document.activeElement === document.body)) button.current?.focus();
    wasConnecting.current = connecting;
  }, [connecting]);

  useEffect(() => {
    let live = true;
    const load = (): void => {
      setError(undefined);
      void projects.recents().then((list) => { if (live) setRecents(list); }, (reason: unknown) => {
        if (live) setError(reason instanceof Error ? reason.message : String(reason));
      });
    };
    load();
    const off = projects.onRecentsChange(load);
    return () => { live = false; off(); };
  }, [projects, attempt]);

  const close = (): void => store.setOverlay(undefined);
  const choose = (path: string | undefined, beside = false): void => {
    close();
    projects.open(path, { newWindow: newWindow || beside });
  };
  const mac = isMac(store.platform);
  const besideKey = mac ? 'Meta' : 'Control';
  const isBeside = (event: { metaKey: boolean; ctrlKey: boolean }): boolean => (mac ? event.metaKey : event.ctrlKey);
  const shown = destinations(recents ?? [], here);
  const keys = formatChord(parseChord(OPEN_FOLDER_KEYS), isMac(store.platform));

  return (
    <div className="frame-title-anchor frame-project">
      <button
        ref={button}
        type="button"
        className="frame-project-switcher"
        aria-label={uiText('{name}, Switch project', { name })}
        title={here}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => store.setOverlay(open ? undefined : 'project')}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          store.setOverlay('project');
        }}
      >
        <Icon icon={Folder} size={14} className="frame-project-icon" />
        <span className="frame-project-name">{name}</span>
        <Icon icon={ChevronDown} size={12} />
      </button>
      {open && (
        <Popover label={uiText("Switch project")} anchor={button} onClose={close} className="frame-menu frame-project-menu">
          <ul ref={menu} role="menu" aria-label={uiText("Switch project")} onPointerDown={() => { interacted.current = true; }} onKeyDown={(event) => { interacted.current = true; onMenuKey(event); }}>
            <li role="presentation" className="frame-menu-heading">{uiText('Recent')}</li>
            {!recents && !error && <li role="presentation" className="frame-menu-empty"><LoadingState inline label={uiText("Loading recent projects…")} /></li>}
            {error && <li role="none"><button type="button" role="menuitem" title={error} onClick={() => setAttempt((value) => value + 1)}>{uiText('Couldn\'t load recent projects. Retry')}</button></li>}
            {recents && shown.length === 0 && <li role="presentation" className="frame-menu-empty">{uiText('No other recent folders')}</li>}
            {shown.map((entry) => (
              <li key={entry.path} role="none">
                <button
                  type="button"
                  role="menuitem"
                  aria-label={entry.spoken}
                  title={entry.path}
                  aria-keyshortcuts={`${besideKey}+Enter`}
                  onClick={(event) => choose(entry.path, isBeside(event))}
                  // The browser's own Enter-click is skipped for the chord: the modifier is read here, once.
                  onKeyDown={(event) => { if (event.key === 'Enter' && isBeside(event)) { event.preventDefault(); choose(entry.path, true); } }}
                >
                  <span className="frame-project-entry">{entry.name}</span>
                  {/* A middle ellipsis keeps both ends: two same-named folders differ in the parent, the end is the name. */}
                  <span className="frame-menu-hint">{middleEllipsis(entry.displayPath)}</span>
                </button>
              </li>
            ))}
            <li role="separator" className="frame-menu-separator" />
            <li role="none">
              <button type="button" role="menuitem" aria-label={uiText("Open Folder…")} aria-keyshortcuts={isMac(store.platform) ? 'Meta+O' : 'Control+O'} onClick={() => choose(undefined)}>
                <span className="frame-project-entry">{uiText('Open Folder…')}</span>
                <kbd className="frame-menu-hint">{keys}</kbd>
              </button>
            </li>
            <li role="none">
              {/* The Welcome window's picker (ADR-0084 M12); the Frame draws it, and the folder opens in a window of its own. */}
              <button type="button" role="menuitem" aria-label={uiText("Connect to a machine…")} onClick={() => store.setOverlay('connect')}>
                <span className="frame-project-entry">{uiText('Connect to a machine…')}</span>
              </button>
            </li>
            <li role="none">
              <button type="button" role="menuitemcheckbox" aria-checked={newWindow} onClick={() => setNewWindow(!newWindow)}>
                <span className="frame-menu-check" aria-hidden="true">{newWindow && <Icon icon={Check} size={14} />}</span>
                <span className="frame-project-entry">{uiText('Open in new window')}</span>
              </button>
            </li>
            {shown.length > 0 && (
              <li role="presentation" className="frame-menu-empty">
                {mac ? '⌘' : 'Ctrl'}{uiText('-click to open in a new window')}</li>
            )}
          </ul>
        </Popover>
      )}
    </div>
  );
}
