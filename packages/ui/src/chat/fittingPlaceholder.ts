import { useLayoutEffect, useState, type RefObject } from 'react';

/** Says in an empty field that `/` offers something there. */
export const MESSAGE_OR_COMMANDS = 'Message, or / for commands';

/** `long` where the field draws all of it on one line, else `short`: a placeholder is cut at the field's edge, in the middle of a word. */
export function useFittingPlaceholder(field: RefObject<HTMLTextAreaElement>, long: string | undefined, short: string): string {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const el = field.current;
    if (!el || long === undefined) return undefined;
    const measure = (): void => {
      // A field on a view that is not shown has no width to go by.
      if (el.clientWidth === 0) return;
      const { font, letterSpacing, paddingInlineStart, paddingInlineEnd } = getComputedStyle(el);
      const drawn = document.createElement('span');
      drawn.textContent = long;
      drawn.setAttribute('aria-hidden', 'true');
      Object.assign(drawn.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'nowrap', font, letterSpacing });
      document.body.append(drawn);
      const { width } = drawn.getBoundingClientRect();
      drawn.remove();
      setFits(width <= el.clientWidth - (parseFloat(paddingInlineStart) || 0) - (parseFloat(paddingInlineEnd) || 0));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [field, long]);
  return long !== undefined && fits ? long : short;
}
