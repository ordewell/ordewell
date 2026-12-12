import type { ComponentType, ReactNode } from 'react';
import type { FileBytes } from '../../../files/api';

/**
 * The contract between the file tab and a viewer (docs/adr/surfaces/0064,
 * Previews). A viewer is one lazily loaded module per kind under `viewers/`,
 * whose default export draws one file and nothing around it: the header, the
 * source/preview toggle, the loading, error and too-large states are the
 * shell's (shell.tsx).
 */

export type PreviewKind = 'markdown' | 'image' | 'video' | 'pdf' | 'docx' | 'sheet';

/** `source` is Monaco, as for any text file; `preview` is the viewer. */
export type PreviewView = 'source' | 'preview';

/**
 * What a viewer is handed: the text of a text kind, the bytes of a byte kind,
 * and the bytes of a text kind whose `maxBytes` is over the text read's cap
 * when the file is too large for that read.
 */
export type PreviewFile = (
  | { kind: 'text'; text: string }
  | { kind: 'bytes'; data: Uint8Array<ArrayBuffer>; contentType: string }
) & {
  /**
   * The daemon's sha256 of the file on disk this is, which a viewer asks the
   * daemon against when the window regains focus (live.ts). None for an
   * unsaved buffer, which is never replaced by the file on disk.
   */
  hash?: string;
};

export interface ViewerProps {
  /** The file's path in its repository, `docs/a.md`: what a relative link in it is resolved against. */
  path: string;
  /**
   * The file's tab key, its repository and scope with its path: what a viewer
   * remembers of a file until the app quits is kept by it (a Markdown
   * document's choice to load its remote images). The path when absent.
   */
  fileKey?: string;
  file: PreviewFile;
  /**
   * Another file of the same repository and scope, by its path in the
   * repository, confined as every read is (ADR-0064 R3): Markdown's relative
   * images. `unsupported` from a daemon too old for bytes; with
   * `unlessHash`, `unchanged` while the file still has that hash.
   */
  readBytes(path: string, unlessHash?: string): Promise<FileBytes>;
  /** Opens another file of the same repository and scope in a tab, by its path in the repository: Markdown's relative links. */
  openFile?(path: string): void;
  /**
   * Opens another file of the same repository and scope in its preview, as
   * {@link openFile} opens it, scrolled to a heading's anchor ('' for its top):
   * a Markdown document's links to another.
   */
  openPreview?(path: string, anchor: string): void;
  /** A heading to scroll to once drawn, asked for by a link in another document: a new object for each ask. */
  anchor?: { fragment: string };
  /** The viewer cannot draw this file: the shell shows its error state, with a way to the file in an editor. */
  onError(message: string): void;
  /**
   * What the tab showed for this file before it had a preview: the source,
   * read-only, or the binary notice. A stub draws it; a viewer need not.
   */
  fallback: ReactNode;
}

export type ViewerModule = { default: ComponentType<ViewerProps> };

export interface PreviewEntry {
  kind: PreviewKind;
  /** The viewer's module, imported only when a file of this kind is first previewed. */
  load(): Promise<ViewerModule>;
  /** Bytes (`files.content` with `encoding=base64`), or the text a plain read answers. */
  needsBytes: boolean;
  /**
   * A text kind whose viewer also draws bytes (delimited text): it reads them
   * when the text read cannot answer, over the text cap or not UTF-8.
   */
  bytesFallback: boolean;
  /**
   * The largest file the viewer draws; a larger one shows the too-large state.
   * A text kind's is the daemon's text cap, or more where its viewer also reads
   * bytes (delimited text); a byte kind's is at most its bytes cap.
   */
  maxBytes: number;
  /** What the tab opens on. Only a file with a toggle can open on `source`. */
  defaultView: PreviewView;
  /** A source/preview toggle, and Mod+Shift+V: a file that is text, an SVG's bytes included. */
  toggle: boolean;
}
