/** A provider's tokens are about this many characters of English or code; counting high compacts early rather than overflowing. */
export const CHARS_PER_TOKEN = 4;

/** Tokens where no provider has counted them: an estimate, never reported as usage. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** `376k`, `1.05M`: a size as the model reads it, rounded, since the figures behind it are estimates past the last count. */
export function formatTokens(tokens: number): string {
  // From 999,500 the thousands round to 1000k, which is 1M.
  if (tokens >= 999_500) return `${Number((tokens / 1_000_000).toFixed(2))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}
