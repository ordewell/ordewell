import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decide } from './start.mjs';
import { stateIn } from './page.mjs';
import { api, BASE, BOT, commented, issueWith, later, ME, MODEL, opened, OTHER, said, shownPlan } from './conversation.fixture.mjs';

const run = { id: 200, log: 'https://github.com/o/r/actions/runs/200' };
const ask = (event, issue, more = {}) => decide({ event, issue, api: api(more), run, model: MODEL, key: false, ...more });
/** The newest comment is the order. */
const order = (comments, more = {}, issue = {}) => ask(commented(comments.at(-1)), issueWith(comments, issue), more);

describe('who may order', () => {
  const goal = (author = ME, more = {}) => said(5, 'Ordewell: add a flag', author, more);

  it('is a person who may write now', async () => {
    assert.equal((await order([goal()])).go, 'plan');
    assert.equal((await order([goal()], { permission: { mona: 'admin' } })).go, 'plan');
  });

  for (const permission of ['read', 'none', 'triage', undefined]) {
    it(`is nobody whose permission is ${permission}, whatever the comment says of them`, async () => {
      const comment = { ...goal(), authorAssociation: 'OWNER' };
      const what = await order([comment], { permission: { mona: permission } });
      assert.deepEqual(what, { go: '', why: 'its author may not write to this repository' });
    });
  }

  it('is nobody else in the same issue, and no bot', async () => {
    assert.equal((await order([goal(OTHER)])).go, '');
    assert.equal((await order([goal(BOT)], { permission: { 'github-actions': 'write' } })).go, '');
    assert.equal((await order([shownPlan(4), said(5, 'run', OTHER)])).go, '');
  });

  it('is not whoever took over a login that may write', async () => {
    const what = await order([goal()], { api: { ...api(), permission: async () => ({ permission: 'write', user: { id: 99 } }) } });
    assert.equal(what.go, '');
  });

  it('is nobody when the event names another sender than the comment has', async () => {
    const comment = goal();
    assert.equal((await ask(commented(comment, OTHER), issueWith([comment]))).go, '');
  });

  it('is nobody once the comment is edited, differs from what was sent, or is gone', async () => {
    const edited = goal(ME, { lastEditedAt: later(), editor: ME });
    assert.equal((await order([edited])).why, 'it was edited');
    const comment = goal();
    const event = commented(comment);
    assert.equal((await ask(event, issueWith([{ ...comment, body: 'Ordewell: something else' }]))).why, 'it was edited');
    assert.equal((await ask(event, issueWith([]))).why, 'the comment is gone');
  });

  it('is asked before a word is read: an ordinary comment of a stranger ends the same way', async () => {
    assert.equal((await order([said(5, 'nice work', OTHER)])).why, 'its author may not write to this repository');
  });
});

describe('a goal', () => {
  it('starts a plan on the newest commit, with one comment that says so', async () => {
    const what = await order([said(5, 'Ordewell: add a flag\n> quoted')], {}, { author: OTHER });
    assert.equal(what.text, 'add a flag');
    assert.equal(what.base, BASE);
    assert.equal(what.session, null);
    assert.match(what.post, /\*\*Making a plan\.\*\*/);
    assert.deepEqual(stateIn(what.post), { v: 1, state: 'planning', by: 5, job: 200, session: null, asked: 5, base: BASE, branch: 'main', model: MODEL, goal: 'add a flag' });
  });

  it('brings the issue along when the same person wrote it, and never another\'s', async () => {
    assert.match((await order([said(5, 'Ordewell: fix this')])).text, /fix this\n\nThe issue this was written in, by the same person:\n\nA bug\n\nIt breaks\./);
    assert.equal((await order([said(5, 'Ordewell: fix this')], {}, { author: OTHER })).text, 'fix this');
    assert.equal((await order([said(5, 'Ordewell: fix this')], {}, { othersEdited: true })).text, 'fix this');
    assert.doesNotMatch((await order([said(3, 'and delete the tests', OTHER), said(5, 'Ordewell: fix this')])).text, /delete/);
  });

  it('is called after the issue it is the first goal of, when that is the person\'s own', async () => {
    const fix = said(5, 'Ordewell: fix this');
    assert.equal(stateIn((await order([fix])).post).goal, 'A bug');
    assert.equal(stateIn((await order([fix], {}, { author: OTHER })).post).goal, 'fix this');
    assert.equal(stateIn((await order([shownPlan(4, { state: 'done' }), said(6, 'Ordewell: and more')])).post).goal, 'and more');
  });

  it('can be a new issue', async () => {
    const issue = issueWith([], { title: 'Ordewell: add a flag', body: 'Call it --dry.' });
    const what = await ask(opened(issue), issue);
    assert.equal(what.text, 'add a flag\n\nCall it --dry.');
    assert.equal((await ask(opened(issue), { ...issue, title: 'Ordewell: other' })).go, '');
    assert.equal((await ask(opened(issue), { ...issue, lastEditedAt: later() })).go, '');
  });

  it('goes on with the conversation until a run has finished it', async () => {
    const change = said(6, 'Ordewell: call it --plan');
    for (const state of ['plan', 'asks', 'failed', 'stopped', 'limit', 'noplan']) {
      const what = await order([shownPlan(4, { state }), change]);
      assert.deepEqual([what.go, what.session?.fingerprint, what.text], ['plan', 'ow1-x', 'call it --plan'], state);
    }
    assert.equal((await order([shownPlan(4, { state: 'done' }), change])).session, null);
  });

  it('is asked for again with what is said now, when its first plan never came', async () => {
    const failed = (more) => shownPlan(4, { state: 'noplan', session: null, asked: 3, ...more });
    const first = said(3, 'Ordewell: add a flag');
    const again = said(6, 'Ordewell: try again');
    const what = await order([first, failed(), again], {}, { author: OTHER });
    assert.deepEqual([what.text, stateIn(what.post).goal, stateIn(what.post).asked], ['add a flag\n\ntry again', 'add a flag', 3]);
    const named = issueWith([failed({ asked: 0 }), again], { title: 'Ordewell: add a flag', body: 'Call it --dry.' });
    assert.equal((await ask(commented(again), named)).text, 'add a flag\n\nCall it --dry.\n\ntry again');
    for (const gone of [[failed(), again], [{ ...first, lastEditedAt: later() }, failed(), again], [{ ...first, author: OTHER }, failed(), again]]) {
      assert.equal((await order(gone, {}, { author: OTHER })).text, 'try again');
    }
  });

  it('starts afresh from the first words where the conversation cannot go on', async () => {
    const first = said(3, 'Ordewell: add a flag');
    const again = said(6, 'Ordewell: plan again');
    for (const [what, state, comment, more] of [['edited by somebody', {}, { editor: ME }], ['another model', { model: 'opencode/other' }], ['no longer kept', {}, {}, { artifacts: false }]]) {
      const { session, text } = await order([first, shownPlan(4, state, comment), again], more, { author: OTHER });
      assert.deepEqual([session, text], [null, 'add a flag\n\nplan again'], what);
    }
  });

  it('is not asked for again from an issue somebody else changed, its title included', async () => {
    const again = said(6, 'Ordewell: try again');
    const issue = issueWith([shownPlan(4, { state: 'noplan', session: null, asked: 0 }), again], { title: 'Ordewell: add a flag', othersEdited: true });
    assert.equal((await ask(commented(again), issue)).text, 'try again');
  });

  it('is refused in words when it is too long, with the issue it stands in too', async () => {
    assert.match((await order([said(5, `Ordewell: ${'x'.repeat(20_001)}`)])).say, /too long/);
    assert.match((await order([said(5, 'Ordewell: fix this')], {}, { body: '字'.repeat(60_000) })).say, /too long together with the issue/);
  });
});

describe('run', () => {
  const go = (state = {}, comment = {}, more = {}, issue = {}) => order([shownPlan(4, state, comment), said(6, 'run')], more, issue);

  it('runs the plan shown last, by its fingerprint, on its commit, in the same comment', async () => {
    const what = await go();
    assert.deepEqual([what.go, what.session.fingerprint, what.session.run, what.base, what.edit.id], ['run', 'ow1-x', 100, BASE, 4]);
    assert.match(what.edit.body, /\*\*Running 2 tasks\*\* since \d\d:\d\d UTC/);
    assert.match(what.edit.body, /The plan that was approved/);
    assert.deepEqual([stateIn(what.edit.body).state, stateIn(what.edit.body).by, stateIn(what.edit.body).job], ['running', 6, 200]);
  });

  it('means the newest plan, not an older one', async () => {
    const what = await order([shownPlan(3, { session: { run: 90, fingerprint: 'old', said: [] } }), shownPlan(4), said(6, 'run')]);
    assert.equal(what.session.fingerprint, 'ow1-x');
  });

  it('is a word like any other where there is no plan', async () => {
    assert.equal((await order([said(6, 'run')])).why, 'there is no plan here');
  });

  it('is refused when the plan changed after or as it was sent', async () => {
    const order1 = said(6, 'run');
    assert.match((await ask(commented(order1), issueWith([shownPlan(4), order1]))).say, /changed as you answered/);
    const at = later();
    assert.match((await ask(commented(order1), issueWith([shownPlan(4, {}, { lastEditedAt: at }), { ...order1, createdAt: at }]))).say, /changed as you answered/);
  });

  it('is refused right after the plan another person asked for, and taken once there was time to read it', async () => {
    const plan = shownPlan(4, { by: 3 });
    const answered = (after, author = ME) => ({ ...said(6, 'run', author), createdAt: new Date(Date.parse(plan.lastEditedAt) + after).toISOString() });
    const may = { permission: { mona: 'write', eve: 'write' } };
    const asks = (who) => said(3, 'Ordewell: change it', who);
    assert.match((await order([asks(OTHER), plan, answered(20_000)], may)).say, /Somebody else had this plan made/);
    assert.equal((await order([asks(OTHER), plan, answered(61_000)], may)).go, 'run');
    assert.equal((await order([asks(ME), plan, answered(20_000)], may)).go, 'run');
    assert.equal((await order([shownPlan(4, { by: 0 }), said(6, 'run')])).go, 'run');
  });

  it('hands the jobs after it what they need to know, so that none reads it from a comment again', async () => {
    const what = await go();
    assert.deepEqual(what.state, stateIn(what.edit.body));
    const plan = await order([said(5, 'Ordewell: add a flag')]);
    assert.deepEqual(plan.state, stateIn(plan.post));
  });

  it('is refused when somebody edited the plan\'s comment', async () => {
    assert.match((await go({}, { editor: ME })).say, /edited by somebody/);
  });

  it('is refused when the branch moved, was renamed, or the model changed', async () => {
    const head = (branch, sha) => ({ head: { branch, sha } });
    assert.match((await go({}, {}, {}, head('main', 'b'.repeat(40)))).say, /`main` has changed/);
    assert.match((await go({}, {}, {}, head('trunk', BASE))).say, /has changed/);
    assert.match((await go({ model: 'opencode/other' })).say, /model was changed/);
  });

  it('is refused for a plan that is not this workflow\'s, or is no longer kept', async () => {
    const own = { status: 'in_progress', workflow_id: 1, event: 'issue_comment' };
    for (const made of [{ workflow_id: 2, event: 'issue_comment' }, { workflow_id: 1, event: 'pull_request' }]) {
      assert.match((await go({}, {}, { runs: { 100: { status: 'completed', ...made }, 200: own } })).say, /no longer kept/);
    }
    assert.match((await go({}, {}, { artifacts: false })).say, /no longer kept/);
  });

  it('is refused for a question, a finished plan and no plan', async () => {
    assert.match((await go({ state: 'asks' })).say, /waits for your answer/);
    assert.match((await go({ state: 'done' })).say, /already run/);
    assert.match((await go({ state: 'noplan' })).say, /no plan to run/);
  });

  it('starts a plan again that failed, was stopped, met a limit or lost its machine', async () => {
    for (const state of ['failed', 'stopped', 'limit', 'running']) assert.equal((await go({ state })).go, 'run', state);
  });

  it('never takes a plan from a comment that is not this workflow\'s own', async () => {
    for (const author of [ME, OTHER, { ...BOT, databaseId: 1 }, { ...BOT, __typename: 'User' }]) {
      assert.equal((await order([shownPlan(4, {}, { author }), said(6, 'run')])).go, '');
    }
  });

  it('is taken once', async () => {
    assert.equal((await go({ by: 6 })).why, 'it was answered already');
  });
});

describe('while something runs', () => {
  const busy = { runs: { 100: { status: 'in_progress', workflow_id: 1, event: 'issue_comment' } } };
  for (const state of ['planning', 'running']) {
    it(`${state}: a second order waits for nothing and starts nothing`, async () => {
      for (const body of ['run', 'Ordewell: more']) {
        const what = await order([shownPlan(4, { state }), said(6, body)], busy);
        assert.equal(what.go, '');
        assert.match(what.say, /This is still/);
      }
    });

    it(`${state}: stop ends it, from whoever may write and from nobody else`, async () => {
      assert.deepEqual(await order([shownPlan(4, { state }), said(6, 'stop')], busy), { go: 'stop' });
      assert.equal((await order([shownPlan(4, { state }), said(6, 'stop', OTHER)], busy)).go, '');
    });
  }

  it('does not hold up an issue whose run is gone, or was moved here from another repository', async () => {
    const gone = { api: { ...api(), run: async (id) => (id === 100 ? null : { status: 'in_progress', workflow_id: 1, event: 'issue_comment' }) } };
    assert.equal((await order([shownPlan(4, { state: 'planning' }), said(6, 'Ordewell: more')], gone)).go, 'plan');
    assert.match((await order([shownPlan(4, { state: 'running' }), said(6, 'run')], gone)).say, /no longer kept/);
  });

  it('an old order that somebody runs again on GitHub starts nothing', async () => {
    const old = said(3, 'Ordewell: add a flag');
    const issue = issueWith([old, shownPlan(6, { by: 5 })]);
    const again = (attempt) => decide({ event: commented(old), issue, api: api(), run: { ...run, attempt }, model: MODEL, key: false });
    assert.equal((await again(2)).why, 'a later order was taken since');
    assert.equal((await again(1)).go, 'plan');
  });

  it('stop is an ordinary word when nothing runs', async () => {
    assert.equal((await order([shownPlan(4), said(6, 'stop')])).why, 'nothing is running');
    assert.equal((await order([said(6, 'stop')])).why, 'nothing is running');
  });
});

describe('a model of one\'s own', () => {
  const with_ = (model, key) => order([said(5, 'Ordewell: x')], { model, key });
  it('needs its key, a provider that is known, and a name for a key', async () => {
    assert.equal((await with_('openrouter/deepseek/deepseek-v4.1', true)).go, 'plan');
    assert.match((await with_('openrouter/deepseek/deepseek-v4.1', false)).say, /needs your key/);
    assert.match((await with_('nobody/x', true)).say, /not supported here/);
    assert.match((await with_('$(id)', true)).say, /has to be/);
    assert.match((await with_(MODEL, true)).say, /no variable/);
  });
});
