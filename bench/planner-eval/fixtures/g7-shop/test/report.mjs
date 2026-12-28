import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderText, totals } from '../src/report.mjs';

const ORDERS = [{ customer: 'Ada', amount: 1250 }, { customer: 'Bo', amount: 3000 }, { customer: 'Ada', amount: 250 }];

it('totals by customer, highest first', () => {
  assert.deepEqual(totals(ORDERS), [{ customer: 'Bo', orders: 1, amount: 3000 }, { customer: 'Ada', orders: 2, amount: 1500 }]);
});

it('prints one customer to a line', () => {
  assert.equal(renderText(totals(ORDERS)).split('\n').length, 2);
});

it('reads the file its command line names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-report-'));
  fs.writeFileSync(path.join(dir, 'orders.json'), JSON.stringify(ORDERS));
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../bin/report.mjs', import.meta.url)), path.join(dir, 'orders.json')], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.match(out, /^Bo .*30\.00\nAda/);
});
