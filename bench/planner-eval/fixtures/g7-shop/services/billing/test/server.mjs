import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createServer } from '../src/server.mjs';

it('creates, lists and pays an invoice', () => {
  const handle = createServer();
  const made = handle({ method: 'POST', path: '/v1/invoices', body: { customer: 'Ada', amount: 1000 } });
  assert.deepEqual(made, { status: 201, body: { customer: 'Ada', amount: 1000, tax: 200, status: 'open', id: 'inv-1' } });
  assert.equal(handle({ path: '/v1/invoices', query: { customer: 'Ada' } }).body.length, 1);
  assert.equal(handle({ method: 'POST', path: '/v1/invoices/inv-1/pay' }).body.status, 'paid');
});

it('refuses an invoice with no amount', () => {
  assert.equal(createServer()({ method: 'POST', path: '/v1/invoices', body: { customer: 'Ada' } }).status, 400);
});
