import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { copyCodeBlock, MermaidDiagram, watchCodeWidths } from '@ordewell/ui';
import { Button } from '@ordewell/ui/design';
import { renderMermaid } from '@ordewell/ui/mermaid';
import { loadMonaco, type MonacoApi } from '../../../../monaco';
import { useChangesOnDisk } from '../live';
import { chosenSource, leaveAsText, showImage } from '../markdown/images';
import { allowRemoteImages, fetchRemoteImage, MAX_REMOTE_IMAGES, REMOTE_NOTES, remoteImagesAllowed } from '../markdown/remote';
import { fragmentOf, linkKind, renderMarkdown, resolveInRepo } from '../markdown/render';
import { ID } from '../markdown/sanitize';
import { useWebLink } from '../shell';
import type { PreviewFile, ViewerProps } from '../types';
import '../markdown/markdown.css';

/**
 * A Markdown file, rendered (docs/adr/surfaces/0064, Previews): the text the
 * tab read, or the unsaved buffer when there is one, through the preview's own
 * markdown-it (markdown/render.ts). Nothing in it runs or loads by itself:
 * links go through one click handler, images of the repository arrive as
 * blob: URLs of bytes read through the daemon, and remote images only once
 * the user asks, as blob: URLs of bytes main fetched (markdown/remote.ts).
 */

/** The image viewer's cap (registry.ts): a larger image in a document is left as its alt text. */
const IMAGE_CAP = 20 * 1024 * 1024;

/** A code block's own text: once coloured, its text holds Monaco's no-break spaces. */
const sources = new WeakMap<Element, string>();

/** The slot that stands in for each Mermaid block, so the effect that makes them can run twice (StrictMode). */
const mermaidSlotOf = new WeakMap<Element, MermaidSlot>();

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

/** A remote image of one drawing: its blob: URL, or why there is none. */
type RemoteShown = { url: string } | { reason: string };

/** The blob: URLs one drawing of a document made, by the file each holds, and by the remote URL. */
interface Images { urls: Map<string, Promise<string | undefined>>; remote: Map<string, Promise<RemoteShown>>; live: boolean }

/** A file the preview renders as a document: a link to one opens its preview, not its source. */
const MARKDOWN = /\.(md|markdown)$/i;

interface MermaidSlot {
  key: string;
  element: HTMLElement;
  source: string;
}

function isMermaidLang(lang: string | undefined): boolean {
  return (lang ?? '').toLowerCase() === 'mermaid';
}

export default function MarkdownViewer({ path, fileKey, file, readBytes, openFile, openPreview, anchor }: ViewerProps): JSX.Element {
  const [text, setText] = useState(() => textOf(file));
  useEffect(() => { setText(textOf(file)); }, [file]);
  const html = useMemo(() => renderMarkdown(text), [text]);
  const root = useRef<HTMLDivElement>(null);
  const images = useRef<Images>({ urls: new Map(), remote: new Map(), live: false });
  const dark = useDark();
  const web = useWebLink();
  const remoteKey = fileKey ?? path;
  const [remoteOn, setRemoteOn] = useState(() => remoteImagesAllowed(remoteKey));
  // Whether the drawing holds a remote picture the user has not asked for: the line that offers them.
  const [remoteWaiting, setRemoteWaiting] = useState(false);
  const [mermaidSlots, setMermaidSlots] = useState<MermaidSlot[]>([]);
  const mermaidGen = useRef(0);

  // The file on disk changes while the preview is open: drawn anew when the window comes back, as the source is (live.ts).
  // Only when what is shown is the file on disk; an unsaved buffer stays as it is, and the source says the file changed.
  useChangesOnDisk({ path, file, readBytes }, (read) => setText(new TextDecoder().decode(read.data)));

  // One read and one blob: URL per image of the repository, however often the document shows it, and through
  // a theme change; each revoked when the document changes or the tab closes.
  useEffect(() => {
    const own: Images = { urls: new Map(), remote: new Map(), live: true };
    images.current = own;
    return () => {
      own.live = false;
      for (const url of own.urls.values()) void url.then((made) => { if (made) URL.revokeObjectURL(made); });
      for (const shown of own.remote.values()) void shown.then((made) => { if ('url' in made) URL.revokeObjectURL(made.url); });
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
    // One fetch per remote URL in a drawing, through a theme change too, and no more of them than the cap.
    const loadRemote = (src: string): Promise<RemoteShown> => {
      let shown = own.remote.get(src);
      if (!shown) {
        shown = own.remote.size >= MAX_REMOTE_IMAGES
          ? Promise.resolve({ reason: REMOTE_NOTES.tooMany })
          : fetchRemoteImage(src).then((result): RemoteShown => {
            if (!result.ok) return { reason: result.reason };
            if (!own.live) return { reason: REMOTE_NOTES.failed };
            return { url: URL.createObjectURL(new Blob([result.data], { type: result.type })) };
          });
        own.remote.set(src, shown);
      }
      return shown;
    };
    for (const slot of node.querySelectorAll<HTMLElement>('.md-image')) {
      const src = chosenSource(slot, dark, window.devicePixelRatio || 1);
      const asked = remoteOn && slot.dataset.mdState === 'remote';
      if (slot.dataset.mdChosen === src && slot.dataset.mdState !== undefined && !asked) continue;
      slot.dataset.mdChosen = src;
      const kind = linkKind(src);
      if (kind === 'external' && !remoteOn) {
        leaveAsText(slot, 'remote', 'Remote image not loaded');
        slot.dataset.mdRemote = src;
        continue;
      }
      if (kind === 'external') {
        if (!/^https:/i.test(src)) { leaveAsText(slot, 'missing', REMOTE_NOTES.notHttps); continue; }
        // Being fetched: its alt text alone, as a picture of the repository's is while it is read.
        delete slot.dataset.mdState;
        slot.removeAttribute('title');
        slot.querySelector('.md-image-note')?.remove();
        void loadRemote(src).then((shown) => {
          if (!own.live || slot.dataset.mdChosen !== src) return;
          if ('reason' in shown) { leaveAsText(slot, 'missing', shown.reason); return; }
          showImage(slot, shown.url, () => { if (own.live) leaveAsText(slot, 'missing', 'The image could not be shown.'); });
        });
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
    setRemoteWaiting(node.querySelector('.md-image[data-md-state="remote"]') !== null);
  }, [html, path, readBytes, dark, remoteOn]);

  const loadRemoteImages = (): void => {
    allowRemoteImages(remoteKey);
    setRemoteOn(true);
    // The button goes once pressed: the keyboard goes to the document it was above.
    root.current?.focus();
  };

  // Replace fenced Mermaid blocks with dedicated portal hosts before Monaco runs or paints.
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const gen = ++mermaidGen.current;
    const next: MermaidSlot[] = [];
    for (const code of [...node.querySelectorAll<HTMLElement>('.md-mermaid-slot, code[data-md-lang]')]) {
      const known = mermaidSlotOf.get(code);
      if (known) { next.push(known); continue; }
      if (!isMermaidLang(code.dataset.mdLang)) continue;
      const pre = code.parentElement;
      if (!pre || pre.localName !== 'pre' || pre.children.length !== 1) continue;
      const slot = node.ownerDocument.createElement('div');
      slot.className = 'md-mermaid-slot';
      pre.replaceWith(slot);
      const made = { key: `${gen}-${next.length}`, element: slot, source: (code.textContent ?? '').replace(/\n$/, '') };
      mermaidSlotOf.set(slot, made);
      next.push(made);
    }
    setMermaidSlots((prev) => (prev.length === 0 && next.length === 0 ? prev : next));
  }, [html]);

  // Code blocks in Monaco's colours, once Monaco is loaded; plain until then, or if it never is.
  useEffect(() => {
    const blocks = [...(root.current?.querySelectorAll<HTMLElement>('code[data-md-lang]') ?? [])]
      .filter((block) => !isMermaidLang(block.dataset.mdLang));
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
        // Monaco's spaces are no-break ones, where a wrapped line could break only inside a word.
        block.innerHTML = coloured.replace(/&#160;|\u00a0/g, ' ');
        block.classList.add('md-colorized');
      }
    })().catch(() => undefined);
    return () => { live = false; };
  }, [html, dark]);

  useLayoutEffect(() => (root.current ? watchCodeWidths(root.current) : undefined), [html]);

  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return undefined;
    node.scrollTop = scrolled.get(path) ?? 0;
    return () => { scrolled.set(path, node.scrollTop); };
  }, [path]);

  const scrollTo = (fragment: string): void => {
    const node = root.current;
    if (!node || fragment === '') return;
    // A heading's or a footnote's anchor, or an id or name the file gave an element: the first in the document, as GitHub finds it.
    const find = (name: string): HTMLElement | null => node.querySelector<HTMLElement>(`[data-md-anchor="${CSS.escape(name)}"], [${ID}="${CSS.escape(name)}"]`);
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
    const target = event.target as Element;
    if (target.closest('.md-mermaid-slot')) return;
    // Its source, not the coloured text: Monaco's spaces are no-break ones.
    if (copyCodeBlock(target, (code) => sources.get(code))) {
      // A file may put a block inside a link.
      event.preventDefault();
      return;
    }
    const link = target.closest('a');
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
      {remoteWaiting && (
        <div className="md-remote">
          <span>Remote images are not loaded.</span>
          <Button size="sm" onClick={loadRemoteImages}>Load remote images</Button>
        </div>
      )}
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
      {mermaidSlots.map((slot) => createPortal(
        <MermaidDiagram source={slot.source} renderer={renderMermaid} dark={dark} />,
        slot.element,
        slot.key,
      ))}
    </>
  );
}
