// The shell scripts, with stand-ins for `ordewell`, `sudo` and a release: what an
// agent is given, and what each way of ending leaves for the next job.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

const here = fileURLToPath(new URL('.', import.meta.url));
const skip = process.platform === 'win32' ? 'these run on GitHub\'s Linux machines alone' : false;
const root = mkdtempSync(join(tmpdir(), 'run-on-github-agent-'));
after(() => rmSync(root, { recursive: true, force: true }));

const has = (tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0;
const program = (file, text) => { writeFileSync(file, `#!/usr/bin/env bash\n${text}\n`); chmodSync(file, 0o755); };

/** Not in the way of the cases beside it: each starts some thirty programs. */
const started = (file, args, options) => new Promise((resolve) => { execFile(file, args, { encoding: 'utf8', ...options }, (error) => resolve({ status: error ? error.code ?? 1 : 0 })); });

let made = 0;
/** A home as machine.sh leaves it, with a repository of one commit and an `ordewell` that notes its calls. */
function home(ordewell = '') {
  const folder = join(root, `${(made += 1)}`);
  const bin = join(folder, 'bin');
  const work = join(folder, 'work');
  for (const dir of [bin, work, join(folder, 'in'), join(folder, 'out')]) mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args], { cwd: work, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(work, '.gitignore'), '.ordewell\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  program(join(bin, 'ordewell'), `
echo "$*" >> ~/calls.txt
case $1 in plan | run) env > ~/env.txt ;; esac
save() { mkdir -p .ordewell/sessions; echo '{"sessionId":"s1"}' > .ordewell/last-session.json; echo "{\\"meta\\":{\\"id\\":\\"s1\\"},\\"saved\\":\\"$1\\"}" > .ordewell/sessions/a.json; echo '{"meta":{"id":"other"}}' > .ordewell/sessions/b.json; }
[ "$1" = stop ] && [ -d .ordewell/sessions ] && save 'after the daemon stopped'
${ordewell}
exit 0`);
  writeFileSync(join(folder, 'in', 'session.json'), '{"meta":{"id":"s1"}}');
  const run = (what, env = {}) => started('bash', [join(here, 'agent.sh'), what], {
    env: { HOME: folder, PATH: `${bin}:${process.env.PATH}`, TEXT: 'add a flag', MODEL: 'opencode/deepseek-v4.1-flash-free', MODEL_KEY: '', FINGERPRINT: '', BASE: git('rev-parse', 'HEAD'), BRANCH: 'main', ...env },
  });
  const read = (file) => (existsSync(join(folder, file)) ? readFileSync(join(folder, file), 'utf8') : null);
  return { run, read, git, work };
}
const noJq = skip || (has('jq') ? false : 'needs jq, which GitHub\'s machines have');
const noTimeout = noJq || (has('timeout') ? false : 'needs timeout, which GitHub\'s machines have');

describe('the agents\' part', { skip: noTimeout, concurrency: 4 }, () => {
  it('sets the machine up for nobody being there, on the approved commit', async () => {
    const { run, read, git } = home('[ "$1" = plan ] && save new');
    await run('plan');
    assert.match(read('calls.txt'), /^auto full\nsupervisor act\nautomerge on\nallowlist set opencode opencode\/deepseek-v4\.1-flash-free\nplan --goal add a flag/);
    assert.equal(git('branch', '--show-current'), 'main');
  });

  it('hands an agent nothing of the machine\'s environment', async () => {
    const { run, read } = home('[ "$1" = plan ] && save new');
    await run('plan', { GH_TOKEN: 'secret', GITHUB_TOKEN: 'secret', ACTIONS_RUNTIME_TOKEN: 'secret', XDG_CONFIG_HOME: '/home/runner/.config', MODEL: 'openrouter/x/y', MODEL_KEY: 'the-key' });
    const env = read('env.txt');
    assert.doesNotMatch(env, /secret|XDG_CONFIG_HOME|MODEL_KEY/);
    assert.match(env, /^OPENROUTER_API_KEY=the-key$/m);
    assert.match(env, /^CI=true$/m);
  });

  it('passes a goal as one argument, whatever it holds', async () => {
    const { run, read } = home('[ "$1" = plan ] && { printf "%s" "$3" > ~/goal.txt; save new; }');
    await run('plan', { TEXT: '--yes $(touch ~/pwned) `id` "; rm -rf ~' });
    assert.ok(read('goal.txt').startsWith(' --yes $(touch ~/pwned) `id` "; rm -rf ~\n\n---\nAdded by Ordewell'));
    assert.equal(read('pwned'), null);
  });

  it('leaves the session as it is once the daemon has stopped, and how planning ended', async () => {
    for (const code of ['0', '3', '1']) {
      const { run, read } = home(`[ "$1 $2" = 'plan --json' ] && { echo '{"message":"Which one?"}'; exit 0; }\n[ "$1" = plan ] && { save early; echo said; echo why >&2; exit ${code}; }`);
      await run('plan');
      assert.equal(read('out/code'), `${code}\n`);
      assert.match(read('out/session.json'), /after the daemon stopped/);
      assert.equal(read('out/said.txt'), 'said\n');
      assert.match(read('out/log.txt'), /why/);
    }
  });

  it('tells a planner once that it neither planned nor asked', async () => {
    const claims = `[ "$1 $2" = 'plan --json' ] && { echo '{"message":"The plan is submitted."}'; exit 0; }`;
    const heard = home(`${claims}\n[ "$1 $2" = 'plan --reply' ] && exit 0\n[ "$1" = plan ] && { save new; exit 3; }`);
    await heard.run('plan');
    assert.match(heard.read('calls.txt'), /plan --reply Nothing was submitted, and you asked no question\./);
    assert.equal(heard.read('out/code'), '0\n');
    const deaf = home(`${claims}\n[ "$1" = plan ] && { save new; exit 3; }`);
    await deaf.run('plan');
    assert.equal(deaf.read('calls.txt').match(/plan --reply/g).length, 1);
    assert.equal(deaf.read('out/code'), '3\n');
  });

  it('goes on with a session only by its fingerprint', async () => {
    const answer = home('[ "$1" = plan ] && save new');
    await answer.run('plan', { FINGERPRINT: 'ow1-x', TEXT: 'by letters' });
    assert.match(answer.read('calls.txt'), /sessions take-over \S+session\.json --approved ow1-x\nplan --reply by letters --session-id s1 --full/);
    for (const what of ['plan', 'run']) {
      const { run, read } = home('[ "$1" = sessions ] && exit 1');
      await run(what, { FINGERPRINT: 'ow1-x' });
      assert.equal(read('out/code'), 'changed\n');
      assert.doesNotMatch(read('calls.txt'), /^(plan|run)/m);
    }
  });

  it('bundles a finished run, and nothing of another', async () => {
    const work = 'git config user.name x; echo x > new.txt; git add -A; git commit -q -m work';
    const done = home(`[ "$1" = run ] && { save ran; ${work}; echo '{"outcome":"done"}'; }`);
    await done.run('run', { FINGERPRINT: 'ow1-x' });
    assert.match(done.read('calls.txt'), /run --session-id s1 --unattended --stop-on-limit --json/);
    assert.equal(done.read('out/code'), '0\n');
    assert.match(done.git('bundle', 'list-heads', join(done.work, '..', 'out', 'result.bundle')), /refs\/heads\/ordewell-result$/);
    assert.match(done.read('out/after.json'), /after the daemon stopped/);

    for (const code of ['2', '3', '4']) {
      const other = home(`[ "$1" = run ] && { save ran; ${work}; exit ${code}; }`);
      await other.run('run', { FINGERPRINT: 'ow1-x' });
      assert.equal(other.read('out/code'), `${code}\n`);
      assert.equal(other.read('out/result.bundle'), null);
    }
    const idle = home('[ "$1" = run ] && save ran');
    await idle.run('run', { FINGERPRINT: 'ow1-x' });
    assert.equal(idle.read('out/code'), '0\n');
    assert.equal(idle.read('out/result.bundle'), null);
  });

  it('holds a run to the approved plan, and keeps the OpenCode the lockfile names', async () => {
    const { run, read } = home('[ "$1" = run ] && save ran');
    await run('run', { FINGERPRINT: 'ow1-x' });
    assert.match(read('env.txt'), /^ORDEWELL_APPROVED_PLAN_ONLY=1$/m);
    assert.match(read('env.txt'), /^OPENCODE_DISABLE_AUTOUPDATE=1$/m);
    const planned = home('[ "$1" = plan ] && save new');
    await planned.run('plan');
    assert.doesNotMatch(planned.read('env.txt'), /APPROVED_PLAN_ONLY/);
  });

  it('hands on no result that holds the person\'s key', async () => {
    const { run, read } = home('[ "$1" = run ] && { save ran; git config user.name x; { echo "key: $OPENROUTER_API_KEY"; seq 1 200000; } > .env.test; git add -A; git commit -q -m work; }');
    await run('run', { FINGERPRINT: 'ow1-x', MODEL: 'openrouter/x/y', MODEL_KEY: 'sk-or-the-key' });
    assert.equal(read('out/code'), 'key\n');
    assert.equal(read('out/result.bundle'), null);
  });

  it('ends a run that takes too long, and says so', async () => {
    const { run, read } = home('[ "$1" = run ] && exec sleep 60');
    await run('run', { FINGERPRINT: 'ow1-x', RUN_LIMIT: '1s' });
    assert.equal(read('out/code'), 'time\n');
  });
});

describe('what is handed on', () => {
  it('holds the person\'s key nowhere, and is otherwise the same to the byte', () => {
    const folder = mkdtempSync(join(root, 'back-'));
    const text = Buffer.concat([Buffer.from('{"output":"OPENAI_API_KEY=sk-secret-1"} é '), Buffer.from([0xff, 0x00])]);
    writeFileSync(join(folder, 'session.json'), text);
    writeFileSync(join(folder, 'log.txt'), 'nothing here');
    const redact = (key) => execFileSync(process.execPath, [join(here, 'redact.mjs'), folder], { env: { ...process.env, MODEL_KEY: key } });
    for (const none of ['', 'é', 'log']) redact(none);
    assert.deepEqual(readFileSync(join(folder, 'session.json')), text);
    redact('sk-secret-1\n');
    assert.equal(readFileSync(join(folder, 'session.json'), 'latin1'), text.toString('latin1').replace('sk-secret-1', '<your key>'));
    assert.equal(readFileSync(join(folder, 'log.txt'), 'utf8'), 'nothing here');
  });
});

describe('fetching Ordewell', { skip: noJq || (has('sha256sum') ? false : 'needs sha256sum, which GitHub\'s machines have') }, () => {
  const fetch = async (what, pin) => {
    const folder = join(root, `${(made += 1)}`);
    const bin = join(folder, 'bin');
    const release = join(folder, 'v1.2.3');
    const scripts = join(folder, 'scripts');
    for (const dir of [bin, release, scripts]) mkdirSync(dir, { recursive: true });
    cpSync(join(here, 'machine.sh'), join(scripts, 'machine.sh'));
    program(join(folder, 'ordewell'), 'echo it');
    const name = what === 'tool' ? 'ordewell-1.2.3-linux-x64.tar.gz' : `run-on-github-${what}.tar.gz`;
    execFileSync('tar', ['-czf', join(release, name), '-C', folder, 'ordewell']);
    const sha256 = createHash('sha256').update(readFileSync(join(release, name))).digest('hex');
    writeFileSync(join(scripts, 'release.json'), JSON.stringify({ version: '1.2.3', sha256, ...pin }));
    program(join(bin, 'sudo'), `echo "$*" >> ${folder}/sudo.txt`);
    const { status } = await started('bash', [join(scripts, 'machine.sh'), 'ordewell', what], { env: { PATH: `${bin}:${process.env.PATH}`, ORDEWELL_RELEASES_URL: `file://${folder}`, TMPDIR: folder } });
    return { status, installed: existsSync(join(folder, 'sudo.txt')) };
  };

  it('takes a shown plan, an approved one and the rest from files of their own', async () => {
    for (const what of ['plan', 'run', 'tool']) assert.deepEqual(await fetch(what), { status: 0, installed: true }, what);
  });

  it('installs nothing but the bytes this commit names', async () => {
    assert.deepEqual(await fetch('run', { sha256: '0'.repeat(64) }), { status: 1, installed: false });
    assert.deepEqual(await fetch('run', { version: '', sha256: '' }), { status: 1, installed: false });
  });
});
