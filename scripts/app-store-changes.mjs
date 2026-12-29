// Which changed paths go into the iPhone app: its Swift sources and the wire
// format, as scripts/change-scope.mjs judges them for the ios job, and the
// session page, by following what its first file imports. Core and ui change in
// nearly every release, and only a part of each is in the page.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { lockedVersion, readWorkspaces, selectScope } from './change-scope.mjs';

const PAGE = 'packages/ui/src/phone/main.tsx';
/** How the page is built, beside its sources. */
const BUILT_WITH = ['packages/ui/tsup.phone.config.ts', 'packages/ui/tsconfig.build.json'];
/** tsup.phone.config.ts leaves it out of the page. */
const LEFT_OUT = /\/MermaidDiagram$/;
/** What the ios job reads and the app has not got. */
const NOT_IN_THE_APP = /^ios\/(OrdewellKit\/(Tests|scripts)\/|(.+\/)?\.gitignore$)/;

/** A statement that brings in another file, but one for types alone (`import('x').Name` is one), which is gone once it is built. */
const IMPORT = /(?:^|[\n;])\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s*)?['"]([^'"\n]+)['"]|\bimport\(\s*['"]([^'"\n]+)['"]\s*\)(?!\.[A-Z])|@import\s+(?:url\()?['"]([^'"\n]+)['"]/g;

/** The repository's files the session page is built from, and the npm packages they name, in the checkout at `root`. */
export function pageSources(root) {
  const workspaces = readWorkspaces(root);
  const files = new Set();
  const packages = new Set();
  const waiting = [PAGE];
  const isFile = (path) => /\.\w+$/.test(path) && existsSync(join(root, path));
  while (waiting.length > 0) {
    const file = waiting.pop();
    if (files.has(file)) continue;
    files.add(file);
    for (const [, ...named] of readFileSync(join(root, file), 'utf8').matchAll(IMPORT)) {
      const name = named.find(Boolean);
      if (LEFT_OUT.test(name) || name.startsWith('node:')) continue;
      const workspace = workspaces.find((each) => name === each.name || name.startsWith(`${each.name}/`));
      if (!name.startsWith('.') && !workspace) {
        packages.add(name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'));
        continue;
      }
      // A workspace's `./x` is built from its src/x.ts, as readWorkspaces has it.
      const path = workspace ? `${workspace.dir}/src/${name.slice(workspace.name.length + 1) || 'index'}` : posix.join(posix.dirname(file), name);
      const found = [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`, `${path}/index.tsx`, path.replace(/\.js$/, '.ts')].find(isFile);
      if (!found) throw new Error(`${file} imports ${name}, which scripts/app-store-changes.mjs cannot find`);
      waiting.push(found);
    }
  }
  return { files, packages };
}

/**
 * Those of `paths` that go into the app built from the checkout at `root`, and
 * each npm package of the page whose version moved. `lockBefore` is the text of
 * package-lock.json that `root`'s is compared with.
 */
export function changesInTheApp(root, paths, lockBefore) {
  const workspaces = readWorkspaces(root);
  const page = pageSources(root);
  const native = (path) => /^(ios|protocol)\//.test(path) && !NOT_IN_THE_APP.test(path) && selectScope([path], workspaces).checks.ios;
  const files = paths.filter((path) => native(path) || page.files.has(path) || BUILT_WITH.includes(path));
  const [before, after] = [JSON.parse(lockBefore), JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))];
  const moved = [...page.packages].sort().filter((name) => lockedVersion(before, name) !== lockedVersion(after, name));
  return [...files, ...moved.map((name) => `${name} ${lockedVersion(after, name)}`)];
}
