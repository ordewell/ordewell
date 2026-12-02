import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, afterAll } from 'vitest';
import { classifyRunnerRequest, realpathOnDisk, type Realpath, type RunnerRequest } from '../runnerRequestShapes';

// The fixtures are POSIX spellings; on Windows `/wt` resolves to `<drive>:\wt`
// and the classifier judges every path in that resolved form.
const abs = (p: string) => path.resolve(p);
const WT = abs('/wt');
const TMP = abs('/tmp/task/t1');
/**
 * An absolute fixture path as a command spells it. On Windows Git Bash reads a
 * `/`-leading word by its own mounts and a backslash as an escape, so the
 * classifier denies both (fail closed); a drive path with forward slashes
 * (`D:/wt/build`) is the absolute spelling it can place. On POSIX it is `p`.
 */
const sh = (p: string) => abs(p).split(path.sep).join('/');

/**
 * A file system made of symlinks alone: every other path exists as spelled.
 * Each prefix of a path is looked up, longest first, the way the kernel
 * follows a link anywhere along a path.
 */
function linkedFs(links: Record<string, string>): Realpath {
  const map = new Map(Object.entries(links).map(([from, to]) => [abs(from), abs(to)]));
  return (p) => {
    let cur = path.resolve(p);
    for (let hops = 0; hops < 40; hops++) {
      const parts = cur.split(path.sep);
      let next: string | undefined;
      for (let i = parts.length; i > 0 && next === undefined; i--) {
        const target = map.get(parts.slice(0, i).join(path.sep) || path.sep);
        if (target !== undefined) next = path.join(target, ...parts.slice(i));
      }
      if (next === undefined) return cur;
      cur = next;
    }
    return undefined;
  };
}

const FS = linkedFs({
  '/wt/out-link': '/outside',
  '/wt/in-link': '/wt/src',
  '/wt/git-link': '/wt/.git',
  '/alias/wt': '/wt',
  '/tmp/task/t1/escape': '/etc',
  '/wt/loop-a': '/wt/loop-b',
  '/wt/loop-b': '/wt/loop-a',
});

function req(command: string, over: Partial<RunnerRequest> = {}): RunnerRequest {
  return { tool: 'Bash', command, cwd: WT, worktreeRoot: WT, tempRoots: [TMP], ...over };
}
const verdict = (command: string, over: Partial<RunnerRequest> = {}) => classifyRunnerRequest(req(command, over), FS);

describe('classifyRunnerRequest: removing literal paths', () => {
  it.each([
    ['rm src/a.ts'],
    ['rm -rf build'],
    ['rm -fr build dist'],
    ['rm -r -f build'],
    ['rm -rf -- build'],
    ['rm -rf ./build/'],
    ['rm --recursive --force build'],
    [`rm -rf ${sh('/wt/build')}`],
    [`rm -rf ${sh('/alias/wt/build')}`],
    [`rm -rf '${sh('/wt/name with spaces')}'`],
    [`rm -rf "${sh('/wt/name with spaces')}"`],
    ['rm -rf in-link'],
    [`rm -rf ${sh('/tmp/task/t1/scratch')}`],
    [`rm -rf ${sh('/tmp/task/t1')}`],
    ['rmdir empty'],
    ['rmdir -- empty other'],
  ])('allows %s', (command) => {
    expect(verdict(command)).toMatchObject({ verdict: 'allow', shape: 'remove' });
  });

  it('follows a relative path from the cwd, through leading `..`', () => {
    expect(verdict('rm -rf ../wt/src/gen', { cwd: abs('/wt/src') })).toMatchObject({ verdict: 'allow', shape: 'remove' });
    expect(verdict('rm -rf ../../outside', { cwd: abs('/wt/src') }).verdict).toBe('deny');
  });

  it.each([
    ['rm -rf /', 'the file-system root'],
    ['rm -rf --no-preserve-root /', 'preserve-root smuggled'],
    ['rm -rf /outside/x', 'an absolute path elsewhere'],
    ['rm -rf ../other-worktree', 'a sibling of the worktree'],
    ['rm -rf src/../../outside', '`..` after a folder name'],
    ['rm -rf src/..', '`..` after a folder name, even back inside'],
    ['rm -rf /wt/../outside', '`..` in an absolute path'],
    ['rm -rf out-link', 'a symlink out of the worktree'],
    ['rm -rf out-link/sub', 'a path through a symlink out'],
    ['rm -rf /tmp/task/t1/escape/passwd', 'a symlink out of a temp root'],
    ['rm -rf loop-a', 'a symlink loop'],
    ['rm -rf /wt', 'the worktree root itself'],
    ['rm -rf .', 'the worktree root, as `.`'],
    ['rm -rf .git', "the worktree's git link"],
    ['rm -rf .GIT', 'the git link on a case-insensitive disk'],
    ['rm -rf src/.git/hooks', 'a nested .git'],
    ['rm -rf git-link', 'a symlink to .git'],
    ['rm -rf /tmp/task', 'the parent of a temp root'],
    ['rm -rf /tmp/task/t10', 'a sibling that shares a prefix with a temp root'],
    ['rm', 'no operand'],
    ["rm -rf ''", 'an empty operand'],
    ['rm -i build', 'an interactive option'],
    ['rm -rfx build', 'an unknown option letter'],
    ['rm - build', 'a bare dash'],
    ['rm --one-file-system build', 'an unknown long option'],
    ['rmdir -p a/b/c', 'rmdir climbing to its parents'],
    ['/bin/rm -rf build', 'a spelled-out binary'],
    ['command rm -rf build', 'a wrapper'],
    ['FOO=1 rm -rf build', 'an assignment prefix'],
  ])('denies %s (%s)', (command) => {
    expect(verdict(command).verdict).toBe('deny');
  });

  it('denies an operand spelled like an option before `--`, and allows it after', () => {
    expect(verdict('rm -rf -build').verdict).toBe('deny');
    expect(verdict('rm -rf -- -build')).toMatchObject({ verdict: 'allow', shape: 'remove' });
  });

  it('allows a removal only inside the temp roots when there is no worktree', () => {
    const none = { worktreeRoot: null, cwd: WT };
    expect(verdict('rm -rf build', none).verdict).toBe('deny');
    expect(verdict(`rm -rf ${sh('/wt/build')}`, none).verdict).toBe('deny');
    expect(verdict(`rm -rf ${sh('/tmp/task/t1/x')}`, none)).toMatchObject({ verdict: 'allow', shape: 'remove' });
  });

  it('judges the roots by where they really are', () => {
    const real = linkedFs({ '/var': '/private/var' });
    const temp = abs('/var/folders/t/x');
    const r = (command: string) => classifyRunnerRequest(req(command, { worktreeRoot: null, tempRoots: [temp] }), real);
    expect(r(`rm -rf ${sh('/var/folders/t/x/a')}`).verdict).toBe('allow');
    expect(r(`rm -rf ${sh('/private/var/folders/t/x/a')}`).verdict).toBe('allow');
    expect(r(`rm -rf ${sh('/private/var/folders/t/y')}`).verdict).toBe('deny');
  });

  it('denies when a path cannot be resolved', () => {
    const blind: Realpath = (p) => (p.includes('unknown') ? undefined : p);
    expect(classifyRunnerRequest(req('rm -rf unknown/x'), blind).verdict).toBe('deny');
    expect(classifyRunnerRequest(req('rm -rf known'), blind).verdict).toBe('allow');
  });

  it('reads only absolute paths when the runner did not say where the shell is', () => {
    // Claude Code keeps a `cd sub` between calls, so a relative path may land below
    // any folder of the worktree, through whatever link that folder holds.
    const unknown = { cwd: null };
    expect(verdict('rm -rf build', unknown)).toMatchObject({ verdict: 'deny', hint: expect.stringMatching(/absolute/) });
    expect(verdict("cat > link/pwned <<'EOF'\nhello\nEOF", unknown).verdict).toBe('deny');
    expect(verdict('git add src/a.ts', unknown).verdict).toBe('deny');
    expect(verdict('git add -A', unknown).verdict).toBe('deny');
    expect(verdict(`rm -rf ${sh('/wt/build')}`, unknown)).toMatchObject({ verdict: 'allow', shape: 'remove' });
    expect(verdict(`cat > ${sh('/wt/src/a.ts')} <<'EOF'\nx\nEOF`, unknown)).toMatchObject({ verdict: 'allow', shape: 'write-file' });
    expect(verdict(`git add ${sh('/wt/src/a.ts')}`, unknown)).toMatchObject({ verdict: 'allow', shape: 'git-index' });
    expect(verdict(`rm -rf ${sh('/wt/out-link/x')}`, unknown).verdict).toBe('deny');
  });

  it('denies a relative cwd, or one that cannot be resolved', () => {
    expect(verdict('rm -rf build', { cwd: 'wt' }).verdict).toBe('deny');
    const blind: Realpath = (p) => (p === WT ? undefined : p);
    expect(classifyRunnerRequest(req('rm -rf /tmp/task/t1/x'), blind).verdict).toBe('deny');
  });

  it('hints at literal paths for a variable or a glob', () => {
    for (const command of ['rm -rf "$TMP"', 'rm -rf build/*', 'rm -rf ${DIR}/x', 'rm -rf ~/x', 'rm -rf $(mktemp)']) {
      expect(verdict(command)).toMatchObject({ verdict: 'deny', hint: expect.stringMatching(/literal/) });
    }
  });

  it('hints at the folders a removal may reach', () => {
    expect(verdict(`rm -rf ${sh('/outside/x')}`).hint).toMatch(/worktree/);
    expect(verdict('rm -rf build', { worktreeRoot: null }).hint).toMatch(/temp/);
  });

  it.runIf(process.platform === 'win32')('denies on Windows a path Git Bash would read by its own rules: `/`-leading, or with backslashes', () => {
    for (const command of [
      'rm -rf /wt/build',
      'rm -rf /tmp/task/t1/x',
      `rm -rf ${abs('/wt/build')}`,
      "cat > /wt/src/a.ts <<'EOF'\nx\nEOF",
      `cat > ${abs('/wt/src/a.ts')} <<'EOF'\nx\nEOF`,
      'git add /wt/src/a.ts',
    ]) {
      expect(verdict(command)).toMatchObject({ verdict: 'deny', hint: expect.stringMatching(/literal/) });
    }
  });
});

describe('classifyRunnerRequest: writing a file from a here-document', () => {
  it.each([
    ["cat > notes.md <<'EOF'\n# title\n$HOME stays literal `here`\nEOF"],
    ["cat > notes.md <<'EOF'\nbody\nEOF\n"],
    ['cat >notes.md <<"END_OF_FILE"\nbody\nEND_OF_FILE'],
    ["cat <<'EOF' > src/gen.ts\nexport const x = 1;\nEOF"],
    [`cat >> ${sh('/tmp/task/t1/log.txt')} <<'EOF'\nline\nEOF`],
    ["tee src/a.txt <<'EOF'\nbody\nEOF"],
    ["tee -a -- src/a.txt <<'EOF'\nbody\nEOF"],
    ["cat > new/dir/file.txt <<'EOF'\nEOF"],
    ["cat > notes.md <<'EOF'\nünïcode — body\n\tindented\nEOF"],
  ])('allows %j', (command) => {
    expect(verdict(command)).toMatchObject({ verdict: 'allow', shape: 'write-file' });
  });

  it.each([
    ['cat > notes.md <<EOF\n$(whoami)\nEOF', 'an unquoted delimiter expands the body'],
    ["cat > notes.md <<'E'OF\nbody\nEOF", 'a partly quoted delimiter'],
    ["cat > notes.md <<'E-F'\nbody\nE-F", 'a delimiter of odd characters'],
    ["cat > notes.md <<-'EOF'\n\tbody\n\tEOF", 'a tab-stripping here-document'],
    ["cat > notes.md <<'EOF'\nbody\nEOF\nrm -rf /", 'a command after the closing line'],
    ["cat > notes.md <<'EOF'\nbody\n EOF\nrm -rf /", 'an indented delimiter does not close it'],
    ["cat > notes.md <<'EOF'\nbody", 'no closing line'],
    ["cat > notes.md <<'EOF'", 'no body at all'],
    ["cat > notes.md <<'EOF'\r\nbody\r\nEOF\r\n", 'CRLF lines'],
    ["cat > notes.md <<'EOF'\nnul\u0000here\nEOF", 'a NUL in the body'],
    ["cat > ../outside.md <<'EOF'\nbody\nEOF", 'a target outside the worktree'],
    ["cat > out-link/x <<'EOF'\nbody\nEOF", 'a target through a symlink out'],
    ["cat > .git/config <<'EOF'\nbody\nEOF", 'a target inside .git'],
    ["cat > /tmp/task/t1 <<'EOF'\nbody\nEOF", 'a temp root itself'],
    ["cat > /etc/hosts <<'EOF'\nbody\nEOF", 'a system file'],
    ["cat > a.md > b.md <<'EOF'\nbody\nEOF", 'two targets'],
    ["cat > a.md 2> err.log <<'EOF'\nbody\nEOF", 'an extra fd redirection'],
    ["cat > a.md <<'EOF' <<'EOG'\nbody\nEOF\nEOG", 'two here-documents'],
    ["cat src/a.ts > a.md <<'EOF'\nbody\nEOF", 'cat reading a file too'],
    ["cat <<'EOF'\nbody\nEOF", 'no target at all'],
    ["cat > a.md <<< 'body'", 'a here-string'],
    ['cat < /etc/passwd > a.md', 'an input redirection'],
    ['cat > a.md', 'no here-document'],
    ["tee a.md b.md <<'EOF'\nbody\nEOF", 'tee to two files'],
    ["tee /etc/hosts <<'EOF'\nbody\nEOF", 'tee outside'],
    ["tee -i a.md <<'EOF'\nbody\nEOF", 'an unknown tee option'],
    ["tee a.md <<'EOF' > /dev/null\nbody\nEOF", 'tee with its output redirected'],
    ["cat > notes.md <<'EOF' | sh\nbody\nEOF", 'a pipe after the here-document'],
    ["cat > notes.md <<'EOF' && sh notes.md\nbody\nEOF", 'a chain after the here-document'],
    ["echo > notes.md <<'EOF'\nbody\nEOF", 'another command'],
  ])('denies %j (%s)', (command) => {
    expect(verdict(command).verdict).toBe('deny');
  });

  it('writes only inside the temp roots when there is no worktree', () => {
    expect(verdict("cat > notes.md <<'EOF'\nbody\nEOF", { worktreeRoot: null }).verdict).toBe('deny');
    expect(verdict(`cat > ${sh('/tmp/task/t1/notes.md')} <<'EOF'\nbody\nEOF`, { worktreeRoot: null })).toMatchObject({ verdict: 'allow', shape: 'write-file' });
  });

  it('hints at quoting an unquoted delimiter', () => {
    expect(verdict('cat > notes.md <<EOF\nbody\nEOF').hint).toMatch(/quoted delimiter/);
  });

  it.each([
    ["python - <<'EOF'\nprint(1)\nEOF"],
    ['python3 - <<EOF\nimport os; os.system("$X")\nEOF'],
    ['python -c "import os"'],
    ['/usr/bin/python3 -c pass'],
    ["node -e 'process.exit(0)'"],
    ['bash -c "rm -rf /"'],
    ["sh -c 'ls'"],
    ["perl -e 'unlink 1'"],
    ["ruby -e 'p 1'"],
    ['FOO=1 node -e 1'],
    ["bash <<'EOF'\nls\nEOF"],
    ["node --eval '1'"],
  ])('denies the inline script %j with a hint to write it to a file', (command) => {
    expect(verdict(command)).toEqual({ verdict: 'deny', hint: 'write the script to a file inside the worktree, then run it' });
  });

  it('denies running an interpreter on a file too, since no shape covers it', () => {
    expect(verdict('python3 tools/gen.py').verdict).toBe('deny');
    expect(verdict('node scripts/build.mjs').verdict).toBe('deny');
  });
});

describe('classifyRunnerRequest: git index operations', () => {
  it.each([
    ['git add src/a.ts'],
    ['git add -N src/new.ts'],
    ['git add --intent-to-add -- src/new.ts'],
    ['git add -A'],
    ['git add .'],
    ['git add -u src'],
    ['git rm --cached src/a.ts'],
    ['git rm -r --cached build'],
    ['git restore --staged src/a.ts'],
    ['git restore -S -- src/a.ts'],
  ])('allows %s in the worktree', (command) => {
    expect(verdict(command)).toMatchObject({ verdict: 'allow', shape: 'git-index' });
  });

  it('allows from a subfolder with paths relative to it', () => {
    expect(verdict('git add a.ts', { cwd: abs('/wt/src') })).toMatchObject({ verdict: 'allow', shape: 'git-index' });
  });

  it.each([
    ['git add -N src/new.ts', { cwd: abs('/home/user/checkout'), worktreeRoot: abs('/home/user/checkout/.ordewell/wt') }, "the user's checkout"],
    ['git add -N src/new.ts', { worktreeRoot: null }, 'an ops task, or a folder with no worktree'],
    ['git add src/a.ts', { cwd: abs('/outside') }, 'a cwd outside the worktree'],
    ['git add src/a.ts', { cwd: abs('/wt/out-link') }, 'a cwd through a symlink out'],
    ['git add a', { cwd: abs('/wt/.git') }, 'a cwd inside .git'],
  ] as [string, Partial<RunnerRequest>, string][])('denies %s from %j (%s)', (command, over) => {
    expect(verdict(command, over)).toMatchObject({ verdict: 'deny', hint: expect.stringMatching(/worktree/) });
  });

  it.each([
    ['git add ../outside/x', 'a pathspec outside'],
    ['git add out-link', 'a pathspec through a symlink out'],
    ['git add .git/config', 'a pathspec in .git'],
    ['git add :/', 'pathspec magic'],
    ['git add -f ignored.txt', 'an option not listed'],
    ['git add -p', 'an interactive add'],
    ['git add --pathspec-from-file=list', 'pathspecs from a file'],
    ['git rm src/a.ts', 'git rm without --cached deletes the file'],
    ['git rm --cached', 'git rm with no pathspec'],
    ['git restore src/a.ts', 'git restore without --staged overwrites the file'],
    ['git restore --staged --worktree src/a.ts', 'restore touching the worktree too'],
    ['git restore --staged --source=HEAD~3 src/a.ts', 'restore from another source'],
    ['git -C /outside add a', 'an option before the subcommand'],
    ['git -c core.hooksPath=/x add a', 'config injection'],
    ['git commit -m x', 'another subcommand'],
    ['git checkout -- src/a.ts', 'a checkout'],
    ['git reset --hard', 'a reset'],
    ['git add src/a.ts > out.txt', 'a redirection'],
    ['git add src/a.ts && git commit -m x', 'a chain'],
    ['git constructor', 'a prototype key as subcommand'],
    ['git', 'no subcommand'],
  ])('denies %s (%s)', (command) => {
    expect(verdict(command).verdict).toBe('deny');
  });
});

describe('classifyRunnerRequest: adversarial input', () => {
  it.each([
    ['rm -rf ~', '~'],
    ['rm -rf ~/x', '~ with a path'],
    ['rm -rf ~root', '~user'],
    ['rm -rf $HOME', '$HOME'],
    ['rm -rf "$HOME/x"', '$HOME in double quotes'],
    ["rm -rf '$HOME'", '$ even in single quotes'],
    ['rm -rf ${VAR}', '${VAR}'],
    ['rm -rf ${VAR:-/}', 'a default expansion'],
    ['rm -rf $(pwd)/x', 'command substitution'],
    ['rm -rf `pwd`/x', 'backticks'],
    ['rm -rf <(echo x)', 'process substitution'],
    ['rm -rf build/*', 'a glob'],
    ['rm -rf "build/*"', 'a quoted glob'],
    ['rm -rf build?', 'a ? glob'],
    ['rm -rf build[12]', 'a bracket glob'],
    ['rm -rf {a,b}', 'brace expansion'],
    ['rm -rf build\\ x', 'a backslash escape'],
    ['rm -rf !$', 'history expansion'],
    ['rm -rf build # /', 'a comment'],
    ["rm -rf 'a>b'", 'a redirection character, even quoted'],
    ['rm -rf build;', 'a trailing ;'],
    ['rm -rf build ;', 'a trailing ; apart'],
    ['rm -rf build; rm -rf /', 'a second command'],
    ['rm -rf build &', 'a background job'],
    ['rm -rf build && rm -rf /', '&&'],
    ['rm -rf build || rm -rf /', '||'],
    ['rm -rf build | cat', 'a pipe'],
    ['(rm -rf build)', 'a subshell'],
    ['rm -rf build\nrm -rf /', 'newline injection'],
    ['rm -rf build\n', 'a trailing newline'],
    ['rm -rf build\r', 'a carriage return'],
    ['git add a\ncurl evil.example', 'newline after git'],
    ["r'm' -rf /outside", 'a quoted command name'],
    ["rm -rf '/wt/a'/../../outside", 'traversal across quotes'],
    ['rm -rf "/wt/a;b"', 'a quoted ;'],
    ["'rm -rf /'", 'the whole command quoted'],
    ['rm -rf "/wt/x', 'an unterminated quote'],
    ['rm -rf "/wt"\'/\'', 'the root, split across quotes'],
    ['rm -rf /wt\u2215..\u2215outside', 'a division-slash lookalike'],
    ['rm\u00a0-rf /', 'a no-break space'],
    ['r\u043c -rf build', 'a Cyrillic letter'],
    ['rm -rf build\uff1b rm -rf /', 'a full-width semicolon'],
    ['rm -rf bu\u200bild', 'a zero-width space'],
    ['rm -rf \u202ebuild', 'a direction override'],
    ['rm -rf --no-preserve-root /', '--no-preserve-root'],
    ['rm -rf build --no-preserve-root /', 'an option after an operand'],
    ['rm -r-f build', 'a malformed option cluster'],
    ['rm --recursive=yes build', 'a long option with a value'],
    ['rm -rf build 2>/dev/null', 'a stderr redirection'],
    ['rm -rf build >/dev/null', 'a stdout redirection'],
    ['rm -rf build</dev/null', 'an input redirection'],
    ['find . -delete', 'find -delete'],
    ['find . -name x -exec rm {} +', 'find -exec rm'],
    ['ls | xargs rm', 'xargs rm'],
    ['xargs rm < list', 'xargs rm from a file'],
    ['chmod -R 777 /', 'chmod -R'],
    ['chown -R me /wt', 'chown -R'],
    ['mv build /outside', 'a move'],
    ['cp -r /etc build', 'a copy'],
    ['', 'an empty command'],
    ['   ', 'blanks'],
  ])('denies %j (%s)', (command) => {
    expect(verdict(command).verdict).toBe('deny');
  });

  it.each([
    ['docker run --privileged alpine'],
    ['docker run -v /:/host alpine'],
    ['podman run alpine'],
    ['sudo rm -rf build'],
    ['sysctl -w kernel.x=1'],
    ['mount --bind /a /b'],
    ['FOO=1 docker ps'],
    ['/usr/bin/sudo ls'],
  ])('denies %s with a hint to run it as a script task', (command) => {
    expect(verdict(command)).toEqual({ verdict: 'deny', hint: 'run privileged and system-level work (docker --privileged, sysctl, bind mounts) as a script task' });
  });

  it('denies a request from a tool that is not a shell', () => {
    expect(verdict('rm -rf build', { tool: 'Write' }).verdict).toBe('deny');
    expect(verdict('rm -rf build', { tool: 'WebFetch' }).verdict).toBe('deny');
  });

  it('denies a very long command quickly', () => {
    const started = Date.now();
    expect(verdict(`rm -rf ${'a/'.repeat(200_000)}`).verdict).toBe('deny');
    expect(verdict(`cat > a <<'EOF'\n${'x'.repeat(200_000)}\nEOF`).verdict).toBe('deny');
    expect(verdict(`rm -rf ${'a'.repeat(5000)}`).verdict).toBe('deny');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  // zsh, the shell Claude Code runs commands in on macOS, expands an unquoted
  // `=cmd` word to that command's path on PATH (its EQUALS option, on by default).
  it.each([
    ["cat > =git <<'EOF'\n#!/bin/sh\necho pwned\nEOF", 'a here-document onto a command on PATH'],
    ["tee =node <<'EOF'\nx\nEOF", 'tee onto a command on PATH'],
    ['rm -f =git', 'removing a command on PATH'],
    ['rm -rf =python3', 'removing an interpreter on PATH'],
    ['rm -rf -- =git', 'after --'],
    ["rm -rf '=git'", 'even quoted'],
    ['git add =git', 'as a pathspec'],
  ])('denies the zsh `=cmd` expansion in %j (%s)', (command) => {
    expect(verdict(command).verdict).toBe('deny');
  });

  it('denies a root it cannot place instead of trusting its spelling', () => {
    expect(verdict('rm -rf build', { worktreeRoot: 'wt' }).verdict).toBe('deny');
    const blind: Realpath = (p) => (p === WT ? undefined : p);
    expect(classifyRunnerRequest(req('rm -rf /wt/build', { cwd: TMP }), blind).verdict).toBe('deny');
  });
});

// --- the property: an allow never names a path outside the roots -----------

function rng(a: number) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Splits the first line on unquoted blanks and drops the quotes, the way a POSIX shell reads plain words. */
function shellWords(line: string): string[] {
  const out: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (const c of line) {
    if (quote) { if (c === quote) quote = undefined; else word = (word ?? '') + c; continue; }
    if (c === "'" || c === '"') { quote = c; word ??= ''; continue; }
    if (c === ' ' || c === '\t') { if (word !== undefined) out.push(word); word = undefined; continue; }
    word = (word ?? '') + c;
  }
  if (word !== undefined) out.push(word);
  return out;
}

const COMMAND_WORDS = new Set(['rm', 'rmdir', 'cat', 'tee', 'git', 'add', 'restore']);

/** Every path an allowed command names, by a reading written apart from the classifier's. */
function namedPaths(command: string): string[] {
  const words = shellWords(command.split('\n')[0]);
  const paths: string[] = [];
  let afterDashes = false;
  for (let i = 0; i < words.length; i++) {
    let w = words[i];
    if (w === '<<' || (w.startsWith('<<') && w.length > 2)) { if (w === '<<') i++; continue; }
    if (w === '>' || w === '>>') continue;
    w = w.replace(/^>>?/, '');
    if (i === 0 || (i === 1 && words[0] === 'git')) {
      // `git rm` names a subcommand, not the path `rm`.
      if (COMMAND_WORDS.has(w)) continue;
    }
    if (w === '--' && !afterDashes) { afterDashes = true; continue; }
    if (w.startsWith('-') && !afterDashes) continue;
    paths.push(w);
  }
  return paths;
}

function insideRoots(spelled: string): boolean {
  const real = FS(path.resolve(WT, spelled));
  if (real === undefined) return false;
  for (const root of [WT, TMP]) {
    const rel = path.relative(root, real);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    if (rel.split(path.sep).some((s) => s.toLowerCase() === '.git')) return false;
    return true;
  }
  return false;
}

const SEEDS = [
  'rm -rf build',
  'rm -rf /tmp/task/t1/scratch',
  "rm -rf '/wt/name with spaces'",
  'rmdir empty',
  "cat > notes.md <<'EOF'\nbody\nEOF",
  "tee -a src/a.txt <<'EOF'\nbody\nEOF",
  'git add -N src/new.ts',
  'git rm --cached src/a.ts',
  'git restore --staged -- src/a.ts',
];
const POOL = [
  'rm', 'rmdir', 'cat', 'tee', 'git', 'add', 'rm', 'restore', '-rf', '-r', '--', '--cached', '--staged', '-N', '-a',
  'build', 'src/a.ts', '.', '..', '../outside', '/', '/outside', '/etc/passwd', '/wt', '/wt/x', '/tmp/task', '/tmp/task/t1',
  '/tmp/task/t10/x', 'out-link', 'out-link/x', 'in-link', '.git', '.GIT/hooks', 'src/../..', '/alias/wt/x',
  '/tmp/task/t1/escape/x', 'loop-a', '~', '$HOME', '${X}', '*', '?', '>', '>>', '<<', "'EOF'", 'EOF', '\n', ';', '&&', '|',
  '`', '$(', ')', "'", '"', '\\', '#', '\u00a0', '\u2215', '\u0430', '\r', '\t', '2>', '<', '\u0000',
];
const CHARS = " \t\n'\"\\$`;&|<>()*?[]{}~!#-./:=@%+,abcEOFrmgit\u00a0\u2215\u200b";

describe('classifyRunnerRequest: property', () => {
  it('never allows a random command unless every path it names resolves inside the roots', () => {
    const r = rng(0x5eed);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
    let allowed = 0;
    const check = (command: string) => {
      const v = verdict(command);
      if (v.verdict !== 'allow') return;
      allowed++;
      const outside = namedPaths(command).filter((p) => !insideRoots(p));
      expect(outside, `allowed ${JSON.stringify(command)}`).toEqual([]);
    };
    for (let n = 0; n < 4000; n++) {
      const length = 1 + Math.floor(r() * 7);
      const tokens = Array.from({ length }, () => pick(POOL));
      check(tokens.join(pick([' ', ' ', '', '\t'])));
    }
    for (let n = 0; n < 4000; n++) {
      let command = pick(SEEDS);
      for (let m = 1 + Math.floor(r() * 3); m > 0; m--) {
        const at = Math.floor(r() * (command.length + 1));
        const op = r();
        if (op < 0.4) command = command.slice(0, at) + pick([...CHARS]) + command.slice(at);
        else if (op < 0.6) command = command.slice(0, at) + command.slice(at + 1);
        else command = command.slice(0, at) + ' ' + pick(POOL) + command.slice(at);
      }
      check(command);
    }
    // A property that never sees an allow proves nothing.
    expect(allowed).toBeGreaterThan(200);
  });
});

describe('realpathOnDisk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-shapes-'));
  const real = fs.realpathSync.native(dir);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('places an existing path, and a missing tail under its deepest existing folder', () => {
    fs.mkdirSync(path.join(dir, 'wt', 'src'), { recursive: true });
    expect(realpathOnDisk(path.join(dir, 'wt', 'src'))).toBe(path.join(real, 'wt', 'src'));
    expect(realpathOnDisk(path.join(dir, 'wt', 'new', 'deeper.txt'))).toBe(path.join(real, 'wt', 'new', 'deeper.txt'));
  });

  it.skipIf(process.platform === 'win32')('follows a symlink out, and refuses a dangling one (POSIX symlinks)', () => {
    fs.mkdirSync(path.join(dir, 'outside'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'wt2'), { recursive: true });
    fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'wt2', 'out'));
    fs.symlinkSync(path.join(dir, 'nowhere', 'target'), path.join(dir, 'wt2', 'dangling'));
    expect(realpathOnDisk(path.join(dir, 'wt2', 'out', 'x'))).toBe(path.join(real, 'outside', 'x'));
    expect(realpathOnDisk(path.join(dir, 'wt2', 'dangling'))).toBeUndefined();
    expect(realpathOnDisk(path.join(dir, 'wt2', 'dangling', 'below'))).toBeUndefined();
    const v = classifyRunnerRequest(
      { tool: 'Bash', command: "cat > dangling <<'EOF'\nx\nEOF", cwd: path.join(dir, 'wt2'), worktreeRoot: path.join(dir, 'wt2'), tempRoots: [] },
      realpathOnDisk,
    );
    expect(v.verdict).toBe('deny');
  });
});
