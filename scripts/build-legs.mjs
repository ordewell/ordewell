// Which legs of desktop-build.yml or cli-build.yml an event builds. Neither
// workflow is a required status, and ci.yml already packages the desktop app
// and builds the linux-x64 binary on Linux.
//
// Apple silicon runners are the ones GitHub runs out of: a job that asks for one
// waits about 15 minutes and then fails its run without ever starting. So one is
// asked for only where nothing else gives the same answer:
//   - a pull request that touches packaging builds every leg, a leg with a
//     `pullRequestOs` on that runner instead;
//   - the merge queue builds no macOS leg: the pull request built them;
//   - a push to main builds the macOS legs only when it changes the lockfile.
//     Every release does, so a release's commit gets a real macOS build before
//     its tag, and that build saves the npm cache the new lockfile needs;
//   - the nightly run, a run by hand and a release build every leg as declared.
//
//   node scripts/build-legs.mjs desktop|cli
//
// Reads LEGS (the workflow's every leg, each with its `os`), EVENT, ATTACH,
// BUILD_ALL and BASE (the commit main was at before a push); writes `matrix` to
// GITHUB_OUTPUT.
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedInPullRequest, changedSince } from './change-scope.mjs';

/**
 * What can break packaging: what is installed, how each package is bundled, the
 * packaging config, the scripts that package and check, and the files an
 * artifact ships. Narrower than the workflow's own `paths`, which a source
 * change also matches, so that the `build-all` label still reaches it.
 */
export const PACKAGING_PATHS = {
  desktop: [
    /^(package(-lock)?\.json|\.nvmrc|tsconfig\.json|LICENSE|NOTICE|AUTHORS\.md)$/,
    /^packaging\//,
    /^packages\/(core|ui|web|desktop)\/(package\.json|tsup\.config\.ts|tsconfig[\w.]*\.json)$/,
    /^packages\/desktop\/(electron-builder\.yml|vite\.config\.mts)$/,
    /^packages\/desktop\/(build|resources|scripts)\//,
    /^scripts\/(build-legs|desktop-package-check|generate-third-party-notices|network-retry|npm)\.mjs$/,
    /^\.github\/workflows\/(desktop-build\.yml|verify-release-tag\.mjs)$/,
  ],
  cli: [
    /^(package(-lock)?\.json|\.nvmrc|tsconfig\.json)$/,
    /^packaging\//,
    /^packages\/(cli|core|web)\/(package\.json|tsup\.config\.ts|tsconfig[\w.]*\.json)$/,
    /^packages\/cli\/src\/sea\.ts$/,
    /^scripts\/(sea\/|build-legs\.mjs$)/,
    /^bench\/(live\/(drive-binary|mock-provider|start-mock)|lib\/free-port)\.mjs$/,
    /^\.github\/workflows\/(cli-build\.yml|verify-release-tag\.mjs)$/,
  ],
};

/** The legs ci.yml's own run builds in the merge queue, which every entry gets. */
const BUILT_BY_CI = { desktop: ['ubuntu-latest'], cli: ['linux-x64'] };

/** What names the npm cache, and what every release changes. */
const LOCKFILE = 'package-lock.json';

const isMac = (leg) => leg.os.startsWith('macos');

/** A leg as the matrix takes it, on `os`. */
const legOn = ({ pullRequestOs, ...leg }, os = leg.os) => ({ ...leg, os });

/**
 * The legs of `all` this run builds. `changed` reads what the pull request or the
 * push changed; when it cannot, `warn` says so and the run builds as if packaging
 * and the lockfile had changed. A release (`attach`), a manual run, the nightly one
 * and any event not named here build everything: a release through workflow_call
 * carries its caller's event, a push among them, so `attach` is judged first.
 */
export function buildLegs(workflow, all, { event, attach = false, buildAll = false, changed, warn = () => {} }) {
  const packaging = PACKAGING_PATHS[workflow];
  if (!packaging) throw new Error(`${workflow || 'an unnamed workflow'}: no packaging paths (PACKAGING_PATHS in scripts/build-legs.mjs)`);
  const every = all.map((leg) => legOn(leg));
  if (attach || !['pull_request', 'merge_group', 'push'].includes(event) || (event === 'pull_request' && buildAll)) return every;
  if (event === 'merge_group') return every.filter((leg) => !BUILT_BY_CI[workflow].includes(leg.target ?? leg.os) && !isMac(leg));
  let paths;
  try {
    paths = changed();
  } catch (error) {
    warn(`could not read what changed, so it builds as a packaging change does: ${String(error.message).split('\n')[0]}`);
  }
  if (event === 'push') return !paths || paths.includes(LOCKFILE) ? every.filter(isMac) : [];
  const packages = !paths || paths.some((path) => packaging.some((pattern) => pattern.test(path)));
  return packages ? all.map((leg) => legOn(leg, leg.pullRequestOs)) : [];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ATTACH, BASE, BUILD_ALL, EVENT, GITHUB_OUTPUT, LEGS } = process.env;
  const legs = buildLegs(process.argv[2], JSON.parse(LEGS), {
    event: EVENT,
    attach: ATTACH === 'true',
    buildAll: BUILD_ALL === 'true',
    changed: () => (EVENT === 'pull_request' ? changedInPullRequest() : changedSince(BASE).paths),
    // Only here, where a real run chose: a test's own would be annotated on the run that tests it.
    warn: (message) => console.log(`::warning::${message}`),
  });
  console.log(`Building: ${legs.map((leg) => `${leg.target ?? leg.os} on ${leg.os}`).join(', ') || 'nothing this event owes'}`);
  appendFileSync(GITHUB_OUTPUT, `matrix=${JSON.stringify(legs)}\n`);
}
