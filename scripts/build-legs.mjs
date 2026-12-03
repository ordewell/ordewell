// Which legs of desktop-build.yml or cli-build.yml an event builds. Neither
// workflow is a required status, and ci.yml already packages the desktop app
// and builds the linux-x64 binary on Linux, so a pull request builds here only
// when it touches how that artifact is packaged; the merge queue builds what
// ci.yml does not, and a push to main builds macOS.
//
//   node scripts/build-legs.mjs desktop|cli
//
// Reads LEGS (the workflow's every leg, each with its `os`), EVENT, ATTACH and
// BUILD_ALL, and writes `matrix` to GITHUB_OUTPUT.
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedInPullRequest } from './change-scope.mjs';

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

/** The legs ci.yml's own full run builds, which every merge-queue entry gets. */
const BUILT_BY_CI = { desktop: ['ubuntu-latest'], cli: ['linux-x64'] };

const isMac = (leg) => leg.os.startsWith('macos');

/**
 * The legs of `all` this run builds. `changed` reads a pull request's files;
 * when it cannot, the pull request builds everything. A release (`attach`),
 * a manual run and any event not named here build everything too: a release
 * through workflow_call carries its caller's event, a push among them, so
 * `attach` is judged first.
 */
export function buildLegs(workflow, all, { event, attach = false, buildAll = false, changed }) {
  const packaging = PACKAGING_PATHS[workflow];
  if (!packaging) throw new Error(`${workflow || 'an unnamed workflow'}: no packaging paths (PACKAGING_PATHS in scripts/build-legs.mjs)`);
  if (attach) return all;
  if (event === 'push') return all.filter(isMac);
  if (event === 'merge_group') return all.filter((leg) => !BUILT_BY_CI[workflow].includes(leg.target ?? leg.os));
  if (event !== 'pull_request' || buildAll) return all;
  let paths;
  try {
    paths = changed();
  } catch (error) {
    console.log(`::warning::could not read what changed, so every leg builds: ${String(error.message).split('\n')[0]}`);
    return all;
  }
  return paths.some((path) => packaging.some((pattern) => pattern.test(path))) ? all : [];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ATTACH, BUILD_ALL, EVENT, GITHUB_OUTPUT, LEGS } = process.env;
  const legs = buildLegs(process.argv[2], JSON.parse(LEGS), {
    event: EVENT, attach: ATTACH === 'true', buildAll: BUILD_ALL === 'true', changed: () => changedInPullRequest(),
  });
  console.log(`Building: ${legs.map((leg) => leg.target ?? leg.os).join(', ') || 'nothing, no packaging path changed'}`);
  appendFileSync(GITHUB_OUTPUT, `matrix=${JSON.stringify(legs)}\n`);
}
