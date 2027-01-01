import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'path';
import { describe, it, expect } from 'vitest';
import { buildGrepArgs, buildGlobArgs, buildFallbackGrepArgs, globReadings, GREP_PCRE_PROBE_ARGS, grepRegexFromProbe, type GrepRegex, toPosixClasses, filterFallbackByAnchoredInclude, globMatcher, applyHeadLimit, printedRows, formatSearchOutput, searchOutcome } from '../ripgrepArgs';
import { definitionPattern } from '../symbolPatterns';
import { SEARCH_EXCLUSIONS } from '../../interfaces/IFileSystem';

describe('buildGrepArgs', () => {
  it('never caps per file — the old --max-count made a wide search return tens of thousands of rows', () => {
    const { args } = buildGrepArgs('TODO', {}, '/repo');
    expect(args).not.toContain('--max-count');
    expect(args).not.toContain('-m');
  });

  it('carries the row cap out of band so the caller can truncate honestly', () => {
    expect(buildGrepArgs('TODO', {}, '/repo').headLimit).toBe(100);
    expect(buildGrepArgs('TODO', { headLimit: 25 }, '/repo').headLimit).toBe(25);
  });

  it('excludes the same directories glob does, so build output cannot eat the budget', () => {
    const { args } = buildGrepArgs('TODO', {}, '/repo');
    for (const dir of ['node_modules', 'dist', '.ordewell', '.git']) {
      expect(args).toContain(`!**/${dir}/**`);
    }
  });

  it('orders by recency, because with a hard cap what gets dropped is the result quality', () => {
    const { args } = buildGrepArgs('TODO', {}, '/repo');
    expect(args.join(' ')).toContain('--sortr modified');
  });

  it('passes the pattern behind -e and the root behind --, so neither can be read as a flag', () => {
    const { args } = buildGrepArgs('-oh-no', {}, '/repo');
    expect(args[args.indexOf('-e') + 1]).toBe('-oh-no');
    expect(args[args.length - 2]).toBe('--');
    expect(args[args.length - 1]).toBe('/repo');
  });

  it('keeps shell metacharacters literal — args are a list, never an interpolated string', () => {
    const { args } = buildGrepArgs('$(whoami)`id`', {}, '/repo');
    expect(args).toContain('$(whoami)`id`');
  });

  describe('output modes', () => {
    it('content mode returns numbered lines', () => {
      const { args } = buildGrepArgs('TODO', { outputMode: 'content' }, '/repo');
      expect(args).toContain('--line-number');
      expect(args).not.toContain('--files-with-matches');
    });

    it('files mode returns paths only', () => {
      const { args } = buildGrepArgs('TODO', { outputMode: 'files' }, '/repo');
      expect(args).toContain('--files-with-matches');
      expect(args).not.toContain('--line-number');
    });

    it('count mode returns per-file tallies', () => {
      const { args } = buildGrepArgs('TODO', { outputMode: 'count' }, '/repo');
      expect(args).toContain('--count-matches');
    });

    it('applies context only in content mode', () => {
      const content = buildGrepArgs('TODO', { outputMode: 'content', contextBefore: 2, contextAfter: 3 }, '/repo').args;
      expect(content).toContain('--before-context');
      expect(content).toContain('--after-context');

      const files = buildGrepArgs('TODO', { outputMode: 'files', contextBefore: 2 }, '/repo').args;
      expect(files).not.toContain('--before-context');
    });
  });

  it('maps literal and case-insensitive flags', () => {
    const { args } = buildGrepArgs('a(b)', { literal: true, caseInsensitive: true }, '/repo');
    expect(args).toContain('--fixed-strings');
    expect(args).toContain('--ignore-case');
  });

  it('passes an include glob through', () => {
    const { args } = buildGrepArgs('TODO', { include: '*.ts' }, '/repo');
    expect(args[args.indexOf('--glob', args.indexOf('--glob') + 1)]).toBeDefined();
    expect(args).toContain('*.ts');
  });
});

describe('buildGlobArgs', () => {
  it('lists files with the shared exclusions applied', () => {
    const args = buildGlobArgs('src/**/*.ts', '/repo');
    expect(args).toContain('--files');
    expect(args).toContain('src/**/*.ts');
    expect(args).toContain(`!**/${SEARCH_EXCLUSIONS[0]}/**`);
  });

  // ripgrep applies `--glob` last-wins, so the include must precede the
  // exclusions or it would override them and search node_modules/dist.
  it('places the include before the exclusions so negations win', () => {
    const args = buildGlobArgs('*.ts', '/repo');
    const includePos = args.indexOf('*.ts');
    const firstExclusionPos = args.indexOf(`!**/${SEARCH_EXCLUSIONS[0]}/**`);
    expect(includePos).toBeLessThan(firstExclusionPos);
  });
});

describe('a glob that begins with ./', () => {
  it('is anchored the way ripgrep reads it, which matches no path to a ./', () => {
    expect(buildGlobArgs('./src/**/*.ts', '/repo')).toContain('/src/**/*.ts');
    expect(buildGlobArgs('./*.ts', '/repo')).toContain('/*.ts');
    expect(buildGrepArgs('TODO', { include: './src/*.ts' }, '/repo').args).toContain('/src/*.ts');
    expect(buildGrepArgs('TODO', { include: '!./src/*.ts' }, '/repo').args).toContain('!/src/*.ts');
  });

  it('is anchored in the fallback too, however often the ./ is repeated', () => {
    for (const glob of ['./a', '././a']) {
      expect(buildGlobArgs(glob, '/repo')).toContain('/a');
      expect(['a', 'b/a'].filter(globMatcher(glob))).toEqual(['a']);
    }
  });

  it('leaves every other glob as it is', () => {
    for (const glob of ['src/*.ts', '*.ts', '.github/**', '../src/*.ts', '**/./x']) expect(buildGlobArgs(glob, '/repo')).toContain(glob);
  });
});

describe('a glob with brackets', () => {
  const globs = (args: string[]) => args.filter((arg, i) => args[i - 1] === '--glob' && !arg.startsWith('!**/'));

  it('is given as a set and as the name of a route folder', () => {
    expect(globs(buildGlobArgs('app/[id]/page.tsx', '/repo'))).toEqual(['app/[id]/page.tsx', 'app/[[]id[]]/page.tsx']);
    expect(globs(buildGrepArgs('TODO', { include: './[id].tsx' }, '/repo').args)).toEqual(['/[id].tsx', '/[[]id[]].tsx']);
    expect(buildFallbackGrepArgs('TODO', { include: '[id].tsx' }, '/repo')).toEqual(expect.arrayContaining(['--include=[id].tsx', '--include=[[]id[]].tsx']));
  });

  it('is a name alone where ripgrep would refuse the set, and a set alone after a dot', () => {
    expect(globReadings('app/[user-id]/page.tsx')).toEqual(['app/[[]user-id[]]/page.tsx']);
    expect(globReadings('app/[id]/*.[jt]sx')).toEqual(['app/[id]/*.[jt]sx', 'app/[[]id[]]/*.[jt]sx']);
    for (const glob of ['**/*.[jt]s', 'src/**/*.ts', 'app/\\[id\\]/page.tsx']) expect(globReadings(glob)).toEqual([glob]);
  });

  // A `]` first in a set is one of its members, so `[]` and `[!]` open a set that is never closed.
  it('is a name alone where a bracket is never closed', () => {
    expect(globReadings('src/[a')).toEqual(['src/[[]a']);
    expect(globReadings('a[]/[!]/[^]')).toEqual(['a[[][]]/[[]![]]/[[]^[]]']);
    expect(globReadings('[id]/[a')).toEqual(['[[]id[]]/[[]a']);
    for (const set of ['[]]', '[!]]', '[[]', '[!a-z]']) expect(globReadings(`x${set}`)[0]).toBe(`x${set}`);
  });
});

describe('buildGrepArgs include vs exclusions', () => {
  it('places the include before the exclusions so negations win', () => {
    const { args } = buildGrepArgs('TODO', { include: '*.ts' }, '/repo');
    const includePos = args.indexOf('*.ts');
    const firstExclusionPos = args.indexOf(`!**/${SEARCH_EXCLUSIONS[0]}/**`);
    expect(includePos).toBeLessThan(firstExclusionPos);
  });
});

describe('formatSearchOutput with root == /', () => {
  // Stripping a leading slash when the workspace root is `/` would leave the
  // model with `etc/passwd` — unusable as a path for read_file.
  it('does not strip a leading slash when the root is the filesystem root', () => {
    const capped = applyHeadLimit('/etc/passwd:1:hit', 100);
    expect(formatSearchOutput(capped, '/', { emptyMessage: 'none' })).toBe('/etc/passwd:1:hit');
  });
});

describe('formatSearchOutput separator', () => {
  // The prefix was built as `root + '/'`, so on Windows `C:\\repo` produced
  // `C:\\repo/`, matched nothing, and every row stayed absolute — full path
  // length paid on every result of every search.
  it('strips a Windows workspace prefix using the Windows separator', () => {
    const capped = applyHeadLimit('C:\\repo\\src\\a.ts:12:hit', 100);
    expect(formatSearchOutput(capped, 'C:\\repo', { emptyMessage: 'none', sep: '\\' }))
      .toBe('src\\a.ts:12:hit');
  });

  it('still strips a POSIX workspace prefix', () => {
    const capped = applyHeadLimit('/repo/src/a.ts:12:hit', 100);
    expect(formatSearchOutput(capped, '/repo', { emptyMessage: 'none', sep: '/' }))
      .toBe('src/a.ts:12:hit');
  });

  it('does not strip a lone drive root, which has no useful prefix', () => {
    const capped = applyHeadLimit('C:\\x.txt:1:hit', 100);
    expect(formatSearchOutput(capped, 'C:\\', { emptyMessage: 'none', sep: '\\' }))
      .toBe('x.txt:1:hit');
  });
});

describe('buildFallbackGrepArgs', () => {
  it('excludes the same directories as the ripgrep path', () => {
    const args = buildFallbackGrepArgs('TODO', {}, '/repo');
    expect(args).toContain('--exclude-dir=node_modules');
    expect(args).toContain('--exclude-dir=dist');
  });

  it('maps output modes onto POSIX grep flags', () => {
    expect(buildFallbackGrepArgs('TODO', { outputMode: 'files' }, '/repo')).toContain('-l');
    expect(buildFallbackGrepArgs('TODO', { outputMode: 'count' }, '/repo')).toContain('-c');
  });

  it('requests PCRE mode so patterns like find_symbol\'s (?:...) groups actually work', () => {
    // Without -P, GNU grep's BRE/ERE cannot express non-capturing groups: it
    // either errors ("Unmatched \{") or silently treats the pattern's
    // parens/pipes as literal characters and reports a confident empty
    // result — the same class of silent-wrong-answer bug the ADR fixed for
    // --max-count, reopened here for the regex dialect instead.
    expect(buildFallbackGrepArgs('(?:foo|bar)', {}, '/repo')).toContain('-P');
  });

  it('requests enhanced ERE where grep has no -P, so macOS keeps the same patterns', () => {
    const args = buildFallbackGrepArgs('(?:foo|bar)', {}, '/repo', 'ere');
    expect(args).toContain('-E');
    expect(args).not.toContain('-P');
  });

  it('reads -P support from the probe: exit 0 or 1 means it exists, anything else does not', () => {
    expect(grepRegexFromProbe(1)).toBe('pcre');
    expect(grepRegexFromProbe(0)).toBe('pcre');
    expect(grepRegexFromProbe(2)).toBe('ere');
    expect(grepRegexFromProbe(null)).toBe('ere');
  });

  it('does not request -P in literal mode, since -P and -F are mutually exclusive', () => {
    const args = buildFallbackGrepArgs('literal(text)', { literal: true }, '/repo');
    expect(args).toContain('-F');
    expect(args).not.toContain('-P');
  });
});

// Against the host's own grep, on Windows too: Git's splits an unquoted argument at a `\r`.
describe('the grep fallback and `$` at a line end', () => {
  const regexes: GrepRegex[] = grepRegexFromProbe(spawnSync('grep', GREP_PCRE_PROBE_ARGS).status) === 'pcre' ? ['ere', 'pcre'] : ['ere'];

  function linesFound(text: string, pattern: string, regex: GrepRegex): number[] {
    const dir = mkdtempSync(path.join(tmpdir(), 'ordewell-grep-'));
    try {
      writeFileSync(path.join(dir, 'a.txt'), text);
      const run = spawnSync('grep', ['-H', ...buildFallbackGrepArgs(pattern, {}, dir, regex)], { encoding: 'utf8' });
      expect(run.stderr).toBe('');
      return [...run.stdout.matchAll(/:(\d+):/g)].map((match) => Number(match[1]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('has a pattern it widened quoted on Windows, where an unquoted one with a `?` loses its backslashes', () => {
    // A space is what has the argument quoted there.
    for (const regex of ['pcre', 'ere'] as const) expect(buildFallbackGrepArgs('end\\.$', {}, '/repo', regex).at(-2)).toContain(' ');
  });

  it.each(regexes.flatMap((regex) => ['\r\n', '\n'].map((end) => [regex, JSON.stringify(end), end] as const)))('finds the same lines with %s where they end %s', (regex, _shown, end) => {
    // `end;r` is what `end;$` would find too if the `\r` it is widened by lost its backslash.
    const text = ['end;', 'end; more', '', 'cost $5', 'end;r', ''].join(end);
    expect(linesFound(text, 'end;$', regex)).toEqual([1]);
    expect(linesFound(text, '^$', regex)).toEqual([3]);
    expect(linesFound(text, 'more$|5$', regex)).toEqual([2, 4]);
    // An escaped `$`, and one in a class, are the character and not the end.
    expect(linesFound(text, '\\$[0-9]$', regex)).toEqual([4]);
    expect(linesFound(text, '[$]5', regex)).toEqual([4]);
  });

  it.each(regexes)('finds the declarations find_symbol marks, with %s', (regex) => {
    const marked = [['MAX', '#define MAX(a, b)'], ['Inject', 'public @interface Inject {'], ['walk', 'function *walk('],
      ['draw', 'function ui.Button:draw()'], ['orZero', 'fun <T> T?.orZero(): Int = 0'], ['getOrPut', 'fun <K, V> Map<K, V>.getOrPut(key: K): V {']];
    for (const [symbol, line] of marked) {
      expect(linesFound(`${symbol}()\r\n${line}\r\n`, definitionPattern(symbol), regex), line).toEqual([2]);
    }
  });
});

describe('toPosixClasses', () => {
  it('turns class escapes into POSIX classes', () => {
    expect(toPosixClasses('(?:^|[\\s(,;])x')).toBe('(^|[[:space:](,;])x');
    expect(toPosixClasses('[\\w<>\\[\\]*&:.~]+')).toBe('[][:alnum:]_<>*&:.~[]+');
  });

  it('makes a non-capturing group a plain one, which every -E reads', () => {
    expect(toPosixClasses('(?:class|function) (?:a|b)')).toBe('(class|function) (a|b)');
    expect(toPosixClasses('\\(?:x[(?:]')).toBe('\\(?:x[(?:]');
  });

  it('renumbers a backreference past the groups it made, so it names the group it did', () => {
    expect(toPosixClasses('(?:a|b)(c)\\1')).toBe('(a|b)(c)\\2');
    expect(toPosixClasses('(x)(?:y)(z)\\2\\1')).toBe('(x)(y)(z)\\3\\1');
    // An escaped backslash is no backreference.
    expect(toPosixClasses('(?:a)\\\\1')).toBe('(a)\\\\1');
    // A named group captures; a lookbehind does not.
    expect(toPosixClasses('(?<n>a)(?:b)(c)\\2')).toBe('(?<n>a)(b)(c)\\3');
    expect(toPosixClasses('(?<=a)(?:b)(c)\\1')).toBe('(?<=a)(b)(c)\\3');
  });

  it('keeps its non-capturing groups where a renumbered backreference would need \\10, which ERE lacks', () => {
    const pattern = `${'(?:x)'.repeat(5)}${'(y)'.repeat(5)}\\5`;
    expect(toPosixClasses(pattern)).toBe(pattern);
  });

  it('reads a ] first in a class as a member, so the class goes on past it', () => {
    expect(toPosixClasses('[]\\s]')).toBe('[][:space:]]');
    expect(toPosixClasses('[^]\\d]x')).toBe('[^][:digit:]]x');
    // The ( is in the class, so it is no group, and \1 still names (b).
    expect(toPosixClasses('[](](?:a)(b)\\1')).toBe('[](](a)(b)\\2');
    expect(toPosixClasses('[]')).toBe('[]');
  });

  // First in an ERE class, `^` negates it: `[\^a]` became `[^a]`, every character but `a`.
  it('keeps an escaped ^ a member, never first in the class', () => {
    expect(toPosixClasses('[\\^a]')).toBe('[a^]');
    expect(toPosixClasses('[^\\^a]')).toBe('[^a^]');
    expect(toPosixClasses('[\\^]x')).toBe('\\^x');
    expect(toPosixClasses('[\\^\\-]')).toBe('[-^]');
    expect(toPosixClasses('[\\^\\[]')).toBe('[[^]');
  });

  it('leaves escapes outside a class, and an unterminated class, alone', () => {
    expect(toPosixClasses('\\bfoo\\s+bar\\b')).toBe('\\bfoo\\s+bar\\b');
    expect(toPosixClasses('a[\\s')).toBe('a[\\s');
  });

  it('is applied to the ERE fallback only', () => {
    expect(buildFallbackGrepArgs('[\\s]x', {}, '/r', 'ere')).toContain('[[:space:]]x');
    expect(buildFallbackGrepArgs('[\\s]x', {}, '/r', 'pcre')).toContain('[\\s]x');
  });
});

describe('filterFallbackByAnchoredInclude', () => {
  // GNU grep's --include only matches a basename, so callers must strip an
  // anchored `include` before invoking grep and filter its output here instead.
  it('keeps content-mode lines whose path matches the anchored glob', () => {
    const stdout = [
      '/repo/subdir/nested.txt:1:nested content',
      '/repo/other/nested.txt:1:nested content',
    ].join('\n');
    const filtered = filterFallbackByAnchoredInclude(stdout, 'subdir/*.txt', '/repo', 'content');
    expect(filtered).toBe('/repo/subdir/nested.txt:1:nested content');
  });

  it('handles files mode, where the whole line is the path', () => {
    const stdout = '/repo/subdir/nested.txt\n/repo/other/nested.txt';
    const filtered = filterFallbackByAnchoredInclude(stdout, 'subdir/*.txt', '/repo', 'files');
    expect(filtered).toBe('/repo/subdir/nested.txt');
  });

  it('handles count mode, where the count trails the path after a colon', () => {
    const stdout = '/repo/subdir/nested.txt:2\n/repo/other/nested.txt:1';
    const filtered = filterFallbackByAnchoredInclude(stdout, 'subdir/*.txt', '/repo', 'count');
    expect(filtered).toBe('/repo/subdir/nested.txt:2');
  });

  it('matches ** across directory boundaries', () => {
    const stdout = '/repo/a/b/nested.txt:1:hit';
    const filtered = filterFallbackByAnchoredInclude(stdout, '**/*.txt', '/repo', 'content');
    expect(filtered).toBe('/repo/a/b/nested.txt:1:hit');
  });

  // As rg reads it: `**/` may match no directory at all, and `{a,b}` is a choice.
  it('matches **/ across no directory, and {a,b} alternatives', () => {
    const stdout = ['/repo/top.tsx:1:hit', '/repo/src/App.tsx:1:hit', '/repo/src/ui/Button.ts:1:hit', '/repo/src/ui/notes.md:1:hit'].join('\n');
    expect(filterFallbackByAnchoredInclude(stdout, '**/*.tsx', '/repo', 'content')).toBe('/repo/top.tsx:1:hit\n/repo/src/App.tsx:1:hit');
    expect(filterFallbackByAnchoredInclude(stdout, 'src/**/*.{ts,tsx}', '/repo', 'content')).toBe('/repo/src/App.tsx:1:hit\n/repo/src/ui/Button.ts:1:hit');
  });

  it('stays quick on repeated **/', () => {
    const started = performance.now();
    expect(filterFallbackByAnchoredInclude('/repo/' + 'a/'.repeat(16) + 'y:1:hit', '**/'.repeat(16) + 'x', '/repo', 'content')).toBe('');
    expect(filterFallbackByAnchoredInclude('/repo/' + 'a/'.repeat(100) + 'y:1:hit', '**/'.repeat(5) + 'x', '/repo', 'content')).toBe('');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  // Turned into a regex group, an unclosed `{` threw, and the web and VS Code fallbacks call this without a catch.
  it('reads a brace with no partner as text', () => {
    expect(filterFallbackByAnchoredInclude('/repo/src/{a,b:1:hit\n/repo/src/a:1:hit', 'src/{a,b', '/repo', 'content')).toBe('/repo/src/{a,b:1:hit');
  });

  // On Windows grep reports `C:\repo\subdir\nested.txt`, and the glob still says `subdir/*.txt`.
  it('matches a path reported with the host separator', () => {
    const anchor = path.resolve('/repo');
    const hit = `${path.join(anchor, 'subdir', 'nested.txt')}:1:hit`;
    expect(filterFallbackByAnchoredInclude(hit, 'subdir/*.txt', anchor, 'content')).toBe(hit);
  });
});

describe('applyHeadLimit', () => {
  it('caps rows globally and reports the true total', () => {
    const stdout = Array.from({ length: 250 }, (_, i) => `line ${i}`).join('\n');
    const capped = applyHeadLimit(stdout, 100);

    expect(capped.rows).toHaveLength(100);
    expect(capped.total).toBe(250);
    expect(capped.truncated).toBe(true);
  });

  it('does not claim truncation when everything fit', () => {
    const capped = applyHeadLimit('a\nb\nc', 100);
    expect(capped.truncated).toBe(false);
    expect(capped.total).toBe(3);
  });

  it('treats empty output as zero rows rather than one blank row', () => {
    expect(applyHeadLimit('', 100).rows).toEqual([]);
    expect(applyHeadLimit('\n\n', 100).rows).toEqual([]);
  });
});

describe('formatSearchOutput', () => {
  it('makes paths workspace-relative so the model sees the paths it can pass back', () => {
    const capped = applyHeadLimit('/repo/src/a.ts:1:hit', 100);
    expect(formatSearchOutput(capped, '/repo', { emptyMessage: 'none', sep: '/' })).toBe('src/a.ts:1:hit');
  });

  it('strips a Windows root however the search joined it: ripgrep with `\\`, Git for Windows\' grep with `/`', () => {
    const capped = applyHeadLimit('C:\\repo\\src\\a.ts:1:hit\nC:\\repo/src/b.ts:2:hit\nC:\\other\\c.ts:3:hit', 100);
    expect(formatSearchOutput(capped, 'C:\\repo', { emptyMessage: 'none', sep: '\\' })).toBe('src\\a.ts:1:hit\nsrc/b.ts:2:hit\nC:\\other\\c.ts:3:hit');
  });

  it('says so when rows were dropped — a silent cut reads as a complete answer', () => {
    const stdout = Array.from({ length: 5 }, (_, i) => `/repo/f${i}.ts:1:hit`).join('\n');
    const output = formatSearchOutput(applyHeadLimit(stdout, 2), '/repo', { emptyMessage: 'none', hint: 'Narrow it.' });

    expect(output).toContain('showing 2 of 5 results');
    expect(output).toContain('Narrow it.');
  });

  it('returns the caller-supplied empty message rather than an empty string', () => {
    expect(formatSearchOutput(applyHeadLimit('', 100), '/repo', { emptyMessage: 'No matches found.' }))
      .toBe('No matches found.');
  });
});

describe('a search killed at its time limit', () => {
  const stopped = (stdout: string, headLimit = 100) =>
    searchOutcome(applyHeadLimit(printedRows({ stdout, timedOut: true }), headLimit, true), '/repo', { emptyMessage: 'No matches found.', hint: 'Narrow it.', sep: '/' });

  it('is a failed search when it found nothing yet, never "no matches"', () => {
    const outcome = stopped('');
    expect(outcome.success).toBe(false);
    expect(outcome.output).not.toContain('No matches');
    expect(outcome.output).toMatch(/time limit.*Narrow it\.$/);
  });

  it('keeps the rows it printed whole, and says there may be more', () => {
    const outcome = stopped('/repo/a.ts\n/repo/src/b.ts\n/repo/src/half-a-na');
    expect(outcome).toMatchObject({ success: true, truncated: true });
    expect(outcome.output.split('\n').slice(0, 3)).toEqual(['a.ts', 'src/b.ts', '']);
    expect(outcome.output).toContain('showing 2 of 2 results found before the search was stopped at its time limit; there may be more. Narrow it.');
  });

  it('changes nothing for a search that finished, its last row without a line break too', () => {
    const finished = { stdout: '/repo/a.ts\n/repo/b.ts', timedOut: false };
    expect(searchOutcome(applyHeadLimit(printedRows(finished), 100, false), '/repo', { emptyMessage: 'none', sep: '/' }))
      .toEqual({ success: true, output: 'a.ts\nb.ts', truncated: false });
    expect(searchOutcome(applyHeadLimit('', 100), '/repo', { emptyMessage: 'none' })).toEqual({ success: true, output: 'none', truncated: false });
  });
});
