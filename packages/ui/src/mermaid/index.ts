import { sanitizeMermaidSvg } from './sanitize';

export interface RenderMermaidOptions {
  dark: boolean;
}

type MermaidModule = typeof import('mermaid')['default'];

let mermaidPromise: Promise<MermaidModule> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let nextRenderId = 0;

function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((mod) => mod.default);
    // A failed chunk load must not disable every later diagram.
    mermaidPromise.catch(() => { mermaidPromise = null; });
  }
  return mermaidPromise;
}

function cleanupStrayMermaidElements(renderId: string): void {
  if (typeof document === 'undefined' || !document.body) return;
  for (const id of [renderId, `d${renderId}`]) {
    document.getElementById(id)?.remove();
  }
  for (const el of Array.from(document.body.querySelectorAll('[id^="dmermaid-ow-"], svg[aria-roledescription="error"]'))) {
    if (el.parentElement === document.body) {
      el.remove();
    }
  }
}

/**
 * Lazily load Mermaid, serialize concurrent renders against its shared global
 * configuration, and return a strictly sanitized inline SVG string.
 */
export function renderMermaid(source: string, options: RenderMermaidOptions): Promise<string> {
  const run = async (): Promise<string> => {
    const mermaid = await loadMermaid();
    const renderId = `mermaid-ow-${++nextRenderId}`;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      maxEdges: 500,
      limits: { maxNodes: 1000, maxOutputLength: 500_000 },
      suppressErrorRendering: true,
      theme: options.dark ? 'dark' : 'default',
    });
    try {
      const result = await mermaid.render(renderId, source);
      const sanitized = sanitizeMermaidSvg(result.svg);
      if (!sanitized) {
        throw new Error('Mermaid produced an empty or invalid SVG');
      }
      return sanitized;
    } finally {
      cleanupStrayMermaidElements(renderId);
    }
  };

  // Chain onto the shared queue so concurrent callers never race on mermaid's
  // global theme/config state, while preserving rejection for the failing caller.
  const next = renderQueue.then(run, run);
  renderQueue = next.then(() => undefined, () => undefined);
  return next;
}

export { sanitizeMermaidSvg } from './sanitize';
