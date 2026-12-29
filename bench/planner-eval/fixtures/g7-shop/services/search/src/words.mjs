/** A text's words, lower case, in order. */
export const wordsOf = (text) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
