/**
 * Keeps the field being typed in, and the form it is part of, above the
 * keyboard. That takes the foot of the view once a field has the focus, and
 * iOS moves nothing for it here: the page is held in place
 * (SessionWebView.swift). Returns the undo.
 */
export function keepFieldInSight(): () => void {
  const show = (): void => {
    const field = document.activeElement;
    if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) return;
    // Its buttons too where they fit; the field itself in any case.
    field.closest('form')?.scrollIntoView({ block: 'nearest' });
    field.scrollIntoView({ block: 'nearest' });
  };
  // With the keyboard up already there is no resize to wait for.
  document.addEventListener('focusin', show);
  window.addEventListener('resize', show);
  return () => {
    document.removeEventListener('focusin', show);
    window.removeEventListener('resize', show);
  };
}
