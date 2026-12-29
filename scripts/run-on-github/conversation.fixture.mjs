// An issue as GitHub's API gives it, for the tests, and an API that answers from it.
import { withState } from './page.mjs';

export const ME = { __typename: 'User', login: 'mona', databaseId: 7 };
export const OTHER = { __typename: 'User', login: 'eve', databaseId: 8 };
export const BOT = { __typename: 'Bot', login: 'github-actions', databaseId: 41898282 };
export const MODEL = 'opencode/deepseek-v4.1-flash-free';
export const BASE = 'a'.repeat(40);

let second = 0;
/** Each thing written a minute after the one before. */
export const later = () => new Date(Date.UTC(2026, 11, 29, 12, (second += 1))).toISOString();

export const said = (id, body, author = ME, more = {}) => ({ databaseId: id, body, createdAt: later(), lastEditedAt: null, author, editor: null, ...more });

export const planState = (more = {}) => ({ v: 1, state: 'plan', by: 1, job: 100, session: { run: 100, fingerprint: 'ow1-x', said: [] }, asked: 3, base: BASE, branch: 'main', model: MODEL, goal: 'Add a flag', tasks: 2, ...more });

export const shownPlan = (id, more = {}, comment = {}) => said(id, withState(planState(more), '@mona **The plan is ready.**\n\n<details><summary>1. <code>One</code></summary>\n\n`do it`\n\n</details>\n\nbelow'), BOT, { lastEditedAt: later(), editor: BOT, ...comment });

export const issueWith = (comments, more = {}) => ({ title: 'A bug', body: 'It breaks.', lastEditedAt: null, author: ME, othersEdited: false, head: { branch: 'main', sha: BASE }, comments, ...more });

export const commented = (comment, sender = comment.author) => ({ action: 'created', comment: { id: comment.databaseId, body: comment.body }, issue: { number: 12 }, sender: { id: sender.databaseId } });
export const opened = (issue) => ({ action: 'opened', issue: { number: 12, title: issue.title, body: issue.body }, sender: { id: issue.author.databaseId } });

export const api = ({ permission = { mona: 'write', eve: 'read' }, runs = {}, artifacts = true } = {}) => ({
  permission: async (login) => ({ permission: permission[login] ?? 'none', user: { id: { mona: 7, eve: 8 }[login] } }),
  run: async (id) => runs[id] ?? { status: 'completed', workflow_id: 1, event: 'issue_comment' },
  artifact: async () => (artifacts ? { name: 'ordewell-session' } : null),
});
