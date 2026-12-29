import { createInvoice, invoicesOf, payInvoice } from './invoices.mjs';
import { createStore } from './store.mjs';

/** The billing API, version 1: a request in, a status and a body out. */
export function createServer(store = createStore()) {
  return function handle({ method = 'GET', path, query = {}, body }) {
    if (path === '/v1/invoices' && method === 'GET') return { status: 200, body: invoicesOf(store, query.customer) };
    if (path === '/v1/invoices' && method === 'POST') {
      try {
        return { status: 201, body: createInvoice(store, body ?? {}) };
      } catch (error) {
        return { status: 400, body: error.message };
      }
    }
    const paid = /^\/v1\/invoices\/([^/]+)\/pay$/.exec(path);
    if (paid && method === 'POST') {
      const invoice = payInvoice(store, paid[1]);
      return invoice ? { status: 200, body: invoice } : { status: 404, body: 'no such invoice' };
    }
    return { status: 404, body: 'not found' };
  };
}
