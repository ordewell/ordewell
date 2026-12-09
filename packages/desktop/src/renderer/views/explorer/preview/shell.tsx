import { Component, lazy, Suspense, useState, type ErrorInfo, type LazyExoticComponent, type ComponentType, type ReactNode } from 'react';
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
    <Segmented label="View">
      <IconButton icon={Code} label="Source" title={`Source (${keys})`} active={view === 'source'} aria-pressed={view === 'source'} onClick={() => onChange('source')} />
      <IconButton icon={Eye} label="Preview" title={`Preview (${keys})`} active={view === 'preview'} aria-pressed={view === 'preview'} onClick={() => onChange('preview')} />
    </Segmented>
  );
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
      <EmptyState icon={FileWarning} title="The preview could not be shown" body={<span role="alert">{message}</span>} action={actions} />
    </div>
  );
}

export function PreviewTooLarge({ size, limit, actions }: { size: number; limit: number; actions?: ReactNode }): JSX.Element {
  return (
    <div className="fv-state">
      <EmptyState
        icon={FileWarning}
        title="This file is too large to preview"
        body={`This file is ${formatSize(size)}, over the ${formatSize(limit)} the preview opens.`}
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
}

/** Loads the entry's viewer on first use and draws the file in it, or the error state when it fails. */
export function ViewerHost({ entry, label, actions, ...props }: ViewerHostProps): JSX.Element {
  const [error, setError] = useState<string>();
  const Viewer = viewerOf(entry);
  if (error !== undefined) return <PreviewError message={error} actions={actions} />;
  return (
    <div className="pv-host" data-preview-kind={entry.kind}>
      <ViewerBoundary onError={setError}>
        <Suspense fallback={<PreviewSkeleton label={label} />}>
          <Viewer {...props} onError={setError} />
        </Suspense>
      </ViewerBoundary>
    </div>
  );
}
