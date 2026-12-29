// The last job: publishes what a finished run made and says how it ended. It
// may write to the repository, and so runs nothing of it.
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { github, newest, standing } from './github.mjs';
import { comment, limitWords, planBelow, pullRequestLink, quotedLine, resultPage } from './page.mjs';
import { Refused, publish } from './publish.mjs';
import { lastWords, list, returned, words } from './returned.mjs';

/** What a task tells its agent or runs. The rest of it, such as its state, a run writes. */
const SAID = ['type', 'title', 'description', 'goal', 'prompt', 'commands', 'script'];
const inAll = (tasks) => list(tasks).flatMap((task) => [task, ...inAll(task.subtasks)]);
const saysOf = (task) => JSON.stringify(SAID.map((field) => task[field] ?? null));

/**
 * The first task that makes `session` another plan than the approved one: one
 * that was added or changed, or an approved one that is gone. Ordewell takes no
 * such change while it runs (ORDEWELL_APPROVED_PLAN_ONLY); this is the check
 * that what came back was made so.
 */
export function strayed(approved, session) {
  const [was, is] = [approved, session].map((one) => new Map(inAll(one?.plan?.tasks).map((task) => [words(task.id), task])));
  if (was.size === 0) return { title: '' };
  for (const [id, task] of is) if (!was.has(id) || saysOf(was.get(id)) !== saysOf(task)) return task;
  for (const [id, task] of was) if (!is.has(id)) return task;
  return null;
}

/** Every task of the session after the run, as far as it is one. */
function tasksOf(session, approved) {
  const known = new Set(inAll(approved?.plan?.tasks).map((task) => words(task.id)));
  const below = (tasks, prefix = '') => list(tasks).flatMap((task, i) => [{ ...task, number: `${prefix}${i + 1}` }, ...below(task.subtasks, `${prefix}${i + 1}.`)]);
  return below(session?.plan?.tasks).slice(0, 200).map((task) => ({
    number: task.number,
    title: words(task.title),
    status: words(task.status),
    line: task.status === 'completed' ? words(task.handoff?.commit?.subject) || words(task.handoff?.summary) : words(task.outputSummary?.reviewReason) || words(task.verdict?.reason),
    added: !known.has(words(task.id)),
  }));
}

/** What the planner did or settled on its own once the run had started. */
function decidedIn(session) {
  const history = list(session?.plan?.conversationHistory);
  const from = history.findIndex((entry) => entry.kind === 'execution');
  if (from < 0) return [];
  const acts = history.filter((entry) => entry.kind === 'execution' && entry.execution?.actor !== 'user' && entry.execution?.outcome === 'done').map((entry) => words(entry.content));
  const settled = list(session.plan.decisionRecord).filter((entry) => entry.kind === 'decision' && entry.at >= from).map((entry) => words(entry.text));
  return [...acts, ...settled].filter(Boolean).slice(0, 20);
}

/** How the run ended, and the comment for it. `push` publishes a bundle; `still` says why the approval no longer stands, if it does not. */
export async function ended({ result, back, approved, state, login, issue, server, repository, still, push }) {
  const session = back.json('after.json');
  const tasks = tasksOf(session, approved);
  const decided = decidedIn(session);
  const code = back.text('code').trim();
  const say = (name, headline, next, log = '') => ({ state: name, page: resultPage({ login, headline, tasks, decided, next, log }) });
  const retry = 'Answer `run` to try again, or `Ordewell: what to change`.';
  if (result === 'cancelled') return say('stopped', '**Stopped.** Nothing was published.', 'Answer `run` to start over, or `Ordewell: what to change`.');
  if (code === 'changed') return { ...say('noplan', '**Nothing was run.** The plan that came to the machine is not the one shown here.', 'To start afresh, answer `Ordewell: try again`.'), session: null };
  if (code === 'time') return say('failed', '**It took longer than a run may, and was ended.** Nothing was published.', 'Answer `Ordewell: fewer or smaller tasks`, or `run` to try again.');
  const end = back.json('run.json');
  if (code === '4' && end) return say('limit', `${limitWords(state, words(end.limit?.resetsAt) || null)} Nothing was published.`, 'Answer `run` after that.');
  if (code === '3' && end) return say('failed', '**It came to something only a person can settle, and ended.** Nothing was published.', retry);
  if (code === '2') return say('failed', `**${tasks.filter((task) => task.status === 'failed').length || 'Some'} of ${tasks.length} tasks failed.** Nothing was published.`, retry);
  if (code === 'key') return say('failed', '**Done, but not published:** the change held your key of the secret `ORDEWELL_KEY`. It was left out of everything shown here.', retry);
  if (code !== '0' || end?.outcome !== 'done') return say('failed', '**It did not finish.** Nothing was published.', retry, lastWords(back.text('log.txt')));

  const other = strayed(approved, session);
  if (other) {
    const what = quotedLine(words(other.title));
    return say('failed', `**Done, but not published:** ${what ? `the task ${what} is not as in` : 'what ran cannot be held against'} the plan you approved.`, retry);
  }
  const bundle = back.path('result.bundle');
  if (!existsSync(bundle)) return say('failed', '**Done, but nothing was changed,** so there is no pull request.', retry);
  const gone = await still();
  if (gone) return say('stopped', '**Done, but not published:** your `run` was edited or removed, or you may no longer write here.', 'Answer `run` to start over.');
  let change;
  try {
    change = await push(bundle);
  } catch (error) {
    if (error instanceof Refused) return say('failed', `**Done, but not published:** ${error.message}.`, 'Answer `Ordewell: what to change`.');
    throw error;
  }
  if (!change.files) return say('failed', '**Done, but nothing was changed,** so there is no pull request.', retry);
  const link = pullRequestLink({ server, repository, branch: change.branch, base: state.branch, goal: state.goal, issue, tasks });
  const size = `${change.files} file${change.files === 1 ? '' : 's'}, +${change.added} −${change.removed}`;
  return say('done', `**Done: ${tasks.filter((task) => task.status === 'completed').length} of ${tasks.length} tasks.** ${size}, on the new branch [\`${change.branch}\`](${server}/${repository}/compare/${state.base}...${change.branch}).`,
    `**[Create the pull request](${link})**, already filled in. Your repository's own tests then run on this code, so look at it first.`);
}

async function main(env) {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const { number } = event.issue;
  const api = github({ token: env.GH_TOKEN, repository: env.GITHUB_REPOSITORY, api: env.GITHUB_API_URL });
  const last = newest((await api.issue(number, event.comment.id)).comments);
  if (last?.id !== Number(env.COMMENT) || last.job !== Number(env.GITHUB_RUN_ID)) throw new Error('The comment is no longer this run\'s.');
  if (!['running', 'failed'].includes(last.state)) throw new Error('This run was stopped or published already.');
  const { id, body, tampered } = last;
  // Somebody who edits the comment while it runs must not have it come back as Ordewell's own: neither what
  // stands there as the approved plan, nor a `run` for it.
  const state = { ...JSON.parse(env.STATE), ...(tampered ? { session: null } : {}) };
  const branch = `ordewell/${number}-${env.GITHUB_RUN_ID}`;
  const server = env.GITHUB_SERVER_URL;
  const tell = ({ page, ...now }) => api.edit(id, comment({ ...state, ...now }, page, tampered ? '' : planBelow(body)));
  try {
    await tell(await ended({
      result: env.RESULT, back: returned(env.BACK), approved: returned(env.APPROVED).json('session.json'), state, login: env.LOGIN, issue: number, server, repository: env.GITHUB_REPOSITORY,
      still: async () => (await standing(event, await api.issue(number, event.comment.id), api)).no,
      push: (bundle) => ({ branch, ...publish({ bundle, base: env.BASE, branch, remote: `${server}/${env.GITHUB_REPOSITORY}`, token: env.GH_TOKEN, message: `${state.goal || 'Ordewell run'}\n\nPlanned and run by Ordewell for issue #${number}.` }) }),
    }));
  } catch (error) {
    await tell({ state: 'failed', page: resultPage({ login: env.LOGIN, headline: '**It could not be published.**', tasks: [], decided: [], next: `The log says why: ${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` }) });
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.env);
