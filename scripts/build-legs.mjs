// Which legs of desktop-build.yml or cli-build.yml an event builds. Neither
// workflow is a required status, and ci.yml already packages the desktop app
// and builds the linux-x64 binary on Linux, so a pull request builds here only
// when it touches how that artifact is packaged. The merge queue builds what
// ci.yml does not and a push to main builds macOS, but macOS runners are few,
// so either takes one only when it touches packaging too, and the push not even
// then when the queue's run of the same workflow passed at that exact commit
// (chooseLegs). Each workflow's nightly run builds every leg.
//
//   node scripts/build-legs.mjs desktop|cli
//
// Reads LEGS (the workflow's every leg, each with its `os`), EVENT, REF,
// ATTACH, BUILD_ALL and BASE (what the queue or a push is compared with: the
// branch the queue merges into, the commit main was at), and on a push to main
// GITHUB_SHA, GITHUB_REPOSITORY and GH_TOKEN; writes `matrix`, `seed` (the legs whose npm cache to seed) and
// `proof` (the queue run's URL, or empty) to GITHUB_OUTPUT.
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedInPullRequest, changedSince, listQueueRuns, queueProof, waitingForQueue } from './change-scope.mjs';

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

const isMac = (leg) => leg.os.startsWith('macos');

/**
 * The legs of `all` this run builds. `changed` reads what the pull request, the
 * queue's commit or the push changed; when it cannot, that counts as packaging.
 * A release (`attach`), a manual run, the nightly one and any event not named
 * here build everything: a release through workflow_call carries its caller's
 * event, a push among them, so `attach` is judged first.
 */
export function buildLegs(workflow, all, { event, attach = false, buildAll = false, changed }) {
  const packaging = PACKAGING_PATHS[workflow];
  if (!packaging) throw new Error(`${workflow || 'an unnamed workflow'}: no packaging paths (PACKAGING_PATHS in scripts/build-legs.mjs)`);
  if (attach || !['pull_request', 'merge_group', 'push'].includes(event) || (event === 'pull_request' && buildAll)) return all;
  let packages = true;
  try {
    packages = changed().some((path) => packaging.some((pattern) => pattern.test(path)));
  } catch (error) {
    console.log(`::warning::could not read what changed, so it builds as a packaging change does: ${String(error.message).split('\n')[0]}`);
  }
  if (event === 'pull_request') return packages ? all : [];
  if (event === 'push') return packages ? all.filter(isMac) : [];
  return all.filter((leg) => !BUILT_BY_CI[workflow].includes(leg.target ?? leg.os) && (packages || !isMac(leg)));
}

/** Each build workflow's file, under which the queue's runs of it are listed. */
const WORKFLOW_FILES = { desktop: 'desktop-build.yml', cli: 'cli-build.yml' };

/**
 * What this run builds (`legs`) and seeds (`seed`), and the run it reuses.
 * A push to main (`ref`) of the very commit the merge queue's run of this same
 * workflow passed (`findQueueRuns`) builds nothing: the queue built every leg
 * that push would, at that commit. Its macOS legs only seed main's npm cache,
 * which pull requests and the queue restore and never save. Anything short of
 * finding that run, a failed lookup included, builds what buildLegs says. A
 * push that touches no packaging has no leg to build, so it asks for no run,
 * claims none and seeds nothing: only a packaging change, the lockfile's among
 * them, has a new cache to save.
 */
export function chooseLegs(workflow, all, { event, attach = false, buildAll = false, changed, ref, sha, findQueueRuns }) {
  const legs = buildLegs(workflow, all, { event, attach, buildAll, changed });
  if (attach || event !== 'push' || ref !== 'refs/heads/main' || !findQueueRuns || !legs.length) return { legs, seed: [] };
  const file = WORKFLOW_FILES[workflow];
  const proof = queueProof(sha, findQueueRuns, file);
  if (!proof.url) return { legs, seed: [], reason: `push builds macOS: ${proof.why}` };
  return {
    legs: [],
    seed: all.filter(isMac),
    proof: { url: proof.url, sha },
    reason: `the merge queue's run ${proof.url} of ${file} already built ${sha}: this push only seeds main's macOS npm cache`,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ATTACH, BASE, BUILD_ALL, EVENT, GITHUB_OUTPUT, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_STEP_SUMMARY, LEGS, REF } = process.env;
  const workflow = process.argv[2];
  // As ci.yml's scope job does: the queue's run can be marked complete a little
  // after the queue merges, so an unfinished run or a failed lookup is asked again.
  const findQueueRuns = waitingForQueue((sha) => listQueueRuns(GITHUB_REPOSITORY, WORKFLOW_FILES[workflow], sha), {
    tries: 8,
    workflow: WORKFLOW_FILES[workflow],
    wait: (attempt) => {
      console.log(`The merge queue's run at ${GITHUB_SHA} is unfinished or could not be looked up; asking again in 15s (${attempt} of 7).`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
    },
  });
  const { legs, seed, proof, reason } = chooseLegs(workflow, JSON.parse(LEGS), {
    event: EVENT, attach: ATTACH === 'true', buildAll: BUILD_ALL === 'true',
    changed: () => (EVENT === 'pull_request' ? changedInPullRequest() : changedSince(BASE).paths),
    ref: REF, sha: GITHUB_SHA, findQueueRuns,
  });
  if (reason) console.log(reason);
  console.log(`Building: ${legs.map((leg) => leg.target ?? leg.os).join(', ') || (proof ? 'nothing' : 'nothing, no packaging path changed')}`);
  if (seed.length) console.log(`Seeding the npm cache on: ${seed.map((leg) => leg.target ?? leg.os).join(', ')}`);
  appendFileSync(GITHUB_OUTPUT, `matrix=${JSON.stringify(legs)}\nseed=${JSON.stringify(seed)}\nproof=${proof?.url ?? ''}\n`);
  if (proof && GITHUB_STEP_SUMMARY) {
    appendFileSync(GITHUB_STEP_SUMMARY, `Reused: [the merge queue's ${WORKFLOW_FILES[workflow]} run](${proof.url}) built \`${proof.sha}\`; only the macOS npm cache is seeded.\n`);
  }
}
