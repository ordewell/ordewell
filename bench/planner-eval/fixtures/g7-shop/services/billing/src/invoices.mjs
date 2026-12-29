import { taxOn } from './tax.mjs';

/** Create an open invoice of one amount. */
export function createInvoice(store, { customer, amount }) {
  if (!customer || !Number.isInteger(amount) || amount < 0) throw new Error('a customer and a whole amount are needed');
  return store.add({ customer, amount, tax: taxOn(amount), status: 'open' });
}

export const invoicesOf = (store, customer) => store.all().filter((i) => !customer || i.customer === customer);

/** Mark an invoice paid; null when there is none. */
export function payInvoice(store, id) {
  return store.get(id) ? store.update(id, { status: 'paid' }) : null;
}
