import React, { useContext, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { OpenLinkContext } from '../openLink';
import { MermaidContext } from '../mermaid';
import { addCodeTools, copyCodeBlock, isCodeTools, watchCodeWidths } from '../codeTools';
import MermaidDiagram from './MermaidDiagram';

/*
 * Markdown HTML that updates in place. A streamed reply is re-rendered on every
 * delta, and assigning `innerHTML` (what `dangerouslySetInnerHTML` does) throws
 * away every node, collapsing a selection anchored in any of them. Here the new
 * HTML is parsed inertly and the live DOM is patched toward it, so a node whose
 * content did not change is never touched and a text node that only grew is
 * extended at its end, which leaves a range inside it alone.
 *
 * When a host provides `MermaidContext`, each `pre > code.language-mermaid`
 * block becomes a dedicated `.mermaid-slot` element preserved across patches,
 * and React portals a `MermaidDiagram` into it so streamed prose updates never
 * wipe or flicker an already-rendered diagram. Every other `<pre>` gets its
 * copy and wrap tools (codeTools.ts) before the patch, so they are part of the
 * HTML the live DOM is patched toward and never torn out by it.
 */

const SLOT_ATTR = 'data-mermaid-slot';
const STREAM_DEBOUNCE_MS = 250;

interface MermaidSlot {
  key: string;
  element: HTMLElement;
  source: string;
  maybeIncomplete: boolean;
}

/** Make `live` hold `next`'s text by changing only the span between their common prefix and suffix. */
function patchText(live: CharacterData, next: string): void {
  const old = live.data;
  if (old === next) return;
  let start = 0;
  const shortest = Math.min(old.length, next.length);
  while (start < shortest && old.charCodeAt(start) === next.charCodeAt(start)) start++;
  let end = 0;
  while (end < shortest - start && old.charCodeAt(old.length - 1 - end) === next.charCodeAt(next.length - 1 - end)) end++;
  live.replaceData(start, old.length - start - end, next.slice(start, next.length - end));
}

function isMermaidSlot(node: Node): node is Element {
  return node.nodeType === Node.ELEMENT_NODE && (node as Element).hasAttribute(SLOT_ATTR);
}

function sameKind(a: Node, b: Node): boolean {
  if (a.nodeType !== b.nodeType) return false;
  if (a.nodeType !== Node.ELEMENT_NODE) return true;
  const ea = a as Element;
  const eb = b as Element;
  if (ea.localName !== eb.localName) return false;
  return ea.hasAttribute(SLOT_ATTR) === eb.hasAttribute(SLOT_ATTR) && isCodeTools(ea) === isCodeTools(eb);
}

function patchAttributes(live: Element, next: Element): void {
  for (const { name } of Array.from(live.attributes)) {
    if (!next.hasAttribute(name)) live.removeAttribute(name);
  }
  for (const { name, value } of Array.from(next.attributes)) {
    if (live.getAttribute(name) !== value) live.setAttribute(name, value);
  }
}

/** Bring the children of `live` to those of `next`, keeping each live node that can stand for its counterpart. */
function patchChildren(live: Node, next: Node): void {
  const wanted = Array.from(next.childNodes);
  const have = Array.from(live.childNodes);
  wanted.forEach((node, i) => {
    const existing = have[i];
    if (!existing) {
      live.appendChild(node);
    } else if (!sameKind(existing, node)) {
      live.replaceChild(node, existing);
    } else if (existing.nodeType === Node.ELEMENT_NODE) {
      // What a code block's tools show, a copy just made or a ticked wrap box, is the live tree's.
      if (isCodeTools(existing as Element)) return;
      patchAttributes(existing as Element, node as Element);
      // React owns the portal children inside a Mermaid slot; never wipe them while patching surrounding prose.
      if (!isMermaidSlot(existing)) {
        patchChildren(existing, node);
      }
    } else if (existing.nodeType === Node.TEXT_NODE || existing.nodeType === Node.COMMENT_NODE) {
      patchText(existing as CharacterData, (node as CharacterData).data);
    }
  });
  for (const stale of have.slice(wanted.length)) live.removeChild(stale);
}

/** True when nothing follows `el` within `root`, so a streaming fenced block may still be open. */
function isAtTrailingEdge(el: Element, root: Node): boolean {
  let cur: Element | null = el;
  while (cur && cur !== root) {
    if (cur.nextElementSibling) return false;
    cur = cur.parentElement;
  }
  return true;
}

interface ExtractedMermaid {
  key: string;
  source: string;
  maybeIncomplete: boolean;
}

function extractMermaidSlots(fragment: DocumentFragment, streaming: boolean): ExtractedMermaid[] {
  const extracted: ExtractedMermaid[] = [];
  const pres = Array.from(fragment.querySelectorAll('pre'));
  for (const pre of pres) {
    if (pre.children.length !== 1) continue;
    const code = pre.firstElementChild;
    if (!code || code.localName !== 'code' || !Array.from(code.classList).some((name) => name.toLowerCase() === 'language-mermaid')) continue;
    const key = String(extracted.length);
    const source = (code.textContent ?? '').replace(/\n$/, '');
    const slot = document.createElement('div');
    slot.className = 'mermaid-slot';
    slot.setAttribute(SLOT_ATTR, key);
    pre.replaceWith(slot);
    extracted.push({
      key,
      source,
      maybeIncomplete: streaming && isAtTrailingEdge(slot, fragment),
    });
  }
  return extracted;
}

function sameSlots(a: readonly MermaidSlot[], b: readonly MermaidSlot[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].key !== b[i].key
      || a[i].element !== b[i].element
      || a[i].source !== b[i].source
      || a[i].maybeIncomplete !== b[i].maybeIncomplete
    ) {
      return false;
    }
  }
  return true;
}

export default function MarkdownContent({
  html,
  className,
  streaming = false,
}: {
  html: string;
  className?: string;
  streaming?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const openLink = useContext(OpenLinkContext);
  const mermaidRenderer = useContext(MermaidContext);
  const [slots, setSlots] = useState<MermaidSlot[]>([]);

  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    // A template's content is inert: nothing in it loads or runs until it is adopted.
    const next = document.createElement('template');
    next.innerHTML = html;
    const extracted = mermaidRenderer ? extractMermaidSlots(next.content, streaming) : [];
    addCodeTools(next.content);
    patchChildren(host, next.content);
    const unwatch = watchCodeWidths(host);

    if (extracted.length === 0) {
      setSlots((prev) => (prev.length === 0 ? prev : []));
      return unwatch;
    }

    const liveSlots = host.querySelectorAll<HTMLElement>(`[${SLOT_ATTR}]`);
    const nextSlots: MermaidSlot[] = [];
    for (let i = 0; i < extracted.length; i++) {
      const element = liveSlots[i];
      if (!element) continue;
      nextSlots.push({
        key: extracted[i].key,
        element,
        source: extracted[i].source,
        maybeIncomplete: extracted[i].maybeIncomplete,
      });
    }
    setSlots((prev) => (sameSlots(prev, nextSlots) ? prev : nextSlots));
    return unwatch;
  }, [html, mermaidRenderer, streaming]);

  // Desktop blocks in-page navigation, so a left click on a rendered link
  // otherwise goes nowhere (#444); route it through the host's bridge instead.
  // VS Code's own webview shell already opens a clicked link itself, so it
  // supplies no provider here (see openLink.ts) — without one, leave the
  // click alone and let that native handling run, rather than opening it twice.
  // Right-click, selection and copy are untouched: only the anchor's own click fires this.
  const onClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (copyCodeBlock(target)) return;
    if (!openLink) return;
    if (target.closest(`[${SLOT_ATTR}]`)) return;
    const link = target.closest('a[href]');
    if (!link) return;
    event.preventDefault();
    openLink(link.getAttribute('href')!);
  };

  return (
    <>
      <div ref={ref} className={className} onClick={onClick} />
      {mermaidRenderer && slots.map((slot) => createPortal(
        <MermaidDiagram
          source={slot.source}
          debounceMs={slot.maybeIncomplete ? STREAM_DEBOUNCE_MS : 0}
          incomplete={slot.maybeIncomplete}
        />,
        slot.element,
        slot.key,
      ))}
    </>
  );
}
