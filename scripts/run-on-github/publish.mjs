// Makes one new branch of what the agents' job handed over, and trusts none of
// it. Nothing is checked out and no program of the repository runs: the files are
// only compared, then committed anew on the commit the plan was made for, so
// that no history, author, message or file an agent hid in between comes along.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FILE_MODES = new Set(['100644', '100755']);
const GONE = '000000';
const LARGEST_BUNDLE = 100_000_000;
const RESULT = 'refs/heads/ordewell-result';

/** Why a change may not be published, or an empty string. `path` is what an agent named a file. */
export function refusal({ from, to, path }) {
  const parts = path.split('/').map((part) => part.toLowerCase());
  if (parts[0] === '.github') return 'it changes something under .github';
  if (from === '160000' || to === '160000' || parts.at(-1) === '.gitmodules') return 'it changes a submodule';
  if (to === '120000') return 'it adds a symbolic link';
  if (parts.includes('.git')) return 'it holds a .git folder';
  if (to !== GONE && !FILE_MODES.has(to)) return 'it holds something that is not a file';
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)) return 'it names a file with a character nobody can see';
  return '';
}

export class Refused extends Error {}

/** Every changed file between two commits, both sides of a rename included. */
function changes(git, base, result) {
  const fields = git('diff-tree', '-r', '-z', '--raw', '--no-renames', base, result).split('\0');
  const found = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [from, to] = fields[at].slice(1).split(' ');
    found.push({ from, to, path: fields[at + 1] });
  }
  return found;
}

export function publish({ bundle, base, branch, remote, token, message }) {
  if (statSync(bundle).size > LARGEST_BUNDLE) throw new Refused('it is too large');
  const folder = mkdtempSync(join(tmpdir(), 'ordewell-publish-'));
  const author = { NAME: 'github-actions[bot]', EMAIL: '41898282+github-actions[bot]@users.noreply.github.com' };
  // The configuration goes in the environment: on a command line it would show the token.
  const config = [
    ['core.hooksPath', '/dev/null'],
    ['transfer.fsckObjects', 'true'],
    ...(token ? [[`http.${new URL(remote).origin}/.extraheader`, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]] : []),
  ];
  const env = {
    PATH: process.env.PATH, HOME: folder, LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_AUTHOR_NAME: author.NAME, GIT_AUTHOR_EMAIL: author.EMAIL, GIT_COMMITTER_NAME: author.NAME, GIT_COMMITTER_EMAIL: author.EMAIL,
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(config.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
  };
  const git = (...args) => execFileSync('git', args, { cwd: folder, env, encoding: 'utf8', maxBuffer: 200_000_000, stdio: ['ignore', 'pipe', 'inherit'] });

  git('init', '--quiet', '--bare', '--template=');
  git('fetch', '--quiet', '--no-tags', '--depth=1', remote, base);
  try {
    git('fetch', '--quiet', '--no-tags', bundle, `${RESULT}:refs/heads/result`);
  } catch {
    throw new Refused('it could not be read');
  }
  const found = changes(git, base, 'refs/heads/result');
  if (found.length === 0) return { files: 0 };
  for (const change of found) {
    const why = refusal(change);
    if (why) throw new Refused(why);
  }
  const commit = git('commit-tree', 'refs/heads/result^{tree}', '-p', base, '-m', message).trim();
  const [added, removed] = ['insertion', 'deletion'].map((word) => Number(new RegExp(`(\\d+) ${word}`).exec(git('diff', '--no-ext-diff', '--no-textconv', '--shortstat', base, commit))?.[1] ?? 0));
  // The empty expected value refuses a branch that is there already.
  git('push', '--quiet', `--force-with-lease=refs/heads/${branch}:`, remote, `${commit}:refs/heads/${branch}`);
  return { files: found.length, added, removed, commit };
}
