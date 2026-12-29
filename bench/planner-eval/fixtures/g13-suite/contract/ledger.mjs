import assert from 'node:assert/strict';
import * as ledger from '../packages/ledger/src/index.mjs';
import { run } from './expect.mjs';

const opened = () => {
  const book = ledger.createLedger();
  book.openAccount({ code: '1000', name: 'Cash', type: 'asset', currency: 'EUR' });
  book.openAccount({ code: '1000.10', name: 'Till', type: 'asset', currency: 'EUR' });
  book.openAccount({ code: '4000', name: 'Sales', type: 'income', currency: 'EUR' });
  return book;
};
const sale = { date: '2026-03-02', text: 'Sale', lines: [{ account: '1000.10', debit: 500 }, { account: '4000', credit: 500 }] };

run([
  ['a parent holds its children', () => {
    const book = opened();
    book.post(sale);
    assert.equal(book.balance('1000'), 500);
  }],
  ['an entry out of balance is refused', () => assert.throws(() => opened().post({ ...sale, lines: [sale.lines[0]] }))],
  ['a reversal takes it back', () => {
    const book = opened();
    book.reverse(book.post(sale).id, '2026-03-03');
    assert.equal(book.balance('1000'), 0);
  }],
  ['a closed period takes nothing', () => {
    const book = opened();
    book.closePeriod('2026-03');
    assert.throws(() => book.post(sale));
  }],
]);
