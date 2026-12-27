import { uiText } from '@ordewell/core/plan-utils';
import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ErrorInfo, type LazyExoticComponent, type ComponentType, type ReactNode, type RefObject } from 'react';
import { Code, Eye, FileWarning } from 'lucide-react';
import { EmptyState, IconButton } from '@ordewell/ui/design';
import { formatChord, isMac, parseChord } from '../../../frame/keys';
import { formatSize, Segmented } from '../fileView';
import { PREVIEW_TOGGLE_KEYS } from './toggle';
import type { PreviewEntry, PreviewKind, PreviewView, ViewerProps } from './types';
import './preview.css';

/**
 * What every viewer is drawn inside (types.ts): the source/preview toggle, the
 * loading look, and the states for a file it cannot or will not draw. A viewer
 * draws only the file; these are the same for all of them.
 */

/** The source/preview pair in the header, for a text kind. */
export function ViewToggle({ view, onChange, platform }: { view: PreviewView; onChange(view: PreviewView): void; platform: string }): JSX.Element {
  const keys = formatChord(parseChord(PREVIEW_TOGGLE_KEYS), isMac(platform));
  return (
    <Segmented label={uiText("View")}>
      <IconButton icon={Code} label={uiText("Source")} title={uiText('Source ({keys})', { keys })} active={view === 'source'} aria-pressed={view === 'source'} onClick={() => onChange('source')} />
      <IconButton icon={Eye} label={uiText("Preview")} title={uiText('Preview ({keys})', { keys })} active={view === 'preview'} aria-pressed={view === 'preview'} onClick={() => onChange('preview')} />
    </Segmented>
  );
}

/**
 * Opens a web link in the browser through main, which opens https only, and
 * says why when a link does not open, so a click is never silently dead. The
 * PDF viewer shows the same words in its bar.
 */
export function useWebLink(): { open(url: string): void; notice: ReactNode } {
  const [notice, setNotice] = useState<string>();
  const open = useCallback((url: string): void => {
    window.ordewell.shell.openExternal(url).then(
      (result) => setNotice(result.ok ? undefined : result.message ?? uiText('That link did not open.')),
      () => setNotice(uiText('That link did not open.')),
    );
  }, []);
  return { open, notice: notice ? <p className="pv-link-notice" role="alert">{notice}</p> : null };
}

/** What stands in for a viewer while the file is read and its module loads. */
export function PreviewSkeleton({ label }: { label: string }): JSX.Element {
  return (
    <div className="pv-skeleton" role="status" aria-label={label} aria-busy="true">
      <span className="pv-skeleton-label">{label}</span>
      <span className="pv-skeleton-block" />
    </div>
  );
}

/** A file the preview could not draw. `actions` leads to the file another way: its source, or an editor. */
export function PreviewError({ message, actions }: { message: string; actions?: ReactNode }): JSX.Element {
  return (
    <div className="fv-state">
      <EmptyState icon={FileWarning} title={uiText('The preview could not be shown')} body={<span role="alert">{message}</span>} action={actions} />
    </div>
  );
}

export function PreviewTooLarge({ size, limit, actions }: { size: number; limit: number; actions?: ReactNode }): JSX.Element {
  return (
    <div className="fv-state">
      <EmptyState
        icon={FileWarning}
        title={uiText('This file is too large to preview')}
        body={uiText('This file is {size}, over the {size2} the preview opens.', { size: formatSize(size), size2: formatSize(limit) })}
        action={actions}
      />
    </div>
  );
}

/** A viewer that throws while it draws is shown as the error state, never a blank tab. */
class ViewerBoundary extends Component<{ onError(message: string): void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown, _info: ErrorInfo): void {
    this.props.onError(error instanceof Error ? error.message : String(error));
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

const loaded = new Map<PreviewKind, LazyExoticComponent<ComponentType<ViewerProps>>>();

function viewerOf(entry: PreviewEntry): LazyExoticComponent<ComponentType<ViewerProps>> {
  let viewer = loaded.get(entry.kind);
  if (!viewer) {
    viewer = lazy(entry.load);
    loaded.set(entry.kind, viewer);
  }
  return viewer;
}

export interface ViewerHostProps extends Omit<ViewerProps, 'onError'> {
  entry: PreviewEntry;
  /** A name for the loading look: "Loading logo.png". */
  label: string;
  /** Ways to the file when the viewer fails: see {@link PreviewError}. */
  actions?: ReactNode;
  /** Moves the keyboard into the viewer once it is drawn: the view was flipped to it, so focus follows. */
  autoFocus?: boolean;
}

/** What in a viewer takes the keyboard first: its document or scroller, else its first control. */
const FOCUS_FIRST = '[tabindex="0"]';
const FOCUS_THEN = 'a[href], button:not([disabled]), input, select, textarea';

/**
 * Focus into the viewer in `host`, as soon as it has drawn something to take
 * it: a viewer loads lazily, and may draw its document after a read of its
 * own. Meanwhile the host holds focus, so the keyboard is never left on the
 * page, and a user who moves it elsewhere first keeps it there.
 */
function useFocusInto(host: RefObject<HTMLDivElement>, wanted: boolean): void {
  useEffect(() => {
    const node = host.current;
    if (!wanted || !node) return undefined;
    const take = (): boolean => {
      const target = node.querySelector<HTMLElement>(FOCUS_FIRST) ?? node.querySelector<HTMLElement>(FOCUS_THEN);
      target?.focus({ preventScroll: true });
      return target !== null && document.activeElement === target;
    };
    if (take()) return undefined;
    node.focus({ preventScroll: true });
    const observer = new MutationObserver(() => {
      if (document.activeElement !== node || take()) observer.disconnect();
    });
    observer.observe(node, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'tabindex', 'disabled'] });
    return () => observer.disconnect();
  }, [host, wanted]);
}

/** Loads the entry's viewer on first use and draws the file in it, or the error state when it fails. */
export function ViewerHost({ entry, label, actions, autoFocus = false, ...props }: ViewerHostProps): JSX.Element {
  const [error, setError] = useState<string>();
  const host = useRef<HTMLDivElement>(null);
  useFocusInto(host, autoFocus && error === undefined);
  const Viewer = viewerOf(entry);
  if (error !== undefined) return <PreviewError message={error} actions={actions} />;
  return (
    <div ref={host} className="pv-host" data-preview-kind={entry.kind} tabIndex={-1}>
      <ViewerBoundary onError={setError}>
        <Suspense fallback={<PreviewSkeleton label={label} />}>
          <Viewer {...props} onError={setError} />
        </Suspense>
      </ViewerBoundary>
    </div>
  );
}
