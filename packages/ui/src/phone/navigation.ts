import { useEffect } from 'react';
import type { PhoneBridge } from './bridge';

/**
 * Where the page is, for the app that draws the title and the way back: the
 * session itself, or a screen inside it. So a task has one way back, the
 * system's, and it leads to the session and not out of it.
 */
export class PhoneNavigation {
  private back: (() => void) | null = null;

  constructor(private readonly bridge: Pick<PhoneBridge, 'screen'>) {}

  /** The session's own screen with no `inner`. */
  show(inner?: { title: string; back: () => void }): void {
    this.back = inner?.back ?? null;
    void this.bridge.screen(inner?.title).catch(() => undefined);
  }

  /** The app's back button, or its swipe from the edge. */
  readonly goBack = (): void => {
    // The app's button takes no focus from the page: a box being typed in is left first, so what is in it is sent.
    (document.activeElement as HTMLElement | null)?.blur();
    this.back?.();
  };
}

/** Says where the page is each time that changes; nothing while `shown` is false, since the app covers a page with nothing to show. */
export function useScreen(navigation: PhoneNavigation, shown: boolean, title?: string, back?: () => void): void {
  useEffect(() => {
    if (shown) navigation.show(title !== undefined && back ? { title, back } : undefined);
  }, [navigation, shown, title, back]);
}
