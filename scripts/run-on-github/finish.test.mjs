import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { ended } from './finish.mjs';
import { Refused } from './publish.mjs';
import { returned } from './returned.mjs';
import { planState } from './conversation.fixture.mjs';

const root = mkdtempSync(join(tmpdir(), 'run-on-github-finish-'));
after(() => rmSync(root, { recursive: true, force: true }));

const session = {
  plan: {
    tasks: [
      { id: 'a', title: 'One', prompt: 'do one', status: 'completed', handoff: { commit: { subject: 'Add one' }, summary: 'long' } },
      { id: 'b', title: 'Two', prompt: 'do two', status: 'completed', handoff: { summary: 'Added two @octocat' } },
    ],
    conversationHistory: [
      { role: 'user', content: 'goal' },
      { role: 'assistant', kind: 'execution', content: 'You started the plan.', execution: { actor: 'user', outcome: 'done' } },
      { role: 'assistant', kind: 'execution', content: 'Answered #2: keep the old name.', execution: { actor: 'supervisor', outcome: 'done' } },
      { role: 'assistant', kind: 'execution', content: 'Tried to push.', execution: { actor: 'supervisor', outcome: 'refused' } },
    ],
    decisionRecord: [{ kind: 'decision', text: 'Before the run', at: 0 }, { kind: 'decision', text: 'No new dependency', at: 2 }],
  },
};
/** What was approved: the same tasks before they ran. */
const approved = { plan: { tasks: session.plan.tasks.map(({ id, title, prompt }) => ({ id, title, prompt, status: 'pending' })) } };
const withTasks = (tasks) => ({ plan: { ...session.plan, tasks } });
const failed = { plan: { tasks: [session.plan.tasks[0], { ...session.plan.tasks[1], status: 'failed', outputSummary: { reviewReason: 'npm test exited 1' } }] } };

const end = async ({ code = '0', run = { outcome: 'done' }, after: left = session, approved: plan = approved, bundle = true, result = 'success', still = async () => undefined, push = () => ({ branch: 'ordewell/12-200', files: 3, added: 20, removed: 4 }), log } = {}) => {
  const folder = mkdtempSync(join(root, 'x'));
  const files = { code: code === null ? null : `${code}\n`, 'run.json': JSON.stringify(run), 'after.json': JSON.stringify(left), 'result.bundle': bundle ? 'x' : null, 'log.txt': log ?? null };
  for (const [name, text] of Object.entries(files)) if (text !== null) writeFileSync(join(folder, name), text);
  let pushed = false;
  const what = await ended({ result, back: returned(folder), approved: plan, state: planState({ state: 'running' }), login: 'mona', issue: 12, server: 'https://github.com', repository: 'o/r', still, push: (file) => { pushed = true; return push(file); } });
  return { ...what, pushed };
};

describe('how a run ends', () => {
  it('done: what each task did, the size, what was decided, and the pull request to open', async () => {
    const { state, page } = await end();
    assert.equal(state, 'done');
    assert.match(page, /^@mona \*\*Done: 2 of 2 tasks\.\*\* 3 files, \+20 −4, on the new branch/);
    assert.match(page, /- Done: 1\. `One`\n {2}`Add one`/);
    assert.match(page, /`Two`\n {2}`Added two @octocat`/);
    assert.match(page, /\*\*Decided without you\*\*\n- `Answered #2: keep the old name\.`\n- `No new dependency`\n\n/);
    assert.match(page, /\[Create the pull request\]\(https:\/\/github\.com\/o\/r\/compare\/main\.\.\.ordewell\/12-200\?quick_pull=1&title=Add\+a\+flag&/);
    assert.match(page, /own tests then run on this code/);
  });

  const unpublished = (what, options, state, words) => it(`${what}: publishes nothing`, async () => {
    const how = await end(options);
    assert.equal(how.pushed, false);
    assert.equal(how.state, state);
    assert.match(how.page, words);
    assert.doesNotMatch(how.page, /Create the pull request/);
  });

  unpublished('a task failed', { code: '2', run: { outcome: 'failed' }, after: failed }, 'failed', /\*\*1 of 2 tasks failed\.\*\*[\s\S]*- Failed: 2\. `Two`\n {2}`npm test exited 1`/);
  unpublished('stopped', { result: 'cancelled', code: null }, 'stopped', /\*\*Stopped\.\*\* Nothing was published/);
  unpublished('another plan reached the machine', { code: 'changed' }, 'noplan', /not the one shown here/);
  unpublished('out of time', { code: 'time' }, 'failed', /longer than a run may/);
  unpublished('a limit with its end', { code: '4', run: { outcome: 'limit', limit: { resetsAt: '2031-03-05T18:40:00.000Z' } } }, 'limit', /is used up until Mar 5, 18:40 UTC\.\*\*[\s\S]*Answer `run` after that/);
  unpublished('a limit without one', { code: '4', run: { outcome: 'limit', limit: { resetsAt: null } } }, 'limit', /for now, and nobody says until when/);
  unpublished('a wait on a person', { code: '3', run: { outcome: 'waits' } }, 'failed', /only a person can settle/);
  unpublished('the command broke', { code: '1', run: {}, log: 'Fatal: x' }, 'failed', /did not finish[\s\S]*`Fatal: x`/);
  unpublished('the machine was lost', { result: 'failure', code: null, run: 7, after: null }, 'failed', /did not finish/);
  unpublished('a job that says done with no result', { run: { outcome: 'failed' } }, 'failed', /did not finish/);
  unpublished('nothing changed', { bundle: false }, 'failed', /nothing was changed/);
  unpublished('the approval was taken back', { still: async () => 'it was edited' }, 'stopped', /your `run` was edited or removed/);

  const [one, two] = session.plan.tasks;
  const extra = { id: 'c', title: 'Add a @octocat', prompt: 'more', status: 'completed', addedBy: 'supervisor' };
  unpublished('a task ran that was not in the approved plan', { after: withTasks([one, two, extra]) }, 'failed', /not published:\*\* the task `Add a @octocat` is not as in the plan you approved\.[\s\S]*`Add a @octocat` \(not in the plan you approved\)/);
  unpublished('such a task hides below an approved one', { after: withTasks([{ ...one, subtasks: [extra] }, two]) }, 'failed', /the task `Add a @octocat` is not/);
  unpublished('an approved task was changed', { after: withTasks([one, { ...two, prompt: 'do three' }]) }, 'failed', /the task `Two` is not/);
  unpublished('an approved task is gone', { after: withTasks([one]) }, 'failed', /the task `Two` is not/);
  unpublished('what ran is unknown', { after: null }, 'failed', /the task `One` is not/);
  unpublished('the approved plan is unknown', { approved: null }, 'failed', /cannot be held against the plan you approved/);
  unpublished('the change holds the person\'s key', { code: 'key' }, 'failed', /held your key/);

  it('counts a skipped task as skipped', async () => {
    assert.match((await end({ after: withTasks([one, { ...two, status: 'skipped' }]) })).page, /\*\*Done: 1 of 2 tasks\.\*\*[\s\S]*- Skipped: 2\. `Two`/);
  });

  it('says why a result is refused', async () => {
    const { state, page } = await end({ push: () => { throw new Refused('it adds a symbolic link'); } });
    assert.equal(state, 'failed');
    assert.match(page, /not published:\*\* it adds a symbolic link\./);
  });

  it('leaves a failure to publish to its caller', async () => {
    await assert.rejects(end({ push: () => { throw new Error('GitHub is down'); } }), /GitHub is down/);
  });

  it('takes a session of any shape', async () => {
    for (const left of [[], { plan: 1 }, { plan: { tasks: [null, 3, { title: {}, status: [], handoff: 'x' }], conversationHistory: 'x', decisionRecord: {} } }]) assert.equal((await end({ after: left })).state, 'failed');
  });
});
