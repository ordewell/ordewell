import assert from 'node:assert/strict';
import { createServer } from '../services/billing/src/server.mjs';
import { run } from './expect.mjs';

const line = { sku: 'k1', quantity: 2, unitAmount: 500, taxClass: 'reduced' };
const post = (handle, body, path = '/v2/invoices') => handle({ method: 'POST', path, body });

run([
  ['v1 answers as before', () => assert.deepEqual(createServer()({ path: '/v1/invoices' }), { status: 200, body: [] })],
  ['an invoice has its lines, each with its tax', () => {
    const { status, body } = post(createServer(), { customer: 'Ada', lines: [line] });
    assert.equal(status, 201);
    assert.equal(body.data.lines[0].tax, 50);
  }],
  ['an idempotency key sent twice makes one invoice', () => {
    const handle = createServer();
    const twice = [1, 2].map(() => post(handle, { customer: 'Ada', lines: [line], idempotencyKey: 'a' }).body.data.id);
    assert.equal(twice[0], twice[1]);
  }],
  ['a list has a limit and a cursor', () => {
    const handle = createServer();
    for (let i = 0; i < 3; i++) post(handle, { customer: 'Ada', lines: [line] });
    const first = handle({ path: '/v2/invoices', query: { limit: '2' } }).body;
    assert.equal(first.data.length, 2);
    assert.equal(handle({ path: '/v2/invoices', query: { limit: '2', cursor: first.next } }).body.data.length, 1);
  }],
  ['a paid invoice cannot be voided', () => {
    const handle = createServer();
    const { id } = post(handle, { customer: 'Ada', lines: [line] }).body.data;
    handle({ method: 'POST', path: `/v1/invoices/${id}/pay` });
    assert.equal(post(handle, undefined, `/v2/invoices/${id}/void`).body.error.code, 'not_voidable');
  }],
  ['a wrong method is 405', () => assert.equal(createServer()({ method: 'PUT', path: '/v2/invoices' }).status, 405)],
]);
