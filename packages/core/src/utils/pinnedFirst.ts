/**
 * A session list's order once the pins are laid over it, as every surface
 * shows it: the pinned rows first, then the rest, each part keeping the
 * list's own order. A pin of a session the list does not hold is ignored.
 * Kept apart from sessionPins, which reads the pin file, so a renderer can
 * take it from the browser-safe plan-utils entry.
 */
export function pinnedFirst<T extends { id: string }>(rows: readonly T[], pins: readonly string[]): T[] {
  if (pins.length === 0) return [...rows];
  const pinned = new Set(pins);
  return [...rows.filter((row) => pinned.has(row.id)), ...rows.filter((row) => !pinned.has(row.id))];
}
