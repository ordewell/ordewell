import { describe, expect, it } from 'vitest';
import { HttpWebFetcher, type HttpWebFetcherOptions } from '../HttpWebFetcher';
import { WebReadPolicy } from '../webReadPolicy';

const API = 'https://api.github.com/repos/acme/parser';
const NOTE = '[Links to the GitHub API and to avatars were left out.]';

/** A fetcher whose every request is answered with `body`, or by `answer` for its URL. */
function fetcher(answer: string | ((url: string) => { status?: number; location?: string; body?: string }), opts: Partial<HttpWebFetcherOptions> = {}) {
  const resolveHost = async () => ['93.184.215.14'];
  return new HttpWebFetcher({
    policy: new WebReadPolicy({ approval: { request: async () => true }, env: () => ({}), resolveHost }),
    resolveHost,
    fetchImpl: async (url) => {
      const { status = 200, location, body = '' } = typeof answer === 'string' ? { body: answer } : answer(url);
      const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8', ...(location ? { location } : {}) };
      return { ok: status < 400, status, headers: { get: (name) => headers[name] ?? null }, body: null, text: async () => body };
    },
    ...opts,
  });
}

const user = (login: string) => ({
  login, id: 7, avatar_url: 'https://avatars.githubusercontent.com/u/7?v=4', gravatar_id: '', url: `https://api.github.com/users/${login}`,
  html_url: `https://github.com/${login}`, followers_url: `https://api.github.com/users/${login}/followers`,
  following_url: `https://api.github.com/users/${login}/following{/other_user}`, type: 'User', site_admin: false,
});
const leanUser = (login: string) => ({ login, id: 7, gravatar_id: '', html_url: `https://github.com/${login}`, type: 'User', site_admin: false });

/** The JSON a fetch answered with, its note set apart. */
async function read(value: unknown, url = `${API}/anything`) {
  const { output, success } = await fetcher(JSON.stringify(value)).fetch(url);
  expect(success).toBe(true);
  const [json, ...notes] = output.split('\n\n');
  return { json: JSON.parse(json), notes };
}

describe('JSON read from the GitHub API', () => {
  it('keeps an issue list whole but for its links to the API and to avatars', async () => {
    const { json, notes } = await read([{
      url: `${API}/issues/12`, repository_url: API, labels_url: `${API}/issues/12/labels{/name}`, comments_url: `${API}/issues/12/comments`,
      html_url: 'https://github.com/acme/parser/issues/12', id: 900, number: 12, title: 'Drops the last token', state: 'closed', state_reason: 'completed',
      user: user('ada'), labels: [{ id: 1, url: `${API}/labels/bug`, name: 'bug', color: 'd73a4a' }], assignee: null, comments: 3,
      created_at: '2026-01-02T03:04:05Z', closed_at: null, body: `See ${API}/issues/3 and https://example.com/a_url`,
      pull_request: { url: `${API}/pulls/12`, html_url: 'https://github.com/acme/parser/pull/12', diff_url: 'https://github.com/acme/parser/pull/12.diff', merged_at: null },
      reactions: { url: `${API}/issues/12/reactions`, total_count: 2, '+1': 2 },
    }]);

    expect(json).toEqual([{
      html_url: 'https://github.com/acme/parser/issues/12', id: 900, number: 12, title: 'Drops the last token', state: 'closed', state_reason: 'completed',
      user: leanUser('ada'), labels: [{ id: 1, name: 'bug', color: 'd73a4a' }], assignee: null, comments: 3,
      created_at: '2026-01-02T03:04:05Z', closed_at: null, body: `See ${API}/issues/3 and https://example.com/a_url`,
      pull_request: { html_url: 'https://github.com/acme/parser/pull/12', diff_url: 'https://github.com/acme/parser/pull/12.diff', merged_at: null },
      reactions: { total_count: 2, '+1': 2 },
    }]);
    expect(notes).toEqual([NOTE]);
  });

  it('keeps what a pull request, a release and a check need acting on: branches, downloads and outside addresses', async () => {
    const pull = await read({
      url: `${API}/pulls/5`, html_url: 'https://github.com/acme/parser/pull/5', number: 5, merged: false, mergeable: null,
      head: { ref: 'fix', sha: 'abc', repo: { full_name: 'ada/parser', url: 'https://api.github.com/repos/ada/parser', clone_url: 'https://github.com/ada/parser.git', homepage: null } },
      _links: { self: { href: `${API}/pulls/5` }, html: { href: 'https://github.com/acme/parser/pull/5' } },
    });
    expect(pull.json).toEqual({
      html_url: 'https://github.com/acme/parser/pull/5', number: 5, merged: false, mergeable: null,
      head: { ref: 'fix', sha: 'abc', repo: { full_name: 'ada/parser', clone_url: 'https://github.com/ada/parser.git', homepage: null } },
    });

    const release = await read({
      url: `${API}/releases/1`, upload_url: 'https://uploads.github.com/repos/acme/parser/releases/1/assets{?name,label}', html_url: 'https://github.com/acme/parser/releases/tag/v1', tag_name: 'v1',
      assets: [{ url: `${API}/releases/assets/2`, name: 'parser.tgz', size: 10, browser_download_url: 'https://github.com/acme/parser/releases/download/v1/parser.tgz' }],
    });
    expect(release.json).toEqual({
      html_url: 'https://github.com/acme/parser/releases/tag/v1', tag_name: 'v1',
      assets: [{ name: 'parser.tgz', size: 10, browser_download_url: 'https://github.com/acme/parser/releases/download/v1/parser.tgz' }],
    });

    const check = await read({ total_count: 1, check_runs: [{ url: `${API}/check-runs/3`, html_url: 'https://github.com/acme/parser/runs/3', details_url: 'https://ci.example.com/3', conclusion: null }] });
    expect(check.json.check_runs).toEqual([{ html_url: 'https://github.com/acme/parser/runs/3', details_url: 'https://ci.example.com/3', conclusion: null }]);
  });

  it('keeps the address of an item that has no other', async () => {
    const ref = { ref: 'refs/heads/main', url: `${API}/git/refs/heads/main`, object: { type: 'commit', sha: 'abc', url: `${API}/git/commits/abc` } };
    const kept = { ref: 'refs/heads/main', url: `${API}/git/refs/heads/main`, object: { type: 'commit', sha: 'abc' } };

    expect((await read(ref)).json).toEqual(kept);
    expect((await read([ref])).json).toEqual([kept]);
  });

  it('keeps the downloads the API itself serves: a tag\'s and a release\'s source, and a run\'s artifact', async () => {
    const tag = { name: 'v1', zipball_url: `${API}/zipball/refs/tags/v1`, tarball_url: `${API}/tarball/refs/tags/v1`, commit: { sha: 'abc' } };
    expect((await read([{ ...tag, commit: { sha: 'abc', url: `${API}/commits/abc` } }])).json).toEqual([tag]);

    const artifact = { id: 4, name: 'dist', archive_download_url: `${API}/actions/artifacts/4/zip`, expired: false };
    expect((await read({ total_count: 1, artifacts: [{ ...artifact, url: `${API}/actions/artifacts/4` }] })).json).toEqual({ total_count: 1, artifacts: [artifact] });
  });

  it('keeps an answer that is nothing but links, as the API\'s own index is', async () => {
    const index = JSON.stringify({ current_user_url: 'https://api.github.com/user', current_user_authorizations_html_url: 'https://github.com/settings/connections/applications{/client_id}', gists_url: 'https://api.github.com/gists{/gist_id}' });
    expect((await fetcher(index).fetch('https://api.github.com/')).output).toBe(index);
  });

  it('is cut to size only once the links are gone, so more of the answer fits', async () => {
    const issues = Array.from({ length: 20 }, (_, i) => ({ number: i, title: `Issue ${i}`, html_url: `https://github.com/acme/parser/issues/${i}`, user: user('ada') }));
    const lean = JSON.stringify(issues.map((issue) => ({ ...issue, user: leanUser('ada') })));

    const { output, truncated } = await fetcher(JSON.stringify(issues), { maxChars: lean.length }).fetch(`${API}/issues`);

    expect(truncated).toBe(false);
    expect(output).toBe(`${lean}\n\n${NOTE}`);
    expect((await fetcher(JSON.stringify(issues), { maxChars: lean.length - 1 }).fetch(`${API}/issues`)).output).toContain(`truncated to ${lean.length - 1} chars, total ${lean.length}`);
  });

  it('reads the same from the cache, and after a redirect of the API\'s own', async () => {
    const body = JSON.stringify({ html_url: 'https://github.com/acme/parser', forks_url: `${API}/forks` });
    const once = fetcher(body);
    expect((await once.fetch(API)).output).toBe((await once.fetch(API)).output);

    const moved = fetcher((url) => (url.endsWith('/old') ? { status: 301, location: API } : { body }));
    expect((await moved.fetch('https://api.github.com/repos/acme/old')).output).toBe(`{"html_url":"https://github.com/acme/parser"}\n\n${NOTE}`);
  });

  it.each([
    ['another site\'s JSON', 'https://example.com/data.json', JSON.stringify({ forks_url: `${API}/forks` })],
    ['an answer with no such link', `${API}/languages`, '{ "TypeScript": 10 }'],
    ['an answer that is no JSON', `${API}/readme`, '# Parser\n"forks_url": "https://api.github.com/x"'],
  ])('leaves %s as it came', async (_what, url, body) => {
    expect((await fetcher(body).fetch(url)).output).toBe(body);
  });
});
