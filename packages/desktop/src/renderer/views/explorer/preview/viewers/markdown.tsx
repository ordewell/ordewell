import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import type { FileBytes } from '../../../../files/api';
import { loadMonaco, type MonacoApi } from '../../../../monaco';
import { fragmentOf, linkKind, renderMarkdown, resolveInRepo } from '../markdown/render';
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

/** Whether the window is dark: Monaco's colour classes index the theme's own colours, so a block is coloured again on a change. */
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

function decodeText(read: FileBytes): string | undefined {
  return read.kind === 'bytes' ? new TextDecoder().decode(read.data) : undefined;
}

/** A code block's language, as Monaco names it: `ts` is `typescript`. Undefined for one it does not know. */
function languageFor(monaco: MonacoApi, name: string): string | undefined {
  const wanted = name.toLowerCase();
  const found = monaco.languages.getLanguages().find((language) => language.id.toLowerCase() === wanted
    || language.aliases?.some((alias) => alias.toLowerCase() === wanted)
    || language.extensions?.some((extension) => extension.toLowerCase() === `.${wanted}`));
  return found?.id;
}

/** An image the document names but the preview does not draw: its alt text, and why. */
function leaveAsText(slot: HTMLElement, state: 'remote' | 'missing', note: string): void {
  slot.dataset.mdState = state;
  const alt = slot.querySelector('.md-image-alt')?.textContent ?? '';
  const noteNode = document.createElement('span');
  noteNode.className = 'md-image-note';
  noteNode.textContent = note;
  const altNode = document.createElement('span');
  altNode.className = 'md-image-alt';
  altNode.textContent = alt;
  slot.replaceChildren(...(alt ? [altNode] : []), noteNode);
}

function imageType(path: string, contentType: string): string {
  return path.toLowerCase().endsWith('.svg') ? 'image/svg+xml' : contentType;
}

export default function MarkdownViewer({ path, file, readBytes, openFile }: ViewerProps): JSX.Element {
  const [text, setText] = useState(() => textOf(file));
  useEffect(() => { setText(textOf(file)); }, [file]);
  const html = useMemo(() => renderMarkdown(text), [text]);
  const root = useRef<HTMLDivElement>(null);
  const dark = useDark();

  // The file on disk changes while the preview is open: read it again when the window comes back, as the source does.
  // Only when what is shown is the file on disk; an unsaved buffer stays as it is, and the source says the file changed.
  useEffect(() => {
    let live = true;
    let disk: string | undefined;
    const shown = textOf(file);
    const reread = async (): Promise<string | undefined> => decodeText(await readBytes(path));
    void reread().then((now) => { if (live && now === shown) disk = now; }, () => undefined);
    const onFocus = (): void => {
      if (disk === undefined) return;
      void reread().then((now) => {
        if (!live || now === undefined || now === disk) return;
        disk = now;
        setText(now);
      }, () => undefined);
    };
    window.addEventListener('focus', onFocus);
    return () => { live = false; window.removeEventListener('focus', onFocus); };
  }, [file, path, readBytes]);

  // Images of the repository, one read and one blob: URL each, however often the document shows them.
  useEffect(() => {
    const node = root.current;
    if (!node) return undefined;
    let live = true;
    const urls = new Map<string, Promise<string | undefined>>();
    const load = (target: string): Promise<string | undefined> => {
      let url = urls.get(target);
      if (!url) {
        url = readBytes(target).then(
          (read) => (read.kind === 'bytes' && read.size <= IMAGE_CAP && live
            ? URL.createObjectURL(new Blob([read.data], { type: imageType(target, read.contentType) }))
            : undefined),
          () => undefined,
        );
        urls.set(target, url);
      }
      return url;
    };
    for (const slot of node.querySelectorAll<HTMLElement>('.md-image')) {
      const src = slot.dataset.mdSrc ?? '';
      const kind = linkKind(src);
      if (kind === 'external') { leaveAsText(slot, 'remote', 'Remote image not loaded'); continue; }
      const target = kind === 'file' ? resolveInRepo(path, src) : undefined;
      if (target === undefined) { leaveAsText(slot, 'missing', 'Image not shown'); continue; }
      void load(target).then((url) => {
        if (!live) return;
        if (url === undefined) { leaveAsText(slot, 'missing', 'Image not found'); return; }
        const image = document.createElement('img');
        image.alt = slot.querySelector('.md-image-alt')?.textContent ?? '';
        if (slot.dataset.mdTitle) image.title = slot.dataset.mdTitle;
        image.decoding = 'async';
        image.addEventListener('error', () => { if (live) leaveAsText(slot, 'missing', 'Image could not be shown'); });
        // Only ever a blob: URL: a relative src would be fetched from the app's own origin first.
        image.src = url;
        slot.dataset.mdState = 'loaded';
        slot.replaceChildren(image);
      });
    }
    return () => {
      live = false;
      for (const url of urls.values()) void url.then((made) => { if (made) URL.revokeObjectURL(made); });
    };
  }, [html, path, readBytes]);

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
    const heading = node.querySelector<HTMLElement>(`[data-md-anchor="${CSS.escape(fragment)}"]`)
      ?? node.querySelector<HTMLElement>(`[data-md-anchor="${CSS.escape(fragment.toLowerCase())}"]`);
    heading?.scrollIntoView?.({ block: 'start' });
    heading?.focus({ preventScroll: true });
  };

  // Every link in the document comes here, and none is left to the page: main refuses navigation anyway.
  const onClick = (event: MouseEvent<HTMLDivElement>): void => {
    const link = (event.target as Element).closest('a');
    if (!link || !event.currentTarget.contains(link)) return;
    event.preventDefault();
    const href = link.getAttribute('href') ?? '';
    switch (link.dataset.mdLink) {
      case 'anchor': scrollTo(fragmentOf(href)); break;
      case 'external': void window.ordewell.shell.openExternal(href); break;
      case 'file': {
        const target = resolveInRepo(path, href);
        if (target === undefined) break;
        if (target === path) scrollTo(fragmentOf(href));
        else openFile?.(target);
        break;
      }
      default: break;
    }
  };

  return (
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
        // markdown-it with html:false escapes every tag the file holds (markdown/render.ts).
        : <article className="md-body preview-foreign" dangerouslySetInnerHTML={{ __html: html }} />}
    </div>
  );
}
