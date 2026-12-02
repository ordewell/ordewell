/** Restricted edit distance: one mistyped, missing, extra or transposed character costs one. */
function distance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  rows[0] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
      }
    }
  }
  return rows[a.length][b.length];
}

export function suggestCommand(name: string, commands: readonly string[]): string | undefined {
  if (!name || name.startsWith('-') || Object.hasOwn(Object.prototype, name)) return undefined;
  // Short names need a stricter threshold, and a tie is not a reliable hint.
  let best = (name.length <= 4 ? 1 : 2) + 1;
  let suggestion: string | undefined;
  for (const command of commands) {
    if (Math.abs(name.length - command.length) > best) continue;
    const edits = distance(name, command);
    if (edits < best) {
      best = edits;
      suggestion = command;
    } else if (edits === best) {
      suggestion = undefined;
    }
  }
  return suggestion;
}
