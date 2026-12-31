/** `text` without the byte-order mark Windows editors may start a file with, which no parser here takes. */
export function withoutBom(text: string): string {
  return text.replace(/^\uFEFF/, '');
}
