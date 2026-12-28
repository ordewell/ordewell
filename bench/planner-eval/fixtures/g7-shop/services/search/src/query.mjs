import { wordsOf } from './words.mjs';

/** The products that hold every word of `text`, in the order they were added. */
export function search(index, text) {
  const words = wordsOf(text);
  if (words.length === 0) return [];
  const [first, ...rest] = words.map((word) => index.holding(word));
  return first.filter((sku) => rest.every((skus) => skus.includes(sku))).map((sku) => index.get(sku));
}
