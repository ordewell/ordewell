import { copyText } from '../shared/copyText';

/*
 * Two tools on every rendered code block: copy its text, and wrap its lines
 * instead of scrolling sideways, offered only where a line is wider than the
 * block. They are plain markup, not React, so the same tree serves the chat's
 * patched HTML (MarkdownContent) and a host's own rendered Markdown. Wrapping
 * is a checkbox the stylesheet reads (`:has`), and nothing remembers it once
 * the block is drawn anew.
 */

const BLOCK_CLASS = 'code-block';
const TOOLS_CLASS = 'code-tools';
const COPIED_MS = 1500;
/** Longer: it asks for something to be done. */
const REFUSED_MS = 4000;

const svg = (body: string): string =>
  `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

// lucide's copy, check and text-wrap, the set the rest of the UI draws with.
const COPY_ICON = svg('<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>');
const CHECK_ICON = svg('<path d="M20 6 9 17l-5-5"/>');
const WRAP_ICON = svg('<path d="m16 16-2 2 2 2"/><path d="M3 12h15a3 3 0 1 1 0 6h-4"/><path d="M3 18h7"/><path d="M3 6h18"/>');

const TOOLS_HTML = `<button type="button" class="code-tool code-copy" aria-label="Copy to clipboard" data-tip="Copy to clipboard"><span class="code-copy-idle">${COPY_ICON}</span><span class="code-copy-done">${CHECK_ICON}</span></button>`
  + `<label class="code-tool code-wrap" data-tip="Wrap lines"><input type="checkbox" aria-label="Wrap lines">${WRAP_ICON}</label>`
  + '<span class="code-tool-status" aria-live="polite"></span>';

/** A block's tools: the same markup in every block, so what one shows is the page's to keep. */
export function isCodeTools(element: Element): boolean {
  return element.classList.contains(TOOLS_CLASS);
}

/** Put each `<pre>` under `root` in a block with its tools, but for those `skip` names (a diagram's source, say). */
export function addCodeTools(root: ParentNode, skip?: (pre: HTMLPreElement) => boolean): void {
  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    if (pre.parentElement?.classList.contains(BLOCK_CLASS) || skip?.(pre)) continue;
    const doc = pre.ownerDocument;
    const block = doc.createElement('div');
    block.className = BLOCK_CLASS;
    const tools = doc.createElement('div');
    tools.className = TOOLS_CLASS;
    tools.innerHTML = TOOLS_HTML;
    pre.replaceWith(block);
    block.append(tools, pre);
  }
}

/**
 * Mark each block under `root` that has a line wider than itself, which is
 * where its wrap tool is drawn: as it is now, and whenever its size changes.
 * Call it again once the blocks are redrawn; the result stops it.
 */
export function watchCodeWidths(root: ParentNode): () => void {
  if (typeof ResizeObserver === 'undefined') return () => undefined;
  const observer = new ResizeObserver((entries) => {
    // All read before any is written, so a long reply is laid out once.
    const seen = entries.map(({ target }) => [target.parentElement, target.scrollWidth > target.clientWidth] as const);
    for (const [block, wide] of seen) block?.toggleAttribute('data-wide', wide);
  });
  for (const pre of Array.from(root.querySelectorAll(`.${BLOCK_CLASS} > pre`))) observer.observe(pre);
  return () => observer.disconnect();
}

/** The text of an element as it reads, a `<br>` of a file's own HTML included. */
function plainText(element: Element): string {
  const copy = element.cloneNode(true) as Element;
  for (const br of Array.from(copy.querySelectorAll('br'))) br.replaceWith('\n');
  return copy.textContent ?? '';
}

const markTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

function mark(button: Element, copied: boolean): void {
  const status = button.parentElement?.querySelector('.code-tool-status');
  clearTimeout(markTimers.get(button));
  button.toggleAttribute('data-copied', copied);
  button.toggleAttribute('data-refused', !copied);
  if (status) status.textContent = copied ? 'Copied' : 'Select it to copy';
  markTimers.set(button, setTimeout(() => {
    button.removeAttribute('data-copied');
    button.removeAttribute('data-refused');
    if (status) status.textContent = '';
  }, copied ? COPIED_MS : REFUSED_MS));
}

/**
 * Copy the block whose copy button `target` is in, and say whether the click
 * was that button's. `textOf` answers for a code element a host recolours and
 * keeps the source of elsewhere. The trailing newline markdown-it leaves in
 * every fence is not copied.
 */
export function copyCodeBlock(target: Element, textOf?: (code: Element) => string | undefined): boolean {
  const button = target.closest('.code-copy');
  const pre = button?.closest(`.${BLOCK_CLASS}`)?.querySelector(':scope > pre');
  if (!button || !pre) return false;
  // A fence is a <code> and nothing else; a file's own <pre> may hold more beside it.
  const only = pre.firstElementChild;
  const code = only?.localName === 'code' && only.textContent === pre.textContent ? only : pre;
  mark(button, copyText((textOf?.(code) ?? plainText(code)).replace(/\n$/, '')));
  return true;
}
