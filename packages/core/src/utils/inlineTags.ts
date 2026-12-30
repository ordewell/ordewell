/** Elements that only mark words in running text. `span`, `a` and `sup` are left out: a page also sets items, and exponents, apart with them. */
const TEXT_TAG = /<\/?(?:abbr|b|cite|code|dfn|em|i|kbd|mark|q|samp|strong|u|var|wbr)(?:[\s/][^<>]*)?>/gi;
/** Two of a kind with nothing between them are two items, such as `<kbd>Ctrl</kbd><kbd>K</kbd>`. */
const NEXT_OF_KIND = /<\/([a-z]+)>(?=<\1[\s>])/gi;

/**
 * `html` without the tags that mark part of a word or a command, which stand
 * for no space: `<b>Node</b>.js`, `<code>--depth=</code><var>n</var>`. Every
 * other tag stays, for the caller to read as a break.
 */
export function withoutTextTags(html: string): string {
  return html.replace(NEXT_OF_KIND, '$& ').replace(TEXT_TAG, '');
}
