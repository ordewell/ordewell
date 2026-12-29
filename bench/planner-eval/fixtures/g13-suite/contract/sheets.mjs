import assert from 'node:assert/strict';
import * as sheets from '../packages/sheets/src/index.mjs';
import { run } from './expect.mjs';

const filled = () => {
  const sheet = sheets.createSheet();
  sheet.set('A1', '2');
  sheet.set('A2', '3');
  sheet.set('B1', '=SUM(A1:A2)*2');
  return sheet;
};

run([
  ['a formula is calculated', () => assert.equal(filled().get('B1'), 10)],
  ['a change reaches what depends on it', () => {
    const sheet = filled();
    sheet.set('A1', '7');
    assert.equal(sheet.get('B1'), 20);
  }],
  ['a cycle is marked', () => {
    const sheet = filled();
    sheet.set('A1', '=B1');
    assert.equal(sheet.get('B1'), '#CYCLE!');
  }],
  ['a deleted row leaves #REF!', () => {
    const sheet = filled();
    sheet.set('C1', '=A2');
    sheet.deleteRows(2, 1);
    assert.equal(sheet.get('C1'), '#REF!');
  }],
]);
