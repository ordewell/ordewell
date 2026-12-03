// Which legs of desktop-build.yml or cli-build.yml an event builds. Neither
// workflow is a required status, and macOS runners are the slowest to get, so a
// pull request waits for one only when it touches how that artifact is
// packaged; the merge queue and main build macOS on the merged commit.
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
 * What can break packaging on macOS alone: what is installed, how each package
 * is bundled, the packaging config and scripts, and the files an artifact
 * ships. Narrower than the workflow's own `paths`, which a source change also
 * matches; Linux and Windows still build for those.
 */
export const MACOS_PATHS = {
  desktop: [
    /^(package(-lock)?\.json|\.nvmrc|LICENSE|NOTICE|AUTHORS\.md)$/,
    /^packages\/(core|ui|web|desktop)\/(package\.json|tsup\.config\.ts)$/,
    /^packages\/desktop\/(electron-builder\.yml|vite\.config\.mts)$/,
    /^packages\/desktop\/(build|resources|scripts)\//,
    /^scripts\/(build-legs|desktop-package-check|generate-third-party-notices)\.mjs$/,
    /^\.github\/workflows\/(desktop-build\.yml|verify-release-tag\.mjs)$/,
  ],
  cli: [
    /^(package(-lock)?\.json|\.nvmrc)$/,
    /^packages\/(cli|core|web)\/(package\.json|tsup\.config\.ts)$/,
    /^(scripts|packaging)\/sea\//,
    /^bench\/live\/(drive-binary|mock-provider)\.mjs$/,
    /^scripts\/build-legs\.mjs$/,
    /^\.github\/workflows\/(cli-build\.yml|verify-release-tag\.mjs)$/,
  ],
};

const isMac = (leg) => leg.os.startsWith('macos');

/**
 * The legs of `all` this run builds. `changed` reads a pull request's files;
 * when it cannot, the pull request builds everything. A release (`attach`),
 * a manual run and any event not named here build everything too: a release
 * through workflow_call carries its caller's event, a push among them, so
 * `attach` is judged first.
 */
export function buildLegs(workflow, all, { event, attach = false, buildAll = false, changed }) {
  const owed = MACOS_PATHS[workflow];
  if (!owed) throw new Error(`${workflow || 'an unnamed workflow'}: no macOS paths (MACOS_PATHS in scripts/build-legs.mjs)`);
  if (attach) return all;
  if (event === 'push' || event === 'merge_group') return all.filter(isMac);
  if (event !== 'pull_request' || buildAll) return all;
  let paths;
  try {
    paths = changed();
  } catch (error) {
    console.log(`::warning::could not read what changed, so every leg builds: ${String(error.message).split('\n')[0]}`);
    return all;
  }
  if (paths.some((path) => owed.some((pattern) => pattern.test(path)))) return all;
  return all.filter((leg) => !isMac(leg));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ATTACH, BUILD_ALL, EVENT, GITHUB_OUTPUT, LEGS } = process.env;
  const legs = buildLegs(process.argv[2], JSON.parse(LEGS), {
    event: EVENT, attach: ATTACH === 'true', buildAll: BUILD_ALL === 'true', changed: () => changedInPullRequest(),
  });
  console.log(`Building: ${legs.map((leg) => leg.target ?? leg.os).join(', ')}`);
  appendFileSync(GITHUB_OUTPUT, `matrix=${JSON.stringify(legs)}\n`);
}
