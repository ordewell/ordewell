import type { PreviewEntry, PreviewKind } from './types';

/**
 * Which files the tab previews, by extension alone (docs/adr/surfaces/0064,
 * Previews). The extension wins over what the daemon says the file holds:
 * an svg or a csv is text to it, and still previewed. A file with no entry
 * opens in Monaco or the binary notice, as before previews.
 *
 * Every viewer is a dynamic import, so none of them, nor its library, is in
 * the bundle the window starts with.
 */

const MiB = 1024 * 1024;
/** The daemon's cap on a text read (workspaceReader's `maxFileBytes`). */
const TEXT_CAP = MiB;
/** The daemon's cap on a bytes read (`DEFAULT_MAX_PREVIEW_BYTES`). */
const BYTES_CAP = 50 * MiB;

type Shape = Omit<PreviewEntry, 'kind' | 'load'>;

const TEXT: Shape = { needsBytes: false, bytesFallback: false, maxBytes: TEXT_CAP, defaultView: 'source', toggle: true };
const BYTES = (maxBytes: number): Shape => ({ needsBytes: true, bytesFallback: false, maxBytes, defaultView: 'preview', toggle: false });
/**
 * Delimited text opens on its grid, and is read as bytes where the text read
 * cannot answer: past the text cap, up to a workbook's cap, or in an encoding
 * other than UTF-8, as Excel saves a CSV on Windows.
 */
const DELIMITED: Shape = { needsBytes: false, bytesFallback: true, maxBytes: 20 * MiB, defaultView: 'preview', toggle: true };
/** An SVG is drawn from its bytes, as any image is, and is text too: its source stays a toggle away. */
const SVG: Shape = { ...BYTES(20 * MiB), toggle: true };

const KINDS: Readonly<Record<PreviewKind, { load: PreviewEntry['load']; extensions: Readonly<Record<string, Shape>> }>> = {
  markdown: { load: () => import('./viewers/markdown'), extensions: { md: TEXT, markdown: TEXT } },
  image: {
    load: () => import('./viewers/image'),
    extensions: { ...Object.fromEntries(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico'].map((ext) => [ext, BYTES(20 * MiB)])), svg: SVG },
  },
  video: { load: () => import('./viewers/video'), extensions: Object.fromEntries(['mp4', 'webm', 'mov', 'm4v'].map((ext) => [ext, BYTES(BYTES_CAP)])) },
  pdf: { load: () => import('./viewers/pdf'), extensions: { pdf: BYTES(BYTES_CAP) } },
  docx: { load: () => import('./viewers/docx'), extensions: { docx: BYTES(20 * MiB) } },
  // One grid for workbooks and delimited text: SheetJS reads xlsx, xls and ods, and csv and tsv as text.
  sheet: {
    load: () => import('./viewers/sheet'),
    extensions: { xlsx: BYTES(20 * MiB), xls: BYTES(20 * MiB), ods: BYTES(20 * MiB), csv: DELIMITED, tsv: DELIMITED },
  },
};

const BY_EXTENSION: ReadonlyMap<string, PreviewEntry> = new Map(
  (Object.entries(KINDS) as Array<[PreviewKind, (typeof KINDS)[PreviewKind]]>).flatMap(([kind, { load, extensions }]) =>
    Object.entries(extensions).map(([extension, shape]): [string, PreviewEntry] => [extension, { kind, load, ...shape }])),
);

function extensionOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : undefined;
}

/** The viewer for a file, by its path; undefined for a file the tab shows as before. */
export function previewFor(path: string): PreviewEntry | undefined {
  const extension = extensionOf(path);
  return extension === undefined ? undefined : BY_EXTENSION.get(extension);
}

/** Whether a file's tab has a source/preview toggle, which Mod+Shift+V flips. */
export function hasPreviewToggle(path: string): boolean {
  return previewFor(path)?.toggle === true;
}
