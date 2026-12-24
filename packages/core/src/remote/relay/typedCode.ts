/**
 * The pairing code a person types where there is no camera (ADR-0088, "A
 * typed code"), as every surface shows it. What it seals is
 * `remote/noise/typedCode.ts`. Pure, so a renderer may read it.
 */

/** Crockford's base 32: no I, L, O or U, which read as 1, 1, 0 and V. */
export const TYPED_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const TYPED_CODE_LENGTH = 12;
const GROUP = 4;

/** The code in the groups it is shown in: `K7QF`, `9MXT`, `3RDW`. */
export function groupTypedCode(code: string): string[] {
  return Array.from({ length: Math.ceil(code.length / GROUP) }, (_, i) => code.slice(i * GROUP, (i + 1) * GROUP));
}
