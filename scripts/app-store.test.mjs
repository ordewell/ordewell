// scripts/app-store.mjs against the stand-in for App Store Connect of
// app-store-fake.mjs. No test reaches Apple: the script's only way out is the
// `fetch` given to it here.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writePreview } from './app-store-preview.mjs';
import { VIDEO, appStoreConnect } from './app-store-fake.mjs';
import { SETS, main, readPage, storeToken } from './app-store.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const folders = [];
const folder = () => {
  folders.push(mkdtempSync(join(tmpdir(), 'app-store-')));
  return folders.at(-1);
};
after(() => { for (const one of folders) rmSync(one, { recursive: true, force: true }); });

/** The page of this repository in a folder of its own, to be changed. */
function copyOfPage() {
  const root = folder();
  mkdirSync(join(root, 'ios'));
  cpSync(join(ROOT, 'ios/store'), join(root, 'ios/store'), { recursive: true });
  return root;
}

const keyFile = join(folder(), 'AuthKey_TEST.p8');
writeFileSync(keyFile, PEM);
const ENV = { ORDEWELL_APP_STORE_KEY_FILE: keyFile, ORDEWELL_APP_STORE_KEY_ID: 'KEY1234567', ORDEWELL_APP_STORE_ISSUER_ID: '00000000-aaaa-bbbb-cccc-000000000000' };

let apple;
beforeEach(() => { apple = appStoreConnect(); });

async function run(args, { env = ENV, root = ROOT } = {}) {
  const said = [];
  const code = await main({ args, env, root, fetch: apple.fetch, wait: apple.wait, say: (line) => said.push(line) });
  const text = said.join('\n');
  for (const { authorization } of apple.calls) assert.ok(!text.includes(authorization.split(' ')[1]), 'a token is never printed');
  for (const line of PEM.split('\n').filter((part) => part.length > 20)) assert.ok(!text.includes(line), 'the key is never printed');
  return { code, text };
}
const writes = () => apple.calls.filter(({ method }) => method !== 'GET');

describe('the page in ios/store', () => {
  it('is one Apple takes', () => {
    assert.deepEqual(readPage(ROOT).problems, []);
  });

  it('has the same five pictures in every size', () => {
    const names = readPage(ROOT).sets.map(({ folder: of, pictures }) => pictures.map(({ fileName }) => fileName.slice(of.length + 1, -17)));
    assert.deepEqual(names, SETS.map(() => Object.keys(JSON.parse(readFileSync(join(ROOT, 'ios/store/headlines.json'), 'utf8'))).map((name, index) => `${index + 1}-${name}`)));
  });

  it('gives the copyright NOTICE gives', () => {
    assert.ok(readFileSync(join(ROOT, 'NOTICE'), 'utf8').includes(`Copyright ${readFileSync(join(ROOT, 'ios/store/copyright.txt'), 'utf8').trim()}\n`));
  });

  const refused = (file, text, why) => it(`is refused with ${why.source} in ${file}`, () => {
    const root = copyOfPage();
    writeFileSync(join(root, 'ios/store', file), text);
    assert.match(readPage(root).problems.join('\n'), why);
  });
  refused('name.txt', 'Ordewell, for every coding agent', /name.txt has 32 characters, and Apple takes 30/);
  refused('subtitle.txt', 'Follow Claude Code\n', /subtitle.txt names another product: Claude/);
  refused('keywords.txt', 'agents,codex\n', /keywords.txt names another product: codex/);
  refused('keywords.txt', 'é'.repeat(51), /keywords.txt has 102 bytes, and Apple takes 100/);
  refused('promotional-text.txt', 'Mirrors your screen.\n', /promotional-text.txt says "Mirror"/);
  refused('review-notes.txt', 'Not a remote desktop.\n', /review-notes.txt says "remote desktop"/);
  refused('whats-new.txt', '\n', /whats-new.txt is empty or missing/);
  refused('whats-new.txt', 'n'.repeat(4001), /whats-new.txt has 4001 characters, and Apple takes 4000/);
  refused('support-url.txt', 'http://ordewell.ai/support\n', /support-url.txt is not one https address/);
  refused('description.txt', 'It is good.\n', /description.txt does not end by saying/);
  refused('copyright.txt', '', /copyright.txt is empty or missing/);

  it('is refused with a picture of another size, or one that can be seen through', () => {
    const root = copyOfPage();
    const [one, two] = ['1-plan', '2-question'].map((name) => join(root, 'ios/store/screenshots/iphone-6.3', `${name}.png`));
    const bytes = readFileSync(one);
    bytes.writeUInt32BE(1000, 16);
    writeFileSync(one, bytes);
    const clear = readFileSync(two);
    clear[25] = 6;
    writeFileSync(two, clear);
    const problems = readPage(root).problems.join('\n');
    assert.match(problems, /1-plan.png is 1000 x 2622, not 1206 x 2622/);
    assert.match(problems, /2-question.png has transparency/);
  });

  it('is looked at with --check, with no key and no network', async () => {
    const { code, text } = await run(['--check'], { env: {} });
    assert.equal(code, 0);
    assert.match(text, /14 texts and 15 pictures/);
    assert.equal(apple.calls.length, 0);
  });

  it('is looked at under a linked folder too, rather than nothing done and nothing said', () => {
    const link = join(folder(), 'linked');
    symlinkSync(ROOT, link, 'junction');
    assert.match(execFileSync(process.execPath, [join(link, 'scripts/app-store.mjs'), '--check'], { encoding: 'utf8' }), /14 texts and 15 pictures/);
  });
});

describe('the token', () => {
  it('is signed as Apple asks, and lasts ten minutes', () => {
    const now = Date.UTC(2027, 0, 5);
    const [head, claims, signature] = storeToken({ key: privateKey, keyId: 'KEY1234567', issuer: 'the-issuer' }, now).split('.');
    const read = (part) => JSON.parse(Buffer.from(part, 'base64url'));
    assert.deepEqual(read(head), { alg: 'ES256', kid: 'KEY1234567', typ: 'JWT' });
    assert.deepEqual(read(claims), { iss: 'the-issuer', iat: now / 1000, exp: now / 1000 + 600, aud: 'appstoreconnect-v1' });
    assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), { key: createPublicKey(privateKey), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  });

  const stops = (why, env, says) => it(`is not made ${why}`, async () => {
    const { code, text } = await run([], { env });
    assert.equal(code, 1);
    assert.match(text, says);
    assert.equal(apple.calls.length, 0);
  });
  stops('without the two ids', { ORDEWELL_APP_STORE_KEY_FILE: keyFile }, /ORDEWELL_APP_STORE_KEY_ID/);
  stops('from a path with no key', { ...ENV, ORDEWELL_APP_STORE_KEY_FILE: join(ROOT, 'no-such.p8') }, /does not name a \.p8 key that can be read/);
  const words = join(folder(), 'words.p8');
  writeFileSync(words, 'a secret that is no key');
  stops('from a file that is no key, and says none of it', { ...ENV, ORDEWELL_APP_STORE_KEY_FILE: words }, /^(?!.*a secret).*does not name/);

  it('is not made from a key inside the repository', async () => {
    const root = copyOfPage();
    writeFileSync(join(root, 'key.p8'), PEM);
    const { text } = await run([], { root, env: { ...ENV, ORDEWELL_APP_STORE_KEY_FILE: join(root, 'key.p8') } });
    assert.match(text, /The key is inside the repository/);
    assert.equal(apple.calls.length, 0);
  });
});

describe('with no flag', () => {
  it('shows every difference and changes nothing', async () => {
    const { code, text } = await run([]);
    assert.equal(code, 1);
    assert.match(text, /subtitle\.txt\n {2}\+ Control your AI coding agents/);
    assert.match(text, /released by hand\n {2}- AFTER_APPROVAL\n {2}\+ MANUAL/);
    assert.match(text, /primary-category\.txt\n {2}\+ DEVELOPER_TOOLS/);
    assert.match(text, /screenshots\/ipad-13, for IPAD_LARGE_PROFILE\n {2}\+ ipad-13-1-plan-/);
    assert.match(text, /Nothing was changed/);
    assert.doesNotMatch(text, /^name\.txt/m);
    assert.deepEqual(writes(), []);
    assert.equal(apple.uploads.length, 0);
  });

  it('keeps the contact for App Review to itself', async () => {
    const { text } = await run([]);
    assert.doesNotMatch(text, /Ada|15550100|ada@/);
  });

  it('says so when the version is with App Review', async () => {
    apple.version.attributes.appVersionState = 'IN_REVIEW';
    const { code, text } = await run(['--upload']);
    assert.equal(code, 1);
    assert.match(text, /Version 1.0 is with App Review \(IN_REVIEW\)/);
    assert.deepEqual(writes(), []);
  });

  it('says so when there is no app record', async () => {
    apple.app = undefined;
    assert.match((await run([])).text, /The owner makes the app record on the website first/);
  });

  it("gives Apple's own words for a refusal, and no other failure's", async () => {
    apple.refuse = () => new Response(JSON.stringify({ errors: [{ title: 'Forbidden', detail: 'This key may not do that.' }] }), { status: 403 });
    assert.match((await run([])).text, /answered 403 to GET \/v1\/apps: This key may not do that\./);
    apple.refuse = () => { throw new TypeError(`fetch failed for ${apple.calls.at(-1).authorization}`); };
    assert.match((await run([])).text, /^It stopped: TypeError\./);
  });

  it('sends the token nowhere but to Apple', async () => {
    apple.refuse = (_, url) => (url.pathname.endsWith('/appInfoLocalizations') ? new Response(JSON.stringify({ data: [], links: { next: 'https://elsewhere.example/v1/more' } })) : undefined);
    assert.match((await run([])).text, /an address that is not its own: https:\/\/elsewhere\.example/);
  });
});

describe('--new-version', () => {
  const at = (version) => {
    const root = copyOfPage();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
    return { root };
  };
  beforeEach(() => {
    apple.version = undefined;
    apple.live.attributes.versionString = '0.19.0';
  });

  it("opens the next version with package.json's number, to be released by hand, and submits nothing", async () => {
    const { code, text } = await run(['--new-version'], at('0.19.2'));
    assert.equal(code, 0, text);
    assert.deepEqual(writes().map(({ method, path, body }) => [method, path, body.data.attributes]), [['POST', '/v1/appStoreVersions', { platform: 'IOS', versionString: '0.19.2', releaseType: 'MANUAL' }]]);
    assert.match(text, /Version 0\.19\.2 is open\. Nothing was submitted/);

    apple.calls.length = 0;
    const again = await run(['--new-version'], at('0.19.2'));
    assert.equal(again.code, 0);
    assert.match(again.text, /open already\. Nothing was changed/);
    assert.deepEqual(writes(), []);
  });

  it('is never opened without the flag', async () => {
    for (const args of [[], ['--upload'], ['--submit-for-review', '--build', '20261225.173015']]) {
      const { code, text } = await run(args);
      assert.equal(code, 1);
      assert.match(text, /no iOS version that can be edited\. --new-version opens the next one/);
    }
    assert.deepEqual(writes(), []);
  });

  const refuses = (why, version, says, prepare = () => {}) => it(`opens nothing ${why}`, async () => {
    prepare();
    const { code, text } = await run(['--new-version'], at(version));
    assert.equal(code, 1);
    assert.match(text, says);
    assert.deepEqual(writes(), []);
  });
  refuses('for the version in the store', '0.19.0', /0\.19\.0 is not higher than 0\.19\.0/);
  refuses('for a lower one', '0.18.9', /0\.18\.9 is not higher than 0\.19\.0/);
  refuses('for one lower by number and higher by letter', '0.9.0', /0\.9\.0 is not higher than 0\.10\.0/, () => { apple.live.attributes.versionString = '0.10.0'; });
  refuses('for a number Apple does not take', '0.20.0-beta.1', /is not one Apple takes/);
  const other = (versionString, appVersionState) => () => { apple.version = { type: 'appStoreVersions', id: 'version-1', attributes: { versionString, appVersionState } }; };
  refuses('beside another open one', '0.19.2', /Version 0\.19\.1 is open already/, other('0.19.1', 'PREPARE_FOR_SUBMISSION'));
  refuses('while one is with App Review', '0.19.2', /Version 0\.19\.1 is with App Review/, other('0.19.1', 'WAITING_FOR_REVIEW'));
  refuses('while an approved one waits to be released', '0.19.2', /Version 0\.19\.1 is not released yet \(PENDING_DEVELOPER_RELEASE\)/, other('0.19.1', 'PENDING_DEVELOPER_RELEASE'));
});

describe('--upload', () => {
  it('makes App Store Connect the same, submits nothing, and has nothing left to do the next time', async () => {
    const { code, text } = await run(['--upload']);
    assert.equal(code, 0, text);
    assert.match(text, /Uploaded\. .* Nothing was submitted\./);
    const page = readPage(ROOT);
    assert.equal(apple.versionText.attributes.description, page.texts.find(({ field }) => field === 'description').value);
    assert.equal(apple.versionText.attributes.whatsNew, page.texts.find(({ field }) => field === 'whatsNew').value);
    assert.equal(apple.version.attributes.releaseType, 'MANUAL');
    assert.equal(apple.info.relationships.secondaryCategory.data.id, 'PRODUCTIVITY');
    assert.equal(apple.age.attributes.unrestrictedWebAccess, false);
    assert.equal(apple.review.attributes.contactFirstName, 'Ada');
    assert.equal(apple.review.attributes.demoAccountRequired, false);
    assert.equal(apple.placements.length, 15);
    assert.equal(apple.submissions.length, 0);
    assert.ok(!writes().some(({ path }) => path.includes('reviewSubmission')));

    // Each picture arrives whole, and its address gets no token.
    const sent = Buffer.concat(apple.uploads.slice(0, 2).map(({ bytes }) => bytes));
    assert.ok(sent.equals(page.sets[0].pictures[0].bytes));
    assert.ok(apple.uploads.every(({ headers }) => Object.keys(headers).join() === 'Content-Type'));
    // The video of the review notes too, which a new version does not take over.
    assert.equal(apple.attachments.length, 1);
    const { fileName, fileSize, sourceFileChecksum, assetDeliveryState } = apple.attachments[0].attributes;
    assert.deepEqual({ fileName, fileSize, sourceFileChecksum, assetDeliveryState }, { ...VIDEO, assetDeliveryState: { state: 'COMPLETE' } });
    const video = Buffer.concat(apple.uploads.filter(({ url }) => url.includes('/video-')).map(({ bytes }) => bytes));
    assert.equal(createHash('md5').update(video).digest('hex'), VIDEO.sourceFileChecksum);

    apple.calls.length = 0;
    const again = await run(['--upload']);
    assert.equal(again.code, 0);
    assert.match(again.text, /holds the same page/);
    assert.deepEqual(writes(), []);
  });

  it('replaces one picture that changed, and leaves the others', async () => {
    await run(['--upload']);
    const root = copyOfPage();
    const file = join(root, 'ios/store/screenshots/iphone-6.3/1-plan.png');
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from('changed')]));
    apple.uploads.length = 0;
    const { code, text } = await run(['--upload'], { root });
    assert.equal(code, 0, text);
    assert.equal(apple.uploads.length, 2);
    const held = apple.placements.filter(({ attributes }) => attributes.placementGroup === 'IPHONE_DYNAMIC_ISLAND_MEDIUM_PROFILE').map(({ relationships }) => apple.images.find(({ id }) => id === relationships.image.data.id).attributes.fileName);
    assert.deepEqual(held, readPage(root).sets[0].pictures.map(({ fileName }) => fileName));
  });

  it('goes on from where it stopped, and uploads no picture twice', async () => {
    let left = 4;
    apple.refuse = (method, url) => (method === 'POST' && url.pathname === '/v1/appAssetLibraryPlacements' && left-- === 0 ? new Response('', { status: 500 }) : undefined);
    const first = await run(['--upload']);
    assert.equal(first.code, 1);
    assert.match(first.text, /answered 500 to POST \/v1\/appAssetLibraryPlacements/);
    assert.equal((await run(['--upload'])).code, 0);
    assert.equal(apple.images.length, 15);
    assert.equal(apple.placements.length, 15);
  });

  const attached = (attributes) => ({ type: 'appStoreReviewAttachments', id: 'before', attributes: { ...VIDEO, assetDeliveryState: { state: 'COMPLETE' }, ...attributes } });
  for (const [what, attributes] of [['another checksum', { sourceFileChecksum: 'f'.repeat(32) }], ['another size', { fileSize: 7 }], ['a broken upload', { sourceFileChecksum: null, assetDeliveryState: { state: 'AWAITING_UPLOAD' } }]]) {
    it(`puts the review video in place of one with ${what}, and leaves what else a person attached`, async () => {
      const other = { ...attached({ fileName: 'letter.pdf' }), id: 'letter' };
      apple.attachments = [attached(attributes), other];
      const { code, text } = await run(['--upload']);
      assert.equal(code, 0, text);
      assert.deepEqual(apple.attachments.map(({ attributes: a }) => [a.fileName, a.sourceFileChecksum]), [['letter.pdf', VIDEO.sourceFileChecksum], ['review-video.mp4', VIDEO.sourceFileChecksum]]);
    });
  }

  it('attaches the video to review information it had to make first', async () => {
    apple.review = undefined;
    const { code, text } = await run(['--upload']);
    assert.equal(code, 0, text);
    assert.equal(apple.attachments[0].attributes.assetDeliveryState.state, 'COMPLETE');
  });

  it('says why Apple refused the video', async () => {
    const done = apple.wait;
    apple.wait = async () => {
      await done();
      for (const { attributes } of apple.attachments) attributes.assetDeliveryState = { state: 'FAILED', errors: [{ code: 'BAD_VIDEO' }] };
    };
    const { code, text } = await run(['--upload']);
    assert.equal(code, 1);
    assert.match(text, /refused review-video\.mp4.*BAD_VIDEO/);
  });

  it('says why Apple refused a picture', async () => {
    apple.wait = async () => { for (const { attributes } of apple.images) Object.assign(attributes, { state: 'FAILED', stateDetails: { errors: [{ code: 'IMAGE_ALPHA_NOT_ALLOWED' }] } }); };
    const { code, text } = await run(['--upload']);
    assert.equal(code, 1);
    assert.match(text, /refused iphone-6\.3-1-plan.*IMAGE_ALPHA_NOT_ALLOWED/);
    assert.equal(apple.placements.length, 0);
  });
});

describe('--submit-for-review', () => {
  const NUMBER = '20261225.173015';
  const SUBMIT = ['--submit-for-review', '--build', NUMBER];
  const build = (attributes = {}) => ({ type: 'builds', id: 'build-1', attributes: { version: NUMBER, processingState: 'VALID', expired: false, ...attributes }, relationships: { preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'pre-1' } } } });
  beforeEach(() => { apple.builds = [build()]; });
  const uploaded = async () => {
    await run(['--upload']);
    apple.calls.length = 0;
  };

  it('sends the named build with the page, to be released by hand', async () => {
    await uploaded();
    const { code, text } = await run(SUBMIT);
    assert.equal(code, 0, text);
    assert.match(text, /Version 0\.19\.0, build 20261225\.173015, is with App Review.*release it on the website/);
    assert.equal(apple.version.build, 'build-1');
    assert.equal(apple.version.attributes.versionString, '0.19.0');
    assert.equal(apple.version.attributes.releaseType, 'MANUAL');
    assert.equal(apple.items[0].relationships.appStoreVersion.data.id, 'version-1');
    assert.equal(apple.submissions[0].attributes.state, 'WAITING_FOR_REVIEW');
  });

  it('has Apple release it after approval when both the upload and the submission say so', async () => {
    await run(['--upload', '--release-after-approval']);
    assert.equal(apple.version.attributes.releaseType, 'AFTER_APPROVAL');
    apple.calls.length = 0;
    const without = await run(SUBMIT);
    assert.equal(without.code, 1);
    assert.match(without.text, /on both or on neither/);
    assert.deepEqual(writes(), []);
    const { code, text } = await run([...SUBMIT, '--release-after-approval']);
    assert.equal(code, 0, text);
    assert.match(text, /When it is approved, Apple releases it\./);
    assert.equal(apple.version.attributes.releaseType, 'AFTER_APPROVAL');
  });

  it('asks Apple nothing without the video in ios/store', async () => {
    await uploaded();
    const root = copyOfPage();
    rmSync(join(root, 'ios/store/review-video.mp4'));
    const { code, text } = await run(SUBMIT, { root });
    assert.equal(code, 1);
    assert.match(text, /review-video\.mp4 is empty or missing/);
    assert.deepEqual(apple.calls, []);
  });

  it("asks Apple nothing without What's New", async () => {
    await uploaded();
    const root = copyOfPage();
    rmSync(join(root, 'ios/store/whats-new.txt'));
    const { code, text } = await run(SUBMIT, { root });
    assert.equal(code, 1);
    assert.match(text, /whats-new\.txt is empty or missing/);
    assert.deepEqual(apple.calls, []);
  });

  it('finishes a submission that an earlier try left unsent', async () => {
    await uploaded();
    apple.submissions = [{ type: 'reviewSubmissions', id: 'left', attributes: { state: 'READY_FOR_REVIEW' } }];
    apple.items = [{ type: 'reviewSubmissionItems', id: 'item', relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: 'version-1' } } } }];
    apple.version.attributes.appVersionState = 'READY_FOR_REVIEW';
    assert.equal((await run(SUBMIT)).code, 0);
    assert.equal(apple.submissions.length, 1);
    assert.equal(apple.items.length, 1);
    assert.equal(apple.submissions[0].attributes.state, 'WAITING_FOR_REVIEW');
  });

  const refuses = (why, prepare, says, args = SUBMIT) => it(`submits nothing ${why}`, async () => {
    await uploaded();
    prepare();
    const { code, text } = await run(args);
    assert.equal(code, 1);
    assert.match(text, says);
    assert.deepEqual(writes(), []);
  });
  refuses('while the page differs', () => { apple.versionText.attributes.description = 'Old words'; }, /Nothing was submitted.*Run --upload first/);
  refuses('without the review video', () => { apple.attachments = []; }, /review-video\.mp4[^]*Nothing was submitted.*Run --upload first/);
  refuses('while Apple is not done with the review video', () => { apple.attachments[0].attributes.assetDeliveryState = { state: 'UPLOAD_COMPLETE' }; }, /review-video\.mp4[^]*Nothing was submitted/);
  refuses("while Apple lacks What's New", () => { delete apple.versionText.attributes.whatsNew; }, /Nothing was submitted.*Run --upload first/);
  refuses("with the What's New of the version in the store", () => { apple.liveText.attributes.whatsNew = apple.versionText.attributes.whatsNew; }, /still says what version 0\.18\.0 said/);
  refuses('with a build of the version in the store', () => { apple.live.attributes.versionString = '0.19.0'; }, /0\.19\.0 is not higher than 0\.19\.0/);
  refuses('while the build is processed', () => { apple.builds = [build({ processingState: 'PROCESSING' })]; }, /cannot be submitted: it is PROCESSING/);
  refuses('with an expired build', () => { apple.builds = [build({ expired: true })]; }, /it is expired/);
  refuses('with a build Apple does not have', () => { apple.builds = []; }, /has 0 iOS builds numbered/);
  refuses('with no contact for App Review', () => { delete apple.review.attributes.contactPhone; }, /fill in contactPhone/);
  it('says what Apple still misses in the version', async () => {
    await uploaded();
    apple.refuse = (_, url) => (url.pathname === '/v1/reviewSubmissionItems' ? new Response(JSON.stringify({ errors: [{ title: 'Not ready', detail: 'The version is not in a valid state.', meta: { associatedErrors: { '/v1/apps/app-1': [{ detail: 'Answers about privacy are required.' }] } } }] }), { status: 409 }) : undefined);
    const { code, text } = await run(SUBMIT);
    assert.equal(code, 1);
    assert.match(text, /not in a valid state\. Answers about privacy are required\./);
    assert.equal(apple.submissions[0].attributes.state, 'READY_FOR_REVIEW');
  });
  refuses('beside one that is with App Review', () => { apple.submissions = [{ type: 'reviewSubmissions', id: 'sent', attributes: { state: 'UNRESOLVED_ISSUES' } }]; }, /with App Review already \(UNRESOLVED_ISSUES\)/);
  refuses('without the build\'s number', () => {}, /A submission names its build/, ['--submit-for-review']);
  refuses('together with an upload', () => {}, /One at a time/, ['--upload', ...SUBMIT]);
  refuses('for a word it does not know', () => {}, /I do not know --submit/, ['--submit']);
});

describe('the preview', () => {
  it('holds the texts and pictures of ios/store, and loads nothing from anywhere', () => {
    const [root, out] = [copyOfPage(), folder()];
    const icon = 'ios/App/Assets.xcassets/AppIcon.appiconset';
    mkdirSync(join(root, icon), { recursive: true });
    cpSync(join(ROOT, icon, 'icon.png'), join(root, icon, 'icon.png'));
    writeFileSync(join(root, 'ios/store/subtitle.txt'), 'Follow <b>& more\n');
    writePreview(root, out);
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    assert.ok(html.includes('Follow &lt;b&gt;&amp; more'));
    assert.ok(html.includes(readPage(root).texts.find(({ field }) => field === 'notes').value.split('\n')[0]));
    assert.match(html, /<html[^>]* data-look="dark">/);
    assert.doesNotMatch(html, /(src|href)="(https?:)?\/\//);
    for (const [, file] of html.matchAll(/src="([^"?]+)/g)) assert.ok(readFileSync(join(out, file)).length > 0, file);
  });
});
