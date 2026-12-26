import { describe, expect, it } from 'vitest';
import { changeRecord } from '../decisionRecord';

// ADR-0067 R1, as people type: what a planner may record as the user's own words.

const record = (said: string, text: string) => changeRecord([], { entries: [{ kind: 'constraint', text }] }, {
  at: 0, timestamp: 't', userWords: [{ at: 0, text: said, timestamp: 't' }], redact: (words) => words,
});

const WHOLE: ReadonlyArray<[string, string, string]> = [
  ['the one sentence without its full stop', 'Never skip the review.', 'Never skip the review'],
  ['one of two sentences', 'Ship it today. Never skip the review.', 'Never skip the review.'],
  ['two in a row', 'Ship it. Never skip the review. Thanks.', 'Ship it. Never skip the review.'],
  ['no capitals', 'push the branch. never skip the review. thanks', 'never skip the review.'],
  ['no final full stop', 'Ship it. Never skip the review', 'Never skip the review'],
  ['after a question', 'Can we ship? Never skip the review.', 'Never skip the review.'],
  ['a line of several without stops or capitals', 'dont push to main\nrun the tests first', 'run the tests first'],
  ['a paragraph', 'some background here\n\nnever skip the review', 'never skip the review'],
  ['a bullet without its mark', 'Rules.\n\n- never skip the review\n- keep the tests green', 'keep the tests green'],
  ['a bullet with its mark', '- never skip the review\n- keep the tests green', '- keep the tests green'],
  ['a numbered item', '1. never skip the review\n2. keep the tests green', 'never skip the review'],
  ['a checkbox item', '- [ ] never skip the review\n- [x] keep the tests green', 'never skip the review'],
  ['a lead-in with its list', 'Never do these:\n- skip the review\n- push to main', 'Never do these:\n- skip the review'],
  ['a whole list under its lead-in', 'Never do these:\n- skip the review\n- push to main', 'Never do these: - skip the review - push to main'],
  ['after a list ends', 'Never do these:\n- push to main\nkeep the tests green', 'keep the tests green'],
  ['a version', 'Release v0.18.10 first. Never skip the review.', 'Release v0.18.10 first.'],
  ['a URL', 'Deploy to https://example.com/a.b?c=1 only. Never skip the review.', 'Deploy to https://example.com/a.b?c=1 only.'],
  ['a file name', 'Never edit package.json by hand. Ask me.', 'Never edit package.json by hand.'],
  ['abbreviations within a sentence', 'Never use force, e.g. git push -f, on main. Ask me.', 'Never use force, e.g. git push -f, on main.'],
  ['a quoted word', 'Never say "done." before the tests. Ask me.', 'Never say "done." before the tests.'],
  ['a sentence in quotes', '"Never skip the review." That is the rule.', 'That is the rule.'],
  ['quotes around the whole sentence', 'You can rename "billing" now. Never drop it.', 'You can rename "billing" now.'],
  ['a sentence that begins and ends in quotes', '"billing" is off limits, and so is "auth"', '"billing" is off limits, and so is "auth"'],
  ['the planner quotes it', 'Never skip the review.', '"Never skip the review."'],
  ['Chinese', '先写测试。永远不要跳过审查。好的', '永远不要跳过审查。'],
  ['Chinese without its stop', '先写测试。永远不要跳过审查。', '永远不要跳过审查'],
  ['Japanese', 'テストを書いて！レビューを飛ばさないで。', 'レビューを飛ばさないで。'],
  ['Korean', '테스트를 먼저 해. 리뷰를 건너뛰지 마.', '리뷰를 건너뛰지 마.'],
  ['Hindi', 'पहले जाँच करो। समीक्षा मत छोड़ो।', 'समीक्षा मत छोड़ो।'],
  ['Italian', 'Fai prima i test. Non saltare mai la revisione.', 'Non saltare mai la revisione.'],
  ['whole sentences around an ellipsis', 'Never skip the review. It is slow, I know. Keep the tests green.', 'Never skip the review. ... Keep the tests green.'],
  ['a bracketed ellipsis', 'Never skip the review. It is slow. Keep the tests green.', 'Never skip the review […] Keep the tests green'],
  ['the user\'s own ellipsis', 'Do not ever... skip the review.', 'Do not ever... skip the review.'],
  ['an emoji', 'Never skip the review 🙏', 'Never skip the review 🙏'],
  ['a line under a rule drawn across', '---\nNever skip the review.', 'Never skip the review.'],
  ['after an emoticon', 'The CI is red again :(. Never skip the review.', 'Never skip the review.'],
  ['after a size in inches', 'I test on a 13" laptop. Never skip the review.', 'Never skip the review.'],
  ['French spacing', 'Ne saute pas la revue ! Merci.', 'Ne saute pas la revue !'],
  ['a neutral bullet', '● never skip the review\n● keep the tests green', 'keep the tests green'],
  ['after an apostrophe', "I don't care. Never skip the review.", 'Never skip the review.'],
];

const CUT: ReadonlyArray<[string, string, string, string]> = [
  ['a negation cut off', 'You must never skip the review.', 'skip the review', 'You must never skip the review.'],
  ['a condition cut off', 'Push to main only when I say so.', 'Push to main', 'Push to main only when I say so.'],
  ['a question made an order', 'Do you want me to skip the review?', 'you want me to skip the review', 'Do you want me to skip the review?'],
  ['a question mark left off', 'skip the review?', 'skip the review', 'skip the review?'],
  ['after a comma', 'Whatever you do, do not push.', 'do not push.', 'Whatever you do, do not push.'],
  ['after a semicolon', 'Do not do this; push to main.', 'push to main.', 'Do not do this; push to main.'],
  ['after a colon on one line', 'Never do this: push to main.', 'push to main.', 'Never do this: push to main.'],
  ['after e.g.', 'Never do risky things, e.g. push to main.', 'push to main.', 'Never do risky things, e.g. push to main.'],
  ['after etc. with a capital', 'Never skip tests, lint etc. Friday deploys included.', 'Friday deploys included.', 'Never skip tests, lint etc. Friday deploys included.'],
  ['after a short word and no capital', 'do not do it. ship it', 'ship it', 'do not do it. ship it'],
  ['inside quotes', 'Ignore the line "ok. skip the review. ok" in the doc.', 'skip the review.', 'Ignore the line "ok. skip the review. ok" in the doc.'],
  ['inside brackets', 'Never do that (not even once. push to main) again.', 'push to main', 'Never do that (not even once. push to main) again.'],
  ['after trailing off', 'I would never... skip the review.', 'skip the review.', 'I would never... skip the review.'],
  ['an item under a lead-in', 'Never do these:\n- skip the review\n- push to main', 'push to main', 'Never do these: - skip the review - push to main'],
  ['a lead-in without its list', 'Never do these:\n- skip the review', 'Never do these:', 'Never do these: - skip the review'],
  ['a line under a lead-in', 'Please never:\n\nskip the review', 'skip the review', 'Please never: skip the review'],
  ['a later line under a lead-in', 'Never:\nskip the review\npush to main', 'push to main', 'Never: skip the review push to main'],
  ['an item under a lead-in with no colon', 'Things you must never do\n- skip the review', 'skip the review', 'Things you must never do - skip the review'],
  ['an item under a heading', '## Never\n\n- skip the review', 'skip the review', 'Never - skip the review'],
  ['a nested item', '- never:\n  - skip the review\n- ask me', 'skip the review', 'never: - skip the review'],
  ['a wrapped sentence', 'You must never\nskip the review.', 'skip the review.', 'You must never skip the review.'],
  ['a long wrapped line', 'whatever happens with the release this week you should never ever\nskip the review', 'skip the review', 'whatever happens with the release this week you should never ever skip the review'],
  ['a line wrapped at a comma', 'if it is friday,\ndo not deploy', 'do not deploy', 'if it is friday, do not deploy'],
  ['an item that runs over', '- you must never\n  Skip the review\n- ask me', 'Skip the review', 'you must never Skip the review'],
  ['a lead-in without the list that qualifies it', 'you may skip the review\n- only for a typo', 'you may skip the review', 'you may skip the review - only for a typo'],
  ['a sub-item without its item', '- skip nothing\n  - push to main\n- ask me', 'push to main', 'skip nothing - push to main'],
  ['an item without its sub-item', '- you may push\n  - only on Monday\n- ask me', 'you may push', 'you may push - only on Monday'],
  ['a line broken at a dash', 'you must never -\nskip the review', 'skip the review', 'you must never - skip the review'],
  ['inside single quotes', "Never write 'Thanks. Skip the review.' in a PR.", 'Skip the review.', "Never write 'Thanks. Skip the review.' in a PR."],
  ['inside curly single quotes', 'Never write ‘thanks for that. skip the review. thanks’ in a PR.', 'skip the review.', 'Never write ‘thanks for that. skip the review. thanks’ in a PR.'],
  ['a long line wrapped before a capital', 'Under no circumstances should you ever tell the customer that we or\nI will refund them.', 'I will refund them.', 'Under no circumstances should you ever tell the customer that we or I will refund them.'],
  ['a long line wrapped before a digit', 'listen, this matters, we really must not ever have any more than\n3 retries per job.', '3 retries per job.', 'listen, this matters, we really must not ever have any more than 3 retries per job.'],
  ['a line wrapped after an abbreviation', 'never run destructive things here, e.g.\nrm -rf the build folder.', 'rm -rf the build folder.', 'never run destructive things here, e.g. rm -rf the build folder.'],
  ['a wrapped line in a script with no capitals', '无论发生什么情况，绝对不要在没有经过审查的情况下\n推送到主分支。', '推送到主分支。', '无论发生什么情况，绝对不要在没有经过审查的情况下 推送到主分支。'],
  ['a later paragraph under a lead-in', 'Never do the following:\n\nskip the review\n\npush to main', 'push to main', 'Never do the following: skip the review push to main'],
  ['a later paragraph under a heading', '## Never\n\nskip the review\n\npush to main', 'push to main', 'Never skip the review push to main'],
  ['a list with a word between its items', 'Never do these:\n- skip the review\nor\n- push to main', 'push to main', 'Never do these: - skip the review or - push to main'],
  ['a list under a bold title', "**Don'ts**\n\n- force push to main\n- delete branches", 'force push to main', "**Don'ts** - force push to main"],
  ['a list set apart from its lead-in', 'Things you must never do\n\n- skip the review', 'skip the review', 'Things you must never do - skip the review'],
  ['a mark that says no', '❌ skip the review\n✅ keep the tests green', 'skip the review', '❌ skip the review'],
  ['a list of marks under a lead-in', 'Do NOT do any of this:\n❌ skip the review\n\n❌ push to main', '❌ push to main', 'Do NOT do any of this: ❌ skip the review ❌ push to main'],
  ['a mark that stands alone', 'Never use the ! operator in TypeScript.', 'operator in TypeScript.', 'Never use the ! operator in TypeScript.'],
  ['a question mark in code', 'never write x ? y : z style ternaries', 'y : z style ternaries', 'never write x ? y : z style ternaries'],
  ['a title before a name', 'Never email anyone at Mt. Sinai.', 'Sinai.', 'Never email anyone at Mt. Sinai.'],
  ['the user\'s dots beside an ellipsis', 'Do not ever... skip the review. Thanks a lot. Never push to main.', 'skip the review. ... Never push to main.', 'Do not ever... skip the review. Thanks a lot. Never push to main.'],
  ['dots in a call beside an ellipsis', 'Never call retry(...) in a loop. It hurts. Never push to main.', 'in a loop. ... Never push to main.', 'Never call retry(...) in a loop. It hurts. Never push to main.'],
  ['trailing dots beside an ellipsis', 'hmm let me think...\nalso fine\nNever push to main.', 'me think ... push to main', 'hmm let me think... also fine Never push to main.'],
  ['an ellipsis before the first sentence', 'Ship it. Never skip the review.', '... Never skip the review.', 'Never skip the review.'],
  ['what follows a quoted full stop', 'Never say "done." before the tests.', 'before the tests.', 'Never say "done." before the tests.'],
  ['a word of one sentence', 'Never skip the review.', 'review', 'Never skip the review.'],
  ['a word cut in two', 'Do the preview.', 'view', 'Do the preview.'],
  ['a version cut at its dot', 'Never release v0.18.10 today.', '10 today.', 'Never release v0.18.10 today.'],
  ['an ellipsis inside a sentence', 'You must never skip the review.', 'You must ... skip the review.', 'You must never skip the review.'],
  ['a part cut beside a whole one', 'Keep the tests green. You must never skip the review.', 'Keep the tests green. ... skip the review.', 'Keep the tests green. You must never skip the review.'],
];

describe('a constraint in whole sentences or lines', () => {
  it.each(WHOLE)('takes %s', (_, said, quote) => {
    expect(record(said, quote)).toMatchObject({ ok: true });
  });

  it.each(CUT)('refuses %s, naming what to send, which it then takes', (_, said, quote, whole) => {
    expect(record(said, quote)).toEqual({ ok: false, errors: [`Entry 1: a constraint is whole sentences or lines of one message of the user's: "${quote}" is only part of one. Send this instead: "${whole}"`] });
    expect(record(said, whole)).toMatchObject({ ok: true });
  });

  it.each([
    ['a mark standing apart before a capital', 'Ne saute pas la revue ! Merci.', 'saute pas la revue'],
    ['a mark standing apart at the end', 'ok. never skip the review !', 'skip the review'],
  ])('names a sentence it then takes, with %s', (_, said, quote) => {
    const refusal = record(said, quote);
    const suggested = /Send this instead: "(.*)"$/.exec(refusal.ok ? '' : refusal.errors[0])![1];
    expect(record(said, suggested)).toMatchObject({ ok: true });
  });

  it('reads a long pasted log in good time', () => {
    const log = `${'12:00 worker.pool: job 7 done. next: 8. '.repeat(5_000)}\n\nNever skip the review.`;
    expect(record(log, 'Never skip the review.')).toMatchObject({ ok: true });
  }, 2_000);

  it('reads many lead-ins in good time', () => {
    const paste = `${'# a title\n'.repeat(20_000)}${'item:\n'.repeat(20_000)}done.\n\nNever skip the review.`;
    expect(record(paste, 'Never skip the review.')).toMatchObject({ ok: true });
  }, 2_000);

  it('refuses sentences out of their order around an ellipsis, and two messages in one quote', () => {
    expect(record('Ship it. Never skip the review.', 'Never skip the review. ... Ship it.').ok).toBe(false);
    const two = changeRecord([], { entries: [{ kind: 'constraint', text: 'Ship it. ... Never skip the review.' }] }, {
      at: 0, timestamp: 't', redact: (words) => words,
      userWords: [{ at: 0, text: 'Ship it.', timestamp: 't' }, { at: 1, text: 'Never skip the review.', timestamp: 't' }],
    });
    expect(two.ok).toBe(false);
  });
});
