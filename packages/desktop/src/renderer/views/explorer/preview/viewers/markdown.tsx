import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { loadMonaco, type MonacoApi } from '../../../../monaco';
import { useChangesOnDisk } from '../live';
import { chosenSource, leaveAsText, showImage } from '../markdown/images';
import { fragmentOf, linkKind, renderMarkdown, resolveInRepo } from '../markdown/render';
import { useWebLink } from '../shell';
import type { PreviewFile, ViewerProps } from '../types';
import '../markdown/markdown.css';

/**
 * A Markdown file, rendered (docs/adr/surfaces/0064, Previews): the text the
 * tab read, or the unsaved buffer when there is one, through the preview's own
 * markdown-it (markdown/render.ts). Nothing in it runs or loads by itself:
 * links go through one click handler, images of the repository arrive as
 * blob: URLs of bytes read through the daemon, remote images not at all.
 */

/** The image viewer's cap (registry.ts): a larger image in a document is left as its alt text. */
const IMAGE_CAP = 20 * 1024 * 1024;

/** A code block's own text: once coloured, its text holds Monaco's no-break spaces. */
const sources = new WeakMap<Element, string>();

/**
 * Whether the app's theme is dark: the page's prefers-color-scheme follows the theme the user chose (frame/themePref.ts).
 * Monaco's colour classes index the theme's own colours, so a block is coloured again on a change, and a <picture> picks again.
 */
function useDark(): boolean {
  const [dark, setDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (): void => setDark(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return dark;
}

/** Where each file's preview was scrolled to, so flipping to the source and back lands near where it was. */
const scrolled = new Map<string, number>();

function textOf(file: PreviewFile): string {
  return file.kind === 'text' ? file.text : new TextDecoder().decode(file.data);
}

/** A code block's language, as Monaco names it: `ts` is `typescript`. Undefined for one it does not know. */
function languageFor(monaco: MonacoApi, name: string): string | undefined {
  const wanted = name.toLowerCase();
  const found = monaco.languages.getLanguages().find((language) => language.id.toLowerCase() === wanted
    || language.aliases?.some((alias) => alias.toLowerCase() === wanted)
    || language.extensions?.some((extension) => extension.toLowerCase() === `.${wanted}`));
  return found?.id;
}

/**
 * An image's type as the <img> needs it: by its extension where the daemon's
 * guess could be wrong (an SVG read as octet-stream would not draw), else the
 * daemon's. GIF and WebP keep theirs, so an animated one animates.
 */
const TYPES: Record<string, string> = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon' };

function imageType(path: string, contentType: string): string {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? '';
  return TYPES[extension] ?? contentType;
}

/** The blob: URLs one drawing of a document made, by the file each holds. */
interface Images { urls: Map<string, Promise<string | undefined>>; live: boolean }

/** A file the preview renders as a document: a link to one opens its preview, not its source. */
const MARKDOWN = /\.(md|markdown)$/i;

export default function MarkdownViewer({ path, file, readBytes, openFile, openPreview, anchor }: ViewerProps): JSX.Element {
  const [text, setText] = useState(() => textOf(file));
  useEffect(() => { setText(textOf(file)); }, [file]);
  const html = useMemo(() => renderMarkdown(text), [text]);
  const root = useRef<HTMLDivElement>(null);
  const images = useRef<Images>({ urls: new Map(), live: false });
  const dark = useDark();
  const web = useWebLink();

  // The file on disk changes while the preview is open: drawn anew when the window comes back, as the source is (live.ts).
  // Only when what is shown is the file on disk; an unsaved buffer stays as it is, and the source says the file changed.
  useChangesOnDisk({ path, file, readBytes }, (read) => setText(new TextDecoder().decode(read.data)));

  // One read and one blob: URL per image of the repository, however often the document shows it, and through
  // a theme change; each revoked when the document changes or the tab closes.
  useEffect(() => {
    const own: Images = { urls: new Map(), live: true };
    images.current = own;
    return () => {
      own.live = false;
      for (const url of own.urls.values()) void url.then((made) => { if (made) URL.revokeObjectURL(made); });
    };
  }, [html, path, readBytes]);

  // Each slot shows the picture its theme chooses (markdown/images.ts), again when the theme changes.
  useEffect(() => {
    const node = root.current;
    if (!node) return;
    const own = images.current;
    const load = (target: string): Promise<string | undefined> => {
      let url = own.urls.get(target);
      if (!url) {
        url = readBytes(target).then(
          (read) => (read.kind === 'bytes' && read.size <= IMAGE_CAP && own.live
            ? URL.createObjectURL(new Blob([read.data], { type: imageType(target, read.contentType) }))
            : undefined),
          () => undefined,
        );
        own.urls.set(target, url);
      }
      return url;
    };
    for (const slot of node.querySelectorAll<HTMLElement>('.md-image')) {
      const src = chosenSource(slot, dark, window.devicePixelRatio || 1);
      if (slot.dataset.mdChosen === src && slot.dataset.mdState !== undefined) continue;
      slot.dataset.mdChosen = src;
      const kind = linkKind(src);
      if (kind === 'external') {
        leaveAsText(slot, 'remote', 'Remote image not loaded');
        slot.dataset.mdRemote = src;
        continue;
      }
      const target = kind === 'file' ? resolveInRepo(path, src) : undefined;
      if (target === undefined) { leaveAsText(slot, 'missing', 'Image not shown'); continue; }
      void load(target).then((url) => {
        // A newer drawing, or the other theme's picture, has the slot now.
        if (!own.live || slot.dataset.mdChosen !== src) return;
        if (url === undefined) { leaveAsText(slot, 'missing', 'Image not found'); return; }
        showImage(slot, url, () => { if (own.live) leaveAsText(slot, 'missing', 'Image could not be shown'); });
      });
    }
  }, [html, path, readBytes, dark]);

  // Code blocks in Monaco's colours, once Monaco is loaded; plain until then, or if it never is.
  useEffect(() => {
    const blocks = [...(root.current?.querySelectorAll<HTMLElement>('code[data-md-lang]') ?? [])];
    if (blocks.length === 0) return undefined;
    let live = true;
    void (async () => {
      const monaco = await loadMonaco();
      for (const block of blocks) {
        const language = languageFor(monaco, block.dataset.mdLang ?? '');
        if (!live) return;
        if (language === undefined) continue;
        const source = sources.get(block) ?? (block.textContent ?? '').replace(/\n$/, '');
        sources.set(block, source);
        const coloured = await monaco.editor.colorize(source, language, { tabSize: 4 });
        if (!live) return;
        block.innerHTML = coloured;
        block.classList.add('md-colorized');
      }
    })().catch(() => undefined);
    return () => { live = false; };
  }, [html, dark]);

  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return undefined;
    node.scrollTop = scrolled.get(path) ?? 0;
    return () => { scrolled.set(path, node.scrollTop); };
  }, [path]);

  const scrollTo = (fragment: string): void => {
    const node = root.current;
    if (!node || fragment === '') return;
    const find = (name: string): HTMLElement | null => node.querySelector<HTMLElement>(`[data-md-anchor="${CSS.escape(name)}"]`);
    // GitHub's own anchors are `user-content-` and the heading's, and a link may name either.
    const bare = fragment.replace(/^user-content-/, '');
    const heading = find(fragment) ?? find(fragment.toLowerCase()) ?? find(bare) ?? find(bare.toLowerCase());
    heading?.scrollIntoView?.({ block: 'start' });
    heading?.focus({ preventScroll: true });
  };

  // A heading another document's link asked for: once drawn, and after the scroll this file was left at.
  useEffect(() => { if (anchor) scrollTo(anchor.fragment); }, [anchor]);

  // Every link in the document comes here, and none is left to the page: main refuses navigation anyway.
  const onClick = (event: MouseEvent<HTMLDivElement>): void => {
    const link = (event.target as Element).closest('a');
    if (!link || !event.currentTarget.contains(link)) return;
    event.preventDefault();
    const href = link.getAttribute('href') ?? '';
    switch (link.dataset.mdLink) {
      case 'anchor': scrollTo(fragmentOf(href)); break;
      case 'external': web.open(href); break;
      case 'file': {
        // A folder, as GitHub shows one: its README.
        const folder = href.replace(/[?#].*$/, '').endsWith('/');
        const resolved = resolveInRepo(path, href);
        const target = folder && resolved !== undefined ? `${resolved}/README.md` : resolved;
        if (target === undefined) break;
        if (target === path) scrollTo(fragmentOf(href));
        else if (MARKDOWN.test(target) && openPreview) openPreview(target, fragmentOf(href));
        else openFile?.(target);
        break;
      }
      default: break;
    }
  };

  return (
    <>
      {web.notice}
      <div
        ref={root}
        className="md-preview"
        role="document"
        aria-label="Markdown preview"
        tabIndex={0}
        onClick={onClick}
        onAuxClick={(event) => { if ((event.target as Element).closest('a')) event.preventDefault(); }}
      >
        {text.trim() === ''
          ? <p className="md-body md-empty">This file is empty.</p>
          // Sanitized in one pass, the file's own HTML with it, before the preview's attributes go on (markdown/render.ts).
          : <article className="md-body preview-foreign" dangerouslySetInnerHTML={{ __html: html }} />}
      </div>
    </>
  );
}
