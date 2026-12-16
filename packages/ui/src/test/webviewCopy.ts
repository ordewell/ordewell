import { fireEvent } from '@testing-library/react';

/*
 * Regression: Cmd+C / Ctrl+C of a mouse selection in a webview, routed the way
 * VS Code's desktop (Electron) webview routes it.
 *
 * In VS Code the webview is not the top frame. The webview host page
 * (vs/workbench/contrib/webview/browser/pre/index.html) listens for keydown on
 * the webview's window and, on Electron, preventDefaults every copy chord, so
 * Chromium's own copy never runs. It forwards the key to the workbench as
 * `did-keydown`; the workbench's Copy action calls webview.copy(), which posts
 * `execCommand('copy')` back to that page, and the page runs
 * contentDocument.execCommand('copy') on the webview document.
 *
 * installGuest below is that page's code, copied from the VS Code builds in
 * packages/vscode/.vscode-test (1.142.0 and 1.143.1), with contentDocument =
 * this document. The only difference between the two builds' pre/index.html is
 * 1.143's focus restore before execCommand: it refocuses the last-focused
 * element when focus sits on <body>, which in a surface with a composer is the
 * composer textarea.
 *
 * What jsdom cannot do, and is modelled here (labelled MODEL), so a pass is not
 * a native VS Code or OS-clipboard result:
 *  - a mousedown's default focus move (Chromium focuses the nearest focusable
 *    ancestor, or else leaves focus on <body>);
 *  - what Chromium's execCommand('copy') writes: the frame selection, which
 *    lives inside a text control while that control is focused.
 * The clipboard is a variable, not the pasteboard. Native verification is a
 * manual step in a VS Code >= 1.143 webview.
 *
 * The contracts are behavioural: the selected text survives to the routed copy
 * and is what gets copied, and the copy does not hand focus to an editable
 * control.
 */

export type Guest = { detach(): void; workbenchCopies: number };

export function installGuest(version: '1.142.0' | '1.143.1'): Guest {
  const contentWindow = window;
  const contentDocument = document;
  const onElectron = true;
  const guest: Guest = { detach: () => {}, workbenchCopies: 0 };

  // pre/index.html (both builds), isCopyPasteOrCut
  function isCopyPasteOrCut(e: KeyboardEvent): boolean {
    const hasMeta = e.ctrlKey || e.metaKey;
    const shiftInsert = e.shiftKey && e.keyCode === 45;
    return (hasMeta && [67, 86, 88].includes(e.keyCode)) || shiftInsert;
  }

  // 1.143.1 pre/index.html:955, 1136-1141
  const lastFocusedElements = new WeakMap<Document, HTMLElement>();
  const onFocusin = () => {
    const focused = contentDocument.activeElement as HTMLElement | null;
    if (focused && focused !== contentDocument.body && focused !== contentDocument.documentElement) {
      lastFocusedElements.set(contentDocument, focused);
    }
  };

  // 1.142.0 pre/index.html:1271-1277; 1.143.1 pre/index.html:1280-1292
  const onExecCommand = (data: string) => {
    if (version === '1.142.0') {
      contentDocument.execCommand(data);
      return;
    }
    const lastFocused = lastFocusedElements.get(contentDocument);
    if ((contentDocument.activeElement === contentDocument.body || contentDocument.activeElement === contentDocument.documentElement)
      && lastFocused?.isConnected && lastFocused.ownerDocument === contentDocument) {
      lastFocused.focus({ preventScroll: true });
    }
    contentDocument.execCommand(data);
  };

  // The workbench end of did-keydown: Cmd+C (macOS) / Ctrl+C (Windows, Linux)
  // resolves to the Copy action, whose webview implementation is
  // `webview.copy()` -> `this._send("execCommand", "copy")`.
  const workbench = (channel: string, data: { keyCode: number; metaKey: boolean; ctrlKey: boolean }) => {
    if (channel === 'did-keydown' && data.keyCode === 67 && (data.metaKey || data.ctrlKey)) {
      guest.workbenchCopies++;
      onExecCommand('copy');
    }
  };

  // pre/index.html:603-623 handleInnerKeydown (the Electron branch)
  const handleInnerKeydown = (e: KeyboardEvent) => {
    if (isCopyPasteOrCut(e)) {
      if (onElectron) e.preventDefault();
      else return;
    }
    workbench('did-keydown', { keyCode: e.keyCode, metaKey: e.metaKey, ctrlKey: e.ctrlKey });
  };

  if (version === '1.143.1') contentWindow.addEventListener('focusin', onFocusin);
  contentWindow.addEventListener('keydown', handleInnerKeydown);
  guest.detach = () => {
    contentWindow.removeEventListener('focusin', onFocusin);
    contentWindow.removeEventListener('keydown', handleInnerKeydown);
  };
  return guest;
}

export type Copy = { active: Element | null; clipboard?: string };
export type CopyModel = { copied: Copy[] };

/** MODEL: what Chromium's execCommand('copy') would put on the clipboard. */
export function installExecCommand(): CopyModel {
  const model: CopyModel = { copied: [] };
  document.execCommand = ((command: string) => {
    if (command !== 'copy') return false;
    const active = document.activeElement;
    const text = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement
      ? active.value.slice(active.selectionStart ?? 0, active.selectionEnd ?? 0)
      : window.getSelection()?.toString() ?? '';
    const copy: Copy = { active };
    if (text) copy.clipboard = text;
    model.copied.push(copy);
    return true;
  }) as typeof document.execCommand;
  return model;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex], [contenteditable="true"], [contenteditable=""]';

/**
 * A mouse drag over `node`'s text, in browser order: pointerdown, mousedown
 * (then MODEL focus move, unless a handler prevented it), the range,
 * pointerup, mouseup. A handler that moves focus on pointerdown or mousedown
 * therefore runs before the default focus move, as in a browser.
 */
export function mouseSelect(node: Node, start = 0, end = node.textContent?.length ?? 0): string {
  const target = (node.nodeType === Node.TEXT_NODE ? node.parentElement : node) as HTMLElement;
  const down = { button: 0, buttons: 1, detail: 1, pointerType: 'mouse' };
  fireEvent.pointerDown(target, down);
  if (fireEvent.mouseDown(target, down)) {
    const focusable = target.closest<HTMLElement>(FOCUSABLE);
    if (focusable) focusable.focus();
    else (document.activeElement as HTMLElement | null)?.blur();
  }
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent.pointerUp(target, { ...down, buttons: 0 });
  fireEvent.mouseUp(target, { ...down, buttons: 0 });
  return selection.toString();
}

export const CHORDS = [
  ['Cmd+C (macOS)', { key: 'c', code: 'KeyC', keyCode: 67, metaKey: true }],
  ['Ctrl+C (Windows/Linux)', { key: 'c', code: 'KeyC', keyCode: 67, ctrlKey: true }],
] as const;

export function press(init: (typeof CHORDS)[number][1]): boolean {
  const target = document.activeElement ?? document.body;
  const notPrevented = fireEvent.keyDown(target, init);
  fireEvent.keyUp(target, init);
  return notPrevented;
}

export function firstText(el: Element | null): Text {
  const walker = document.createTreeWalker(el!, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
  });
  return walker.nextNode() as Text;
}

export const isEditable = (el: Element | null): boolean =>
  el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
  || (el !== null && ['', 'true'].includes(el.closest('[contenteditable]')?.getAttribute('contenteditable') ?? 'false'));
