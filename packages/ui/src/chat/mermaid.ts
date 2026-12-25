import { createContext, useEffect, useState } from 'react';

export type MermaidRenderer = (source: string, options: { dark: boolean }) => Promise<string>;

/**
 * Renders Mermaid diagram source to a sanitized inline SVG string. Hosts that
 * bundle `@ordewell/ui/mermaid` (Desktop, VS Code) supply a renderer here;
 * hosts that omit Mermaid (the iOS phone bundle) leave it `null`, so fenced
 * `mermaid` blocks stay plain `<pre><code>` blocks.
 */
export const MermaidContext = createContext<MermaidRenderer | null>(null);

const MAX_CACHE_ENTRIES = 200;
const svgCacheByRenderer = new WeakMap<MermaidRenderer, Map<string, string>>();

function cacheKey(source: string, dark: boolean): string {
  return `${dark ? '1' : '0'}:${source}`;
}

export function getCachedMermaidSvg(renderer: MermaidRenderer, source: string, dark: boolean): string | undefined {
  const map = svgCacheByRenderer.get(renderer);
  if (!map) return undefined;
  const key = cacheKey(source, dark);
  const hit = map.get(key);
  if (hit !== undefined) {
    // Refresh insertion order for simple LRU eviction.
    map.delete(key);
    map.set(key, hit);
  }
  return hit;
}

export function setCachedMermaidSvg(renderer: MermaidRenderer, source: string, dark: boolean, svg: string): void {
  let map = svgCacheByRenderer.get(renderer);
  if (!map) {
    map = new Map<string, string>();
    svgCacheByRenderer.set(renderer, map);
  }
  const key = cacheKey(source, dark);
  map.delete(key);
  map.set(key, svg);
  if (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/**
 * Detect whether the current host surface is in dark mode. VS Code webviews
 * signal theme via `body.vscode-*` classes (which may differ from OS scheme);
 * Desktop and browser hosts follow `prefers-color-scheme: dark`.
 */
export function detectDarkTheme(): boolean {
  if (typeof document !== 'undefined' && document.body) {
    const classes = document.body.classList;
    if (classes.contains('vscode-light') || classes.contains('vscode-high-contrast-light')) {
      return false;
    }
    if (classes.contains('vscode-dark') || classes.contains('vscode-high-contrast')) {
      return true;
    }
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

/** Subscribe to both `prefers-color-scheme` and VS Code body theme class updates. */
export function useDarkTheme(override?: boolean): boolean {
  const [detected, setDetected] = useState<boolean>(() => override ?? detectDarkTheme());

  useEffect(() => {
    if (override !== undefined) {
      setDetected(override);
      return;
    }
    const update = () => setDetected(detectDarkTheme());
    update();

    const cleanups: Array<() => void> = [];
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', update);
        cleanups.push(() => mql.removeEventListener('change', update));
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(update);
        cleanups.push(() => mql.removeListener(update));
      }
    }
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.body) {
      const observer = new MutationObserver(update);
      observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
      cleanups.push(() => observer.disconnect());
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [override]);

  return override ?? detected;
}
