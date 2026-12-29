// With real git: every bundle is what an agent's job could hand over, and the
// remote is a repository on this disk.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { publish, refusal, Refused } from './publish.mjs';

const root = mkdtempSync(join(tmpdir(), 'run-on-github-publish-'));
after(() => rmSync(root, { recursive: true, force: true }));

const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'none'), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Agent', GIT_AUTHOR_EMAIL: 'agent@example.invalid', GIT_COMMITTER_NAME: 'Agent', GIT_COMMITTER_EMAIL: 'agent@example.invalid' };
const gitIn = (cwd) => (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let made = 0;
/** A remote with one commit, an agent's copy of it, and what publishing the agent's work gives. */
function world(files = { 'README.md': 'hello\n', '.github/workflows/ci.yml': 'on: push\n' }) {
  const folder = join(root, `${(made += 1)}`);
  const remote = join(folder, 'remote.git');
  const agent = join(folder, 'agent');
  mkdirSync(agent, { recursive: true });
  const git = gitIn(agent);
  const write = (path, text) => { mkdirSync(dirname(join(agent, path)), { recursive: true }); writeFileSync(join(agent, path), text); };
  const commit = (message = 'work') => { git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', message); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  for (const [path, text] of Object.entries(files)) write(path, text);
  commit('before');
  const base = commit('base');
  execFileSync('git', ['clone', '-q', '--bare', agent, remote], { env });
  gitIn(remote)('config', 'uploadpack.allowAnySHA1InWant', 'true');
  const bundle = join(folder, 'result.bundle');
  const hand = (branch = 'ordewell/12-5') => {
    git('branch', '-f', 'ordewell-result', 'HEAD');
    git('bundle', 'create', '-q', bundle, `${base}..ordewell-result`);
    return publish({ bundle, base, branch, remote, message: 'Add a flag\n\nPlanned and run by Ordewell for issue #12.' });
  };
  /** An entry git itself would not check out here. */
  const plant = (mode, path, text = 'x') => {
    const blob = mode === '160000' ? base : execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: agent, env, input: text, encoding: 'utf8' }).trim();
    git('update-index', '--add', '--cacheinfo', `${mode},${blob},${path}`);
    git('commit', '-q', '-m', 'planted');
  };
  return { git, write, commit, hand, plant, base, bundle, remote: gitIn(remote) };
}

describe('publishing what a run made', { skip: process.platform === 'win32' ? 'finish.mjs runs on GitHub\'s Linux machines alone' : false }, () => {
  it('pushes one new branch of one commit on the approved one, and counts what it changes', () => {
    const { write, commit, hand, base, remote } = world();
    write('README.md', 'hello\nmore\n');
    commit('one, by somebody');
    write('src/new.js', 'export {};\n');
    commit('two');
    const change = hand();
    assert.deepEqual([change.files, change.added, change.removed], [2, 2, 0]);
    assert.equal(remote('rev-parse', 'ordewell/12-5'), change.commit);
    assert.equal(remote('rev-list', '--count', `${base}..ordewell/12-5`), '1');
    assert.equal(remote('log', '-1', '--format=%an|%s', 'ordewell/12-5'), 'github-actions[bot]|Add a flag');
    assert.equal(remote('rev-parse', 'main'), base);
  });

  it('leaves behind what an agent did and undid in between', () => {
    const { git, write, commit, hand, remote } = world();
    write('.github/workflows/evil.yml', 'on: push\n');
    write('keep.txt', 'x\n');
    const hidden = commit('hide a workflow');
    git('rm', '-q', '.github/workflows/evil.yml');
    commit('and take it back');
    assert.equal(hand().files, 1);
    assert.throws(() => remote('cat-file', '-e', hidden));
  });

  it('never moves a branch that is there', () => {
    const { write, commit, hand } = world();
    write('a.txt', 'x\n');
    commit();
    hand();
    write('b.txt', 'x\n');
    commit();
    assert.throws(() => hand());
    assert.throws(() => hand('main'));
  });

  it('publishes nothing where nothing changed', () => {
    const { commit, hand, remote } = world();
    commit('empty');
    assert.deepEqual(hand(), { files: 0 });
    assert.equal(remote('branch', '--list', 'ordewell/*'), '');
  });

  const refused = (what, why, act) => it(`refuses ${what}`, () => {
    const it_ = world();
    act(it_);
    assert.throws(() => it_.hand(), (error) => error instanceof Refused && why.test(error.message));
    assert.equal(it_.remote('branch', '--list', 'ordewell/*'), '');
  });

  refused('a new workflow', /under \.github/, ({ plant }) => plant('100644', '.github/workflows/evil.yml'));
  refused('.github in other letters', /under \.github/, ({ plant }) => plant('100644', '.GitHub/workflows/evil.yml'));
  refused('a workflow taken away', /under \.github/, ({ git, commit }) => { git('rm', '-q', '.github/workflows/ci.yml'); commit(); });
  refused('a workflow moved out', /under \.github/, ({ git, commit }) => { git('mv', '.github/workflows/ci.yml', 'ci.yml'); commit(); });
  refused('a file in .github\'s place', /under \.github/, ({ git, plant }) => { git('rm', '-rq', '.github'); plant('100644', '.github'); });
  refused('a symbolic link', /symbolic link/, ({ plant }) => plant('120000', 'docs/passwd', '/etc/passwd'));
  refused('a file turned into a link', /symbolic link/, ({ plant }) => plant('120000', 'README.md', '/etc/passwd'));
  refused('a submodule', /submodule/, ({ plant }) => plant('160000', 'vendor/x'));
  refused('.gitmodules alone', /submodule/, ({ plant }) => plant('100644', '.gitmodules', '[submodule "x"]\n\tpath = x\n\turl = https://example.invalid/x\n'));
  refused('a name with a hidden character', /nobody can see/, ({ plant }) => plant('100644', 'src/a\u202eb.js'));
  refused('what is no bundle', /could not be read/, (made_) => { const { hand } = made_; made_.hand = () => { try { hand(); } catch { /* empty */ } writeFileSync(made_.bundle, 'nonsense'); return publish({ bundle: made_.bundle, base: made_.base, branch: 'ordewell/1-1', remote: join(dirname(made_.bundle), 'remote.git'), message: 'x' }); }; });

  it('runs no hook of the bundle, the repository or the machine', () => {
    // Nothing is checked out and the folder is made from no template, so only a configured path could name one.
    const { write, commit, hand } = world({ 'README.md': 'x\n', '.githooks/pre-push': '#!/bin/sh\nexit 1\n' });
    write('a.txt', 'x\n');
    commit();
    assert.equal(hand().files, 1);
  });
});

describe('a single change', () => {
  it('may be a plain file added, changed, made a program or taken away', () => {
    for (const [from, to] of [['000000', '100644'], ['100644', '100755'], ['100644', '000000'], ['120000', '000000']]) assert.equal(refusal({ from, to, path: 'src/a b.js' }), '');
  });

  it('may not be anything else', () => {
    assert.match(refusal({ from: '000000', to: '040000', path: 'x' }), /not a file/);
    assert.match(refusal({ from: '160000', to: '000000', path: 'x' }), /submodule/);
    assert.match(refusal({ from: '000000', to: '100644', path: 'a/.GIT/config' }), /\.git folder/);
  });
});
