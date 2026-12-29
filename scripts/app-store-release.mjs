#!/usr/bin/env node
// Sends the iPhone app to Apple after a release that changed it, as
// .github/workflows/app-store-update.yml runs it (ios/README.md, "Update the app"):
//
//   guard                 the run is from main, the environment that holds the key is closed to all but main,
//                         and the latest release is a commit of main. Needs no key
//   key                   checks the environment's secrets and writes the key to ORDEWELL_APP_STORE_KEY_FILE
//   decide                whether this release goes to Apple. Changes nothing, and with CHECK_ONLY sends nothing on
//   send --build <number> waits until Apple has processed that build, opens the version, fills in its page, sends
//                         it to App Review to be released once approved, and reads back what Apple holds
//
// The work at Apple is scripts/app-store.mjs's, which a person runs the same way
// by hand. This script comes from main. The released commit, checked out in
// RELEASE_DIR, is only read here: none of its code runs beside the key.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { changesInTheApp } from './app-store-changes.mjs';
import {
  Stop, UNDER_REVIEW, client, compareVersions, findBuilds, holdsVideo, lastReleased, liveOf, lookAtSubmissions, lookAtVersions, main as appStore, readKey, readPage, saysTheSame,
} from './app-store.mjs';

const ENVIRONMENT = 'app-store';
/** Its secrets, apart in name from those of `testflight`, whose key signs builds and is another one. */
export const SECRETS = ['APP_MANAGER_KEY', 'APP_MANAGER_KEY_ID', 'APP_MANAGER_ISSUER_ID'];
const TESTFLIGHT = 'ios-testflight.yml';
const AGAIN = 'Rerun the failed job: it goes on from there.';
const BY_HAND = 'gh workflow run app-store-update.yml --ref main';

/** What the run was told, by the workflow. */
const setting = (env, name) => {
  if (!env[name]) throw new Stop(`${name} is not set: .github/workflows/app-store-update.yml sets it.`);
  return env[name];
};

function guard({ env, github, git, output, note }) {
  if (env.GITHUB_REF !== 'refs/heads/main') throw new Stop(`An app update starts from main only, not from ${env.GITHUB_REF || 'an unknown ref'}.`);
  // This job is outside the environment, so what it can see, a workflow on any branch can.
  for (const name of SECRETS) {
    if (env[`${name}_IN_REPOSITORY`] === 'true') throw new Stop(`${name} is a secret of the repository or the organization, which a workflow on any branch can read. Delete it there and set it in the environment "${ENVIRONMENT}" alone.`);
  }
  // A job that names a missing environment makes GitHub create it open to every branch, so this asks first.
  let rule;
  try {
    rule = github(`environments/${ENVIRONMENT}`).deployment_branch_policy;
  } catch {
    throw new Stop(`The environment "${ENVIRONMENT}" could not be read. If it does not exist, create it, allow the branch main alone, and give it the secrets ${SECRETS.join(', ')} (ios/README.md).`);
  }
  if (rule?.custom_branch_policies !== true) throw new Stop(`The environment "${ENVIRONMENT}" is not limited to selected branches. Allow the branch main alone (ios/README.md).`);
  const allowed = github(`environments/${ENVIRONMENT}/deployment-branch-policies?per_page=100`).branch_policies.map(({ type, name }) => `${type} ${name}`);
  // Not release tags either: whoever can push a tag could then reach the key.
  if (allowed.join() !== 'branch main') throw new Stop(`The environment "${ENVIRONMENT}" must allow the branch main and nothing else; it allows: ${allowed.join(', ') || 'nothing'}.`);

  // The latest is one whose files are all there (ADR-0065 C11), so nothing of the event that started this is taken on trust.
  const tag = github('releases/latest').tag_name;
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Stop('The latest release has no tag of the form vX.Y.Z.');
  const commit = git('rev-parse', '--verify', `refs/tags/${tag}^{commit}`).trim();
  try {
    git('merge-base', '--is-ancestor', commit, 'HEAD');
  } catch {
    throw new Stop(`The release ${tag} is not a commit of main, so nothing of it is built or sent.`);
  }
  if (`v${JSON.parse(git('show', `${commit}:package.json`)).version}` !== tag) throw new Stop(`The release ${tag} has another version in its package.json.`);
  output('tag', tag);
  output('commit', commit);
  note('notice', `The latest release is ${tag}, ${commit}.`);
}

function writeKey({ env, root }) {
  const missing = SECRETS.filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new Stop(`Missing from the environment "${ENVIRONMENT}": ${missing.join(', ')} (ios/README.md).`);
  // A path or a base64 copy in place of the file's own text is the usual mistake.
  if (!/^-----BEGIN PRIVATE KEY-----[^]+-----END PRIVATE KEY-----$/.test(env.APP_MANAGER_KEY.trim())) throw new Stop('APP_MANAGER_KEY is not the text of a .p8 file, from its BEGIN line to its END line.');
  const file = setting(env, 'ORDEWELL_APP_STORE_KEY_FILE');
  mkdirSync(dirname(file), { mode: 0o700 });
  writeFileSync(file, `${env.APP_MANAGER_KEY.trim()}\n`, { mode: 0o600, flag: 'wx' });
  readKey({ ORDEWELL_APP_STORE_KEY_FILE: file, ORDEWELL_APP_STORE_KEY_ID: env.APP_MANAGER_KEY_ID, ORDEWELL_APP_STORE_ISSUER_ID: env.APP_MANAGER_ISSUER_ID }, root);
}

/** The time a build number is, which scripts/ios-testflight.sh gives it: 20261225.93015 is 09:30:15 UTC. */
function timeOf(build) {
  const [, year, month, day, time] = /^(\d{4})(\d\d)(\d\d)\.(\d{1,6})$/.exec(build) ?? [];
  if (!year) return undefined;
  const [hour, minute, second] = time.padStart(6, '0').match(/../g);
  return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
}

/** The build Apple holds for a version, by its number. */
const buildOf = async (api, version) => (await api.get(`/v1/appStoreVersions/${version.id}/build`)).data?.attributes.version;

/**
 * The commit a version at Apple was built from. A build started by hand is of
 * whatever main was then, and its run says what; every other is of its release.
 */
async function commitOf(api, version, { github, git }) {
  const { versionString } = version.attributes;
  const build = await buildOf(api, version);
  const at = build && timeOf(build);
  if (at) {
    const within = (from, to) => Date.parse(from) <= at && at <= Date.parse(to);
    const runs = github(`actions/workflows/${TESTFLIGHT}/runs?event=workflow_dispatch&branch=main&status=success&per_page=100`).workflow_runs;
    for (const run of runs.filter(({ created_at: from, updated_at: to }) => within(from, to))) {
      // A run may have waited while another built, so it is the job's own time that counts.
      const { jobs } = github(`actions/runs/${run.id}/jobs?per_page=100`);
      if (jobs.some((job) => job.name === 'testflight' && within(job.started_at, job.completed_at))) return run.head_sha;
    }
  }
  try {
    return git('rev-parse', '--verify', `refs/tags/v${versionString}^{commit}`).trim();
  } catch {
    throw new Stop(`Which commit version ${versionString} (build ${build ?? 'unknown'}) was built from is not known: there is no tag v${versionString}, and no run of ${TESTFLIGHT} made it. Send this update by hand (ios/README.md).`);
  }
}

/** What the release would change in the app, beside a version Apple has. */
async function changesSince(api, version, context) {
  const { env, git, release } = context;
  const base = await commitOf(api, version, context);
  const paths = git('diff', '--name-only', '-z', '--no-renames', base, setting(env, 'RELEASE_COMMIT')).split('\0').filter(Boolean);
  if (paths.length === 0) return [];
  try {
    return changesInTheApp(release, paths, git('show', `${base}:package-lock.json`));
  } catch (error) {
    throw new Stop(`What changed in the app could not be told: ${error.message}`);
  }
}

const some = (changes) => `${changes.slice(0, 5).join(', ')}${changes.length > 5 ? ` and ${changes.length - 5} more` : ''}`;

async function decide(context) {
  const { env, root, fetch, git, page: pageRoot, output, note } = context;
  const tag = setting(env, 'RELEASE_TAG');
  const number = tag.slice(1);
  const byHand = env.STARTED_BY === 'workflow_dispatch';
  const daily = env.STARTED_BY === 'schedule';
  const checkOnly = env.CHECK_ONLY === 'true';
  // Without what writes, so a decision cannot.
  const { get, all } = client(readKey(env, root), fetch);
  const api = { get, all };
  /** Red, so that it is seen, but not again every day, nor in a check. */
  const askAPerson = (text) => {
    if (!daily && !checkOnly) throw new Stop(text);
    note('warning', text);
  };
  const { app, version, released, waits } = await lookAtVersions(api);
  const live = liveOf(released);
  const page = readPage(pageRoot);
  if (checkOnly) {
    const looked = waits ?? live;
    note('notice', `A check only: nothing is built or sent, whatever follows.${looked ? ` Version ${looked.attributes.versionString} (${looked.attributes.appVersionState}) ${await holdsVideo(api, looked, page.video) ? 'holds' : 'does not hold'} the video for App Review that is in ios/store.` : ''}`);
  }

  if (waits) {
    const { versionString, appVersionState } = waits.attributes;
    const release = appVersionState === 'PENDING_DEVELOPER_RELEASE' ? ' It is approved, and a person has to release it on the website.' : '';
    const left = `Version ${versionString} is with Apple already (${appVersionState}) and was left alone.${release}`;
    let changes = [];
    let rest;
    try {
      changes = await changesSince(api, waits, context);
      rest = changes.length === 0 ? `The app of ${tag} is the same, so nothing is left to send.` : `The app has changed since: the daily run sends that once ${versionString} is out.`;
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      rest = error.message;
    }
    // Now, while the release is on someone's mind, and not once that version is out.
    if (changes.length > 0 && await saysTheSame(api, page, waits)) {
      return askAPerson(`${left} The app has changed since (${some(changes)}), but ios/store/whats-new.txt still says what ${versionString} says. Write in it what is new and merge that to main: the daily run sends the app once ${versionString} is out.`);
    }
    note(release ? 'warning' : 'notice', `${left} ${rest}`);
    return;
  }

  const last = lastReleased(released);
  if (!live) throw new Stop('Apple has no version of the app in the store to compare with. Send this one by hand (ios/README.md).');
  if (compareVersions(number, last) <= 0) {
    note('notice', `Version ${last} is in the App Store, and the latest release is ${tag}. Nothing was sent.`);
    return;
  }
  const { versionString } = live.attributes;
  const changes = await changesSince(api, live, context);
  if (changes.length === 0) {
    note('notice', `Nothing that goes into the app changed between ${versionString}, which is in the App Store, and ${tag}. Nothing was sent.`);
    return;
  }

  // From here on the app should go, and whatever would stop it later stops it now, before a build is made.
  const { sent } = await lookAtSubmissions(api, app);
  if (sent) return askAPerson(`App Review has an open submission (${sent.attributes.state}). Read what it says in App Store Connect, answer or cancel it there, then: ${BY_HAND}`);
  const state = version?.attributes.appVersionState;
  if (!byHand && /REJECTED|INVALID/.test(state)) return askAPerson(`Version ${version.attributes.versionString} came back from Apple or was withdrawn (${state}), and what to do about that is a person's to decide. Read why in App Store Connect, put it right on main, then: ${BY_HAND}`);
  if (daily && version && version.attributes.versionString !== number) return askAPerson(`Version ${version.attributes.versionString} is open at Apple (${state}), and it is not ${number}, so it was left to whoever works on it. To send ${tag} in its place: ${BY_HAND}`);
  // Then main's page may be the next version's.
  const onMain = env.STARTED_BY !== 'workflow_run' && JSON.parse(git('show', 'HEAD:package.json')).version;
  if (onMain && onMain !== number) return askAPerson(`The app was not sent: main is at ${onMain} and the latest release is ${tag}, so ios/store may already be about ${onMain}. The release of ${onMain} sends the app when it is out.`);
  if (page.problems.length > 0) throw new Stop(`ios/store is not ready: ${page.problems.join('; ')}. Put it right on main, then: ${BY_HAND}`);
  if (await saysTheSame(api, page, live)) {
    return askAPerson(`The app was not sent: it changed since ${versionString} (${some(changes)}), but ios/store/whats-new.txt still says what ${versionString} said. Write in it what is new, and merge that to main: the daily run then sends the app, or at once: ${BY_HAND}`);
  }
  if (checkOnly) return note('notice', `Without the check, the app of ${tag} would go to Apple. Changed since ${versionString}: ${some(changes)}.`);
  output('send', 'true');
  note('notice', `The app of ${tag} goes to Apple. Changed since ${versionString}: ${some(changes)}.`);
}

/** Every half a minute for an hour and a half. Apple takes a few minutes as a rule. */
const PROCESSING = { tries: 180, pause: 30_000 };

async function waitForBuild(api, app, number, { wait, say }) {
  let state;
  for (let tries = 0; tries < PROCESSING.tries; tries++) {
    if (tries > 0) await wait(PROCESSING.pause);
    let found;
    try {
      found = (await findBuilds(api, app, number)).data[0]?.attributes.processingState ?? 'not there yet';
    } catch (error) {
      // Apple or the network, for a moment. A key that is refused stays refused.
      if (error.status !== undefined && error.status < 500 && error.status !== 429) throw error;
      if (error instanceof Stop && error.status === undefined) throw error;
      found = 'not answering';
    }
    if (found !== state) say(`Build ${number}: ${found}`);
    state = found;
    if (state === 'VALID') return;
    if (['FAILED', 'INVALID'].includes(state)) throw new Stop(`Apple could not process build ${number} (${state}): it mails the reason to the account's people. Nothing in the store was touched. Put it right on main; the next release sends the app, or: ${BY_HAND}`);
  }
  throw new Stop(`Apple has not processed build ${number} in ${PROCESSING.tries * PROCESSING.pause / 60_000} minutes (${state}). Nothing in the store was touched. Rerun the failed job later: it waits for the same build.`);
}

async function send(context, number) {
  const { env, root, fetch, github, page, say, wait, note } = context;
  const tag = setting(env, 'RELEASE_TAG');
  const versionString = tag.slice(1);
  const api = client(readKey(env, root), fetch);
  const held = async () => {
    const { waits } = await lookAtVersions(api);
    if (!waits) return undefined;
    const { versionString: version, appVersionState: state, releaseType } = waits.attributes;
    return { version, state, releaseType, build: await buildOf(api, waits) };
  };
  const isOurs = (at) => at?.version === versionString && at.build === number && at.releaseType === 'AFTER_APPROVAL' && UNDER_REVIEW.includes(at.state);
  const done = ({ version, build, state }) => note('notice', `Version ${version}, build ${build}, is with App Review (${state}). Apple releases it once it is approved.`);

  const before = await held();
  // A rerun, after the submission went through and what came next did not.
  if (isOurs(before)) return done(before);
  if (before) throw new Stop(`Version ${before.version} went to Apple while this one was built (${before.state}), so build ${number} was not submitted and nothing was touched. Once that version is out: ${BY_HAND}`);
  const { app, version } = await lookAtVersions(api);
  await waitForBuild(api, app, number, context);
  // An old run started again would put the older app in place of the newer one's open version.
  const { tag_name: latest } = github('releases/latest');
  if (latest !== tag) return note('notice', `${latest} is out since, so build ${number} of ${tag} was not submitted and nothing was touched. The run of ${latest} sends the app, or the daily one.`);

  /** One command of app-store.mjs, as a person gives it. */
  const step = async (left, ...args) => {
    const said = [];
    const code = await appStore({ args: [...args, '--release-after-approval'], env, root: page, version: versionString, fetch, wait, say: (line) => { said.push(line); say(line); } });
    if (code !== 0) throw new Stop(`${args[0]} stopped: ${said.at(-1)} ${left} ${AGAIN}`);
  };
  // One that is open already, by an earlier try or a person, is used: the submission gives it its build's number.
  if (!version) await step('Nothing was submitted, and the version in the store is as it was.', '--new-version');
  const open = `Nothing was submitted: version ${versionString} is open at Apple with its page half filled in at most, and people still get the one in the store.`;
  await step(open, '--upload');
  await step(`Nothing is with App Review unless App Store Connect says so: version ${versionString} is open at Apple, and people still get the one in the store.`, '--submit-for-review', '--build', number);

  // What counts is what Apple holds, which may take it a moment to say.
  let after;
  for (let tries = 0; tries < 10; tries++) {
    if (tries > 0) await wait(15_000);
    after = await held();
    if (isOurs(after)) return done(after);
  }
  throw new Stop(`The submission went through, but App Store Connect says ${after ? `version ${after.version}, build ${after.build}, ${after.state}, ${after.releaseType}` : 'that no version is under review'}. Look at it there. ${AGAIN}`);
}

/** Text for one line of a workflow command. */
const escaped = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

/**
 * Answers the exit code. `root` is main's checkout with its history, `release`
 * the released commit's and `page` the one whose ios/store goes to Apple;
 * `github` reads a path of the repository's API and `git` runs in `root`.
 */
export async function main({
  args, env, root, release = resolve(root, env.RELEASE_DIR || '.'), page = resolve(root, env.PAGE_DIR || env.RELEASE_DIR || '.'),
  github, git, output, summary, fetch = globalThis.fetch, say = console.log, wait = (ms) => new Promise((ended) => { setTimeout(ended, ms); }),
}) {
  const note = (kind, text) => {
    say(`::${kind} title=App Store::${escaped(text)}`);
    summary(text);
  };
  const context = { env, root, release, page, github, git, output, fetch, say, wait, note };
  const [command, flag, number, ...rest] = args;
  try {
    if (command === 'send' && flag === '--build' && /^\d+(\.\d+){0,2}$/.test(number ?? '') && rest.length === 0) await send(context, number);
    else if (args.length === 1 && command === 'guard') guard(context);
    else if (args.length === 1 && command === 'key') writeKey(context);
    else if (args.length === 1 && command === 'decide') await decide(context);
    else throw new Stop('usage: app-store-release.mjs guard | key | decide | send --build 20261225.173015');
    return 0;
  } catch (error) {
    // Anything but our own words may hold a request, and with it the token: its name alone is said.
    note('error', error instanceof Stop ? error.message : `It stopped: ${error.name}${error.cause?.code ? ` (${error.cause.code})` : ''}. ${AGAIN}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const { env } = process;
  const run = (file, args) => {
    try {
      return execFileSync(file, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
    } catch (error) {
      // Neither holds Apple's key: gh has the run's own token, and prints it nowhere.
      throw new Stop(`${file} ${args.join(' ')} failed: ${String(error.stderr ?? '').trim() || error.message}`);
    }
  };
  const append = (file, text) => { if (file) appendFileSync(file, text); };
  process.exitCode = await main({
    args: process.argv.slice(2), env, root,
    github: (path) => JSON.parse(run('gh', ['api', `repos/${env.GITHUB_REPOSITORY}/${path}`])),
    git: (...args) => run('git', args),
    output: (name, value) => append(env.GITHUB_OUTPUT, `${name}=${value}\n`),
    summary: (text) => append(env.GITHUB_STEP_SUMMARY, `${text}\n\n`),
  });
}
