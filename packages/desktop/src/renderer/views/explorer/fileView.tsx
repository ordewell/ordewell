import type { ReactNode } from 'react';
import { AlertTriangle, Info, Link2, Lock } from 'lucide-react';
import { Badge, Icon, Toolbar, type IconComponent } from '@ordewell/ui/design';
import './fileView.css';

/**
 * The pieces a centre tab that shows a file shares: the file tab, the diff
 * tab and the states around Monaco. One place, so the header, the banners and
 * the loading look cannot drift apart between them.
 */

export interface FileHeaderProps {
  /** What the toolbar acts on, for a screen reader. */
  label: string;
  /** `src/a.ts`, repo prefix included when the workspace has several. */
  path: string;
  /** Where the file is read from: a `ScopeBadge`, or the task link when the scope is one. */
  scope: ReactNode;
  /** The unsaved mark, the base and other badges that qualify the file. */
  meta?: ReactNode;
  /** Icon buttons and the like, pushed to the end. */
  actions?: ReactNode;
  /** A quiet line under them: that the file is a link. */
  note?: ReactNode;
}

/** A file's size as the tabs write it: `2.0 KB`, `9.0 MB`. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  // From 1023.95 KB the tenth rounds to 1024.0 KB, which is 1.0 MB.
  if (bytes < 1023.95 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The scope a file is read from; a lock says nothing can be saved there. */
export function ScopeBadge({ name, readOnly }: { name: string; readOnly?: boolean }): JSX.Element {
  return <Badge icon={readOnly ? Lock : undefined} title={readOnly ? `${name} (read-only)` : name}>{name}</Badge>;
}

/** A pressed-or-not pair of icon buttons in one box: the layout toggle, where exactly one is on. */
export function Segmented({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return <span role="group" aria-label={label} className="fv-segment">{children}</span>;
}

/** `dir/` and `name` in two boxes, so a narrow bar clips the folders and keeps the file's name. */
function PathLabel({ path }: { path: string }): JSX.Element {
  const cut = path.lastIndexOf('/');
  const dir = cut < 0 ? '' : path.slice(0, cut + 1);
  const name = cut < 0 ? path : path.slice(cut + 1);
  return (
    <span className="fv-path" title={path}>
      {dir && <span className="fv-dir">{dir}</span>}
      <span className="fv-name">{name}</span>
    </span>
  );
}

/**
 * The 36px band above a file or a diff: its path, the scope it is read from, a
 * task link, and the actions. Every item keeps its own box and the row wraps
 * instead of overlapping, because the centre can be as narrow as 560px.
 */
export function FileHeader({ label, path, scope, meta, actions, note }: FileHeaderProps): JSX.Element {
  return (
    <Toolbar label={label} className="fv-head">
      <PathLabel path={path} />
      <span className="fv-meta">
        {scope}
        {meta}
      </span>
      <span className="ow-toolbar-spacer" />
      {actions && <span className="fv-actions">{actions}</span>}
      {note}
    </Toolbar>
  );
}

export interface LinkNoteProps {
  /** The link, where the tab is on the file it leads to; absent where the tab is on the link. */
  link?: string;
  /** The real file, from the workspace folder. */
  place: string;
  /** Whether the tab can edit it. */
  edits: boolean;
  /** Shows the real file in the tree. */
  onShow(): void;
}

/** That an open file is a link, where it leads, and what an edit of it changes. */
export function LinkNote({ link, place, edits, onShow }: LinkNoteProps): JSX.Element {
  return (
    <span className="fv-link">
      <Icon icon={Link2} size={12} />
      <span className="fv-link-text">
        {link ? `${link} is a link to ` : 'Link to '}
        <button type="button" className="fv-link-to" title={`Show ${place} in the Explorer`} onClick={onShow}>{place}</button>
        {edits && '. Edits change that file.'}
      </span>
    </span>
  );
}

export type BannerTone = 'note' | 'attention';

export interface BannerProps {
  tone?: BannerTone;
  /** `alert` for what the user must act on, `note` for what only informs. */
  role?: 'alert' | 'note' | 'status';
  children: ReactNode;
  /** Buttons, after the words; they wrap under them when the bar is narrow. */
  actions?: ReactNode;
}

/** A line of words above the editor with its actions: read-only, a conflict, a failed save. */
export function Banner({ tone = 'note', role = 'note', children, actions }: BannerProps): JSX.Element {
  const icon: IconComponent = tone === 'attention' ? AlertTriangle : Info;
  return (
    <div className={`fv-banner fv-banner-${tone}`} role={role}>
      <Icon icon={icon} size={16} className="fv-banner-icon" />
      <span className="fv-banner-text">{children}</span>
      {actions && <span className="fv-banner-actions">{actions}</span>}
    </div>
  );
}

/** What stands in for the editor while a file is read: grey lines, so the layout does not jump when it arrives. */
export function EditorSkeleton({ label }: { label: string }): JSX.Element {
  const widths = [38, 64, 52, 0, 71, 46, 58, 33, 0, 62];
  return (
    <div className="fv-skeleton" role="status" aria-label={label} aria-busy="true">
      <span className="fv-skeleton-label">{label}</span>
      {widths.map((width, index) => (
        <span key={index} className="fv-skeleton-line">
          {width > 0 && <span className="fv-skeleton-bar" style={{ width: `${width}%` }} />}
        </span>
      ))}
    </div>
  );
}
