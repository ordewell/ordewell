// The app update after a release: scripts/app-store-release.mjs, against the
// stand-in for App Store Connect, and the workflow that runs it. No test
// reaches Apple or GitHub: `fetch`, `github` and `git` are given to it here.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import yaml from 'js-yaml';
import { VIDEO, appStoreConnect } from './app-store-fake.mjs';
import { SECRETS, main } from './app-store-release.mjs';
import { WORKFLOWS } from './rerun-unstarted.mjs';

const ROOT = resolve('.');
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const scratch = mkdtempSync(join(tmpdir(), 'app-store-release-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const keyFile = join(scratch, 'AuthKey.p8');
writeFileSync(keyFile, PEM);

const COMMIT = 'c'.repeat(40);
const LIVE = 'a'.repeat(40);
const HAND = 'b'.repeat(40);
const LIVE_BUILD = '20261229.101710';
const BUILD = '20270105.93015';
const APP = 'ios/App/OrdewellApp.swift';

let apple;
let hub;
/** What `git diff` lists between each commit and the release. */
let diffs;
beforeEach(() => {
  apple = appStoreConnect();
  apple.live.attributes.versionString = '0.19.3';
  apple.live.build = 'build-0';
  apple.version = undefined;
  apple.buildIsOf = '0.20.0';
  apple.builds = [
    { type: 'builds', id: 'build-0', attributes: { version: LIVE_BUILD, processingState: 'VALID', expired: false } },
    { type: 'builds', id: 'build-1', attributes: { version: BUILD, processingState: 'VALID', expired: false }, relationships: { preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'pre-1' } } } },
  ];
  hub = {
    'environments/app-store': { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
    'environments/app-store/deployment-branch-policies?per_page=100': { branch_policies: [{ type: 'branch', name: 'main' }] },
    'releases/latest': { tag_name: 'v0.20.0' },
    'actions/workflows/ios-testflight.yml/runs?event=workflow_dispatch&branch=main&status=success&per_page=100': { workflow_runs: [] },
  };
  diffs = { [LIVE]: ['CHANGELOG.md', APP] };
});

const tags = { 'v0.19.3': LIVE, 'v0.20.0': COMMIT };
let onMain;
let packageVersion;
let mainVersion;
beforeEach(() => { onMain = true; packageVersion = mainVersion = '0.20.0'; });
function git(...args) {
  const [command, ...rest] = args;
  if (command === 'rev-parse') {
    const commit = tags[/^refs\/tags\/(.+)\^\{commit\}$/.exec(rest[1])[1]];
    if (!commit) throw new Error('fatal: Needed a single revision');
    return `${commit}\n`;
  }
  if (command === 'merge-base') {
    assert.deepEqual(rest, ['--is-ancestor', COMMIT, 'HEAD']);
    if (!onMain) throw new Error('exit 1');
    return '';
  }
  if (command === 'show' && rest[0] === `${COMMIT}:package.json`) return JSON.stringify({ version: packageVersion });
  if (command === 'show' && rest[0] === 'HEAD:package.json') return JSON.stringify({ version: mainVersion });
  if (command === 'show' && rest[0].endsWith(':package-lock.json')) return readFileSync('package-lock.json', 'utf8');
  if (command === 'diff') {
    assert.equal(rest.at(-1), COMMIT);
    return diffs[rest.at(-2)].map((path) => `${path}\0`).join('');
  }
  throw new Error(`no answer to git ${args.join(' ')}`);
}

/** The page of this repository in a folder of its own, to be changed. */
function pageWith(change) {
  const root = mkdtempSync(join(scratch, 'page-'));
  mkdirSync(join(root, 'ios'));
  cpSync(join(ROOT, 'ios/store'), join(root, 'ios/store'), { recursive: true });
  change(join(root, 'ios/store'));
  return root;
}

const ENV = {
  GITHUB_REF: 'refs/heads/main', STARTED_BY: 'workflow_run', RELEASE_TAG: 'v0.20.0', RELEASE_COMMIT: COMMIT,
  ORDEWELL_APP_STORE_KEY_FILE: keyFile, ORDEWELL_APP_STORE_KEY_ID: 'KEY1234567', ORDEWELL_APP_STORE_ISSUER_ID: '00000000-aaaa-bbbb-cccc-000000000000',
};
async function run(args, { env = {}, page = ROOT, wait = apple.wait } = {}) {
  const said = [];
  const summary = [];
  const outputs = {};
  const code = await main({
    args, env: { ...ENV, ...env }, root: ROOT, release: ROOT, page, git, wait, fetch: apple.fetch,
    github: (path) => {
      if (!(path in hub)) throw new Error(`HTTP 404 ${path}`);
      return hub[path];
    },
    output: (name, value) => { outputs[name] = value; }, summary: (text) => summary.push(text), say: (line) => said.push(line),
  });
  const text = said.join('\n');
  for (const { authorization } of apple.calls) assert.ok(!`${text}${summary}`.includes(authorization.split(' ')[1]), 'a token is never printed');
  for (const line of PEM.split('\n').filter((part) => part.length > 20)) assert.ok(!`${text}${summary}`.includes(line), 'the key is never printed');
  return { code, text, outputs, summary: summary.join('\n') };
}
const writes = () => apple.calls.filter(({ method }) => method !== 'GET').map(({ method, path }) => `${method} ${path}`);
const open = (versionString, appVersionState, build) => { apple.version = { type: 'appStoreVersions', id: 'version-1', build, attributes: { versionString, appVersionState, releaseType: 'AFTER_APPROVAL' } }; };

describe('guard', () => {
  it('hands on the latest release and its commit', async () => {
    const { code, outputs, text } = await run(['guard']);
    assert.equal(code, 0, text);
    assert.deepEqual(outputs, { tag: 'v0.20.0', commit: COMMIT });
  });

  const refuses = (why, prepare, says, env) => it(`refuses ${why}, and hands on nothing`, async () => {
    prepare();
    const { code, outputs, text } = await run(['guard'], { env });
    assert.equal(code, 1);
    assert.match(text, says);
    assert.deepEqual(outputs, {});
  });
  const allow = (...policies) => () => { hub['environments/app-store/deployment-branch-policies?per_page=100'].branch_policies = policies.map(([type, name]) => ({ type, name })); };
  for (const ref of ['refs/heads/feature', 'refs/pull/1/merge', 'refs/tags/v0.20.0', '']) refuses(`the ref "${ref}"`, () => {}, /starts from main only/, { GITHUB_REF: ref });
  for (const name of SECRETS) refuses(`${name} as a secret every branch can read`, () => {}, new RegExp(`${name} is a secret of the repository`), { [`${name}_IN_REPOSITORY`]: 'true' });
  refuses('a missing environment, and names its secrets', () => { delete hub['environments/app-store']; }, new RegExp(`create it.*${SECRETS.join(', ')}`));
  refuses('an environment open to every branch', () => { hub['environments/app-store'].deployment_branch_policy = null; }, /not limited to selected branches/);
  refuses('an environment open to nothing', allow(), /it allows: nothing/);
  refuses('an environment open to another branch', allow(['branch', 'main'], ['branch', 'feature']), /it allows: branch main, branch feature/);
  for (const tag of ['*', 'v*', 'v0.20.0', 'main']) refuses(`an environment open to the tag ${tag} beside main`, allow(['branch', 'main'], ['tag', tag]), /main and nothing else; it allows: branch main, tag /);
  refuses('an environment open to a tag called main alone', allow(['tag', 'main']), /it allows: tag main/);
  refuses('a branch pattern that begins as a release tag', allow(['branch', 'main'], ['branch', 'v*']), /it allows/);
  refuses('a release that is not on main', () => { onMain = false; }, /v0\.20\.0 is not a commit of main/);
  refuses('a release whose sources have another version', () => { packageVersion = '0.19.9'; }, /another version in its package\.json/);
  refuses('a tag that is no release number', () => { hub['releases/latest'].tag_name = 'nightly'; }, /no tag of the form vX\.Y\.Z/);
});

describe('key', () => {
  const KEYS = { APP_MANAGER_KEY: PEM, APP_MANAGER_KEY_ID: 'KEY1234567', APP_MANAGER_ISSUER_ID: '00000000-aaaa-bbbb-cccc-000000000000' };
  const at = () => join(mkdtempSync(join(scratch, 'key-')), 'app-store', 'AuthKey.p8');

  it('writes the key to a file, in a folder, that only the job can read', async () => {
    const file = at();
    const { code, text } = await run(['key'], { env: { ...KEYS, ORDEWELL_APP_STORE_KEY_FILE: file } });
    assert.equal(code, 0, text);
    assert.equal(readFileSync(file, 'utf8'), PEM);
    if (process.platform !== 'win32') assert.deepEqual([statSync(file).mode & 0o777, statSync(join(file, '..')).mode & 0o777], [0o600, 0o700]);
  });

  for (const name of SECRETS) {
    it(`names ${name} when it is missing, and writes nothing`, async () => {
      const file = at();
      const { code, text } = await run(['key'], { env: { ...KEYS, [name]: '', ORDEWELL_APP_STORE_KEY_FILE: file } });
      assert.equal(code, 1);
      assert.match(text, new RegExp(`Missing from the environment "app-store": ${name} \\(`));
      assert.ok(!existsSync(file));
    });
  }

  it('refuses what is no key, without printing it', async () => {
    const file = at();
    const { code, text } = await run(['key'], { env: { ...KEYS, APP_MANAGER_KEY: 'hunter2', ORDEWELL_APP_STORE_KEY_FILE: file } });
    assert.equal(code, 1);
    assert.match(text, /not the text of a \.p8 file/);
    assert.doesNotMatch(text, /hunter2/);
    assert.ok(!existsSync(file));
  });
});

describe('decide', () => {
  const ends = (what, { prepare = () => {}, code = 0, kind = '', says, options, sends = false }) => it(what, async () => {
    prepare();
    const { code: is, text, outputs, summary } = await run(['decide'], options);
    assert.equal(is, code, text);
    assert.match(text, says);
    assert.match(summary, says);
    assert.ok(text.split('\n').at(-1).startsWith(`::${kind}`), text);
    assert.deepEqual(outputs, sends ? { send: 'true' } : {});
    assert.deepEqual(writes(), [], 'a decision changes nothing at Apple');
  });

  ends('sends a release that changed the app, and names what changed', { sends: true, says: /The app of v0\.20\.0 goes to Apple\. Changed since 0\.19\.3: ios\/App\/OrdewellApp\.swift\./ });
  ends('sends nothing when nothing that goes into the app changed', { prepare: () => { diffs[LIVE] = ['CHANGELOG.md', 'packages/cli/src/main.ts', 'ios/store/whats-new.txt']; }, says: /Nothing that goes into the app changed between 0\.19\.3.*and v0\.20\.0/ });
  ends('sends nothing when the App Store has this version', { prepare: () => { apple.live.attributes.versionString = '0.20.0'; }, says: /Version 0\.20\.0 is in the App Store, and the latest release is v0\.20\.0/ });
  ends('compares versions by number', { prepare: () => { apple.live.attributes.versionString = '0.100.0'; }, says: /Version 0\.100\.0 is in the App Store/ });

  const waits = (state) => () => {
    open('0.19.4', state, 'build-1');
    tags['v0.19.4'] = HAND;
    diffs[HAND] = [APP];
  };
  after(() => { delete tags['v0.19.4']; });
  for (const state of ['WAITING_FOR_REVIEW', 'IN_REVIEW', 'PENDING_APPLE_RELEASE', 'PROCESSING_FOR_DISTRIBUTION']) {
    ends(`leaves a version alone that is ${state}`, { prepare: waits(state), says: new RegExp(`Version 0\\.19\\.4 is with Apple already \\(${state}\\) and was left alone\\. The app has changed since: the daily run sends that once 0\\.19\\.4 is out\\.`) });
  }
  ends('says when nothing is left to send after the version under review', { prepare: () => { waits('IN_REVIEW')(); diffs[HAND] = ['README.md']; }, says: /left alone\. The app of v0\.20\.0 is the same/ });
  ends('leaves it alone and stays green when its commit is not known', { prepare: () => { waits('IN_REVIEW')(); delete tags['v0.19.4']; }, says: /left alone\. Which commit version 0\.19\.4 .* is not known/ });
  ends('asks for a person when an approved version waits for one', { prepare: waits('PENDING_DEVELOPER_RELEASE'), says: /a person has to release it on the website/ });

  const BY_HAND = { STARTED_BY: 'workflow_dispatch' };
  const DAILY = { STARTED_BY: 'schedule' };
  const CHECK = { STARTED_BY: 'workflow_dispatch', CHECK_ONLY: 'true' };

  const stale = pageWith((store) => writeFileSync(join(store, 'whats-new.txt'), 'What was new before.\n'));
  for (const [who, env] of [['after a release', {}], ['by hand', BY_HAND]]) ends(`does not send the live version's What's New again, says what to do, and is red ${who}`, { code: 1, options: { page: stale, env }, kind: 'error', says: /still says what 0\.19\.3 said/ });
  ends("says it in yellow every day, so an update nobody would notice is no daily alarm", { options: { page: stale, env: DAILY }, kind: 'warning', says: /still says what 0\.19\.3 said/ });
  ends("is red at once when the version under review has the same What's New, which would hold the change back later", {
    code: 1, options: { page: stale }, says: /Version 0\.19\.4 is with Apple already.*still says what 0\.19\.4 says.*the daily run sends the app once 0\.19\.4 is out/,
    prepare: () => { waits('IN_REVIEW')(); apple.versionText.attributes.whatsNew = 'What was new before.'; },
  });
  ends('sends a change held back by a review on a later day, once that version is out', { options: { env: DAILY }, sends: true, says: /goes to Apple/ });
  for (const [who, env, code] of [['every day', DAILY, 0], ['by hand', BY_HAND, 1]]) ends(`does not take main's page ${who} while main is at a release that is not out`, { code, options: { env }, prepare: () => { mainVersion = '0.21.0'; }, says: /main is at 0\.21\.0 and the latest release is v0\.20\.0/ });
  ends("does not mind what main is at after a release, whose own page it takes", { prepare: () => { mainVersion = '0.21.0'; }, sends: true, says: /goes to Apple/ });
  ends('leaves a version a person has open alone every day', { options: { env: DAILY }, prepare: () => open('0.19.9', 'PREPARE_FOR_SUBMISSION'), kind: 'warning', says: /Version 0\.19\.9 is open at Apple/ });
  ends('goes on every day with a version an earlier try left open', { options: { env: DAILY }, prepare: () => open('0.20.0', 'PREPARE_FOR_SUBMISSION'), sends: true, says: /goes to Apple/ });

  ends('sends nothing in a check, and says what it would send', { options: { env: CHECK }, says: /A check only: nothing is built or sent.*Version 0\.19\.3 \(READY_FOR_DISTRIBUTION\) does not hold the video[^]*Without the check, the app of v0\.20\.0 would go to Apple/ });
  ends('says in a check that the version under review has the video', {
    options: { env: CHECK }, says: /Version 0\.19\.4 \(IN_REVIEW\) holds the video/,
    prepare: () => { waits('IN_REVIEW')(); apple.attachments = [{ type: 'appStoreReviewAttachments', id: 'attachment-0', attributes: { ...VIDEO, assetDeliveryState: { state: 'COMPLETE' } } }]; },
  });
  ends("says in a check that What's New is old, without failing", { options: { page: stale, env: CHECK }, kind: 'warning', says: /still says what 0\.19\.3 said/ });

  ends("names what changed when What's New is old", { code: 1, options: { page: stale }, says: /The app was not sent: it changed since 0\.19\.3.*still says what 0\.19\.3 said.*gh workflow run app-store-update\.yml --ref main/ });
  ends('stops before a build when the page is not ready', { code: 1, options: { page: pageWith((store) => rmSync(join(store, VIDEO.fileName))) }, says: /ios\/store is not ready: review-video\.mp4 is empty or missing/ });

  for (const state of ['REJECTED', 'METADATA_REJECTED', 'DEVELOPER_REJECTED', 'INVALID_BINARY']) {
    ends(`leaves a version that is ${state} to a person`, { code: 1, prepare: () => open('0.19.4', state), says: new RegExp(`Version 0\\.19\\.4 came back.*\\(${state}\\)`) });
    ends(`sends over one that is ${state} when a person started it`, { prepare: () => open('0.19.4', state), options: { env: BY_HAND }, sends: true, says: /goes to Apple/ });
    ends(`leaves one that is ${state} alone every day, in yellow`, { prepare: () => open('0.20.0', state), options: { env: DAILY }, kind: 'warning', says: /came back/ });
  }
  ends('goes on with a version an earlier try left open', { prepare: () => open('0.20.0', 'PREPARE_FOR_SUBMISSION'), sends: true, says: /goes to Apple/ });
  ends('stops before a build beside a submission App Review has open', { code: 1, options: { env: BY_HAND }, prepare: () => { open('0.19.4', 'REJECTED'); apple.submissions = [{ type: 'reviewSubmissions', id: 'sent', attributes: { state: 'UNRESOLVED_ISSUES' } }]; }, says: /an open submission \(UNRESOLVED_ISSUES\)/ });
  ends('leaves a first version to a person', { code: 1, prepare: () => { apple.live = undefined; }, says: /no version of the app in the store/ });

  describe('finds the commit of the live build', () => {
    // As GitHub had it for the first update, sent by hand: one merge after the tag v0.19.3.
    const byHand = (job) => () => {
      hub['actions/workflows/ios-testflight.yml/runs?event=workflow_dispatch&branch=main&status=success&per_page=100'].workflow_runs = [
        { id: 2, head_sha: 'd'.repeat(40), created_at: '2026-12-29T12:00:00Z', updated_at: '2026-12-29T12:20:00Z' },
        { id: 1, head_sha: HAND, created_at: '2026-12-29T10:11:29Z', updated_at: '2026-12-29T10:24:31Z' },
      ];
      hub['actions/runs/1/jobs?per_page=100'] = { jobs: [{ name: 'page', started_at: '2026-12-29T10:11:40Z', completed_at: '2026-12-29T10:18:00Z' }, job] };
      diffs[HAND] = ['README.md'];
    };
    ends('from the run that built it by hand', { prepare: byHand({ name: 'testflight', started_at: '2026-12-29T10:14:00Z', completed_at: '2026-12-29T10:24:30Z' }), says: /Nothing that goes into the app changed/ });
    ends("from its release's tag, when that run was only waiting then", { prepare: byHand({ name: 'testflight', started_at: '2026-12-29T10:20:00Z', completed_at: '2026-12-29T10:24:30Z' }), sends: true, says: /goes to Apple/ });
    ends('or stops, with neither', { code: 1, prepare: () => { apple.live.attributes.versionString = '0.19.2'; }, says: /Which commit version 0\.19\.2 \(build 20261229\.101710\) was built from is not known/ });
  });
});

describe('send', () => {
  const SEND = ['send', '--build', BUILD];

  it('opens the version, fills in its page, attaches the video, submits the build and reads it back', async () => {
    const { code, text } = await run(SEND);
    assert.equal(code, 0, text);
    assert.match(text, /::notice title=App Store::Version 0\.20\.0, build 20270105\.93015, is with App Review \(WAITING_FOR_REVIEW\)\. Apple releases it once it is approved\./);
    assert.equal(writes()[0], 'POST /v1/appStoreVersions');
    assert.match(writes().at(-1), /^PATCH \/v1\/reviewSubmissions\//);
    const { versionString, releaseType, appVersionState } = apple.version.attributes;
    assert.deepEqual({ versionString, releaseType, appVersionState, build: apple.version.build }, { versionString: '0.20.0', releaseType: 'AFTER_APPROVAL', appVersionState: 'WAITING_FOR_REVIEW', build: 'build-1' });
    assert.equal(apple.attachments[0].attributes.sourceFileChecksum, VIDEO.sourceFileChecksum);
    assert.equal(apple.live.attributes.appVersionState, 'READY_FOR_DISTRIBUTION');
  });

  it('waits until Apple has the build and is done with it, and touches nothing before', async () => {
    const [, build] = apple.builds;
    apple.builds.pop();
    const steps = [
      () => apple.builds.push(Object.assign(build, { attributes: { ...build.attributes, processingState: 'PROCESSING' } })),
      () => { apple.refuse = () => new Response('', { status: 503 }); },
      () => { apple.refuse = () => { throw new TypeError('fetch failed'); }; },
      () => { apple.refuse = undefined; build.attributes.processingState = 'VALID'; },
    ];
    const { code, text } = await run(SEND, {
      wait: async (ms) => {
        const next = steps.shift();
        if (!next) return apple.wait();
        assert.equal(ms, 30_000);
        assert.deepEqual(writes(), []);
        return next();
      },
    });
    assert.equal(code, 0, text);
    assert.match(text, /not there yet\nBuild 20270105\.93015: PROCESSING\nBuild 20270105\.93015: not answering\nBuild 20270105\.93015: VALID/);
  });

  const stops = (why, prepare, says, wait = async () => {}) => it(`touches nothing ${why}`, async () => {
    prepare();
    const { code, text } = await run(SEND, { wait });
    assert.equal(code, 1);
    assert.match(text, says);
    assert.deepEqual(writes(), []);
  });
  stops('when Apple is not done in time', () => { apple.builds[1].attributes.processingState = 'PROCESSING'; }, /has not processed build 20270105\.93015 in 90 minutes \(PROCESSING\)\. Nothing in the store was touched\. Rerun the failed job later/);
  stops('when Apple cannot process the build', () => { apple.builds[1].attributes.processingState = 'INVALID'; }, /could not process build .* \(INVALID\)/);
  stops('when the key is refused', () => { apple.refuse = (_, url) => (url.pathname === '/v1/builds' ? new Response('', { status: 403 }) : undefined); }, /answered 403 to GET \/v1\/builds/);
  stops('when another version went to Apple meanwhile', () => open('0.19.4', 'WAITING_FOR_REVIEW', 'build-0'), /Version 0\.19\.4 went to Apple while this one was built/);

  it('goes on from a version that is open already', async () => {
    open('0.19.9', 'PREPARE_FOR_SUBMISSION');
    const { code, text } = await run(SEND);
    assert.equal(code, 0, text);
    assert.ok(!writes().includes('POST /v1/appStoreVersions'));
    assert.equal(apple.version.attributes.versionString, '0.20.0');
  });

  it('touches nothing when an old run is started again after a newer release, whose version is open', async () => {
    hub['releases/latest'].tag_name = 'v0.21.0';
    open('0.21.0', 'PREPARE_FOR_SUBMISSION');
    const { code, text } = await run(SEND);
    assert.equal(code, 0, text);
    assert.match(text, /v0\.21\.0 is out since, so build 20270105\.93015 of v0\.20\.0 was not submitted/);
    assert.deepEqual(writes(), []);
    assert.equal(apple.version.attributes.versionString, '0.21.0');
  });

  it('submits nothing when the page could not be filled in, says how things are, and goes on in a rerun', async () => {
    apple.refuse = (method, url) => (method === 'POST' && url.pathname === '/v1/appStoreReviewAttachments' ? new Response('', { status: 500 }) : undefined);
    const { code, text } = await run(SEND);
    assert.equal(code, 1);
    assert.match(text, /::error title=App Store::--upload stopped: .*answered 500.*Nothing was submitted: version 0\.20\.0 is open.*Rerun the failed job/);
    assert.deepEqual(apple.submissions, []);
    apple.refuse = undefined;
    const again = await run(SEND);
    assert.equal(again.code, 0, again.text);
    assert.equal(apple.submissions.length, 1);
  });

  it('finishes the same submission in a rerun, when sending it failed', async () => {
    let fail = true;
    apple.refuse = (method, url) => (fail && method === 'PATCH' && url.pathname.startsWith('/v1/reviewSubmissions/') ? new Response('', { status: 500 }) : undefined);
    const { code, text } = await run(SEND);
    assert.equal(code, 1);
    assert.match(text, /--submit-for-review stopped/);
    assert.equal(apple.submissions[0].attributes.state, 'READY_FOR_REVIEW');
    fail = false;
    const again = await run(SEND);
    assert.equal(again.code, 0, again.text);
    assert.deepEqual([apple.submissions.length, apple.items.length], [1, 1]);
  });

  it('is done at once in a rerun after the submission went through', async () => {
    await run(SEND);
    apple.calls.length = 0;
    const { code, text } = await run(SEND);
    assert.equal(code, 0);
    assert.match(text, /is with App Review \(WAITING_FOR_REVIEW\)/);
    assert.deepEqual(writes(), []);
  });

  it('does not take the submission for done while Apple says something else', async () => {
    const { fetch } = apple;
    apple.fetch = async (href, options) => {
      const answer = await fetch(href, options);
      if (apple.version?.attributes.appVersionState === 'WAITING_FOR_REVIEW') apple.version.attributes.releaseType = 'MANUAL';
      return answer;
    };
    const { code, text } = await run(SEND);
    assert.equal(code, 1);
    assert.match(text, /App Store Connect says version 0\.20\.0, build 20270105\.93015, WAITING_FOR_REVIEW, MANUAL/);
  });

  it('knows no other command', async () => {
    for (const args of [[], ['send'], ['send', '--build', 'x; y'], ['decide', '--now'], ['guard', 'decide']]) {
      const { code, text } = await run(args);
      assert.equal(code, 1);
      assert.match(text, /usage:/);
    }
    assert.deepEqual(apple.calls, []);
  });
});

describe('app-store-update.yml', () => {
  const read = (name) => yaml.load(readFileSync(`.github/workflows/${name}.yml`, 'utf8'));
  const workflow = read('app-store-update');
  const { guard, decide, build, send } = workflow.jobs;
  const secretsIn = (value) => [...new Set([...JSON.stringify(value).matchAll(/secrets\.(\w+)/g)].map(([, name]) => name))].sort();
  const command = ({ run: script = '' }) => /app-store-release\.mjs (\w+)/.exec(script)?.[1];

  it('starts as a release run ends, once a day or by hand, never for a pull request or in a fork', () => {
    assert.deepEqual(workflow.on ?? workflow.true, { workflow_run: { workflows: [read('release').name], types: ['completed'] }, schedule: [{ cron: '23 5 * * *' }], workflow_dispatch: { inputs: { check: { description: 'Only read what Apple has and say what would be sent', type: 'boolean', default: false } } } });
    const starts = (github) => new Function('github', `return ${guard.if.replaceAll('==', '===')}`)(github);
    const release = (over = {}) => ({ repository: 'ordewell/ordewell', event_name: 'workflow_run', event: { workflow_run: { event: 'push', head_repository: { full_name: 'ordewell/ordewell' }, ...over } } });
    assert.equal(starts({ repository: 'ordewell/ordewell', event_name: 'workflow_dispatch' }), true);
    assert.equal(starts({ repository: 'ordewell/ordewell', event_name: 'schedule' }), true);
    assert.equal(starts({ repository: 'someone/ordewell', event_name: 'schedule' }), false);
    assert.equal(starts(release()), true);
    assert.equal(starts(release({ event: 'workflow_dispatch' })), true, 'a release that was recovered');
    assert.equal(starts(release({ event: 'pull_request' })), false);
    assert.equal(starts(release({ head_repository: { full_name: 'someone/ordewell' } })), false);
    assert.equal(starts({ ...release(), repository: 'someone/ordewell' }), false);
  });

  it('is no part of a release, which neither calls it nor waits for it', () => {
    assert.doesNotMatch(readFileSync('.github/workflows/release.yml', 'utf8'), /app-store/);
  });

  it('may only read, and runs one at a time to its end, apart from the build it calls', () => {
    assert.deepEqual(workflow.permissions, {});
    const reads = { contents: 'read', actions: 'read' };
    assert.deepEqual([guard, decide, build, send].map(({ permissions }) => permissions), [reads, reads, reads, { contents: 'read' }]);
    assert.deepEqual(workflow.concurrency, { group: 'app-store-update', 'cancel-in-progress': false });
    // The same group in both would wait for itself.
    assert.notEqual(read('ios-testflight').concurrency.group, workflow.concurrency.group);
  });

  it('checks the environment before a job names it, and builds only what was decided on', () => {
    assert.deepEqual(Object.keys(workflow.jobs), ['guard', 'decide', 'build', 'send']);
    assert.deepEqual([guard, decide, build, send].map(({ environment }) => environment), [undefined, 'app-store', undefined, 'app-store']);
    assert.deepEqual([decide.needs, build.needs, send.needs], ['guard', ['guard', 'decide'], ['guard', 'decide', 'build']]);
    assert.equal(build.if, "needs.decide.outputs.send == 'true' && !inputs.check");
    assert.equal(send.if, undefined, 'without a build there is nothing to send');
    assert.equal(build.uses, './.github/workflows/ios-testflight.yml');
    assert.deepEqual(build.with, { commit: '${{ needs.guard.outputs.commit }}' });
  });

  it('shows the store key to the one step of a job that writes it to a file, and its ids to the step that asks Apple', () => {
    for (const [job, asks] of [[decide, 'decide'], [send, 'send']]) {
      assert.deepEqual(secretsIn({ ...job, steps: [] }), []);
      assert.deepEqual(job.steps.filter((step) => secretsIn(step).length > 0).map((step) => [command(step), secretsIn(step)]), [['key', [...SECRETS].sort()], [asks, ['APP_MANAGER_ISSUER_ID', 'APP_MANAGER_KEY_ID']]]);
      const files = job.steps.filter(({ env }) => env?.ORDEWELL_APP_STORE_KEY_FILE).map(({ env }) => env.ORDEWELL_APP_STORE_KEY_FILE);
      assert.deepEqual(files, Array(2).fill('${{ runner.temp }}/app-store/AuthKey.p8'));
      assert.deepEqual([job.steps.at(-1).if, job.steps.at(-1).run], ['always()', 'rm -f "$RUNNER_TEMP/app-store/AuthKey.p8"']);
    }
    for (const { env = {} } of guard.steps) for (const value of Object.values(env)) assert.doesNotMatch(value, /secrets\.(?!\w+ != '' \}\})/);
    assert.deepEqual(secretsIn(build), ['IOS_APP_STORE_ISSUER_ID', 'IOS_APP_STORE_KEY', 'IOS_APP_STORE_KEY_ID', 'IOS_TEAM_ID']);
  });

  it('runs beside the store key nothing but this script, from main', () => {
    for (const job of [guard, decide, send]) {
      assert.equal(job.steps[0].with.ref, undefined, "the run's own commit, main's");
      for (const step of job.steps) {
        if (step.run) assert.match(step.run, /^(node scripts\/app-store-release\.mjs (guard|key|decide|send --build "\$BUILD")|rm -f "\$RUNNER_TEMP\/app-store\/AuthKey\.p8")$/);
        else assert.match(step.uses, /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/);
        if (step.uses?.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
        if (step.uses?.startsWith('actions/setup-node@')) assert.equal(step.with['package-manager-cache'], false);
      }
    }
  });

  it("takes the release's page after a release, and main's by hand and daily", () => {
    for (const { steps } of [decide, send]) {
      const { env } = steps.find((step) => ['decide', 'send'].includes(command(step)));
      assert.equal(env.RELEASE_DIR, 'release');
      assert.equal(env.PAGE_DIR, "${{ github.event_name == 'workflow_run' && 'release' || '.' }}");
      assert.deepEqual(steps[1].with, { ref: '${{ needs.guard.outputs.commit }}', path: 'release', 'persist-credentials': false });
    }
  });

  it('tells the decision who started it and whether it is a check only', () => {
    const { env } = decide.steps.find((step) => command(step) === 'decide');
    assert.deepEqual([env.STARTED_BY, env.CHECK_ONLY], ['${{ github.event_name }}', '${{ inputs.check || false }}']);
  });

  it('is run again by itself when GitHub had no machine for a job', () => {
    assert.ok(WORKFLOWS.includes('.github/workflows/app-store-update.yml'));
  });
});
