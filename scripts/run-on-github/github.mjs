// The few questions the clean jobs ask GitHub, and the comment they keep.
import { stateIn } from './page.mjs';

/** Whose comments this workflow's own are: github-actions, by its id, which no person can take. */
const BOT = 41898282;

export function github({ token, repository, api = 'https://api.github.com' }) {
  const [owner, name] = repository.split('/');
  async function call(method, path, body) {
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetch(`${api}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'ordewell-run-on-github', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (response.status === 404 && method === 'GET') return null;
      if (response.ok) return response.status === 204 ? null : response.json();
      // A write that may have been taken is not sent again: it would answer twice.
      if (attempt < 3 && (response.status === 429 || (response.status >= 500 && method === 'GET'))) {
        await new Promise((resolve) => { setTimeout(resolve, attempt * 1000); });
        continue;
      }
      throw new Error(`GitHub answered ${response.status} to ${method} ${path.split('?')[0]}`);
    }
  }
  const repo = `/repos/${owner}/${name}`;
  return {
    /**
     * The issue as it stands now, with its comments, oldest first: from the
     * newest back to Ordewell's last one, the order it was for and the comment
     * `order`, however much others wrote in between.
     */
    async issue(number, order) {
      let comments = [];
      for (let page = 1, before = null; ; page += 1) {
        const answer = await call('POST', '/graphql', { query: ISSUE, variables: { owner, name, number, before } });
        if (answer?.errors?.length) throw new Error(`GitHub could not read issue ${number}: ${answer.errors[0].type ?? 'an error'}`);
        const { issue, defaultBranchRef } = answer.data.repository;
        if (!issue) return null;
        comments = [...issue.comments.nodes, ...comments];
        const last = newest(comments);
        const there = (id) => !id || comments.some((one) => one.databaseId === id);
        if (page < MOST_PAGES && issue.comments.pageInfo.hasPreviousPage && !(last && there(last.asked) && there(order))) {
          before = issue.comments.pageInfo.startCursor;
          continue;
        }
        const { userContentEdits: edits, timelineItems: renames, ...rest } = issue;
        return { ...rest, comments, othersEdited: byOthers(issue.author, edits, renames), head: { branch: defaultBranchRef.name, sha: defaultBranchRef.target.oid } };
      }
    },
    permission: (login) => call('GET', `${repo}/collaborators/${encodeURIComponent(login)}/permission`),
    run: (id) => call('GET', `${repo}/actions/runs/${Number(id)}`),
    async artifact(run, artifact) {
      const found = await call('GET', `${repo}/actions/runs/${Number(run)}/artifacts?name=${encodeURIComponent(artifact)}`);
      return found?.artifacts?.find((one) => one.name === artifact && !one.expired) ?? null;
    },
    comment: (issue, body) => call('POST', `${repo}/issues/${Number(issue)}/comments`, { body }),
    edit: (id, body) => call('PATCH', `${repo}/issues/comments/${Number(id)}`, { body }),
  };
}

const WHO = '__typename login ... on User { databaseId } ... on Bot { databaseId }';
/** Each of a hundred comments. */
const MOST_PAGES = 20;
const ISSUE = `query($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name target { oid } }
    issue(number: $number) {
      title body lastEditedAt author { ${WHO} } editor { ${WHO} }
      userContentEdits(last: 100) { totalCount nodes { editor { ${WHO} } } }
      timelineItems(last: 100, itemTypes: [RENAMED_TITLE_EVENT]) { totalCount nodes { ... on RenamedTitleEvent { actor { ${WHO} } } } }
      comments(last: 100, before: $before) { pageInfo { hasPreviousPage startCursor } nodes { databaseId body createdAt lastEditedAt author { ${WHO} } editor { ${WHO} } } }
    }
  }
}`;

/** Whether anyone but its author ever changed the text or the title. GitHub's `editor` names only the last one, and says nothing of the title. */
const byOthers = (author, edits, renames) => [...edits.nodes.map(({ editor }) => editor), ...renames.nodes.map(({ actor }) => actor)].some((who) => !who || who.databaseId !== author?.databaseId)
  || edits.totalCount > edits.nodes.length || renames.totalCount > renames.nodes.length;

const isBot = (who) => who?.__typename === 'Bot' && who.databaseId === BOT;

/**
 * Ordewell's newest comment in the issue, with the state it holds. One that
 * anybody but this workflow's own account edited since is `tampered`: what it
 * shows is then no longer what a job wrote.
 */
export function newest(comments) {
  for (const comment of [...comments].reverse()) {
    if (!isBot(comment.author)) continue;
    const state = stateIn(comment.body);
    if (state) return { ...state, id: comment.databaseId, body: comment.body, shownAt: comment.lastEditedAt ?? comment.createdAt, tampered: !!comment.lastEditedAt && !isBot(comment.editor) };
  }
  return null;
}

const same = (a, b) => String(a ?? '').replace(/\r\n?/g, '\n') === String(b ?? '').replace(/\r\n?/g, '\n');

/**
 * Whether what started this job still stands and is a person's who may write to
 * the repository now. Asked of GitHub, never of the event: an event says who
 * wrote a comment and what it said then, not whether they still may, or whether
 * the comment is still there. Returns `{ login, comment }`, or `{ no }` with the reason.
 */
export async function standing(event, issue, api) {
  const comment = event.comment ? issue.comments.find((one) => one.databaseId === event.comment.id) : undefined;
  if (event.comment && !comment) return { no: 'the comment is gone' };
  const written = comment ?? issue;
  const { author } = written;
  if (author?.__typename !== 'User' || author.databaseId !== event.sender?.id) return { no: 'it is not the words of the person who sent it' };
  const asSent = comment ? same(comment.body, event.comment.body) : same(issue.title, event.issue.title) && same(issue.body, event.issue.body);
  if (written.lastEditedAt || !asSent) return { no: 'it was edited' };
  const held = await api.permission(author.login);
  if (held?.user?.id !== author.databaseId || !['admin', 'write'].includes(held.permission)) return { no: 'its author may not write to this repository' };
  return { login: author.login, author: author.databaseId, comment };
}
