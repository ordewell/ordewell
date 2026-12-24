import MarkdownIt from 'markdown-it';

const { unescapeAll } = new MarkdownIt().utils;

/**
 * `text` with each HTML character reference read once: `&amp;lt;` is how a page
 * writes `&lt;`, never a `<`. Every name HTML defines and every number is read,
 * and one that names no character stays as written. A no-break space comes back
 * as a plain one.
 */
export function decodeEntities(text: string): string {
  return text.replace(/&(?:#\w{1,9}|[a-z]\w{1,31});/gi, (reference) => {
    const char = unescapeAll(reference);
    return char === '\u00a0' ? ' ' : char;
  });
}
