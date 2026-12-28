import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseDuration } from '../src/duration.mjs';

it('reads hours and minutes', () => {
  assert.equal(parseDuration('1h 30m'), 5400);
  assert.equal(parseDuration('45s'), 45);
});

it('answers null for text that is no duration', () => {
  assert.equal(parseDuration('soon'), null);
});
