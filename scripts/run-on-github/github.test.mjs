// What is read of an issue, from a server that answers as GitHub's API does.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { github } from './github.mjs';
import { BOT, ME, OTHER, said, shownPlan } from './conversation.fixture.mjs';

let served;
let asked = 0;
const server = createServer((request, response) => {
  let body = '';
  request.on('data', (part) => { body += part; });
  request.on('end', () => {
    asked += 1;
    const { variables } = JSON.parse(body);
    const all = served.comments ?? [];
    const end = variables.before === null ? all.length : Number(variables.before);
    const start = Math.max(0, end - 100);
    const issue = served.issue === null ? null : {
      title: 'A bug', body: 'It breaks.', lastEditedAt: null, author: ME, editor: null,
      userContentEdits: { totalCount: served.edits?.length ?? 0, nodes: (served.edits ?? []).map((editor) => ({ editor })) },
      timelineItems: { totalCount: served.renames?.length ?? 0, nodes: (served.renames ?? []).map((actor) => ({ actor })) },
      comments: { pageInfo: { hasPreviousPage: start > 0, startCursor: `${start}` }, nodes: all.slice(start, end) },
      ...served.issue,
    };
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'a' } }, issue } } }));
  });
});
before(() => new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); }));
after(() => server.close());

const read = async (issue, order) => {
  served = issue;
  asked = 0;
  return github({ token: 'x', repository: 'o/r', api: `http://127.0.0.1:${server.address().port}` }).issue(12, order);
};
const chatter = (n, from = 1000) => Array.from({ length: n }, (_, i) => said(from + i, 'hello', OTHER));

describe('an issue', () => {
  it('knows when anybody but its author changed its text or its title, whoever was last', async () => {
    for (const [what, issue, others] of [
      ['never edited', {}, false],
      ['edited by its author', { edits: [ME, ME], renames: [ME] }, false],
      ['edited by another, then by its author', { edits: [ME, OTHER, ME] }, true],
      ['renamed by another', { renames: [OTHER] }, true],
      ['edited by an account that is gone', { edits: [null] }, true],
      ['edited more often than can be read', { issue: { userContentEdits: { totalCount: 101, nodes: [{ editor: ME }] } } }, true],
    ]) assert.equal((await read(issue)).othersEdited, others, what);
  });

  it('is read back to Ordewell\'s last comment and to the order, however much stands in between', async () => {
    const first = said(3, 'Ordewell: add a flag');
    const plan = shownPlan(4, { asked: 3 });
    const far = await read({ comments: [first, plan, ...chatter(250), said(9000, 'run')] }, 9000);
    assert.deepEqual([far.comments.length, far.comments[0].databaseId, asked], [253, 3, 3]);
    const near = await read({ comments: [...chatter(250), first, plan, said(9000, 'run')] }, 9000);
    assert.deepEqual([near.comments.length, asked], [100, 1]);
    assert.equal((await read({ comments: [said(5, 'run'), ...chatter(150), shownPlan(4, { asked: 0 })] }, 5)).comments[0].databaseId, 5);
  });

  it('is not read for ever', async () => {
    await read({ comments: chatter(3000) }, 1);
    assert.equal(asked, 20);
    assert.equal((await read({ comments: [said(1, 'x', BOT)] })).comments.length, 1);
  });

  it('is nothing where there is none', async () => {
    assert.equal(await read({ issue: null }), null);
  });
});
