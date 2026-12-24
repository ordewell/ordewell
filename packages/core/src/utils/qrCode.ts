import { encode } from 'uqr';

/**
 * `text` as a QR code: rows of modules, true for a dark one, with no margin.
 * Whoever draws it keeps a light margin around it and dark on light, whatever
 * the theme: a scanner needs both.
 *
 * The lowest error correction: a screen is not scratched, and a smaller code
 * fits a terminal and has larger modules for the camera.
 */
export function qrCode(text: string): readonly (readonly boolean[])[] {
  return encode(text, { ecc: 'L', border: 0 }).data;
}
