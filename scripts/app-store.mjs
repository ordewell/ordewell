#!/usr/bin/env node
// The App Store page, from ios/store to App Store Connect (ios/README.md, "The App Store page"):
//
//   node scripts/app-store.mjs --check     only looks at ios/store: limits, words and pictures. No key, no network
//   node scripts/app-store.mjs             shows how App Store Connect differs from ios/store. Changes nothing
//   node scripts/app-store.mjs --new-version
//                                          opens the next version, numbered as package.json is. Submits nothing
//   node scripts/app-store.mjs --upload    makes App Store Connect the same as ios/store. Submits nothing
//   node scripts/app-store.mjs --submit-for-review --build <number>
//                                          sends that build with the page to App Review, to be released by hand
//
// --release-after-approval, beside any of the last three, has Apple release the version once it is approved.
//
// It signs in with a team key of the role App Manager, never the Admin key that
// signs builds: ORDEWELL_APP_STORE_KEY_FILE is the path of its .p8 file, kept
// outside the repository, and ORDEWELL_APP_STORE_KEY_ID and
// ORDEWELL_APP_STORE_ISSUER_ID are the two ids beside it. The key and the
// tokens made from it are never printed, and go to Apple's API alone.
//
// The name, phone and email for App Review are the owner's, stand in App Store
// Connect alone, and are neither read out nor changed here.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const API = 'https://api.appstoreconnect.apple.com';
const BUNDLE = 'ai.ordewell.app';
const LOCALE = 'en-US';

/** Every text of the page: its file in ios/store, Apple's limit, and what it is in the API. */
const TEXTS = [
  { file: 'name.txt', on: 'appInfoLocalization', field: 'name', most: 30, least: 2 },
  { file: 'subtitle.txt', on: 'appInfoLocalization', field: 'subtitle', most: 30 },
  { file: 'privacy-url.txt', on: 'appInfoLocalization', field: 'privacyPolicyUrl', url: true },
  { file: 'promotional-text.txt', on: 'versionLocalization', field: 'promotionalText', most: 170 },
  { file: 'whats-new.txt', on: 'versionLocalization', field: 'whatsNew', most: 4000 },
  { file: 'description.txt', on: 'versionLocalization', field: 'description', most: 4000 },
  { file: 'keywords.txt', on: 'versionLocalization', field: 'keywords', most: 100, bytes: true },
  { file: 'support-url.txt', on: 'versionLocalization', field: 'supportUrl', url: true },
  { file: 'marketing-url.txt', on: 'versionLocalization', field: 'marketingUrl', url: true },
  { file: 'copyright.txt', on: 'version', field: 'copyright' },
  { file: 'review-notes.txt', on: 'review', field: 'notes', most: 4000, bytes: true },
  { file: 'content-rights.txt', on: 'app', field: 'contentRightsDeclaration' },
  { file: 'primary-category.txt', on: 'category', field: 'primaryCategory' },
  { file: 'secondary-category.txt', on: 'category', field: 'secondaryCategory' },
];

/** The pictures' folders, by the size Apple asks for. Which place on the page takes it, App Store Connect says itself. */
export const SETS = [
  { folder: 'iphone-6.3', width: 1206, height: 2622 },
  { folder: 'iphone-6.9', width: 1320, height: 2868 },
  { folder: 'ipad-13', width: 2064, height: 2752 },
];

// Apple allows no other company's name in these three fields; a name in the description says what is supported.
const OTHERS = /anthropic|claude|openai|codex|chatgpt|\bgpt|opencode|copilot|github|gemini|google|\bpi\b|goose|cursor|android/i;
// A reviewer would take the app for one that shows a computer's screen (guideline 4.2.7), which it is not.
const NEVER = /remote[- ]desktop|\bmirror|\u2014/i;

/** What ios/store says the page is, and every reason why Apple, or we, would not take it. */
export function readPage(root) {
  const store = join(root, 'ios', 'store');
  const problems = [];
  const texts = TEXTS.map((text) => {
    const value = existsSync(join(store, text.file)) ? readFileSync(join(store, text.file), 'utf8').replaceAll('\r\n', '\n').trimEnd() : '';
    const long = text.bytes ? Buffer.byteLength(value) : [...value].length;
    if (value === '') problems.push(`${text.file} is empty or missing`);
    if (long > (text.most ?? Infinity)) problems.push(`${text.file} has ${long} ${text.bytes ? 'bytes' : 'characters'}, and Apple takes ${text.most}`);
    if (value !== '' && long < (text.least ?? 0)) problems.push(`${text.file} is shorter than Apple's ${text.least} characters`);
    if (text.url && !/^https:\/\/\S+$/.test(value)) problems.push(`${text.file} is not one https address`);
    if (NEVER.test(value)) problems.push(`${text.file} says "${value.match(NEVER)[0]}"`);
    if (['name', 'subtitle', 'keywords'].includes(text.field) && OTHERS.test(value)) problems.push(`${text.file} names another product: ${value.match(OTHERS)[0]}`);
    return { ...text, value };
  });
  const description = texts.find(({ field }) => field === 'description').value;
  if (!/not affiliated with or endorsed by/.test(description.split('\n').at(-1))) problems.push('description.txt does not end by saying that Ordewell is not affiliated with or endorsed by the makers it names');

  const ageRating = JSON.parse(readFileSync(join(store, 'age-rating.json'), 'utf8'));
  const sets = SETS.map((set) => {
    const folder = join(store, 'screenshots', set.folder);
    const files = existsSync(folder) ? readdirSync(folder).filter((name) => /\.png$/.test(name)).sort() : [];
    if (files.length < 1 || files.length > 10) problems.push(`screenshots/${set.folder} has ${files.length} pictures, and Apple takes 1 to 10`);
    const pictures = files.map((name) => {
      const bytes = readFileSync(join(folder, name));
      const problem = pictureProblem(bytes, set);
      if (problem) problems.push(`screenshots/${set.folder}/${name} ${problem}`);
      // Its contents are in the name it goes by at Apple, so a changed picture is seen as one: Apple gives back no checksum.
      return { bytes, fileName: `${set.folder}-${name.replace(/\.png$/, '')}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.png` };
    });
    return { ...set, pictures };
  });
  return { texts, ageRating, sets, problems };
}

function pictureProblem(bytes, { width, height }) {
  if (bytes.toString('latin1', 1, 4) !== 'PNG') return 'is not a PNG';
  const is = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (is[0] !== width || is[1] !== height) return `is ${is.join(' x ')}, not ${width} x ${height}`;
  if ((bytes[25] & 4) !== 0 || bytes.includes('tRNS')) return 'has transparency, which Apple refuses';
  return undefined;
}

/** Signed for Apple as "Generating tokens for API requests" says; ten minutes of the twenty it allows. */
export function storeToken({ key, keyId, issuer }, now = Date.now()) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const issued = Math.floor(now / 1000);
  const said = `${part({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${part({ iss: issuer, iat: issued, exp: issued + 600, aud: 'appstoreconnect-v1' })}`;
  return `${said}.${sign('sha256', Buffer.from(said), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

/** The key's three parts from the environment. No message holds any of the file. */
function readKey(env, root) {
  const [file, keyId, issuer] = ['KEY_FILE', 'KEY_ID', 'ISSUER_ID'].map((name) => env[`ORDEWELL_APP_STORE_${name}`]?.trim());
  if (!file || !keyId || !issuer) throw new Stop('Set ORDEWELL_APP_STORE_KEY_FILE to the path of the App Manager key (.p8), and ORDEWELL_APP_STORE_KEY_ID and ORDEWELL_APP_STORE_ISSUER_ID to its two ids. To look at ios/store alone, use --check.');
  let key;
  try {
    const inside = relative(realpathSync(root), realpathSync(file));
    if (!inside.startsWith('..') && !isAbsolute(inside)) throw new Stop('The key is inside the repository. Move it out, where no commit can take it along.');
    key = createPrivateKey(readFileSync(file));
  } catch (error) {
    if (error instanceof Stop) throw error;
    throw new Stop('ORDEWELL_APP_STORE_KEY_FILE does not name a .p8 key that can be read.');
  }
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Stop('ORDEWELL_APP_STORE_KEY_FILE is a key of another kind than App Store Connect gives.');
  return { key, keyId, issuer };
}

/** An end with one sentence for the person, and no stack. */
class Stop extends Error {}

function client(key, fetch) {
  let token;
  let until = 0;
  async function ask(method, path, body) {
    const url = new URL(path, API);
    // A next page is an address Apple sends: the token goes nowhere but to Apple.
    if (url.origin !== API) throw new Stop(`App Store Connect named an address that is not its own: ${url.origin}`);
    if (Date.now() > until) [token, until] = [storeToken(key), Date.now() + 8 * 60_000];
    const answer = await fetch(url.href, {
      method, redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }),
    });
    const text = await answer.text();
    if (!answer.ok) {
      let said = [];
      // What a version still lacks is listed under the refusal, by the resource it belongs to.
      const words = ({ title, detail, meta }) => [detail ?? title, ...Object.values(meta?.associatedErrors ?? {}).flat().map(words)].join(' ');
      try { said = JSON.parse(text).errors.map(words); } catch { /* not Apple's own words: the status is all there is */ }
      const wrong = new Stop(`App Store Connect answered ${answer.status} to ${method} ${url.pathname}${said.length > 0 ? `: ${said.join(' ')}` : ''}`.replaceAll(token, '(token)'));
      wrong.status = answer.status;
      throw wrong;
    }
    return text === '' ? {} : JSON.parse(text);
  }
  return {
    get: (path) => ask('GET', path),
    post: (type, attributes, relationships) => ask('POST', `/v1/${type}`, { data: { type, ...(attributes && { attributes }), ...(relationships && { relationships: related(relationships) }) } }),
    patch: (type, id, attributes, relationships) => ask('PATCH', `/v1/${type}/${id}`, { data: { type, id, ...(attributes && { attributes }), ...(relationships && { relationships: related(relationships) }) } }),
    link: (path, type, id) => ask('PATCH', path, { data: { type, id } }),
    remove: (type, id) => ask('DELETE', `/v1/${type}/${id}`),
    /** Every page of a list, with what came along. */
    async all(path) {
      const [data, included] = [[], []];
      for (let next = path; next;) {
        const page = await ask('GET', next);
        data.push(...page.data);
        included.push(...(page.included ?? []));
        next = page.links?.next;
      }
      return { data, included };
    },
  };
}

/** `{ app: ['apps', id] }`, or a list of such pairs, as the API writes a relationship. */
function related(relationships) {
  const one = ([type, id]) => ({ type, id });
  return Object.fromEntries(Object.entries(relationships).map(([name, to]) => [name, { data: Array.isArray(to[0]) ? to.map(one) : one(to) }]));
}

// READY_FOR_REVIEW is in a submission that was begun and not sent.
const EDITABLE = ['PREPARE_FOR_SUBMISSION', 'READY_FOR_REVIEW', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY'];
const UNDER_REVIEW = ['WAITING_FOR_REVIEW', 'IN_REVIEW'];
const RELEASED = ['READY_FOR_DISTRIBUTION', 'REPLACED_WITH_NEW_VERSION'];

/** The app's versions: the one that can be edited, if any, and those people have had. */
async function readVersions(api) {
  // The filter also finds ids that only begin so.
  const app = (await api.all(`/v1/apps?filter[bundleId]=${BUNDLE}`)).data.find(({ attributes }) => attributes.bundleId === BUNDLE);
  if (!app) throw new Stop(`App Store Connect has no app ${BUNDLE} that this key may see. The owner makes the app record on the website first.`);
  const versions = (await api.all(`/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS`)).data;
  const version = versions.find(({ attributes }) => EDITABLE.includes(attributes.appVersionState));
  const released = versions.filter(({ attributes }) => RELEASED.includes(attributes.appVersionState));
  const waits = versions.find((one) => !released.includes(one) && one !== version);
  if (!version && waits) {
    const { versionString, appVersionState } = waits.attributes;
    throw new Stop(UNDER_REVIEW.includes(appVersionState)
      ? `Version ${versionString} is with App Review (${appVersionState}), so its page cannot be changed now.`
      : `Version ${versionString} is not released yet (${appVersionState}). The next one can be opened after that.`);
  }
  return { app, version, released };
}

/** Below zero when `one` is the lower version. By number: 0.9.0 is before 0.10.0, and 1.0 is 1.0.0. */
function compareVersions(one, other) {
  const [a, b] = [one, other].map((version) => version.split('.').map(Number));
  for (let at = 0; at < Math.max(a.length, b.length); at++) if ((a[at] ?? 0) !== (b[at] ?? 0)) return (a[at] ?? 0) - (b[at] ?? 0);
  return 0;
}

function refuseUnlessHigher(versionString, released) {
  const last = released.map(({ attributes }) => attributes.versionString).sort(compareVersions).at(-1);
  if (last !== undefined && compareVersions(versionString, last) <= 0) throw new Stop(`Version ${versionString} is not higher than ${last}, which is in the App Store.`);
}

/** Opens the next version. Apple fills it with the last one's page. */
async function openVersion(api, root, releaseType, say) {
  const { version: versionString } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(versionString)) throw new Stop(`package.json's version, ${versionString}, is not one Apple takes: X.Y.Z.`);
  const { app, version, released } = await readVersions(api);
  refuseUnlessHigher(versionString, released);
  if (version && version.attributes.versionString !== versionString) throw new Stop(`Version ${version.attributes.versionString} is open already, and Apple takes one at a time. Go on with --upload: the submission gives it the number of its build.`);
  if (version) {
    say(`Version ${versionString} is open already. Nothing was changed.`);
    return;
  }
  await api.post('appStoreVersions', { platform: 'IOS', versionString, releaseType }, { app: ['apps', app.id] });
  say(`Version ${versionString} is open. Nothing was submitted: --upload fills in its page.`);
}

/** What App Store Connect holds of the page now. */
async function readStore(api) {
  const { app, version, released } = await readVersions(api);
  if (!version) throw new Stop('App Store Connect has no iOS version that can be edited. --new-version opens the next one.');
  const infos = (await api.all(`/v1/apps/${app.id}/appInfos?include=primaryCategory,secondaryCategory,ageRatingDeclaration`));
  const info = infos.data.find(({ attributes }) => EDITABLE.includes(attributes.state ?? attributes.appStoreState));
  if (!info) throw new Stop('App Store Connect lets no app information be edited now.');
  const local = async (path, what) => {
    const found = (await api.all(path)).data.find(({ attributes }) => attributes.locale === LOCALE);
    if (!found) throw new Stop(`The ${what} has no ${LOCALE} text in App Store Connect. Add that language on the website first.`);
    return found;
  };
  const appInfoLocalization = await local(`/v1/appInfos/${info.id}/appInfoLocalizations`, 'app information');
  const versionLocalization = await local(`/v1/appStoreVersions/${version.id}/appStoreVersionLocalizations`, 'version');
  let review;
  try { review = (await api.get(`/v1/appStoreVersions/${version.id}/appStoreReviewDetail`)).data; } catch (error) { if (error.status !== 404) throw error; }
  const ageRating = infos.included.find(({ type, id }) => type === 'ageRatingDeclarations' && id === info.relationships.ageRatingDeclaration?.data?.id);
  if (!ageRating) throw new Stop('App Store Connect gave no age rating to fill in.');
  const placements = await api.all(`/v1/appStoreVersionLocalizations/${versionLocalization.id}/placements?filter[placementType]=APP_SCREENSHOT&sort=placementGroupPosition&include=image&limit=200`);
  const images = new Map(placements.included.map(({ id, attributes }) => [id, attributes]));
  const pictures = placements.data.map(({ id, attributes, relationships }) => ({ id, group: attributes.placementGroup, fileName: images.get(relationships?.image?.data?.id)?.fileName }));
  return { app, version, released, info, appInfoLocalization, versionLocalization, review, ageRating, pictures };
}

/** The places on the page that take a picture of each set's size, from Apple's own catalogue. */
async function placesFor(api, sets) {
  const { data: [{ attributes: known }] } = await api.get('/v1/appAssetLibraryRefData?fields[appAssetLibraryRefData]=imageSpecs,placementTypes');
  const mappings = known.placementTypes.find(({ placementTypeId }) => placementTypeId === 'APP_SCREENSHOT').specMappings;
  const taken = new Map();
  return sets.map((set) => {
    const specs = known.imageSpecs.filter(({ dimensions: d, compatiblePlacementTypes: fits }) =>
      fits.includes('APP_SCREENSHOT') && d.minWidth <= set.width && set.width <= d.maxWidth && d.minHeight <= set.height && set.height <= d.maxHeight).map(({ specId }) => specId);
    const groups = mappings.filter((mapping) => mapping.specs.some((spec) => specs.includes(spec))).map(({ placementGroupId }) => placementGroupId);
    if (groups.length === 0) throw new Stop(`App Store Connect has no place for a picture of ${set.width} x ${set.height}.`);
    for (const group of groups) {
      if (taken.has(group)) throw new Stop(`${taken.get(group)} and ${set.folder} are for the same place, ${group}: one of them has to go.`);
      taken.set(group, set.folder);
    }
    return groups;
  });
}

/** Each thing that differs: what it is, both sides of it, and how it is made the same. */
async function differences(api, page, store, releaseType) {
  const found = [];
  const put = {
    app: { now: store.app.attributes, set: (fields) => api.patch('apps', store.app.id, fields) },
    version: { now: store.version.attributes, set: (fields) => api.patch('appStoreVersions', store.version.id, fields) },
    appInfoLocalization: { now: store.appInfoLocalization.attributes, set: (fields) => api.patch('appInfoLocalizations', store.appInfoLocalization.id, fields) },
    versionLocalization: { now: store.versionLocalization.attributes, set: (fields) => api.patch('appStoreVersionLocalizations', store.versionLocalization.id, fields) },
    review: {
      now: store.review?.attributes ?? {},
      set: (fields) => (store.review ? api.patch('appStoreReviewDetails', store.review.id, fields) : api.post('appStoreReviewDetails', fields, { appStoreVersion: ['appStoreVersions', store.version.id] })),
    },
    ageRating: { now: store.ageRating.attributes, set: (fields) => api.patch('ageRatingDeclarations', store.ageRating.id, fields) },
    category: {
      now: Object.fromEntries(['primaryCategory', 'secondaryCategory'].map((name) => [name, store.info.relationships[name]?.data?.id])),
      set: (fields) => api.patch('appInfos', store.info.id, undefined, Object.fromEntries(Object.entries(fields).map(([name, id]) => [name, ['appCategories', id]]))),
    },
  };
  const wanted = [
    ...page.texts.map(({ on, field, value, file }) => ({ on, field, value, what: file })),
    { on: 'version', field: 'releaseType', value: releaseType, what: releaseType === 'MANUAL' ? 'released by hand' : 'released after approval' },
    { on: 'review', field: 'demoAccountRequired', value: false, what: 'a sign-in for App Review' },
    ...Object.entries(page.ageRating).map(([field, value]) => ({ on: 'ageRating', field, value, what: `age-rating.json ${field}` })),
  ];
  // One call for all the fields of one thing, so none is ever half new.
  for (const [on, { now, set }] of Object.entries(put)) {
    const others = wanted.filter((want) => want.on === on && (typeof now[want.field] === 'string' ? now[want.field].trimEnd() : now[want.field]) !== want.value);
    if (others.length === 0) continue;
    found.push({ lines: others.flatMap(({ what, field, value }) => [what, ...changed(now[field], value)]), make: () => set(Object.fromEntries(others.map(({ field, value }) => [field, value]))) });
  }

  const places = await placesFor(api, page.sets);
  for (const [index, set] of page.sets.entries()) {
    for (const group of places[index]) {
      const held = store.pictures.filter((picture) => picture.group === group);
      const names = set.pictures.map(({ fileName }) => fileName);
      if (held.map(({ fileName }) => fileName).join('\n') === names.join('\n')) continue;
      found.push({ lines: [`screenshots/${set.folder}, for ${group}`, ...changed(held.map(({ fileName }) => fileName ?? 'a picture without a name').join('\n'), names.join('\n'))], make: (tools) => putPictures(api, store, group, held, set.pictures, tools) });
    }
  }
  return found;
}

/** The lines that go and the lines that come. */
function changed(from, to) {
  const lines = (value) => (value === undefined || value === null || value === '' ? [] : String(value).split('\n'));
  const [before, after] = [lines(from), lines(to)];
  const [gone, come] = [before.filter((line) => !after.includes(line)), after.filter((line) => !before.includes(line))];
  if (gone.length + come.length === 0) return ['  the same lines in another order'];
  return [...gone.map((line) => `  - ${line}`), ...come.map((line) => `  + ${line}`)];
}

/** Puts `pictures` in one place of the page, in their order, and takes out what else is there. */
async function putPictures(api, store, group, held, pictures, { fetch, wait, uploaded }) {
  const names = pictures.map(({ fileName }) => fileName);
  const kept = new Map();
  for (const { id, fileName } of held) {
    // Before the new ones come: a place holds ten.
    if (names.includes(fileName) && !kept.has(fileName)) kept.set(fileName, id);
    else await api.remove('appAssetLibraryPlacements', id);
  }
  const localization = { appStoreVersionLocalization: ['appStoreVersionLocalizations', store.versionLocalization.id] };
  for (const picture of pictures.filter(({ fileName }) => !kept.has(fileName))) {
    const image = await uploaded(picture, { fetch, wait });
    const { data } = await api.post('appAssetLibraryPlacements', { placementType: 'APP_SCREENSHOT', placementGroup: group }, { image: ['appAssetLibraryImages', image], ...localization });
    kept.set(picture.fileName, data.id);
  }
  await api.post('appAssetLibraryPlacementOrderingRequests', { placementGroup: group }, { orderedPlacements: names.map((name) => ['appAssetLibraryPlacements', kept.get(name)]), ...localization });
}

/** Uploads into the app's library what is not there yet, and answers each picture's id once Apple has taken it. */
async function library(api, app) {
  const { data: { id } } = await api.get(`/v1/apps/${app.id}/assetLibrary`);
  const there = (await api.all(`/v1/appAssetLibraries/${id}/images?filter[category]=APP_SCREENSHOTS_AND_PREVIEWS&limit=200`)).data;
  const usable = new Map(there.filter(({ attributes }) => !['AWAITING_UPLOAD', 'UPLOAD_COMPLETE', 'FAILED', 'REJECTED', 'ARCHIVED'].includes(attributes.state)).map((image) => [image.attributes.fileName, image.id]));
  return async ({ fileName, bytes }, { fetch, wait }) => {
    if (usable.has(fileName)) return usable.get(fileName);
    const { data: image } = await api.post('appAssetLibraryImages', { fileName, fileSize: bytes.length, category: 'APP_SCREENSHOTS_AND_PREVIEWS' }, { assetLibrary: ['appAssetLibraries', id] });
    for (const { method, url, offset, length, requestHeaders } of image.attributes.uploadOperations) {
      if (!url.startsWith('https://')) throw new Stop('App Store Connect named an upload address that is not https.');
      // This address is open to whoever has it, so it gets the picture and no token.
      const answer = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(120_000), headers: Object.fromEntries(requestHeaders.map(({ name, value }) => [name, value])), body: bytes.subarray(offset, offset + length) });
      if (!answer.ok) throw new Stop(`The upload of ${fileName} was answered with ${answer.status}. Run this again.`);
    }
    await api.patch('appAssetLibraryImages', image.id, { uploaded: true });
    for (let tries = 0; tries < 60; tries++) {
      const { data: { attributes: { state, stateDetails } } } = await api.get(`/v1/appAssetLibraryImages/${image.id}`);
      if (state === 'FAILED') throw new Stop(`App Store Connect refused ${fileName}: ${JSON.stringify(stateDetails ?? 'no reason given')}`);
      if (!['AWAITING_UPLOAD', 'UPLOAD_COMPLETE'].includes(state)) {
        usable.set(fileName, image.id);
        return image.id;
      }
      await wait(5_000);
    }
    throw new Stop(`App Store Connect has had ${fileName} for five minutes and is not done with it. Run this again later.`);
  };
}

/** Sends the version to App Review with `number`'s build. Everything that can refuse does so before the first change. */
async function submit(api, page, store, number, say) {
  const missing = ['contactFirstName', 'contactLastName', 'contactPhone', 'contactEmail'].filter((field) => !store.review?.attributes[field]);
  if (missing.length > 0) throw new Stop(`App Review has no one to ask: fill in ${missing.join(', ')} under App Review Information on the website.`);
  const open = (await api.all(`/v1/reviewSubmissions?filter[app]=${store.app.id}&filter[platform]=IOS`)).data.filter(({ attributes }) => !['COMPLETE', 'CANCELING', 'COMPLETING'].includes(attributes.state));
  const sent = open.find(({ attributes }) => attributes.state !== 'READY_FOR_REVIEW');
  if (sent) throw new Stop(`A submission is with App Review already (${sent.attributes.state}).`);
  const builds = await api.all(`/v1/builds?filter[app]=${store.app.id}&filter[version]=${encodeURIComponent(number)}&filter[preReleaseVersion.platform]=IOS&include=preReleaseVersion`);
  const [build] = builds.data;
  if (!build || builds.data.length > 1) throw new Stop(`App Store Connect has ${builds.data.length} iOS builds numbered ${number}, not one.`);
  if (build.attributes.processingState !== 'VALID' || build.attributes.expired) throw new Stop(`Build ${number} cannot be submitted: it is ${build.attributes.expired ? 'expired' : build.attributes.processingState}.`);
  const versionString = builds.included.find(({ type, id }) => type === 'preReleaseVersions' && id === build.relationships.preReleaseVersion?.data?.id)?.attributes.version;
  if (!versionString) throw new Stop(`App Store Connect does not say which version build ${number} is of.`);
  refuseUnlessHigher(versionString, store.released);
  const live = store.released.find(({ attributes }) => attributes.appVersionState === 'READY_FOR_DISTRIBUTION');
  const told = live && (await api.all(`/v1/appStoreVersions/${live.id}/appStoreVersionLocalizations`)).data.find(({ attributes }) => attributes.locale === LOCALE)?.attributes.whatsNew;
  // Easily forgotten, and Apple would take it.
  if (told && told.trimEnd() === page.texts.find(({ field }) => field === 'whatsNew').value) throw new Stop(`whats-new.txt still says what version ${live.attributes.versionString} said. Write what is new since then, and --upload it.`);

  if (store.version.attributes.versionString !== versionString) await api.patch('appStoreVersions', store.version.id, { versionString });
  await api.link(`/v1/appStoreVersions/${store.version.id}/relationships/build`, 'builds', build.id);
  // One begun and never sent, by an earlier try that stopped half-way, is used up first.
  const submission = open[0] ?? (await api.post('reviewSubmissions', { platform: 'IOS' }, { app: ['apps', store.app.id] })).data;
  const items = open[0] ? (await api.all(`/v1/reviewSubmissions/${submission.id}/items?include=appStoreVersion`)).data : [];
  if (items.some(({ relationships }) => relationships?.appStoreVersion?.data?.id !== store.version.id)) throw new Stop('An unsent submission holds something else than this version. Look at it on the website first.');
  if (items.length === 0) await api.post('reviewSubmissionItems', undefined, { reviewSubmission: ['reviewSubmissions', submission.id], appStoreVersion: ['appStoreVersions', store.version.id] });
  await api.patch('reviewSubmissions', submission.id, { submitted: true });
  say(`Version ${versionString}, build ${number}, is with App Review. ${store.version.attributes.releaseType === 'AFTER_APPROVAL' ? 'When it is approved, Apple releases it.' : 'When it is approved it waits for you: release it on the website.'}`);
}

function readArguments(args) {
  const does = args.filter((arg) => ['--check', '--new-version', '--upload', '--submit-for-review'].includes(arg));
  const itself = args.includes('--release-after-approval');
  const at = args.indexOf('--build');
  const build = at < 0 ? undefined : args[at + 1];
  const rest = args.filter((arg, index) => !does.includes(arg) && arg !== '--release-after-approval' && index !== at && (at < 0 || index !== at + 1));
  if (rest.length > 0) throw new Stop(`I do not know ${rest.join(' ')}. There is --check, --new-version, --upload, --submit-for-review --build <number>, and --release-after-approval beside them.`);
  if (does.length > 1) throw new Stop(`One at a time: ${does.join(' or ')}.`);
  if ((does[0] === '--submit-for-review') !== (at >= 0) || (at >= 0 && !/^\d+(\.\d+){0,2}$/.test(build ?? ''))) throw new Stop('A submission names its build: --submit-for-review --build 20261225.173015');
  if (itself && does[0] === '--check') throw new Stop('--check looks at ios/store alone, which does not say how a version is released.');
  return { does: does[0], build, releaseType: itself ? 'AFTER_APPROVAL' : 'MANUAL' };
}

/** Answers the exit code: 0, or 1 when it stopped or, with no flag, when the two differ. */
export async function main({ args, env, root, fetch = globalThis.fetch, say = console.log, wait = (ms) => new Promise((done) => { setTimeout(done, ms); }) }) {
  try {
    const { does, build, releaseType } = readArguments(args);
    const page = readPage(root);
    if (page.problems.length > 0) throw new Stop(`ios/store is not ready:\n${page.problems.map((problem) => `  ${problem}`).join('\n')}`);
    if (does === '--check') {
      say(`ios/store is within Apple's limits: ${page.texts.length} texts and ${page.sets.reduce((sum, { pictures }) => sum + pictures.length, 0)} pictures.`);
      return 0;
    }
    const api = client(readKey(env, root), fetch);
    if (does === '--new-version') {
      await openVersion(api, root, releaseType, say);
      return 0;
    }
    const store = await readStore(api);
    const found = await differences(api, page, store, releaseType);
    for (const { lines } of found) say(lines.join('\n'));
    if (does === '--submit-for-review') {
      if (found.length > 0) throw new Stop('Nothing was submitted: App Store Connect does not hold the page of ios/store. Run --upload first, with --release-after-approval on both or on neither.');
      await submit(api, page, store, build, say);
      return 0;
    }
    if (found.length === 0) {
      say('App Store Connect holds the same page as ios/store.');
      return 0;
    }
    if (does !== '--upload') {
      say('Nothing was changed. --upload makes App Store Connect the same as ios/store.');
      return 1;
    }
    const uploaded = await library(api, store.app);
    for (const { make } of found) await make({ fetch, wait, uploaded });
    // Read again, so what is said here is what Apple has.
    const left = await differences(api, page, await readStore(api), releaseType);
    if (left.length > 0) throw new Stop(`Uploaded, but App Store Connect still differs in:\n${left.flatMap(({ lines }) => lines).join('\n')}`);
    say('Uploaded. App Store Connect holds the same page as ios/store. Nothing was submitted.');
    return 0;
  } catch (error) {
    if (error instanceof Stop) say(error.message);
    // Anything else may hold a request, and with it the token: its name alone is said.
    else say(`It stopped: ${error.name}${error.cause?.code ? ` (${error.cause.code})` : ''}. What was done so far stays, and running it again goes on from there.`);
    return 1;
  }
}

// Node resolves links in its own address and not in the argument: under one, macOS's temporary folder included, it would do nothing and exit 0.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  process.exitCode = await main({ args: process.argv.slice(2), env: process.env, root: resolve(dirname(fileURLToPath(import.meta.url)), '..') });
}
