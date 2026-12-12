/**
 * What a renderer may load (ADR-0063 H4). Pure, so the Vite dev server, main's
 * protocol handler and the tests read the same policy.
 */

/** The privileged scheme the built renderer is served from, in place of `file:`. */
export const APP_SCHEME = 'app';
export const APP_HOST = 'renderer';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

/**
 * The built app's policy. Nothing reaches the network: every daemon request
 * goes through main, so `connect-src` is `'none'`, and there is no remote
 * script, style, frame or form target. Monaco's web workers load from
 * `script-src 'self'`, since `worker-src` falls back to it, and so does pdf.js's.
 *
 * A file preview draws an image or a video from a `blob:` the page made of
 * bytes main already handed it (ADR-0064, Previews): a blob URL names memory
 * of this page, never the network or the disk, so `img-src` and `media-src`
 * take it and nothing else is opened. That holds for a Markdown document's
 * own HTML too: it is sanitized before it reaches the page, and its every
 * image, local or remote, becomes a slot the preview fills only from a
 * `blob:`, so this policy is not what keeps a file's HTML from the network.
 * A remote image is fetched only once the user asks for a document's, and
 * then by main (main/remoteImage), never by the page: this policy names no
 * remote source for it.
 */
export function productionCsp(): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    // Monaco writes its theme and layout rules into <style> elements it creates
    // (domStylesheets.js), which a policy without 'unsafe-inline' refuses. Styles
    // run no script, and with connect-src 'none' and no remote img-src or
    // font-src they have nowhere to send anything; script-src stays 'self'.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src blob:",
    "font-src 'self'",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * The dev server's policy. Vite's client injects styles and the React refresh
 * preamble inline and talks to its own socket, so this one is looser; it still
 * names only that one origin, and it is never what a built app serves.
 */
export function developmentCsp(devOrigin: string): string {
  const socket = devOrigin.replace(/^http/, 'ws');
  return [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' ${devOrigin}`,
    `style-src 'self' 'unsafe-inline' ${devOrigin}`,
    `img-src 'self' data: blob: ${devOrigin}`,
    'media-src blob:',
    `font-src 'self' ${devOrigin}`,
    `connect-src ${devOrigin} ${socket}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Whether a renderer request may leave: the app's own scheme, the dev server
 * when there is one, and the inline `data:` images the UI draws. Everything
 * else, remote or local, is cancelled before Chromium sends it.
 */
export function isAllowedRendererUrl(url: string, devOrigin?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === `${APP_SCHEME}:`) return parsed.host === APP_HOST;
  if (parsed.protocol === 'data:') return true;
  if (parsed.protocol === 'devtools:') return true;
  if (devOrigin) {
    const dev = new URL(devOrigin);
    const sameOrigin = parsed.host === dev.host;
    if (sameOrigin && (parsed.protocol === dev.protocol || parsed.protocol === dev.protocol.replace('http', 'ws'))) return true;
  }
  return false;
}

/** Whether a sender frame is one of this app's own pages, as an IPC handler checks before acting. */
export function isAppPage(url: string, devOrigin?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === `${APP_SCHEME}:` && parsed.host === APP_HOST) return true;
  return devOrigin !== undefined && parsed.origin === new URL(devOrigin).origin;
}
