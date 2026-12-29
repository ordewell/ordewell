// The job after the planner's: turns the comment into the plan, the planner's
// question, or why there is neither. The session comes from a job an agent ran in,
// so what is shown is printed from the file itself, by an Ordewell of this job's
// own, and the fingerprint is made here.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { github, newest } from './github.mjs';
import { comment, limitWords, LONGEST_COMMENT, planPage, questionPage, quoted } from './page.mjs';
import { digest, hitLimit, lastWords, list, returned, words } from './returned.mjs';

const own = (name) => readFileSync(new URL(name, import.meta.url), 'utf8').trim();
/** What agent.sh tells a planner that neither planned nor asked. */
const NUDGE = digest(own('nudge.txt'));

/** What the plan holds that only a planted session would: nobody here set it, and the page does not show it. */
function planted(plan, session, said, model) {
  const { carries } = plan;
  if (carries.planner?.provider !== 'opencode' || carries.planner.model !== model) return 'another planner';
  if (carries.runSettings || carries.approvedTasks.length > 0 || carries.unsentMessages > 0) return 'settings of its own';
  if (carries.enabledRunners?.some((runner) => runner !== 'opencode')) return 'another agent';
  const asked = list(session.plan?.conversationHistory).filter((entry) => entry.role === 'user' && !entry.kind).map((entry) => digest(words(entry.content))).filter((mark) => mark !== NUDGE);
  if (asked.join() !== said.join()) return 'messages nobody wrote here';
  return '';
}

/** What a run here could not do, for the planner to change. */
function impossible(tasks, model) {
  for (const task of tasks) {
    if (task.type === 'user' || task.sliceType === 'HITL') return `Task ${task.number} needs a person, and nobody can do it on this machine. Answer \`Ordewell: leave out what a person has to do\`.`;
    if (task.type !== 'ai' && task.type !== 'script') return `Task ${task.number} would make a plan of its own that you could not read first. Answer \`Ordewell: no subplanners\`.`;
    if (task.type === 'ai' && (task.assignedRunner !== 'opencode' || task.assignedModel?.modelId !== model)) return `Task ${task.number} is not for \`${model}\`. Answer \`Ordewell: use that model for every task\`.`;
    const inside = impossible(task.subtasks, model);
    if (inside) return inside;
  }
  return '';
}

/**
 * The comment for what came back. `read` opens a session file and gives its
 * fingerprint, plan and text; `said` are the digests of every message this
 * conversation sent, the last one included.
 */
export function shown({ result, back, state, said, login, read }) {
  const code = back.text('code').trim();
  const none = (why, session = state.session) => comment({ ...state, state: 'noplan', session }, `@${login} ${why}`);
  const again = 'Answer `Ordewell: try again`, or say it differently.';
  if (result === 'cancelled') return none('**Stopped.** No plan was made. To go on, answer `Ordewell: what to do`.');
  if (code === 'changed') return none('**No plan was made.** What was kept of this conversation is not what was shown here. To start afresh, answer `Ordewell: try again`.', null);
  if (code === 'time') return none(`**No plan was made** in the time a plan may take. ${again}`);
  if (code !== '0' && code !== '3') {
    const log = back.text('log.txt');
    if (hitLimit(log)) return none(`${limitWords(state, null)} No plan was made. After that, answer \`Ordewell: try again\`.`);
    return none([`**No plan was made.** ${again}`, ...(log ? [quoted(lastWords(log))] : [])].join('\n\n'));
  }
  const session = back.json('session.json');
  if (!session) return none(`**No plan was made.** ${again}`);
  let opened;
  try {
    opened = read(back.path('session.json'));
  } catch (error) {
    // As JSON: it can quote the file, and a log acts on some lines.
    console.error(JSON.stringify(`${error.message}\n${error.stderr ?? ''}`));
    return none(`**The plan could not be read.** ${again}`);
  }
  const { fingerprint, plan, full } = opened;
  const why = planted(plan, session, said, state.model);
  if (why) return none(`**The plan was refused.** It came back with ${why}. To start afresh, answer \`Ordewell: try again\`.`, null);
  const kept = { run: state.job, fingerprint, said };
  if (code === '3' || plan.awaitsAnswer) return comment({ ...state, state: 'asks', session: kept }, questionPage({ login, message: plan.message }));
  const cannot = impossible(plan.tasks, state.model);
  if (cannot) return none(`**This plan cannot run here.** ${cannot}`, kept);
  const page = planPage({ login, plan, full, state: { ...state, state: 'plan', session: kept } });
  if (page.length > LONGEST_COMMENT) return none('**The plan is too long to show here in full, so it cannot be run.** Answer `Ordewell: fewer or shorter tasks`.', kept);
  return page;
}

/** Opens the session in a folder of its own, where there is no agent, no key and no repository. */
export function readWith(env, port = '3742') {
  const own = { PATH: env.PATH, HOME: mkdtempSync(join(tmpdir(), 'ordewell-home-')), LANG: 'C.UTF-8', CI: 'true', ORDEWELL_NO_VERSION_CHECK: '1', DO_NOT_TRACK: '1' };
  const folder = mkdtempSync(join(tmpdir(), 'ordewell-plan-'));
  const ordewell = (...args) => execFileSync('ordewell', args, { cwd: folder, env: own, encoding: 'utf8', maxBuffer: 100_000_000, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
  return (file) => {
    const { fingerprint } = JSON.parse(ordewell('sessions', 'fingerprint', file, '--json'));
    ordewell('sessions', 'take-over', file, '--approved', fingerprint, '--workspace', folder);
    const id = JSON.parse(readFileSync(file, 'utf8')).meta.id;
    // First, by itself: a command that has to start the daemon says so on its own output.
    ordewell('web', '--daemon', '--port', port);
    const plan = (form) => ordewell('plan', form, '--session-id', id, '--workspace', folder, '--port', port);
    const opened = { fingerprint, plan: JSON.parse(plan('--json')), full: plan('--full') };
    ordewell('stop', '--server', '--port', port);
    return opened;
  };
}

async function main(env) {
  const api = github({ token: env.GH_TOKEN, repository: env.GITHUB_REPOSITORY, api: env.GITHUB_API_URL });
  const last = newest((await api.issue(Number(env.ISSUE))).comments);
  if (last?.id !== Number(env.COMMENT) || last.job !== Number(env.GITHUB_RUN_ID)) throw new Error('The comment is no longer this run\'s.');
  if (!['planning', 'noplan'].includes(last.state)) throw new Error('What this run made was shown already.');
  const { id } = last;
  const state = JSON.parse(env.STATE);
  const sent = env.FINGERPRINT ? env.TEXT : `${env.TEXT}\n\n${own('notes.txt')}`;
  const said = [...(state.session?.said ?? []), digest(sent)];
  let page;
  try {
    page = shown({ result: env.RESULT, back: returned(env.BACK), state, said, login: env.LOGIN, read: readWith(env) });
  } catch (error) {
    // A session made to break this job must not leave the comment at *Making a plan*.
    console.error(JSON.stringify(`${error.stack}`));
    page = comment({ ...state, state: 'noplan' }, `@${env.LOGIN} **The plan could not be read.** Answer \`Ordewell: try again\`, or say it differently.`);
  }
  await api.edit(id, page);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.env);
