// What Ordewell writes into an issue. Words an agent chose are a stranger's: they
// are only ever shown inside code, where GitHub links no name, no issue and no
// address and formats nothing, with what a reader could not see written out.

/** GitHub refuses a longer comment. */
export const LONGEST_COMMENT = 65_536;

/** Everything but a line break or a tab that a reader cannot see. */
const UNSEEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
/** Enough spaces to push what follows off a screen. */
const GAP = / {41,}/g;

const seen = (text) => String(text ?? '')
  .replace(/\r\n?/g, '\n')
  .replace(UNSEEN, (char) => `<U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`)
  .replace(/\t/g, '    ')
  .replace(GAP, (gap) => ` <${gap.length - 2} spaces> `);

export const short = (text, most) => {
  const chars = [...String(text ?? '')];
  return chars.length > most ? `${chars.slice(0, most - 1).join('').trimEnd()}…` : chars.join('');
};

/** One line in a code span. Its fence is longer than any run of backticks in it, so nothing in it can end it. */
function span(line) {
  const longest = Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  // A span drops one space at each end when both are there, or when a backtick needs one.
  const pad = /^[ `]|[ `]$/.test(line) ? ' ' : '';
  return `${fence}${pad}${line}${pad}${fence}`;
}

/** An agent's text, line by line. Lines, not a block: a block does not wrap on a phone, and what runs off its edge goes unread. */
export const quoted = (text) => seen(text).split('\n').map((line) => (line.trim() ? span(line) : '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();

/** An agent's text on one line. */
export const quotedLine = (text, most = 200) => {
  const line = short(seen(text).replace(/\s+/g, ' ').trim(), most);
  return line ? span(line) : '';
};

/** The same inside a tag such as `<summary>`, where Markdown is not read. */
export const codeTag = (text, most = 200) => `<code>${short(seen(text).replace(/\s+/g, ' ').trim(), most).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code>`;

export const fold = (summary, inside) => `<details><summary>${summary}</summary>\n\n${inside}\n\n</details>`;

// What the next job and the next answer have to know stands in the comment's
// first line, unseen: only this repository's own workflows can write a comment of
// github-actions, and an agent's words never start one of Ordewell's.
const STATE = /^<!-- ordewell (\{.*\}) -->$/;

export function withState(state, page) {
  const json = JSON.stringify(state).replace(/[<>&-]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `<!-- ordewell ${json} -->\n${page}`;
}

export function stateIn(body) {
  const line = STATE.exec(String(body ?? '').split(/\r?\n/, 1)[0]);
  if (!line) return null;
  try {
    const state = JSON.parse(line[1]);
    return state?.v === 1 && typeof state.state === 'string' ? state : null;
  } catch {
    return null;
  }
}

const PLAN_STARTS = '<!-- the plan -->';

/** The body as GitHub takes it. The plan below it is dropped before anything the run says is. */
export function comment(state, above, plan = '') {
  const whole = withState(state, plan ? `${above}\n\n${plan}` : above);
  if (whole.length <= LONGEST_COMMENT || !plan) return whole;
  return withState(state, above);
}

const howMany = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
export const clock = (at) => {
  const date = new Date(at);
  const day = date.toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10) ? '' : `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, `;
  return `${day}${date.toISOString().slice(11, 16)} UTC`;
};

export const CHANGE = '`Ordewell: what to change`';
export const STOP = 'To end it, answer `stop`.';

export const planning = ({ log }) => `**Making a plan.** This takes a few minutes. [Follow it](${log}). ${STOP}`;

export const running = ({ log, tasks, now }) => `**Running ${howMany(tasks, 'task')}** since ${clock(now)}. [Follow it](${log}). ${STOP}`;

/** A task's heading and its text, from what `ordewell plan --full` prints: Ordewell's own lines stand at the margin, an agent's never do. */
export function planParts(full) {
  const parts = [];
  for (const line of full.split('\n')) {
    const heading = /^## (.*)$/.exec(line)?.[1];
    if (heading !== undefined) parts.push({ heading, lines: [] });
    else parts.at(-1)?.lines.push(line.replace(/^ {4}/, ''));
  }
  return parts.map(({ heading, lines }) => ({ heading, text: lines.join('\n').trim() }));
}

/**
 * A task's text for a small screen: Ordewell's own labels in bold, and what an
 * agent wrote as code without the bar that marks it in a terminal. An agent's
 * line that looks like a label is therefore not in bold.
 */
const taskText = (text) => text.split('\n').map((line) => {
  const written = /^ +\| ?(.*)$/.exec(line)?.[1];
  if (written !== undefined) return quoted(written);
  const [, label, value] = /^([A-Z][A-Za-z -]*:)\s*(.*)$/.exec(line) ?? [];
  if (!label) return quoted(line.trim());
  return `${value ? '' : '\n'}**${label}**${value ? ` ${quoted(value)}` : ''}`;
}).join('\n').replace(/\n{3,}/g, '\n\n').trim();

const KINDS = { ai: 'agent', script: 'script', user: 'by hand', delegated: 'subplanner' };

/**
 * The plan a person approves. `full` is what Ordewell prints of it and `plan` the
 * same as JSON: every task is shown whole, and a plan too long for a comment is
 * not shown in part but refused by the caller.
 */
export function planPage({ login, plan, full, state }) {
  const flat = plan.tasks.flatMap(function below(task) { return [task, ...task.subtasks.flatMap(below)]; });
  const texts = new Map(planParts(full).map(({ heading, text }) => [/^Task (\S+): /.exec(heading)?.[1], text]));
  const tasks = flat.map((task) => {
    const text = texts.get(task.number);
    if (!text) throw new Error(`The plan's text has no task ${task.number}.`);
    return fold(`${task.number}. ${codeTag(task.title)} (${KINDS[task.type] ?? 'task'})`, taskText(text));
  });
  const above = [
    `@${login} **The plan is ready: ${howMany(flat.length, 'task')}.** Nothing has run yet.`,
    ...(plan.message ? [quoted(plan.message)] : []),
  ];
  const below = `It starts from \`${state.branch}\` at \`${state.base.slice(0, 7)}\`, with \`${state.model}\`. The agents run commands without asking, on a machine of GitHub's that cannot change your repository.`;
  return comment({ ...state, tasks: flat.length }, [...above, ...tasks, below, `**Answer \`run\` to start it.** To change it, answer ${CHANGE}.`].join('\n\n'));
}

/**
 * The plan as it stands below what a run says of itself, taken from the comment
 * that was approved. Only Ordewell's own lines start a fold: each of an agent's
 * stands in a code span.
 */
export function planBelow(body) {
  const lines = String(body).replace(/\r\n?/g, '\n').split('\n');
  const kept = lines.indexOf(PLAN_STARTS);
  if (kept >= 0) return lines.slice(kept).join('\n');
  const from = lines.findIndex((line) => line.startsWith('<details>'));
  const to = lines.lastIndexOf('</details>');
  return from < 0 || to < from ? '' : `${PLAN_STARTS}\n${fold('The plan that was approved', lines.slice(from, to + 1).join('\n'))}`;
}

/** A question too long for a comment is cut, and says so. */
function asked(message) {
  const whole = quoted(message);
  return whole.length < LONGEST_COMMENT / 2 ? whole : `${quoted(short(message, 3_000))}\n\nIt went on; this is its start.`;
}

export const questionPage = ({ login, message }) => [
  `@${login} **Ordewell asks:**`,
  asked(message) || 'The planner gave no plan and said nothing.',
  'Answer `Ordewell: your answer`. No machine runs until then.',
].join('\n\n');

/** A used-up allowance, and what helps. `until` is when it comes back, where the agent said so. */
export function limitWords({ model }, until) {
  const when = until && !Number.isNaN(Date.parse(until)) ? `until ${clock(until)}` : 'for now, and nobody says until when';
  return `**\`${model}\` is used up ${when}.** A key of your own has its own limit.`;
}

const STATUS = { completed: 'Done', failed: 'Failed', skipped: 'Skipped' };

/** So that every line fits in one comment, even one of backticks alone, whose fences are twice its length. */
const MOST_LINES = 40;

/** How a run ended. Task lines and decisions are an agent's words. */
export function resultPage({ login, headline, tasks, decided, next, log = '' }) {
  const lines = tasks.slice(0, MOST_LINES).map(({ number, title, status, line, added }) => `- ${STATUS[status] ?? 'Not finished'}: ${number}. ${quotedLine(title)}${added ? ' (not in the plan you approved)' : ''}${line ? `\n  ${quotedLine(line)}` : ''}`);
  if (tasks.length > MOST_LINES) lines.push(`- and ${tasks.length - MOST_LINES} more`);
  return [
    `@${login} ${headline}`,
    ...(log ? [quoted(log)] : []),
    ...(lines.length > 0 ? [lines.join('\n')] : []),
    ...(decided.length > 0 ? [`**Decided without you**\n${decided.map((one) => `- ${quotedLine(one)}`).join('\n')}`] : []),
    next,
  ].join('\n\n');
}

/** GitHub refuses an address that is too long, and gives no number. */
const LONGEST_LINK = 6_000;

/** The address of GitHub's own form for a pull request, filled in. The person who opens it is its author. */
export function pullRequestLink({ server, repository, branch, base, goal, issue, tasks }) {
  const path = `${server}/${repository}/compare/${[base, branch].map((name) => name.split('/').map(encodeURIComponent).join('/')).join('...')}`;
  const link = (lines) => `${path}?${new URLSearchParams({ quick_pull: '1', title: short(goal, 72), body: [`For #${issue}. Planned and run by Ordewell: the plan and how each task ended are there.`, ...(lines.length > 0 ? [lines.join('\n')] : [])].join('\n\n') })}`.replace(/\(/g, '%28').replace(/\)/g, '%29');
  const lines = [];
  for (const { title } of tasks) {
    if (link([...lines, `- ${quotedLine(title)}`]).length > LONGEST_LINK) break;
    lines.push(`- ${quotedLine(title)}`);
  }
  return link(lines);
}
