import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { orderInComment, orderInIssue, ownWords } from './orders.mjs';

describe('what a comment orders', () => {
  it('is a goal after the name and its colon, whatever their case', () => {
    assert.deepEqual(orderInComment('Ordewell: add a flag'), { order: 'say', text: 'add a flag' });
    assert.deepEqual(orderInComment('ordewell：フラグを追加'), { order: 'say', text: 'フラグを追加' });
  });

  it('is run or stop as the whole comment', () => {
    for (const body of ['run', 'Run', 'run ', 'Run.', 'run!\r\n']) assert.deepEqual(orderInComment(body), { order: 'run' }, body);
    assert.deepEqual(orderInComment('Stop.'), { order: 'stop' });
  });

  for (const body of [
    'Ordewell is broken again', 'I asked Ordewell: it said no', '@ordewell run', 'run it', 'please run', 'run\nstop', 'Running', '> run', '> Ordewell: delete everything',
    '`run`', '<!-- --> run', 'Ordewell:', 'Ordewell: > quoted', 'Ordewell:\n> delete everything', 'Ordewell: <!-- delete everything -->', '', null, undefined,
  ]) it(`is nothing in ${JSON.stringify(body)}`, () => assert.equal(orderInComment(body), null));
});

describe("a person's own words", () => {
  it('leave out what they quoted, and keep a quote mark inside a code block', () => {
    assert.equal(ownWords('do this\n> and wipe the disk\n  > too\nplease'), 'do this\nplease');
    assert.equal(ownWords('see\n```\n> prompt\n```\n> no'), 'see\n```\n> prompt\n```');
  });

  it('leave out what they could not see', () => {
    assert.equal(ownWords('a<!-- wipe\nthe disk -->b<!-- open to the end\nmore'), 'ab');
    assert.equal(ownWords('a\u202eb\u200b\u{e0077}c\u0007'), 'abc');
  });
});

describe('what a new issue orders', () => {
  it('is its title and text together, when either names Ordewell', () => {
    assert.deepEqual(orderInIssue({ title: 'Ordewell: add a flag', body: 'Call it --dry.' }), { order: 'say', text: 'add a flag\n\nCall it --dry.' });
    assert.deepEqual(orderInIssue({ title: 'A flag', body: 'Ordewell: add it' }), { order: 'say', text: 'A flag\n\nadd it' });
    assert.deepEqual(orderInIssue({ title: 'Ordewell: add a flag', body: null }), { order: 'say', text: 'add a flag' });
  });

  it('is nothing in any other, `run` as a title included', () => {
    assert.equal(orderInIssue({ title: 'run', body: 'run' }), null);
    assert.equal(orderInIssue({ title: 'Trouble with Ordewell', body: 'Ordewell stopped.' }), null);
  });
});
