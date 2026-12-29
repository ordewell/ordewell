// What run-on-github.yml promises about its jobs, read from the file itself: a
// token that may write never meets a line of the repository or an agent.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { load } from 'js-yaml';
import { RUN_ON_GITHUB_ASSETS } from '../desktop-release-assets.mjs';
import { orderInComment } from './orders.mjs';
import { FREE_MODEL, KEY_VARIABLES } from './model.mjs';

const source = readFileSync('.github/workflows/run-on-github.yml', 'utf8');
const { on, permissions, jobs } = load(source);
const guide = readFileSync('docs/run-on-github.md', 'utf8');
const caller = load(/```yaml\n([\s\S]*?)```/.exec(guide)[1]);
const AGENTS = ['plan', 'work'];
const steps = Object.entries(jobs).flatMap(([job, { steps: own }]) => own.map((step) => ({ job, ...step })));
const uses = (action) => steps.filter((step) => step.uses?.startsWith(`${action}@`));

describe('run-on-github.yml', () => {
  it('starts only where another repository calls it', () => {
    assert.deepEqual(Object.keys(on), ['workflow_call']);
    assert.deepEqual(permissions, {});
  });

  it('gives each job its own permissions, and the agents\' jobs none to write', () => {
    assert.deepEqual(Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, job.permissions ?? {}])), {
      start: { actions: 'read', contents: 'read', issues: 'write' },
      stop: {},
      plan: { contents: 'read' },
      show: { contents: 'read', issues: 'write' },
      work: { contents: 'read' },
      finish: { contents: 'write', issues: 'write' },
    });
  });

  it('hands no agents\' step a token, and no other job the key', () => {
    for (const { job, name, ...step } of steps) {
      const text = JSON.stringify(step);
      if (AGENTS.includes(job)) assert.doesNotMatch(text, /github\.token|GITHUB_TOKEN|GH_TOKEN/, `${job}: ${name}`);
      else assert.doesNotMatch(text.replaceAll("secrets.key != ''", ''), /secrets\./, `${job}: ${name}`);
    }
  });

  it('fetches the repository in the agents\' jobs alone, and leaves no credentials behind', () => {
    for (const step of uses('actions/checkout')) {
      assert.equal(step.with['persist-credentials'], false);
      if (step.with.path === 'repository') assert.ok(AGENTS.includes(step.job), step.job);
      else assert.deepEqual([step.with.repository, step.with.ref], ['${{ job.workflow_repository }}', '${{ job.workflow_sha }}']);
    }
  });

  it('puts nothing of the event or of another job into a command', () => {
    for (const { job, name, run } of steps) if (run) assert.doesNotMatch(run, /\$\{\{/, `${job}: ${name}`);
  });

  it('pins every action to a commit and ends every job in time', () => {
    for (const { uses: action } of steps) if (action) assert.match(action, /@[0-9a-f]{40}$/);
    for (const [name, job] of Object.entries(jobs)) assert.ok(job['timeout-minutes'] > 0, name);
  });

  it('works on one order of an issue at a time, and only stop ends another', () => {
    const work = 'ordewell-work-${{ github.event.issue.number }}';
    for (const name of AGENTS) assert.deepEqual(jobs[name].concurrency, { group: work, 'cancel-in-progress': false });
    assert.deepEqual(jobs.stop.concurrency, { group: work, 'cancel-in-progress': true });
    assert.deepEqual(jobs.start.concurrency, { group: 'ordewell-order-${{ github.event.issue.number }}', queue: 'max' });
  });

  it('waits on the first job for everything, and says how it ended whatever happened', () => {
    for (const [name, job] of Object.entries(jobs)) if (name !== 'start') assert.ok([job.needs].flat().includes('start') && job.if.includes('needs.start.outputs.go =='), name);
    for (const name of ['show', 'finish']) assert.match(jobs[name].if, /^always\(\) &&/);
  });

  it('lets through the words the first job knows, and no comment on a pull request or of a bot', () => {
    const { if: first } = jobs.start;
    assert.match(first, /^!github\.event\.issue\.pull_request && github\.event\.sender\.type == 'User' &&/);
    const words = JSON.parse(/fromJSON\('(.*?)'\)/.exec(first)[1]);
    for (const word of words) assert.ok(['run', 'stop'].includes(orderInComment(word)?.order), JSON.stringify(word));
    assert.deepEqual([...new Set(words.map((word) => orderInComment(word).order))], ['run', 'stop']);
    for (const name of ['ordewell:', 'ordewell：']) {
      for (const field of ['issue.title', 'issue.body', 'comment.body']) assert.ok(first.includes(`startsWith(github.event.${field}, '${name}')`), `${field} ${name}`);
      assert.equal(orderInComment(`${name}x`).order, 'say');
    }
  });

  it('gives the last jobs the state and the approved plan from the first one, never from a comment', () => {
    for (const name of ['show', 'finish']) {
      assert.equal(jobs[name].steps.at(-1).env.STATE, '${{ needs.start.outputs.state }}');
      assert.match(readFileSync(`scripts/run-on-github/${name}.mjs`, 'utf8'), /JSON\.parse\(env\.STATE\)/);
    }
    const plan = uses('actions/download-artifact').find((step) => step.job === 'finish' && step.with.name === 'conversation');
    assert.equal(jobs.finish.steps.at(-1).env.APPROVED, plan.with.path);
    assert.deepEqual(uses('actions/upload-artifact').filter((step) => step.with.name === 'conversation').map(({ job }) => job), ['start']);
  });

  it('closes the machine to the agents\' account before it is made, and their output to GitHub\'s log commands', () => {
    const machine = readFileSync('scripts/run-on-github/machine.sh', 'utf8');
    for (const first of ['chmod o-rwx "$HOME"', 'for folder in /opt /usr/share; do', 'mount -o remount,bind,ro "$folder"']) {
      assert.ok(machine.indexOf(first) > 0 && machine.indexOf(first) < machine.indexOf('sudo --user=agent'), first);
    }
    const script = readFileSync('scripts/run-on-github/as-agent.sh', 'utf8');
    const [stop, agent, go] = ['echo "::stop-commands::$quiet"', 'agent.sh "$work"', 'echo "::$quiet::"'].map((part) => script.indexOf(part));
    assert.ok(stop > 0 && stop < agent && agent < go);
  });

  it('takes the key out of what an agents\' job hands on', () => {
    const script = readFileSync('scripts/run-on-github/as-agent.sh', 'utf8');
    assert.match(script.slice(script.indexOf('done')), /redact\.mjs" "\$out"/);
  });

  it('fetches the release files that are made for it', () => {
    const machine = readFileSync('scripts/run-on-github/machine.sh', 'utf8');
    assert.match(machine, /plan \| run\) file=run-on-github-\$1\.tar\.gz/);
    assert.deepEqual(RUN_ON_GITHUB_ASSETS, ['run-on-github-plan.tar.gz', 'run-on-github-run.tar.gz']);
    assert.match(JSON.stringify(jobs.work), /machine\.sh ordewell run/);
    assert.match(JSON.stringify(jobs.show), /as=plan; else as=tool/);
  });

  it('names a release whole or not at all', () => {
    const { version, sha256 } = JSON.parse(readFileSync('scripts/run-on-github/release.json', 'utf8'));
    if (version || sha256) assert.ok(/^\d+\.\d+\.\d+$/.test(version) && /^[0-9a-f]{64}$/.test(sha256));
  });

  it('installs the OpenCode its lockfile holds', () => {
    const { packages } = JSON.parse(readFileSync('scripts/run-on-github/opencode/package-lock.json', 'utf8'));
    const { dependencies } = JSON.parse(readFileSync('scripts/run-on-github/opencode/package.json', 'utf8'));
    assert.deepEqual(packages[''].dependencies, dependencies);
    for (const [name, one] of Object.entries(packages)) if (name) assert.ok(one.integrity?.startsWith('sha512-'), name);
    assert.ok(packages['node_modules/@opencode/cli-linux-x64']);
  });
});

describe('the caller file in the guide', () => {
  it('starts on a new issue and a new comment, and on nothing else', () => {
    assert.deepEqual(caller.on, { issues: { types: ['opened'] }, issue_comment: { types: ['created'] } });
  });

  it('grants exactly what the jobs together ask for', () => {
    const asked = {};
    for (const { permissions: own = {} } of Object.values(jobs)) for (const [scope, level] of Object.entries(own)) if (asked[scope] !== 'write') asked[scope] = level;
    assert.deepEqual(caller.jobs.ordewell.permissions, asked);
  });

  it('passes what the workflow takes', () => {
    const { uses: called, with: inputs, secrets } = caller.jobs.ordewell;
    assert.match(called, /^ordewell\/ordewell\/\.github\/workflows\/run-on-github\.yml@/);
    assert.ok(existsSync('.github/workflows/run-on-github.yml'));
    assert.deepEqual([Object.keys(inputs), Object.keys(secrets)], [Object.keys(on.workflow_call.inputs), Object.keys(on.workflow_call.secrets)]);
  });

  it('is beside the model and the providers the scripts know', () => {
    assert.ok(guide.includes(FREE_MODEL));
    for (const provider of Object.keys(KEY_VARIABLES)) assert.ok(guide.includes(provider), provider);
  });
});
