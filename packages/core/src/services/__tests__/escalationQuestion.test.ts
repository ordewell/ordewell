import { describe, expect, it } from 'vitest';
import { firstStepOf, questionOf } from '../escalationQuestion';

const KEY = `sk-ant-api03-${'A1b2C3d4E5'.repeat(9)}-AAAAAA`;

describe('questionOf', () => {
  it('is a short question as it was asked, line breaks and all, with nothing kept back', () => {
    expect(questionOf('Which database should I use?\n\n- Postgres\n- SQLite')).toEqual({ ask: 'Which database should I use?\n- Postgres\n- SQLite' });
  });

  it('is nothing when nothing was said', () => {
    expect(questionOf('')).toBeUndefined();
    expect(questionOf(' \n\u200b\u001b[0m ')).toBeUndefined();
  });

  it('starts a long message at its question, and keeps the whole one tap away', () => {
    const report = `I read the module. ${'It has many callers and each has its own rules. '.repeat(8).trim()}`;
    const said = `${report}\n\nShould I keep the old column?\n\nYes keeps both for one release.`;
    expect(questionOf(said)).toEqual({ ask: 'Should I keep the old column?\nYes keeps both for one release.', whole: said });
  });

  it('starts at the first of several questions asked together', () => {
    const said = `${'I looked at the code. '.repeat(20).trim()}\n\n1. Which port?\n\n2. Which host?`;
    expect(questionOf(said)?.ask).toBe('1. Which port?\n2. Which host?');
  });

  it('finds the question at the end of one long paragraph', () => {
    const said = `${'The build passes on every platform we have. '.repeat(12)}Shall I publish it now?`;
    expect(questionOf(said)).toEqual({ ask: 'Shall I publish it now?', whole: said });
  });

  it('ends on what is asked for without a question mark, and never on a mark in code or a link', () => {
    const said = `${'I set it up. '.repeat(30).trim()}\n\n\`\`\`\nconst a = b ? 1 : 2; // why?\n\`\`\`\n\nSee https://example.com/?q=1 and tell me which plan you want.`;
    expect(questionOf(said)?.ask).toBe('See https://example.com/?q=1 and tell me which plan you want.');
  });

  it.each([['Arabic', 'أي قاعدة بيانات تريد؟'], ['Hebrew', 'באיזה מסד נתונים להשתמש?'], ['Japanese', 'どのデータベースを使いますか？']])('finds a question in %s, its letters untouched', (_, question) => {
    expect(questionOf(`${'x y. '.repeat(100).trim()}\n\n${question}`)?.ask).toBe(question);
  });

  it('is cut to a few lines, and its whole text to a bound that keeps the end, splitting no character', () => {
    const asked = questionOf(Array.from({ length: 30 }, (_, i) => `${i + 1}. Is option ${i + 1} fine?`).join('\n'));
    expect(asked?.ask).toBe('1. Is option 1 fine?\n2. Is option 2 fine?\n3. Is option 3 fine?\n4. Is option 4 fine?…');
    const long = questionOf(`${'🧪🧪🧪 '.repeat(20_000)}. Ship it?`);
    expect(long?.ask).toBe('Ship it?');
    expect(long!.whole!.length).toBeLessThanOrEqual(4_001);
    expect(long!.whole).toMatch(/^…🧪.* Ship it\?$/u);
    expect(long!.whole).not.toMatch(/\p{Cs}/u);
    const unbroken = questionOf('a'.repeat(5_000))!;
    expect(unbroken.ask).toBe(`${'a'.repeat(240)}…`);
  });

  it('holds no secret, however it was hidden, in either part', () => {
    const said = `I used ${KEY}.\n\n${'Then more. '.repeat(40)}\n\nMay I keep ${KEY.slice(0, 20)}\u200b${KEY.slice(20)} in .env?`;
    const asked = JSON.stringify(questionOf(said));
    expect(asked).toContain('REDACTED');
    expect(asked).not.toContain('A1b2C3d4E5');
  });

  it.each(['\u200b', '\u00ad', '\u2060', '\u0008', '\u200c', '\u200d', '\u200e', '\u200f', '\u061c', '\u034f', '\ufe0f', '\u3164', '\u{e0100}', '\u001b[1m', '**'])('finds a key split by %j, in both parts and in a step', (split) => {
    for (const at of [15, 20, 60]) {
      const split2 = split === '**' ? `${KEY.slice(0, at)}**${KEY.slice(at)}**` : `${KEY.slice(0, at)}${split}${KEY.slice(at)}`;
      const shown = JSON.stringify([questionOf(`May I keep ${split2} in .env?`), questionOf(`${'Then more. '.repeat(40)}\n\nMay I keep ${split2} in .env?`), firstStepOf({ description: `Paste ${split2} there` })]);
      expect(shown.match(/REDACTED/g)).toHaveLength(4);
      expect(shown).not.toMatch(/C3d4E5|AAAAAA/);
    }
  });

  const REPORT = 'The build passes on every platform we have. '.repeat(12).trim();
  it('is the last question, not one a report opens with', () => {
    expect(questionOf(`What did I find? ${REPORT} Do you want me to delete the table?`)?.ask).toBe('Do you want me to delete the table?');
    expect(questionOf(`Why did it fail? ${REPORT}\n\nDo you want me to delete the table?`)?.ask).toBe('Do you want me to delete the table?');
    expect(questionOf(`${REPORT}\n\nWhich database?\n- Postgres\n- SQLite\n\nWhich port?`)?.ask).toBe('Which database?\n- Postgres\n- SQLite\nWhich port?');
    expect(questionOf(`${REPORT} Should I use a cache, e.g. Redis?`)?.ask).toBe('Should I use a cache, e.g. Redis?');
  });

  it.each(['Really drop it?!', 'Which one (A or B?).', 'Which of these?:', 'Shall I?🙏', '<b>Shall I?</b>', 'להמשיך?\u200f', 'Να συνεχίσω;', 'Quel port ?'])('knows %j for a question', (question) => {
    expect(questionOf(`${REPORT}\n\n${question}\n\nI have stopped until then.`)?.ask).toBe(`${question}\nI have stopped until then.`);
  });

  it('takes no question from code in a list or in a line', () => {
    expect(questionOf(`${REPORT}\n\n1. Like this:\n\n    \`\`\`\n    x ? 1 : 2\n    \`\`\`\n\nTell me which of \`a ? b\` you want.`)?.ask).toBe('Tell me which of `a ? b` you want.');
  });

  it('drops what a terminal would act on and what would reorder the text', () => {
    expect(questionOf('\u001b[31mDelete\u001b[0m \u202egnp.exe\u202c\u2066?\u0007')?.ask).toBe('Delete gnp.exe?');
  });

  it('reads as words where it was written as markdown, which nothing renders', () => {
    expect(questionOf('## Decision\n**Which one?** ![x](https://evil.example/p.png)')?.ask).toBe('Decision\nWhich one? ![x](https://evil.example/p.png)');
    expect(questionOf('Lint **/*.ts and **/*.js?')?.ask).toBe('Lint **/*.ts and **/*.js?');
  });

  it('takes no time over hostile text', () => {
    for (const part of ['**a', '\u001b[', '? ', '\n\n?', '```\n', '. ']) {
      const started = performance.now();
      questionOf(part.repeat(60_000));
      expect(performance.now() - started, JSON.stringify(part)).toBeLessThan(2_000);
    }
  });
});

describe('firstStepOf', () => {
  const step = (order: number, instruction: string, completed = false) => ({ order, instruction, completed });

  it('is the first step still to do, with all of them one tap away', () => {
    expect(firstStepOf({ userSteps: [step(2, 'Copy the key'), step(1, 'Open the console', true), step(3, 'Paste it')], description: 'd' }))
      .toEqual({ ask: 'Copy the key', whole: '1. Open the console\n2. Copy the key\n3. Paste it' });
    expect(firstStepOf({ userSteps: [step(1, 'Open the console')], description: 'd' })).toEqual({ ask: 'Open the console' });
  });

  it('is what the task says to do when it lists no steps, from its start', () => {
    expect(firstStepOf({ description: 'Create the account. Is it paid?' })).toEqual({ ask: 'Create the account. Is it paid?' });
    expect(firstStepOf({ description: '', prompt: 'Sign the form' })).toEqual({ ask: 'Sign the form' });
    expect(firstStepOf({ description: ' ' })).toBeUndefined();
  });

  it('starts at its start however long it is', () => {
    const long = firstStepOf({ description: `FIRST: open the console. ${'x '.repeat(60_000)}` });
    expect(long?.ask).toMatch(/^FIRST: open/);
    expect(long?.whole).toMatch(/^FIRST: open/);
  });

  it('holds no secret', () => {
    expect(JSON.stringify(firstStepOf({ userSteps: [step(1, `Paste ${KEY}`), step(2, `Then ${KEY}`)], description: '' }))).not.toContain('A1b2C3d4E5');
  });
});
