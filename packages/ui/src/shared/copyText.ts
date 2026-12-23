/**
 * Puts `text` on the clipboard from a click, and says whether it got there.
 * Not `navigator.clipboard`: a desktop window refuses it every web permission,
 * while the copy command needs only the click and works in a VS Code webview
 * too. Focus goes back to what had it, the button that was pressed.
 */
export function copyText(text: string): boolean {
  if (typeof document.execCommand !== 'function') return false;
  const focused = document.activeElement;
  const holder = document.createElement('textarea');
  holder.value = text;
  holder.style.cssText = 'position:fixed;opacity:0';
  document.body.append(holder);
  holder.focus({ preventScroll: true });
  holder.select();
  try {
    return document.execCommand('copy');
  } finally {
    holder.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}
