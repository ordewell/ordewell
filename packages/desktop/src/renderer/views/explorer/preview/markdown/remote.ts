import type { RemoteImageResult } from '../../../../../shared/bridge';

/**
 * A document's remote images (what-ordewell-sends.md): none is fetched until
 * the user presses "Load remote images" for that file, and then main fetches
 * each one (main/remoteImage), since the page itself never reaches the
 * network (csp.ts). An image URL in a file an agent wrote could carry data
 * out, so the fetch waits for the person.
 *
 * The choice is kept in this page's memory, by the file's tab key, so a
 * reload of the file or a trip to its source does not ask again, and the
 * page's next load does: the window closed, switched to another folder, or the
 * app started again. Nothing of it is written anywhere.
 */

const allowed = new Set<string>();

export function remoteImagesAllowed(fileKey: string): boolean {
  return allowed.has(fileKey);
}

export function allowRemoteImages(fileKey: string): void {
  allowed.add(fileKey);
}

/** The most remote images one drawing of a document asks for; the rest say why they are not shown. */
export const MAX_REMOTE_IMAGES = 50;

export const REMOTE_NOTES = {
  notHttps: 'Only https images load.',
  tooMany: 'This document has too many remote images.',
  failed: 'The image could not be loaded.',
} as const;

/** Main's answer for one image; a bridge that fails answers as a failed fetch does. */
export function fetchRemoteImage(url: string): Promise<RemoteImageResult> {
  return window.ordewell.preview.remoteImage(url).catch(() => ({ ok: false, reason: REMOTE_NOTES.failed }));
}
