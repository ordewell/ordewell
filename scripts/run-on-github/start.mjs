// The first job: whether anything was ordered, by whom, and may it happen now.
// Nothing of the repository runs here, and no word of the comment is read
// before GitHub has said that its author may write.
import { appendFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { github, newest, standing } from './github.mjs';
import { LONGEST_ORDER, orderInComment, orderInIssue, ownWords } from './orders.mjs';
import { comment, planBelow, planning, running, short } from './page.mjs';
import { FREE_MODEL, modelProblem } from './model.mjs';

const BUSY = ['planning', 'running'];
/** States whose plan was shown whole and did not end in a pull request, so that `run` can still mean it; `running` is one whose machine was lost. */
const RUNNABLE = ['plan', 'running', 'failed', 'stopped', 'limit'];
export const SESSION = 'ordewell-session';
/** Two people who answer at once: the plan one of them just had changed is not the one the other read. */
const TIME_TO_READ = 60_000;
/** All a planner is told, an issue's own text included: an environment variable holds 128 KiB, and a character may take three bytes. */
const LONGEST_TEXT = 40_000;

const silent = (why) => ({ go: '', why });
const answer = (say) => ({ go: '', say });

/** Whether every word of the issue is this person's: anyone else's stays out, since the agent would read it as an order. */
const isOwn = (issue, login) => issue.author?.login === login && !issue.othersEdited;

/** Who gave an order, by its comment or with 0 the issue: an id, and nothing for one that is gone. */
const askedBy = (id, issue) => (id === 0 ? issue : issue.comments.find((one) => one.databaseId === id))?.author?.databaseId;

/** An issue its own author names Ordewell in says what it is about. */
function goalWith(text, issue, login) {
  const own = isOwn(issue, login);
  const about = own ? [ownWords(issue.title), ownWords(issue.body)].filter(Boolean).join('\n\n') : '';
  return about ? `${text}\n\nThe issue this was written in, by the same person:\n\n${about}` : text;
}

/** The goal a comment, or with 0 the issue, asked for: only while it stands as it was, and is this person's own. */
function asked(id, issue, login) {
  const written = id === 0 ? issue : issue.comments.find((one) => one.databaseId === id);
  if (written?.author?.login !== login || written.lastEditedAt || written.othersEdited) return null;
  return (id === 0 ? orderInIssue(issue) : orderInComment(written.body))?.text ?? null;
}

/** What to do about an order. `run` is this run; everything else it goes by was read from GitHub a moment ago. */
export async function decide({ event, issue, api, run, model, key }) {
  const who = await standing(event, issue, api);
  if (who.no) return silent(who.no);
  const { login } = who;
  const said = event.comment ? orderInComment(who.comment.body) : orderInIssue(issue);
  if (!said) return silent('it orders nothing');
  const last = newest(issue.comments);
  const by = event.comment?.id ?? 0;
  if (last?.by === by) return silent('it was answered already');
  // Somebody pressed GitHub's *Re-run* on an old order: it was for what stood here then.
  if (run.attempt > 1 && last?.by > by) return silent('a later order was taken since');

  // A machine that was lost leaves its comment saying it still works.
  // So does one whose run is gone: deleted, or left behind when the issue moved here.
  const works = last && BUSY.includes(last.state) && last.job !== run.id ? await api.run(last.job) : null;
  const busy = !!works && works.status !== 'completed';
  if (said.order === 'stop') return busy ? { go: 'stop' } : silent('nothing is running');
  if (busy) return answer(`This is still ${last.state === 'planning' ? 'making the plan' : 'running'}. Wait for it to end, or answer \`stop\`.`);

  const problem = modelProblem(model, key);
  const own = async (session) => {
    const made = session && await api.run(session.run);
    const mine = await api.run(run.id);
    return !!made && !!mine && made.workflow_id === mine.workflow_id && ['issues', 'issue_comment'].includes(made.event) && !!await api.artifact(session.run, SESSION);
  };

  if (said.order === 'run') {
    if (!last) return silent('there is no plan here');
    if (last.state === 'asks') return answer('There is no plan yet: the planner waits for your answer, `Ordewell: your answer`.');
    if (last.state === 'done') return answer('This plan was already run. For more, write `Ordewell: what to do next`.');
    if (!RUNNABLE.includes(last.state)) return answer('There is no plan to run. Write `Ordewell: what to do` to get one.');
    const again = `Answer \`Ordewell: plan again\` for a new plan.`;
    if (last.tampered) return answer(`The plan's comment was edited by somebody, so it was not started. ${again}`);
    if (!(Date.parse(last.shownAt) < Date.parse(who.comment.createdAt))) return answer('The plan changed as you answered, so it was not started. Read it, then answer `run`.');
    if (last.state === 'plan' && !(askedBy(last.by, issue) === who.author) && Date.parse(who.comment.createdAt) - Date.parse(last.shownAt) < TIME_TO_READ) return answer('Somebody else had this plan made, moments before your answer. Read it, then answer `run`.');
    if (last.branch !== issue.head.branch || last.base !== issue.head.sha) return answer(`\`${issue.head.branch}\` has changed since this plan was made, so it was not started. ${again}`);
    if (last.model !== model) return answer(`The model was changed since this plan was made, so it was not started. ${again}`);
    if (problem) return answer(problem);
    if (!await own(last.session)) return answer(`The plan is no longer kept, so it was not started. ${again}`);
    const plan = planBelow(last.body);
    const state = { v: 1, state: 'running', by, job: run.id, session: last.session, asked: last.asked, base: last.base, branch: last.branch, model, goal: last.goal, tasks: last.tasks };
    return { go: 'run', login, session: last.session, base: last.base, goal: last.goal, state, edit: { id: last.id, body: comment(state, running({ log: run.log, tasks: last.tasks, now: Date.now() }), plan) } };
  }

  if (problem) return answer(problem);
  if (said.text.length > LONGEST_ORDER) return answer(`That is too long: at most ${LONGEST_ORDER.toLocaleString('en-US')} characters.`);
  // Everything before a finished run is one conversation, which the same planner
  // goes on with. Where it cannot, it starts afresh from the goal as it was asked.
  const open = !!last && last.state !== 'done';
  const session = open && !last.tampered && last.model === model && await own(last.session) ? last.session : null;
  const first = open && !session ? asked(last.asked, issue, login) : null;
  const whole = first ? `${first}\n\n${said.text}` : said.text;
  // What the pull request is called: the issue's own title says it best, for the first goal in it.
  const titled = event.comment && (!last || first) && isOwn(issue, login) && !orderInIssue(issue);
  const goal = session ? last.goal : short((titled && ownWords(issue.title)) || whole.split('\n').find((line) => line.trim()) || '', 100);
  const state = { v: 1, state: 'planning', by, job: run.id, session, asked: session || first ? last.asked : by, base: issue.head.sha, branch: issue.head.branch, model, goal };
  const text = session || !event.comment || (first && last.asked === 0) ? whole : goalWith(whole, issue, login);
  if (text.length > LONGEST_TEXT) return answer('That is too long together with the issue it stands in. Write it in a new issue.');
  return { go: 'plan', login, session, base: state.base, goal, text, state, post: comment(state, planning({ log: run.log })) };
}

/** A value for GITHUB_OUTPUT, whose end no text can name. */
const output = (name, value) => {
  const end = randomUUID();
  return `${name}<<${end}\n${value}\n${end}\n`;
};

async function main(env) {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const { number } = event.issue;
  const api = github({ token: env.GH_TOKEN, repository: env.GITHUB_REPOSITORY, api: env.GITHUB_API_URL });
  const run = { id: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT), log: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` };
  const issue = await api.issue(number, event.comment?.id);
  if (!issue) return;
  const model = env.MODEL || FREE_MODEL;
  const what = await decide({ event, issue, api, run, model, key: env.HAS_KEY === 'true' });
  if (what.why) console.log(`Nothing to do: ${what.why}.`);
  if (what.say) await api.comment(number, what.say);
  if (!what.go) return;
  const shown = what.post ? await api.comment(number, what.post) : what.edit ? await api.edit(what.edit.id, what.edit.body) : null;
  appendFileSync(env.GITHUB_OUTPUT, [
    output('go', what.go),
    output('comment', shown?.id ?? ''),
    // The jobs after this one take it from here, not from the comment, which people may edit meanwhile.
    output('state', what.state ? JSON.stringify(what.state) : ''),
    output('login', what.login ?? ''),
    output('model', model),
    output('branch', issue.head.branch),
    output('base', what.base ?? ''),
    output('text', what.text ?? ''),
    output('session-run', what.session?.run ?? ''),
    output('fingerprint', what.session?.fingerprint ?? ''),
  ].join(''));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.env);
