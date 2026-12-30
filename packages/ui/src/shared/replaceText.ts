/**
 * Puts `text` in place of all a field holds as one edit of the browser's own,
 * so its undo brings back what was there: setting the value from script leaves
 * nothing to undo. False where the browser made no such edit. Never call it
 * while React renders or runs effects: React then writes the field's old value
 * back from script, and undo returns a mix of the two.
 */
export function replaceText(field: HTMLTextAreaElement, text: string): boolean {
  if (typeof document.execCommand !== 'function') return false;
  field.focus();
  field.select();
  return document.execCommand('insertText', false, text);
}
