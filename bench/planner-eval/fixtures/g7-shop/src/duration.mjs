const SECONDS = { h: 3600, m: 60, s: 1 };

/** The seconds in a duration such as '1h 30m', or null when the text is not one. */
export function parseDuration(text) {
  const parts = text.split(' ');
  let total = 0;
  for (const part of parts) {
    const unit = part.slice(-1);
    const amount = parseInt(part, 10);
    if (!SECONDS[unit] || Number.isNaN(amount)) return null;
    total += amount * SECONDS[unit];
  }
  return total;
}
