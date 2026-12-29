// The words that start and steer Ordewell in an issue. There are three, and each
// counts only where it cannot be an ordinary remark: `Ordewell:` as the very
// first word, with its colon, and `run` or `stop` as the whole comment.
// run-on-github.yml's first `if` reads the same words, so that any other comment
// starts no machine; what it lets through is judged again here.

/** An IME's full-width colon counts, since that is what such a phone types. */
const NAMED = /^ordewell[:：]/i;
const WORD = /^(run|stop)[.!]?$/i;

/** Longer than any goal a person types, and far below what an environment variable may hold. */
export const LONGEST_ORDER = 20_000;

/**
 * What a person wrote, less what is not theirs or what they cannot see: quoted
 * lines, HTML comments (an issue template's, or some that came with pasted
 * text) and invisible characters, which can carry words of their own.
 */
export function ownWords(text) {
  const seen = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .replace(/(?![\n\t\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{e0000}-\u{e0fff}]/gu, '');
  let fence = '';
  const kept = seen.split('\n').filter((line) => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = '';
      return true;
    }
    if (mark) fence = mark;
    return !/^\s*>/.test(line);
  });
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const afterName = (text) => (NAMED.test(text) ? ownWords(text.replace(NAMED, '')) : null);

/** What a comment orders: `{ order: 'say', text }`, `{ order: 'run' }`, `{ order: 'stop' }`, or null for an ordinary one. */
export function orderInComment(body) {
  const text = String(body ?? '').trim();
  const word = WORD.exec(text)?.[1];
  if (word) return { order: word.toLowerCase() };
  const said = afterName(text);
  return said ? { order: 'say', text: said } : null;
}

/** What a new issue orders: its title or its text names Ordewell, and both together are the goal. */
export function orderInIssue({ title, body }) {
  const inTitle = afterName(String(title ?? '').trim());
  const inBody = afterName(String(body ?? '').trim());
  if (inTitle === null && inBody === null) return null;
  const text = [inTitle ?? ownWords(title), inBody ?? ownWords(body)].filter(Boolean).join('\n\n');
  return text ? { order: 'say', text } : null;
}
