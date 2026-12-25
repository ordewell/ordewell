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
  show(inner?: { title: string; back: () => void }, place?: string): void {
    this.back = inner?.back ?? null;
    void this.bridge.screen(inner?.title, place).catch(() => undefined);
  }

  /** The app's back button, or its swipe from the edge. */
  readonly goBack = (): void => {
    // The app's button takes no focus from the page: a box being typed in is left first, so what is in it is sent.
    (document.activeElement as HTMLElement | null)?.blur();
    this.back?.();
  };
}

/** The most bytes of a title the app takes (SessionWebView.swift). */
const TITLE_BYTES = 200;

/** A title for the app's bar, which draws as much of it as fits: one past what the app takes would be refused whole. */
export function barTitle(title: string): string {
  const bytes = (text: string): number => new TextEncoder().encode(text).length;
  if (bytes(title) <= TITLE_BYTES) return title;
  let cut = '';
  for (const letter of title) {
    if (bytes(`${cut}${letter}…`) > TITLE_BYTES) break;
    cut += letter;
  }
  return `${cut}…`;
}

/** Says where the page is each time that changes; nothing while `shown` is false, since the app covers a page with nothing to show. */
export function useScreen(navigation: PhoneNavigation, shown: boolean, title?: string, back?: () => void, place?: string): void {
  useEffect(() => {
    if (shown) navigation.show(title !== undefined && back ? { title, back } : undefined, place);
  }, [navigation, shown, title, back, place]);
}
