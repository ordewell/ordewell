import { describe, expect, it } from 'vitest';
import { describeLostCall, isDroppedConnection, lostKindOf } from '../daemonCall';

const failed = (message: string, fields: object) => Object.assign(new Error(message), fields);

describe('lostKindOf', () => {
  it.each([
    ['nothing listens', failed('connect ECONNREFUSED 127.0.0.1:3742', { code: 'ECONNREFUSED', syscall: 'connect' })],
    ['no connection came about', failed('connect ETIMEDOUT 127.0.0.1:3742', { code: 'ETIMEDOUT', syscall: 'connect' })],
    ['only its words are left', new Error('connect ECONNREFUSED 127.0.0.1:3742')],
  ])('knows that a call was not made when %s', (_name, error) => {
    expect(lostKindOf(error)).toBe('not-made');
  });

  it.each([
    ['a reset', failed('read ECONNRESET', { code: 'ECONNRESET', syscall: 'read' })],
    ['a hang-up', failed('socket hang up', { code: 'ECONNRESET' })],
    ['a timeout', new Error('No answer in time.')],
    ['no error at all', undefined],
  ])('does not know after %s', (_name, error) => {
    expect(lostKindOf(error)).toBe('unanswered');
  });
});

it('tells a broken connection from one that never stood', () => {
  expect([{ code: 'ECONNRESET' }, { code: 'EPIPE' }, { code: 'ECONNREFUSED' }, null].map(isDroppedConnection)).toEqual([true, true, false, false]);
});

describe('describeLostCall', () => {
  it.each([
    [{ kind: 'not-made', read: false }, 'Ordewell\'s background service is not running, so nothing was done. Try again in a moment.'],
    [{ kind: 'unanswered', read: true }, 'The connection to Ordewell\'s background service broke before it answered. Nothing was changed: try again in a moment.'],
    [{ kind: 'unanswered', read: false }, 'The connection to Ordewell\'s background service broke before it answered, so this may or may not have been done. Check before you do it again.'],
    [{ kind: 'unanswered', timedOut: true, read: false }, 'Ordewell\'s background service took too long to answer, so this may or may not have been done. Check before you do it again.'],
  ] as const)('says of %j what happened, whether it was done, and what to do', (lost, words) => {
    expect(describeLostCall(lost)).toBe(words);
  });
});
