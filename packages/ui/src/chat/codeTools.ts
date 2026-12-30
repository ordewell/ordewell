import { copyText } from '../shared/copyText';

/*
 * Two tools on every rendered code block: copy its text, and wrap its lines
 * instead of scrolling sideways. They are plain markup, not React, so the same
 * tree serves the chat's patched HTML (MarkdownContent) and a host's own
 * rendered Markdown. Wrapping is a checkbox the stylesheet reads (`:has`):
 * its checked state is a property, not an attribute, so a streamed reply
 * patching the block's attributes leaves it as the user set it, and nothing
 * remembers it once the block is drawn anew.
 */

const BLOCK_CLASS = 'code-block';
const COPIED_MS = 1500;

const svg = (body: string): string =>
  `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

// lucide's copy, check and text-wrap, the set the rest of the UI draws with.
const COPY_ICON = svg('<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>');
const CHECK_ICON = svg('<path d="M20 6 9 17l-5-5"/>');
const WRAP_ICON = svg('<path d="m16 16-2 2 2 2"/><path d="M3 12h15a3 3 0 1 1 0 6h-4"/><path d="M3 18h7"/><path d="M3 6h18"/>');

const TOOLS_HTML = `<button type="button" class="code-tool code-copy" aria-label="Copy to clipboard" data-tip="Copy to clipboard"><span class="code-copy-idle">${COPY_ICON}</span><span class="code-copy-done">${CHECK_ICON}</span></button>`
  + `<label class="code-tool code-wrap" data-tip="Wrap lines"><input type="checkbox" aria-label="Wrap lines">${WRAP_ICON}</label>`;

/** Put each `<pre>` under `root` in a block with its tools, but for those `skip` names (a diagram's source, say). */
export function addCodeTools(root: ParentNode, skip?: (pre: HTMLPreElement) => boolean): void {
  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    if (pre.parentElement?.classList.contains(BLOCK_CLASS) || skip?.(pre)) continue;
    const doc = pre.ownerDocument;
    const block = doc.createElement('div');
    block.className = BLOCK_CLASS;
    const tools = doc.createElement('div');
    tools.className = 'code-tools';
    tools.innerHTML = TOOLS_HTML;
    pre.replaceWith(block);
    block.append(tools, pre);
  }
}

const copiedTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

/**
 * Copy the block whose copy button `target` is in, and say whether the click
 * was that button's. `textOf` reads the code element, for a host that recolours
 * it and keeps its source elsewhere. The trailing newline markdown-it leaves
 * in every fence is not copied.
 */
export function copyCodeBlock(target: Element, textOf: (code: Element) => string = (code) => code.textContent ?? ''): boolean {
  const button = target.closest('.code-copy');
  const pre = button?.closest(`.${BLOCK_CLASS}`)?.querySelector('pre');
  if (!button || !pre) return false;
  if (!copyText(textOf(pre.querySelector('code') ?? pre).replace(/\n$/, ''))) return true;
  button.setAttribute('data-copied', '');
  clearTimeout(copiedTimers.get(button));
  copiedTimers.set(button, setTimeout(() => button.removeAttribute('data-copied'), COPIED_MS));
  return true;
}
