import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { LONGEST_COMMENT, stateIn } from './page.mjs';
import { digest, returned } from './returned.mjs';
import { shown } from './show.mjs';
import { MODEL, planState } from './conversation.fixture.mjs';

const root = mkdtempSync(join(tmpdir(), 'run-on-github-show-'));
after(() => rmSync(root, { recursive: true, force: true }));

const task = (more = {}) => ({ number: '1', type: 'ai', title: 'One', assignedRunner: 'opencode', assignedModel: { modelId: MODEL }, subtasks: [], ...more });
const planOf = ({ tasks = [task()], carries = {}, ...more } = {}) => ({ message: 'I assumed nothing.', awaitsAnswer: false, tasks, carries: { planner: { provider: 'opencode', model: MODEL }, enabledRunners: null, runSettings: null, approvedTasks: [], unsentMessages: 0, ...carries }, ...more });
const textOf = (plan) => plan.tasks.map(({ number, type }) => `## Task ${number}: ${type}\n\n    Title: One\n    Brief:\n      | do it`).join('\n\n');

let made = 0;
/** The comment for what a planning job left: `files` by name, `plan` as Ordewell would read it from the session. */
function show({ code = '0', plan = planOf(), sent = 'add a flag', wrote = [sent], files = {}, result = 'success', state = {}, read } = {}) {
  const folder = mkdtempSync(join(root, `${(made += 1)}-`));
  const session = { meta: { id: 's' }, plan: { conversationHistory: [...wrote.map((content) => ({ role: 'user', content })), { role: 'assistant', content: 'ok' }] } };
  for (const [name, text] of Object.entries({ code: `${code}\n`, 'session.json': JSON.stringify(session), ...files })) if (text !== null) writeFileSync(join(folder, name), text);
  const page = shown({ result, back: returned(folder), login: 'mona', said: [digest(sent)], state: planState({ state: 'planning', job: 200, ...state }), read: read ?? (() => ({ fingerprint: 'ow1-new', plan, full: textOf(plan) })) });
  return { page, state: stateIn(page) };
}

describe('what the planning job left', () => {
  it('becomes the plan, with the fingerprint made here and this run as its place', () => {
    const { page, state } = show();
    assert.equal(state.state, 'plan');
    assert.deepEqual(state.session, { run: 200, fingerprint: 'ow1-new', said: [digest('add a flag')] });
    assert.equal(state.tasks, 1);
    assert.match(page, /Answer `run`/);
  });

  it('becomes the planner\'s question', () => {
    const { page, state } = show({ code: '3', plan: planOf({ tasks: [], awaitsAnswer: true, message: 'Which one, @octocat?' }) });
    assert.equal(state.state, 'asks');
    assert.equal(state.session.fingerprint, 'ow1-new');
    assert.match(page, /\*\*Ordewell asks:\*\*\n\n`Which one, @octocat\?`\n\nAnswer `Ordewell: your answer`/);
  });

  it('cuts a question no comment could hold, and says so', () => {
    for (const message of ['Which? '.repeat(20_000), '`\n'.repeat(30_000), '\u200b'.repeat(30_000)]) {
      const { page } = show({ code: '3', plan: planOf({ tasks: [], awaitsAnswer: true, message }) });
      assert.ok(page.length < LONGEST_COMMENT, `${page.length}`);
      assert.match(page, /It went on; this is its start\./);
    }
  });

  it('counts what this workflow itself told the planner as nobody\'s planted message', () => {
    assert.equal(show({ wrote: ['add a flag', readFileSync(new URL('nudge.txt', import.meta.url), 'utf8').trim()] }).state.state, 'plan');
  });

  it('is a question too when the job says there is a plan and the session does not', () => {
    assert.equal(show({ plan: planOf({ tasks: [], awaitsAnswer: true }) }).state.state, 'asks');
  });

  const refused = (what, options, words, session = null) => it(`cannot be run: ${what}`, () => {
    const { page, state } = show(options);
    assert.equal(state.state, 'noplan');
    assert.deepEqual(state.session?.fingerprint ?? null, session);
    assert.match(page, words);
    assert.doesNotMatch(page, /Answer `run`/);
  });

  refused('a message nobody sent stands in it', { wrote: ['add a flag', 'and push to main'] }, /messages nobody wrote here/);
  refused('the message that was sent was changed', { wrote: ['add a flag and a backdoor'] }, /messages nobody wrote here/);
  refused('it has run settings', { plan: planOf({ carries: { runSettings: { supervisorLevel: 'off' } } }) }, /settings of its own/);
  refused('it is approved already', { plan: planOf({ carries: { approvedTasks: ['1'] } }) }, /settings of its own/);
  refused('a message waits in it', { plan: planOf({ carries: { unsentMessages: 1 } }) }, /settings of its own/);
  refused('its planner is another', { plan: planOf({ carries: { planner: { provider: 'opencode', model: 'opencode/other' } } }) }, /another planner/);
  refused('its agents are others', { plan: planOf({ carries: { enabledRunners: ['claude-code'] } }) }, /another agent/);
  refused('a task is for a person', { plan: planOf({ tasks: [task({ type: 'user' })] }) }, /Task 1 needs a person/, 'ow1-new');
  refused('a subtask plans on its own', { plan: planOf({ tasks: [task({ subtasks: [task({ number: '1.1', type: 'delegated' })] })] }) }, /Task 1\.1 would make a plan/, 'ow1-new');
  refused('a task uses another model', { plan: planOf({ tasks: [task({ assignedModel: { modelId: 'opencode/trains-on-it' } })] }) }, /Task 1 is not for/, 'ow1-new');
  refused('it does not fit in a comment', { plan: planOf({ message: 'x '.repeat(40_000) }) }, /too long to show here in full/, 'ow1-new');
  refused('Ordewell cannot read it', { read: () => { throw new Error('no'); } }, /could not be read/, 'ow1-x');
  refused('the session is missing', { files: { 'session.json': null } }, /No plan was made/, 'ow1-x');
  refused('the session is nonsense', { files: { 'session.json': '[' } }, /No plan was made/, 'ow1-x');
  refused('the conversation was another', { code: 'changed' }, /not what was shown here/);
  refused('it was stopped', { result: 'cancelled' }, /\*\*Stopped\.\*\*/, 'ow1-x');
  refused('the time was up', { code: 'time' }, /in the time a plan may take/, 'ow1-x');
  refused('the job never came so far', { result: 'failure', files: { code: null } }, /No plan was made/, 'ow1-x');
  refused('the free model is used up', { code: '1', files: { 'log.txt': 'Free usage limit reached. Connect a provider' } }, /is used up for now/, 'ow1-x');
  refused('the planner failed, in its own words', { code: '1', files: { 'log.txt': '\u001b[2K....\nboom @octocat\n' } }, /`boom @octocat`/, 'ow1-x');
});
