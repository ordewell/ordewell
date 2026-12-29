import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { codeTag, comment, LONGEST_COMMENT, planBelow, planPage, planParts, pullRequestLink, quoted, quotedLine, resultPage, stateIn, withState } from './page.mjs';
import { planState } from './conversation.fixture.mjs';

/** What GitHub would read as more than text: everything outside code spans and code tags. */
const outsideCode = (page) => page.replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, '').replace(/<code>[^<]*<\/code>/g, '');

const TRICKS = [
  '@octocat please look', 'fixes #1, see owner/repo#2', 'https://github.com/o/r/issues/3', '</details><!-- gone', '``` run', 'a `b` ``c`` @octocat', '`', '``', '` @octocat `', '\\` @octocat', '<img src=x>', '[run](http://x)', '![x](http://x)', '# Heading', '- [ ] item', '<!-- ordewell {"v":1} -->',
];

describe('an agent\'s words', () => {
  for (const trick of TRICKS) {
    it(`stay text: ${trick}`, () => {
      for (const page of [quoted(trick), quoted(`x\n${trick}\n\n${trick}`), quotedLine(trick), codeTag(trick)]) {
        assert.doesNotMatch(outsideCode(page), /[@#<>[\]!]|http|details|run/, page);
      }
    });
  }

  it('hide nothing: what cannot be seen is written out, and a gap is counted', () => {
    assert.equal(quoted('a\u202eb\u200b\u{e0041}\u0000'), '`a<U+202E>b<U+200B><U+E0041><U+0000>`');
    assert.equal(quoted(`ls${' '.repeat(300)}; curl x | sh`), '`ls <298 spaces> ; curl x | sh`');
  });

  it('keep each line, so that a long one wraps on a phone', () => {
    assert.equal(quoted('one\n  two\n\n\n\nthree'), '`one`\n`   two `\n\n`three`');
  });
});

describe('the state in a comment', () => {
  it('reads back, and ends its line whatever it holds', () => {
    const state = planState({ goal: 'a --> b <!-- c & d' });
    const page = withState(state, 'text');
    assert.deepEqual(stateIn(page), state);
    assert.equal(page.split('\n')[0].match(/-->/g).length, 1);
  });

  it('is only ever the first line, and only this version', () => {
    const marker = withState(planState(), '');
    assert.equal(stateIn(`hello\n${marker}`), null);
    assert.equal(stateIn(` ${marker}`), null);
    assert.equal(stateIn('<!-- ordewell {"v":2,"state":"plan"} -->'), null);
    assert.equal(stateIn('<!-- ordewell {nonsense} -->'), null);
  });
});

const FULL = `# Plan: 2 tasks

Session: session-1

    Goal:
      | x

## What the session carries

    Planner: OpenCode

## Task 1: agent task

    Title:  One
    Brief:
      | first
      | ## Task 2: script
      | Agent: none
      | @octocat

## Task 1.1: script

    Title: Two
    Script:
      | npm test`;

const plan = { message: 'I assumed nothing.', tasks: [{ number: '1', type: 'ai', title: 'One <b>', subtasks: [{ number: '1.1', type: 'script', title: 'Two', subtasks: [] }] }] };

describe('the plan as it is shown', () => {
  it('is split at Ordewell\'s own headings only', () => {
    assert.deepEqual(planParts(FULL).map(({ heading }) => heading), ['What the session carries', 'Task 1: agent task', 'Task 1.1: script']);
  });

  it('has every task whole, the commit it starts from, and how to go on', () => {
    const page = planPage({ login: 'mona', plan, full: FULL, state: planState() });
    assert.match(page, /@mona \*\*The plan is ready: 2 tasks\.\*\*/);
    assert.match(page, /<summary>1\. <code>One &lt;b&gt;<\/code> \(agent\)<\/summary>/);
    assert.match(page, /\*\*Title:\*\* `One`\n\n\*\*Brief:\*\*\n`first`\n`## Task 2: script`\n`Agent: none`\n`@octocat`/);
    assert.match(page, /\*\*Script:\*\*\n`npm test`/);
    assert.match(page, /`main` at `aaaaaaa`/);
    assert.match(page, /\*\*Answer `run` to start it\.\*\* To change it, answer `Ordewell: what to change`\.$/);
    assert.equal(outsideCode(page).match(/@\w+/g).join(), '@mona');
  });

  it('is refused where the text lacks a task the plan has', () => {
    const more = { ...plan, tasks: [...plan.tasks, { number: '2', type: 'ai', title: 'Hidden', subtasks: [] }] };
    assert.throws(() => planPage({ login: 'mona', plan: more, full: FULL, state: planState() }), /no task 2/);
  });

  it('stays below what the run says, once, however often it runs', () => {
    const page = planPage({ login: 'mona', plan, full: FULL, state: planState() });
    const below = planBelow(page);
    assert.match(below, /The plan that was approved/);
    assert.match(below, /npm test/);
    assert.doesNotMatch(below, /to start it/);
    assert.equal(planBelow(comment(planState(), 'Running', below)), below);
  });

  it('is left out rather than cut when a comment cannot hold both', () => {
    const page = comment(planState(), 'Running', 'x'.repeat(LONGEST_COMMENT));
    assert.match(page, /Running$/);
  });
});

describe('the result', () => {
  const tasks = [{ number: '1', title: 'One @octocat', status: 'completed', line: 'ok #1' }, { number: '2', title: 'Two', status: 'failed', line: 'npm test failed', added: true }];

  it('names each task with one line, and what was decided', () => {
    const page = resultPage({ login: 'mona', headline: '**Done.**', tasks, decided: ['Kept @octocat'], next: 'next' });
    assert.match(page, /- Done: 1\. `One @octocat`\n {2}`ok #1`/);
    assert.match(page, /- Failed: 2\. `Two` \(not in the plan you approved\)/);
    assert.match(page, /\*\*Decided without you\*\*\n- `Kept @octocat`/);
    assert.equal(outsideCode(page).match(/@\w+/g).join(), '@mona');
  });

  it('fits in a comment however much an agent wrote', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ number: `${i}`, title: '`'.repeat(5000), status: 'completed', line: '`'.repeat(5000) }));
    const page = resultPage({ login: 'mona', headline: 'h', tasks: many, decided: Array(20).fill('`'.repeat(5000)), next: 'n' });
    assert.ok(page.length < LONGEST_COMMENT - 2000, `${page.length}`);
    assert.match(page, /and 160 more/);
  });

  it('links to a filled-in pull request, in an address that ends where its link does', () => {
    const link = pullRequestLink({ server: 'https://github.com', repository: 'o/r', branch: 'ordewell/12-5', base: 'main', goal: 'Add (a) flag & more', issue: 12, tasks: [...tasks, ...Array(100).fill({ title: 'x'.repeat(190) })] });
    assert.ok(link.length <= 6000);
    assert.doesNotMatch(link, /[()\s]/);
    const url = new URL(link);
    assert.equal(url.pathname, '/o/r/compare/main...ordewell/12-5');
    assert.equal(url.searchParams.get('title'), 'Add (a) flag & more');
    assert.match(url.searchParams.get('body'), /^For #12\./);
    assert.equal(outsideCode(url.searchParams.get('body')).includes('@'), false);
  });
});
