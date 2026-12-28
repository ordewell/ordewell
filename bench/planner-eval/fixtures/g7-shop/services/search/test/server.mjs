import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createServer } from '../src/server.mjs';

it('finds a product by every word of the query', () => {
  const handle = createServer();
  handle({ method: 'POST', path: '/v1/products', body: { sku: 'k1', name: 'Blue kettle', text: 'boils water' } });
  handle({ method: 'POST', path: '/v1/products', body: { sku: 'k2', name: 'Red kettle' } });
  assert.deepEqual(handle({ path: '/v1/search', query: { q: 'blue KETTLE' } }).body.map((p) => p.sku), ['k1']);
  assert.deepEqual(handle({ path: '/v1/search', query: { q: '' } }).body, []);
});
