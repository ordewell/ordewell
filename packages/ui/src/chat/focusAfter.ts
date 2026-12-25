import { useLayoutEffect, type RefObject } from 'react';

/**
 * A control that goes away with what it acted on leaves the focus on the first
 * of `places` still on the page, never on `<body>`. They are found as it is
 * drawn, since it is off the page by the time it lets go.
 */
export function useFocusAfter(own: RefObject<HTMLElement>, places: (own: HTMLElement) => readonly (HTMLElement | null | undefined)[]): void {
  useLayoutEffect(() => {
    const control = own.current;
    if (!control) return undefined;
    const next = places(control);
    return () => {
      if (document.activeElement === control) queueMicrotask(() => next.find((place) => place?.isConnected)?.focus());
    };
  }, []);
}
