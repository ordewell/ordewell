/**
 * Cuts of text by length that never split a character past U+FFFF (an emoji,
 * say) into its two UTF-16 halves. A lone half is not Unicode: drawn, it is a
 * U+FFFD, and in a model request JSON carries it as a `\ud83d` escape that an
 * API such as Anthropic's refuses as invalid JSON, failing the whole turn.
 */

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/** Whether a cut at `at` falls between the two halves of one character. */
const splitsPair = (text: string, at: number): boolean => at > 0 && isLowSurrogate(text.charCodeAt(at)) && isHighSurrogate(text.charCodeAt(at - 1));

/** The first `length` code units of `text`, one fewer when the last would be half a character. */
export function textHead(text: string, length: number): string {
  const end = Math.max(0, length);
  return text.slice(0, splitsPair(text, end) ? end - 1 : end);
}

/** The last `length` code units of `text`, one fewer when the first would be half a character. */
export function textTail(text: string, length: number): string {
  const from = Math.max(0, text.length - Math.max(0, length));
  return text.slice(splitsPair(text, from) ? from + 1 : from);
}
