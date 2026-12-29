// The signed iOS build (.github/workflows/ios-testflight.yml) and the script it
// runs, scripts/ios-testflight.sh. What a key could leak through is held here:
// who may start it, which job and step sees which secret, and what is left on
// the runner. The archive itself needs Xcode (ios/README.md), so what is signed
// here is a stand-in for one, by the codesign a Mac has.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  it('starts by hand or for a release alone, with no input to splice into a script', () => {
    // js-yaml reads a bare `on` as the key `true`, as YAML 1.1 does; GitHub as `on`.
    const { workflow_dispatch: byHand, workflow_call: called, ...others } = workflow.on ?? workflow.true;
    assert.equal(byHand, null);
    assert.deepEqual(others, {});
    assert.deepEqual(Object.keys(called.inputs), ['commit']);
    // GitHub gives an environment's secret to a called workflow only when its caller names it.
    assert.deepEqual(called.secrets, Object.fromEntries(['IOS_APP_STORE_KEY', 'IOS_APP_STORE_KEY_ID', 'IOS_APP_STORE_ISSUER_ID', 'IOS_TEAM_ID'].map((name) => [name, { required: true }])));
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

  it('builds the page and the app from the commit it was called for, or from main', () => {
    const ref = '${{ inputs.commit || github.sha }}';
    assert.deepEqual([guard, page, testflight].map(({ steps }) => steps[0].with.ref), [undefined, ref, ref]);
  });

  it('answers with the number of the build it uploaded', () => {
    assert.equal((workflow.on ?? workflow.true).workflow_call.outputs.build.value, '${{ jobs.testflight.outputs.build }}');
    assert.deepEqual(testflight.outputs, { build: '${{ steps.build.outputs.build }}' });
    assert.match(testflight.steps.find(({ id }) => id === 'build').run, /^echo "build=\$\(plutil -extract CFBundleVersion raw .*Ordewell\.app\/Info\.plist"\)" >> "\$GITHUB_OUTPUT"$/);
  });

  it('pins every action to a commit, and leaves no token in a checkout', () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps.filter(({ uses }) => uses)) {
        assert.match(step.uses, /^actions\/[\w-]+@[0-9a-f]{40}$/);
        if (step.uses.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
      }
    }
  });

  it('pins an Xcode Apple takes, and chooses it before anything is built', () => {
    // Apple takes uploads from Xcode 26 on. A new runner image moves its default Xcode, never this.
    assert.match(testflight.env.XCODE_VERSION, /^\d+(\.\d+)+$/);
    assert.ok(Number(testflight.env.XCODE_VERSION.split('.')[0]) >= 26);
    const names = testflight.steps.map(({ run: script = '' }) => script);
    const chosen = names.findIndex((script) => script === 'scripts/ios-testflight.sh select-xcode');
    assert.ok(chosen >= 0, 'a step chooses the pinned Xcode');
    assert.ok(chosen < names.findIndex((script) => script.includes(' archive ')));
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

  describe('select-xcode', () => {
    /** A runner with these Xcodes installed, each saying its own version. */
    const runner = (...versions) => {
      const apps = mkdtempSync(join(scratch, 'apps-'));
      for (const version of versions) mkdirSync(join(apps, `Xcode_${version}.app/Contents/Developer`), { recursive: true });
      const env = join(apps, 'github-env');
      writeFileSync(env, '');
      // Says which Xcode it was asked about, as the real one does.
      const xcodebuild = `v=\${DEVELOPER_DIR%.app/Contents/Developer}; echo "Xcode \${v##*Xcode_}"; echo "Build version 17F113"`;
      return { apps, env, select: (more = {}) => run(['select-xcode'], { XCODE_APPS: apps, XCODE_VERSION: '26.6', GITHUB_ENV: env, PATH: fakes({ xcodebuild }), ...more }) };
    };

    it('hands the steps after it the pinned Xcode, though the runner has a newer one', () => {
      const { apps, env, select } = runner('26.6', '27.0');
      const { status, output } = select();
      assert.equal(status, 0, output);
      assert.equal(readFileSync(env, 'utf8'), `DEVELOPER_DIR=${apps}/Xcode_26.6.app/Contents/Developer\n`);
    });

    it('stops and says what is there when the pinned one is missing, and chooses no other', () => {
      const { env, select } = runner('26.5', '27.0');
      const { status, output } = select();
      assert.equal(status, 1);
      assert.match(output, /Xcode 26\.6 is not on this runner/);
      assert.match(output, /Xcode_26\.5\.app.*Xcode_27\.0\.app/);
      assert.equal(readFileSync(env, 'utf8'), '');
    });

    it('stops when the pinned name holds another version', () => {
      const { env, select } = runner('26.6');
      const { status, output } = select({ PATH: fakes({ xcodebuild: 'echo "Xcode 27.0"' }) });
      assert.equal(status, 1);
      assert.match(output, /says Xcode 27\.0/);
      assert.equal(readFileSync(env, 'utf8'), '');
    });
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

describe('the signature of an app that holds an extension', { skip: process.platform === 'darwin' ? false : 'codesign, plutil and PlistBuddy are a Mac\'s' }, () => {
  const TEAM = KEYS.IOS_TEAM_ID;
  const APP = 'ai.ordewell.app';
  const plist = (file, value) => {
    const { status, stderr } = spawnSync('plutil', ['-convert', 'xml1', '-o', file, '-'], { input: JSON.stringify(value), encoding: 'utf8' });
    assert.equal(status, 0, stderr);
  };
  const read = (args) => {
    const { status, stdout, stderr } = spawnSync('plutil', ['-convert', 'json', '-o', '-', '-'], { input: spawnSync('codesign', args).stdout, encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
  };
  const entitlements = (bundle) => read(['-d', '--entitlements', '-', '--xml', bundle]);

  /** A checkout with the script, the two entitlements it reads and a made-up session page, and what the build left: an app with its extension. */
  const checkout = () => {
    const root = mkdtempSync(join(scratch, 'root-'));
    for (const dir of ['scripts', 'ios/App/Web', 'ios/Push', 'built/PlugIns/OrdewellPush.appex', 'built/Web']) mkdirSync(join(root, dir), { recursive: true });
    copyFileSync(SCRIPT, join(root, 'scripts/ios-testflight.sh'));
    copyFileSync('ios/App/Ordewell-push.entitlements', join(root, 'ios/App/Ordewell-push.entitlements'));
    // XcodeGen writes this one, from project.yml.
    const { targets } = yaml.load(readFileSync('ios/project.yml', 'utf8'));
    plist(join(root, 'ios/Push/Push.entitlements'), targets.OrdewellPush.entitlements.properties);
    writeFileSync(join(root, 'package.json'), '{"version":"1.2.3"}');
    for (const file of ['session.js', 'session.css']) for (const dir of ['ios/App/Web', 'built/Web']) writeFileSync(join(root, dir, file), `/* ${file} */`);
    const both = { CFBundleShortVersionString: '1.2.3', CFBundleVersion: '7', OrdewellSharedKeychainGroup: `${TEAM}.${APP}.shared`, CFBundlePackageType: 'APPL' };
    plist(join(root, 'built/Info.plist'), {
      ...both, CFBundleIdentifier: APP, CFBundleExecutable: 'Ordewell', ITSAppUsesNonExemptEncryption: false, OrdewellPush: 'YES', OrdewellPushURL: 'https://relay.ordewell.ai',
    });
    plist(join(root, 'built/PlugIns/OrdewellPush.appex/Info.plist'), { ...both, CFBundleIdentifier: `${APP}.push`, CFBundleExecutable: 'OrdewellPush', CFBundlePackageType: 'XPC!' });
    copyFileSync('/usr/bin/true', join(root, 'built/Ordewell'));
    copyFileSync('/usr/bin/true', join(root, 'built/PlugIns/OrdewellPush.appex/OrdewellPush'));
    return root;
  };
  const script = (root, args, env = {}) => {
    const { status, stdout, stderr } = spawnSync('bash', [join(root, 'scripts/ios-testflight.sh'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: scratch, IOS_TEAM_ID: TEAM, ...env } });
    return { status, output: stdout + stderr };
  };
  /** Archives it, with an xcodebuild that hands over what is built already and notes its settings. */
  const archive = (root) => {
    const out = join(root, 'out');
    const xcodebuild = `echo "$@" > '${root}/settings'; mkdir -p '${out}/Ordewell.xcarchive/Products/Applications'; cp -R '${root}/built' '${out}/Ordewell.xcarchive/Products/Applications/Ordewell.app'`;
    return { app: join(out, 'Ordewell.xcarchive/Products/Applications/Ordewell.app'), result: script(root, ['archive', out], { PATH: fakes({ xcodegen: 'exit 0', xcodebuild }) }) };
  };

  it('signs the extension with the shared group alone, and the app with its own, the push permission included', () => {
    const root = checkout();
    const { app, result } = archive(root);
    assert.equal(result.status, 0, result.output);
    assert.match(readFileSync(join(root, 'settings'), 'utf8'), /\bORDEWELL_PUSH=YES\b/);
    assert.deepEqual(entitlements(app), {
      'application-identifier': `${TEAM}.${APP}`, 'com.apple.developer.team-identifier': TEAM, 'aps-environment': 'production',
      'keychain-access-groups': [`${TEAM}.${APP}`, `${TEAM}.${APP}.shared`],
    });
    assert.deepEqual(entitlements(join(app, 'PlugIns/OrdewellPush.appex')), {
      'application-identifier': `${TEAM}.${APP}.push`, 'com.apple.developer.team-identifier': TEAM, 'keychain-access-groups': [`${TEAM}.${APP}.shared`],
    });
    // The extension first: signed after the app, it would break the app's own signature.
    assert.equal(spawnSync('codesign', ['--verify', '--strict', '--deep', app]).status, 0);
  });

  for (const [what, change] of [
    ['a framework', (root) => mkdirSync(join(root, 'built/Frameworks'))], ['another extension', (root) => mkdirSync(join(root, 'built/PlugIns/Other.appex'))],
    ['no extension', (root) => rmSync(join(root, 'built/PlugIns'), { recursive: true })],
  ]) {
    it(`stops at an app with ${what}, which it has no signature for`, () => {
      const root = checkout();
      change(root);
      const { result } = archive(root);
      assert.equal(result.status, 1);
      assert.match(result.output, /the notification extension and nothing else/);
    });
  }

  /** The archive as an .ipa, and codesign's word that a distribution certificate made both signatures. */
  const exported = (change = () => undefined) => {
    const root = checkout();
    const { app } = archive(root);
    change(app, root);
    const payload = join(root, 'ipa/Payload/Ordewell.app');
    cpSync(app, payload, { recursive: true });
    assert.equal(spawnSync('ditto', ['-c', '-k', join(root, 'ipa'), join(root, 'Ordewell.ipa')]).status, 0);
    return root;
  };
  const check = (root, signer = `printf 'Authority=Apple Distribution: x\\nTeamIdentifier=${TEAM}\\n'`) => script(root, ['check', join(root, 'Ordewell.ipa')], {
    PATH: fakes({ codesign: `case "$1" in -dvv) ${signer} ;; *) exec /usr/bin/codesign "$@" ;; esac` }),
  });
  const again = (bundle, change) => {
    const file = `${bundle}.entitlements`;
    const next = entitlements(bundle);
    change(next);
    plist(file, next);
    assert.equal(spawnSync('codesign', ['--force', '--sign', '-', '--entitlements', file, bundle]).status, 0);
    rmSync(file);
  };

  it('passes the export of that archive', () => {
    const { status, output } = check(exported());
    assert.equal(status, 0, output);
    assert.match(output, /1\.2\.3 \(7\)/);
  });

  for (const [what, change, says] of [
    ['an app with no push permission', (app) => again(app, (e) => { delete e['aps-environment']; }), /production push permission/],
    ['an app for the other of Apple\'s two services', (app) => again(app, (e) => { e['aps-environment'] = 'development'; }), /production push permission/],
    ['an extension with a group of its own', (app) => { again(join(app, 'PlugIns/OrdewellPush.appex'), (e) => { e['keychain-access-groups'].push(`${TEAM}.${APP}`); }); again(app, () => undefined); }, /another keychain group/],
    ['an extension without the shared group', (app) => { again(join(app, 'PlugIns/OrdewellPush.appex'), (e) => { e['keychain-access-groups'] = [`${TEAM}.${APP}.push`]; }); again(app, () => undefined); }, /not the shared one/],
  ]) {
    it(`refuses ${what}`, () => {
      const { status, output } = check(exported(change));
      assert.equal(status, 1);
      assert.match(output, says);
    });
  }

  it('refuses one Apple\'s certificate did not sign, the extension as much as the app', () => {
    const root = exported();
    assert.match(check(root, 'echo Signature=adhoc').output, /the app is not signed with a distribution certificate/);
    const half = `case "$3$2" in *appex) echo Signature=adhoc ;; *) printf 'Authority=Apple Distribution: x\\nTeamIdentifier=${TEAM}\\n' ;; esac`;
    const { status, output } = check(root, half);
    assert.equal(status, 1);
    assert.match(output, /the extension is not signed with a distribution certificate/);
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
