/** A provider's tokens are about this many characters of English or code; counting high compacts early rather than overflowing. */
export const CHARS_PER_TOKEN = 4;

/** Tokens where no provider has counted them: an estimate, never reported as usage. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}
