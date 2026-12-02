/**
 * Which of a set of paths a task's brief names.
 *
 * A path is named only when the brief spells it out: its full repo-relative
 * path, or its workspace-relative one (`<repoDir>/<path>`), or a folder that
 * holds it, written as a path or with a trailing `/**` (any depth) or `/*`
 * (one level). A word with no `/` in it names only the file of that name at
 * the repository's root, never a nested one nor a folder: `.mcp.json` or
 * `README.md` names the root file, so `a.ts` names no `src/a.ts` and `src`
 * nothing under `src/`. `./README.md` names the root file too.
 *
 * It reads mentions, not intent: "do not edit CHANGELOG.md/x" names that path
 * as surely as "edit" would.
 */

export interface BriefText {
  title: string;
  description: string;
  prompt: string;
}

export interface BriefNames {
  /** The given paths the brief names, in the order and spelling given. */
  named: string[];
  unnamed: string[];
}

export interface BriefNamesOptions {
  /**
   * The repository's folder, relative to the workspace root, so that a brief
   * naming `<repoDir>/<path>` names `<path>`. Omitted, empty or `.` when the
   * repository is the workspace.
   */
  repoDir?: string;
}

/** What one mention in the brief covers. */
interface Mention {
  path: string;
  /** `path` is a folder; `deep` when it covers every level below it, not only the first. */
  folder?: { deep: boolean };
  /** A word with no `/`: it names the root file of that name and nothing else. */
  bare?: boolean;
}

export function briefNamesPaths(brief: BriefText, paths: readonly string[], options: BriefNamesOptions = {}): BriefNames {
  const mentions = [brief.title, brief.description, brief.prompt].flatMap(mentionsIn);
  const repoDir = normalise(options.repoDir ?? '').replace(/\/+$/, '');
  const result: BriefNames = { named: [], unnamed: [] };
  for (const given of paths) {
    const p = normalise(given);
    const spellings = repoDir === '' || repoDir === '.' ? [p] : [p, `${repoDir}/${p}`];
    const isNamed = p !== '' && spellings.some((s) => mentions.some((m) => covers(m, s)));
    (isNamed ? result.named : result.unnamed).push(given);
  }
  return result;
}

function covers(mention: Mention, p: string): boolean {
  if (mention.bare) return mention.path === p;
  // Written without a trailing slash, a mention is the file itself or a folder holding it.
  if (!mention.folder) return mention.path === p || p.startsWith(`${mention.path}/`);
  if (!p.startsWith(`${mention.path}/`)) return false;
  return mention.folder.deep || !p.slice(mention.path.length + 1).includes('/');
}

function normalise(p: string): string {
  let out = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  while (out.startsWith('./')) out = out.slice(2);
  return out;
}

/** Quotes, brackets and list punctuation end a mention; a path holds none of them in a brief. */
const SEPARATORS = /[\s`'"()[\]<>{},;|]+/;

function mentionsIn(text: string): Mention[] {
  const out: Mention[] = [];
  for (const raw of text.split(SEPARATORS)) {
    // `a.ts:42:7` points into the file; a sentence's last mark is not part of the path.
    const word = raw.replace(/(?::\d+){1,2}$/, '').replace(/[.:!?]+$/, '');
    const m = mention(word);
    if (m) out.push(m);
  }
  return out;
}

function mention(word: string): Mention | undefined {
  const spelled = word.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (spelled.startsWith('/')) return undefined;
  if (!spelled.includes('/')) {
    if (spelled === '' || spelled === '.' || spelled === '..' || /[*?]/.test(spelled)) return undefined;
    return { path: spelled, bare: true };
  }
  let p = normalise(spelled);
  let folder: Mention['folder'];
  if (p.endsWith('/**')) { p = p.slice(0, -3); folder = { deep: true }; }
  else if (p.endsWith('/*')) { p = p.slice(0, -2); folder = { deep: false }; }
  else if (p.endsWith('/')) { p = p.slice(0, -1); folder = { deep: true }; }
  if (p === '' || /[*?]/.test(p)) return undefined;
  // `a/../b` and `a/./b` are not how the path is spelled anywhere it is listed.
  if (p.split('/').some((s) => s === '..' || s === '.' || s === '')) return undefined;
  return folder ? { path: p, folder } : { path: p };
}
