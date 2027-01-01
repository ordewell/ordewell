/**
 * The image slots of a rendered document (render.ts, slotFor): which picture
 * a slot shows, and how it shows it. A slot is a <span class="md-image">
 * holding its alt text, and its state is `data-md-state`:
 *
 * - none yet: its bytes are being read;
 * - `loaded`: an <img> drawn from a blob: URL;
 * - `remote`: an http(s) picture the user has not asked to load; `data-md-remote` holds its URL;
 * - `missing`: nothing to show, with why.
 *
 * Only ever a blob: URL becomes an <img>'s src: a relative src would be
 * fetched from the app's own origin, and a remote one from the network.
 */

interface Source { media: string; srcset: string }

/**
 * Whether a <source>'s media query holds. `prefers-color-scheme` is the app's
 * own theme: main sets nativeTheme.themeSource from the user's choice, which
 * the page's prefers-color-scheme follows (frame/themePref.ts). Any other
 * query is not evaluated and does not hold, so the <img> is shown instead.
 */
export function mediaMatches(media: string, dark: boolean): boolean {
  const query = media.trim().toLowerCase().replace(/\s+/g, '');
  if (query === '' || query === 'all') return true;
  const scheme = /^(?:(?:all|screen)and)?\(prefers-color-scheme:(dark|light)\)$/.exec(query)?.[1];
  return scheme === undefined ? false : (scheme === 'dark') === dark;
}

/** A srcset's candidate, as a browser reads it: a URL up to the next space, commas in it and all, then its descriptor. A comma that ends the URL ends the candidate. */
const CANDIDATE = /([^\s,]\S*)(?:(?<!,)\s+([^,]*))?/g;

/** One URL of a srcset: the smallest density that covers the screen's, else the densest; the widest of width candidates. */
export function pickCandidate(srcset: string, pixelRatio = 1): string | undefined {
  const candidates = [...srcset.matchAll(CANDIDATE)].map(([, url = '', described = '']) => {
    const descriptor = described.split(/\s+/)[0] || '1x';
    const amount = Number.parseFloat(descriptor);
    // The lookbehind: `,+$` alone starts over at every comma of a long run inside the URL.
    return { url: url.replace(/(?<!,),+$/, ''), density: descriptor.endsWith('x') ? amount : Number.NaN, width: descriptor.endsWith('w') ? amount : Number.NaN };
  });
  if (candidates.length === 0) return undefined;
  const widths = candidates.filter((candidate) => !Number.isNaN(candidate.width));
  if (widths.length > 0) return widths.reduce((wide, candidate) => (candidate.width > wide.width ? candidate : wide)).url;
  const dense = candidates.filter((candidate) => !Number.isNaN(candidate.density)).sort((a, b) => a.density - b.density);
  return (dense.find((candidate) => candidate.density >= pixelRatio) ?? dense.at(-1) ?? candidates[0])?.url;
}

/** The URL a slot shows in this theme: the first <source> whose media holds, else its <img>'s srcset or src. */
export function chosenSource(slot: HTMLElement, dark: boolean, pixelRatio = 1): string {
  let sources: Source[] = [];
  try { sources = JSON.parse(slot.dataset.mdSources ?? '[]') as Source[]; } catch { sources = []; }
  for (const source of sources) {
    if (!mediaMatches(source.media, dark)) continue;
    const url = pickCandidate(source.srcset, pixelRatio);
    if (url !== undefined) return url;
  }
  const src = slot.dataset.mdSrc ?? '';
  const srcset = slot.dataset.mdSrcset;
  return (srcset ? pickCandidate(src ? `${src} 1x, ${srcset}` : srcset, pixelRatio) : undefined) ?? src;
}

function altOf(slot: HTMLElement): string {
  return slot.dataset.mdAlt ?? '';
}

/** A picture the document names but the preview does not draw: its alt text, and why. */
export function leaveAsText(slot: HTMLElement, state: 'remote' | 'missing', note: string): void {
  slot.dataset.mdState = state;
  const noteNode = document.createElement('span');
  noteNode.className = 'md-image-note';
  noteNode.textContent = note;
  const alt = altOf(slot);
  const altNode = document.createElement('span');
  altNode.className = 'md-image-alt';
  altNode.textContent = alt;
  slot.title = note;
  slot.replaceChildren(...(alt ? [altNode] : []), noteNode);
}

const SIZE = /^\d+(?:\.\d+)?%?$/;

/**
 * Draws a slot from a blob: URL: its alt text, title, width, height and
 * alignment as the file gave them. `onError` hears an image that will not
 * decode. A remote image the user asked for is drawn through here too, from a
 * blob: URL of the bytes main fetched (markdown/remote.ts).
 */
export function showImage(slot: HTMLElement, blobUrl: string, onError: () => void): void {
  if (!blobUrl.startsWith('blob:')) throw new Error('An image of a document is drawn only from a blob: URL.');
  const image = document.createElement('img');
  image.alt = altOf(slot);
  if (slot.dataset.mdTitle) image.title = slot.dataset.mdTitle;
  for (const name of ['width', 'height'] as const) {
    const value = slot.getAttribute(`data-md-${name}`);
    if (value !== null && SIZE.test(value.trim())) image.setAttribute(name, value.trim());
  }
  const align = slot.dataset.mdAlign?.toLowerCase();
  if (align && /^(left|right|center|middle|top|bottom)$/.test(align)) image.setAttribute('align', align);
  image.decoding = 'async';
  image.addEventListener('error', onError);
  image.src = blobUrl;
  slot.dataset.mdState = 'loaded';
  slot.removeAttribute('title');
  delete slot.dataset.mdRemote;
  slot.replaceChildren(image);
}
