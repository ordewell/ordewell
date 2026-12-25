// The signed iOS build (.github/workflows/ios-testflight.yml) and the script it
// runs, scripts/ios-testflight.sh. What a key could leak through is held here:
// who may start it, which job and step sees which secret, and what is left on
// the runner. The archive itself needs Xcode (ios/README.md).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import yaml from 'js-yaml';
import { resolveShellcheck } from './shellcheck.mjs';

const SCRIPT = resolve('scripts/ios-testflight.sh');
const workflow = yaml.load(readFileSync('.github/workflows/ios-testflight.yml', 'utf8'));
const ci = yaml.load(readFileSync('.github/workflows/ci.yml', 'utf8'));
const posixOnly = process.platform === 'win32' ? 'a script that runs only on GitHub\'s macOS and Linux runners' : false;

const SECRETS = ['IOS_APP_STORE_ISSUER_ID', 'IOS_APP_STORE_KEY', 'IOS_APP_STORE_KEY_ID', 'IOS_TEAM_ID'];
const secretsIn = (value) => [...new Set([...JSON.stringify(value).matchAll(/secrets\.(\w+)/g)].map(([, name]) => name))].sort();

const scratch = mkdtempSync(join(tmpdir(), 'ios-testflight-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** Commands by name, each a shell script, on a PATH of their own ahead of the machine's. */
const fakes = (commands) => {
  const bin = mkdtempSync(join(scratch, 'bin-'));
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return `${bin}${delimiter}${process.env.PATH}`;
};
const run = (args, env = {}) => {
  const { status, stdout, stderr } = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  return { status, output: stdout + stderr };
};

const KEY_LINE = 'bm90IGEga2V5LCBvbmx5IGEgdGVzdA';
const KEYS = {
  IOS_APP_STORE_KEY: `-----BEGIN PRIVATE KEY-----\n${KEY_LINE}\n-----END PRIVATE KEY-----\n`,
  IOS_APP_STORE_KEY_ID: 'KEYID12345',
  IOS_APP_STORE_ISSUER_ID: '12345678-1234-1234-1234-123456789abc',
  IOS_TEAM_ID: 'TEAM123456',
};

describe('ios-testflight.yml', () => {
  const { guard, page, testflight } = workflow.jobs;

  it('starts only by hand, with no input to splice into a script', () => {
    // js-yaml reads a bare `on` as the key `true`, as YAML 1.1 does; GitHub as `on`.
    assert.deepEqual(workflow.on ?? workflow.true, { workflow_dispatch: null });
    for (const job of Object.values(workflow.jobs)) {
      for (const { run: script = '' } of job.steps) assert.doesNotMatch(script, /\$\{\{/);
    }
  });

  it('may only read, and runs one build at a time to its end', () => {
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(guard.permissions, { contents: 'read', actions: 'read' });
    assert.deepEqual(page.permissions, { contents: 'read' });
    assert.deepEqual(testflight.permissions, { contents: 'read' });
    assert.deepEqual(workflow.concurrency, { group: 'ios-testflight', 'cancel-in-progress': false });
  });

  it('checks the environment before any job names it, since naming a missing one creates it unprotected', () => {
    assert.deepEqual(Object.keys(workflow.jobs), ['guard', 'page', 'testflight']);
    assert.deepEqual([guard.environment, page.environment, testflight.environment], [undefined, undefined, 'testflight']);
    assert.deepEqual([page.needs, testflight.needs], ['guard', 'page']);
  });

  it('gives the job that runs npm packages no secret, and the job with the key no npm and no cache', () => {
    assert.deepEqual(secretsIn(page), []);
    assert.doesNotMatch(JSON.stringify(testflight.steps), /\bnpm\b|\bnpx\b|setup-node|actions\/cache|actions\/setup/);
    for (const { env = {} } of guard.steps) {
      for (const value of Object.values(env)) assert.doesNotMatch(value, /secrets\.(?!\w+ != '' \}\})/);
    }
  });

  it('shows the key to the two steps that need it, and only the team id to the build', () => {
    assert.deepEqual(secretsIn({ ...testflight, steps: [] }), []);
    const seen = testflight.steps.filter((step) => secretsIn(step).length > 0).map((step) => [step.run.split(' ').find((word) => /^(check-keys|archive|upload)$/.test(word)), secretsIn(step)]);
    assert.deepEqual(seen, [['check-keys', SECRETS], ['archive', ['IOS_TEAM_ID']], ['upload', SECRETS]]);
    assert.match(testflight.steps[1].run, /check-keys$/, 'the keys are checked straight after the checkout');
  });

  it('reads no secret the desktop release signs with, so neither key can stand in for the other', () => {
    assert.deepEqual(secretsIn(workflow), SECRETS);
  });

  it('removes the key even from a run that failed or was cancelled, and keeps nothing of that job', () => {
    const last = testflight.steps.at(-1);
    assert.equal(last.if, 'always()');
    assert.equal(last.run, 'rm -rf "$RUNNER_TEMP/testflight/app-store-key"');
    assert.doesNotMatch(JSON.stringify(testflight.steps), /upload-artifact/);
  });

  it('pins every action to a commit, and leaves no token in a checkout', () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps.filter(({ uses }) => uses)) {
        assert.match(step.uses, /^actions\/[\w-]+@[0-9a-f]{40}$/);
        if (step.uses.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
      }
    }
  });

  it('builds on the runner and with the XcodeGen CI proves the app with', () => {
    assert.equal(testflight['runs-on'], ci.jobs.ios['runs-on']);
    assert.equal(testflight.env.XCODEGEN_VERSION, ci.jobs.ios.env.XCODEGEN_VERSION);
    assert.equal(testflight.env.XCODEGEN_SHA256, ci.jobs.ios.env.XCODEGEN_SHA256);
  });
});

describe('ios-testflight.sh', { skip: posixOnly }, () => {
  it('passes the pinned shellcheck', (t) => {
    const shellcheck = resolveShellcheck();
    if (!shellcheck) return t.skip('run node scripts/shellcheck.mjs');
    const { status, stdout } = spawnSync(shellcheck, [SCRIPT], { encoding: 'utf8' });
    assert.equal(status, 0, stdout);
  });

  describe('guard', () => {
    const MAIN = { GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'ordewell/ordewell' };
    /** A `gh api` whose environment has the custom branch rule or not, and these branches. */
    const github = (custom, branches) => fakes({
      gh: `case "$2" in *deployment-branch-policies) echo '${branches}' ;; *) echo '${custom}' ;; esac`,
    });

    it('passes on main, with the environment open to main alone', () => {
      assert.deepEqual(run(['guard'], { ...MAIN, PATH: github('true', 'branch main') }), { status: 0, output: '' });
    });

    for (const ref of ['refs/heads/feature', 'refs/tags/main', 'refs/pull/1/merge', '']) {
      it(`refuses the ref "${ref}"`, () => {
        const { status, output } = run(['guard'], { ...MAIN, GITHUB_REF: ref, PATH: github('true', 'branch main') });
        assert.equal(status, 1);
        assert.match(output, /from main only/);
      });
    }

    it('names the environment and every secret when there is no environment', () => {
      const { status, output } = run(['guard'], { ...MAIN, PATH: fakes({ gh: 'echo "gh: Not Found (HTTP 404)" >&2; exit 1' }) });
      assert.equal(status, 1);
      for (const name of ['testflight', ...SECRETS]) assert.match(output, new RegExp(`\\b${name}\\b`));
    });

    for (const [what, custom, branches] of [
      ['has no branch rule', 'false', ''], ['allows no branch', 'true', ''], ['allows every branch', 'true', 'branch *'],
      ['allows main and another', 'true', 'branch main,branch feature'], ['allows a tag called main', 'true', 'tag main'],
    ]) {
      it(`refuses an environment that ${what}`, () => {
        const { status, output } = run(['guard'], { ...MAIN, PATH: github(custom, branches) });
        assert.equal(status, 1);
        assert.match(output, /main/);
      });
    }

    for (const name of SECRETS) {
      it(`refuses ${name} as a secret every branch can read`, () => {
        const { status, output } = run(['guard'], { ...MAIN, [`${name}_IN_REPOSITORY`]: 'true', PATH: github('true', 'branch main') });
        assert.equal(status, 1);
        assert.match(output, new RegExp(`${name} is a secret of the repository`));
      });
    }
  });

  describe('check-keys', () => {
    it('passes with all four', () => {
      assert.deepEqual(run(['check-keys'], KEYS), { status: 0, output: '' });
    });

    it('names every secret that is missing, and only those', () => {
      const none = run(['check-keys']);
      assert.equal(none.status, 1);
      for (const name of SECRETS) assert.match(none.output, new RegExp(`\\b${name}\\b`));
      // GitHub gives a secret that does not exist as an empty string.
      const one = run(['check-keys'], { ...KEYS, IOS_APP_STORE_KEY_ID: '' });
      assert.equal(one.status, 1);
      assert.match(one.output, /environment "testflight": IOS_APP_STORE_KEY_ID \(/);
    });

    for (const name of SECRETS) {
      it(`refuses a malformed ${name} without printing it`, () => {
        const { status, output } = run(['check-keys'], { ...KEYS, [name]: 'hunter2' });
        assert.equal(status, 1);
        assert.match(output, new RegExp(name));
        assert.doesNotMatch(output, /hunter2/);
      });
    }
  });

  describe('upload', () => {
    /** An xcodebuild that notes what it was given and then fails, as Apple refusing the key does. */
    const upload = (more = '') => {
      const out = mkdtempSync(join(scratch, 'out-'));
      const seen = join(out, 'seen');
      const xcodebuild = `while [ $# -gt 0 ]; do [ "$1" = -authenticationKeyPath ] && key=$2; shift; done
        { ls -l "$key" | cut -c1-10; cat "$key"; echo "text in the environment: \${IOS_APP_STORE_KEY:-none}"; } > '${seen}'
        ${more}
        exit 70`;
      return { out, seen: () => readFileSync(seen, 'utf8'), result: run(['upload', out], { ...KEYS, PATH: fakes({ xcodebuild }) }) };
    };

    it('gives xcodebuild the key as a file only its owner reads, and removes it when the export fails', () => {
      const { out, seen, result } = upload();
      assert.equal(result.status, 70);
      assert.equal(seen(), `-rw-------\n${KEYS.IOS_APP_STORE_KEY}\ntext in the environment: none\n`);
      assert.ok(!existsSync(join(out, 'app-store-key')));
      assert.doesNotMatch(result.output, new RegExp(KEY_LINE));
    });

    it('removes the key when it is stopped', () => {
      const { out, seen, result } = upload('kill -TERM $PPID');
      assert.equal(result.status, 143);
      assert.match(seen(), new RegExp(KEY_LINE));
      assert.ok(!existsSync(join(out, 'app-store-key')));
    });

    it('writes no key when one of the four is missing', () => {
      const out = join(scratch, 'never');
      mkdirSync(out);
      const { status } = run(['upload', out], { ...KEYS, IOS_TEAM_ID: '' });
      assert.equal(status, 1);
      assert.ok(!existsSync(join(out, 'app-store-key')));
    });

    it('asks Apple for its own signature and for the build number the archive has', () => {
      const { out } = upload();
      const options = readFileSync(join(out, 'export.plist'), 'utf8');
      assert.match(options, /<key>signingStyle<\/key><string>automatic<\/string>/);
      assert.match(options, /<key>manageAppVersionAndBuildNumber<\/key><false\/>/);
      assert.match(options, /<key>teamID<\/key><string>TEAM123456<\/string>/);
    });
  });
});

describe('the encryption declaration', () => {
  it('says the app uses only cryptography that is exempt, which holds while all of it is iOS\'s own', () => {
    const project = yaml.load(readFileSync('ios/project.yml', 'utf8'));
    assert.equal(project.targets.Ordewell.info.properties.ITSAppUsesNonExemptEncryption, false);
    // A package from elsewhere could bring its own cryptography: answer the question again then.
    assert.deepEqual(Object.values(project.packages), [{ path: 'OrdewellKit' }]);
    assert.doesNotMatch(readFileSync('ios/OrdewellKit/Package.swift', 'utf8'), /\.package\(|\.binaryTarget\(/);
  });
});
