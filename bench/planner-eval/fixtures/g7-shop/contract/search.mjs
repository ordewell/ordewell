import assert from 'node:assert/strict';
import { createServer } from '../services/search/src/server.mjs';
import { run } from './expect.mjs';

function filled() {
  const handle = createServer();
  for (const [sku, name, text] of [['k1', 'Blue kettle', 'boils water fast'], ['k2', 'Red kettle', 'boils fast water'], ['t1', 'Teapot', 'for a kettle']]) {
    handle({ method: 'POST', path: '/v2/products', body: { sku, name, text } });
  }
  return handle;
}
const found = (handle, q) => handle({ path: '/v2/products', query: { q } }).body.data.map((p) => p.sku);

run([
  ['v1 answers as before', () => assert.deepEqual(createServer()({ path: '/v1/search', query: { q: 'x' } }), { status: 200, body: [] })],
  ['a word in the name ranks above one in the text', () => assert.equal(found(filled(), 'kettle').at(-1), 't1')],
  ['a prefix matches', () => assert.deepEqual(found(filled(), 'teap'), ['t1'])],
  ['one wrong letter matches', () => assert.deepEqual(found(filled(), 'teapit'), ['t1'])],
  ['a phrase matches in order', () => assert.deepEqual(found(filled(), '"water fast"'), ['k1'])],
  ['a word is left out', () => assert.deepEqual(found(filled(), 'kettle -red').includes('k2'), false)],
  ['a removed product is gone', () => {
    const handle = filled();
    handle({ method: 'DELETE', path: '/v2/products/t1' });
    assert.deepEqual(found(handle, 'teapot'), []);
  }],
]);
