import { wordsOf } from './words.mjs';

/** Products by sku, and the skus that hold each word. */
export function createIndex() {
  const products = new Map();
  const skusOf = new Map();
  return {
    add(product) {
      products.set(product.sku, product);
      for (const word of wordsOf(`${product.name} ${product.text ?? ''}`)) {
        if (!skusOf.has(word)) skusOf.set(word, new Set());
        skusOf.get(word).add(product.sku);
      }
    },
    get: (sku) => products.get(sku) ?? null,
    holding: (word) => [...skusOf.get(word) ?? []],
  };
}
