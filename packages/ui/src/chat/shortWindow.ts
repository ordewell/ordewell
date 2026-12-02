import { useEffect, useState } from 'react';

/**
 * Below this height an open setup panel and the empty conversation's heading
 * do not both fit the planner tab: at 1280×800 the setup's planner and runner
 * blocks pushed "What would you like to build?" under the composer.
 */
export const SHORT_WINDOW_QUERY = '(max-height: 899px)';

const query = (): MediaQueryList | undefined =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(SHORT_WINDOW_QUERY) : undefined;

/** Whether the window is that short, following it as it is resized. */
export function useShortWindow(): boolean {
  const [short, setShort] = useState(() => query()?.matches ?? false);
  useEffect(() => {
    const list = query();
    if (!list) return undefined;
    const changed = (event: { matches: boolean }): void => setShort(event.matches);
    list.addEventListener('change', changed);
    return () => list.removeEventListener('change', changed);
  }, []);
  return short;
}
