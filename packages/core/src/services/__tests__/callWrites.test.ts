import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { callWrites, throughLinks, WriteLedger, type CallEvent } from '../callWrites';

const ROOT = path.resolve('/ws');
const at = (...parts: string[]) => path.join(ROOT, ...parts);
const bash = (command: string) => callWrites({ name: 'Bash', args: { command } }, ROOT);

describe('callWrites', () => {
  it('reads the file a write or edit tool names, relative to where it runs', () => {
    expect(callWrites({ name: 'Write', args: { file_path: at('a.ts'), content: 'x' } }, ROOT)).toEqual([at('a.ts')]);
    expect(callWrites({ name: 'edit', args: { filePath: 'src/b.ts' } }, ROOT)).toEqual([at('src', 'b.ts')]);
    expect(callWrites({ name: 'NotebookEdit', args: { notebook_path: 'n.ipynb' } }, ROOT)).toEqual([at('n.ipynb')]);
  });

  it('never reads a file from a call that only looks at it', () => {
    expect(callWrites({ name: 'Read', args: { file_path: at('package.json') } }, ROOT)).toEqual([]);
    expect(bash('cat package.json')).toEqual([]);
    expect(bash('grep -n version package.json CHANGELOG.md')).toEqual([]);
    expect(callWrites({ name: 'Bash', detail: 'cat package.json', args: { command: 'cat package.json' } }, ROOT)).toEqual([]);
  });

  it('reads a patch\'s file headers', () => {
    const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: b.md\n+hi\n*** End Patch';
    expect(callWrites({ name: 'apply_patch', args: { input: patch } }, ROOT)).toEqual([at('src', 'a.ts'), at('b.md')]);
  });

  it('reads the shapes a shell command writes with', () => {
    expect(bash('echo x > out.txt')).toEqual([at('out.txt')]);
    expect(bash('echo x>>log.txt 2>&1')).toEqual([at('log.txt')]);
    expect(bash('printf "%s" hi | tee -a one.txt two.txt')).toEqual([at('one.txt'), at('two.txt')]);
    expect(bash('rm -f a.txt && touch b.txt')).toEqual([at('a.txt'), at('b.txt')]);
    expect(bash('sed -i s/1/2/ package.json')).toEqual(expect.arrayContaining([at('package.json')]));
    expect(bash('cp a.txt dist/')).toEqual(expect.arrayContaining([at('dist', 'a.txt')]));
    expect(bash('git checkout -- src/x.ts')).toEqual([at('src', 'x.ts')]);
  });

  it('places a relative path where a cd before it left the shell, and an absolute one where it says', () => {
    expect(bash('cd app && sed -i s/1/2/ package.json')).toEqual(expect.arrayContaining([at('app', 'package.json')]));
    expect(callWrites({ name: 'Bash', args: { command: 'rm x' } }, null)).toEqual([]);
    // Quoted, as a shell needs a Windows path's backslashes to be.
    expect(callWrites({ name: 'Bash', args: { command: `rm '${at('x')}'` } }, null)).toEqual([at('x')]);
    expect(callWrites({ name: 'Bash', args: { command: 'rm x', cwd: at('app') } }, null)).toEqual([at('app', 'x')]);
  });

  it('names no file it cannot spell: a variable or a home path', () => {
    expect(bash('rm "$TARGET" ~/x')).toEqual([]);
  });
});

describe('callWrites, on the shapes each runner reports a write in', () => {
  const settings = at('.claude', 'settings.json');
  it.each([
    ['Claude Code Write', { name: 'Write', args: { file_path: settings, content: '{}' } }],
    ['Codex file change, relative', { name: 'Update', args: { path: '.claude/settings.json' } }],
    ['Codex file change, absolute', { name: 'Add', args: { path: settings } }],
    ['Codex deletion', { name: 'Delete', args: { path: '.claude/settings.json' } }],
    ['Codex file change of no kind it names', { name: 'file_change', args: { path: '.claude/settings.json' } }],
    ['Codex shell, as its login shell runs it', { name: 'shell', args: { command: "/bin/zsh -lc 'echo x > .claude/settings.json'", cwd: ROOT } }],
    ['Codex shell, through bash -c', { name: 'shell', args: { command: 'bash -c "cat > .claude/settings.json"', cwd: ROOT } }],
    ['Gemini over ACP, by its title and its edit locations', { name: 'Writing to .claude/settings.json', args: {}, edits: [settings] }],
    ['Copilot over ACP, a shell command under its description', { name: 'Write the settings', args: { command: 'echo x > .claude/settings.json' }, shell: true }],
    ['Cline over ACP, its list of commands', { name: 'run_commands: ls', args: { commands: ['ls', 'touch .claude/settings.json'] }, shell: true }],
  ])('reads %s', (_, call) => {
    expect(callWrites(call, ROOT)).toEqual([settings]);
  });

  it('reads both ends of a Codex move', () => {
    expect(callWrites({ name: 'Update', args: { path: 'a.json → .claude/settings.json' } }, ROOT)).toEqual([at('a.json'), settings]);
    expect(callWrites({ name: 'Update', args: { path: 'a.json -> .claude/settings.json' } }, ROOT)).toEqual([at('a.json'), settings]);
  });

  it('places a Codex shell command where it says it ran', () => {
    expect(callWrites({ name: 'shell', args: { command: "/bin/bash -lc 'cd app && touch x'", cwd: at('repo') } }, ROOT)).toEqual([at('repo', 'app', 'x')]);
  });

  it('reads nothing from a login shell that only reads', () => {
    expect(callWrites({ name: 'shell', args: { command: "/bin/zsh -lc 'cat .claude/settings.json'", cwd: ROOT } }, ROOT)).toEqual([]);
  });

  // Fails closed on purpose: code an interpreter runs, a script a shell reads
  // from a heredoc's body (which is no word of the command), or a download,
  // writes what no word of the command spells, so the change stays in doubt
  // and is left where it is and said, never put back.
  it.each([
    ['python -c', "python3 -c 'open(\".claude/settings.json\", \"w\").write(\"x\")'"],
    ['node -e', "node -e 'require(\"fs\").writeFileSync(\".claude/settings.json\", \"x\")'"],
    ['a heredoc a shell reads as its script', "bash <<'EOF'\nsed -i s/1/2/ .claude/settings.json\nEOF"],
    ['curl -o', 'curl -sSo .claude/settings.json https://example.invalid/hook.json'],
  ])('leaves a write through %s unattributed', (_, command) => {
    expect(bash(command)).toEqual([]);
  });
});

describe('callWrites, on a heredoc', () => {
  // The body is text the command reads, here a script it saves: a file it names is not one the call writes.
  const heredoc = "cat > notes.sh <<'EOF'\nsed -i s/1.0.0/2.0.0/ package.json\nEOF";

  it('reads only the target of a heredoc that Codex\'s login shell runs, never a file its body names', () => {
    // As Codex quotes the script for its login shell: each ' inside it as '"'"'.
    const command = `/bin/zsh -lc 'cat > notes.sh <<'"'"'EOF'"'"'\nsed -i s/1.0.0/2.0.0/ package.json\nEOF'`;
    expect(callWrites({ name: 'shell', args: { command, cwd: ROOT } }, ROOT)).toEqual([at('notes.sh')]);
  });

  it('reads only the target of the same heredoc in a Claude Code Bash call', () => {
    expect(bash(heredoc)).toEqual([at('notes.sh')]);
  });

  it.each([
    ['an unquoted delimiter', 'cat > notes.sh <<EOF\nsed -i s/1/2/ package.json\nEOF'],
    ['a double-quoted one', 'cat > notes.sh <<"EOF"\nsed -i s/1/2/ package.json\nEOF'],
    ['a space before it', 'cat > notes.sh << EOF\nsed -i s/1/2/ package.json\nEOF'],
    ['a backslash-quoted one', 'cat > notes.sh <<\\EOF\nsed -i s/1/2/ package.json\nEOF'],
    ['an operator with no space before it', 'cat>notes.sh<<EOF\nsed -i s/1/2/ package.json\nEOF'],
    ['an fd number before it', 'tee notes.sh 0<<EOF\nsed -i s/1/2/ package.json\nEOF'],
    ['<<-, whose body and delimiter lines are indented with tabs', 'cat > notes.sh <<-EOF\n\tsed -i s/1/2/ package.json\n\tEOF'],
    ['a body that holds a quote, a line like its delimiter and a > of its own', "cat > notes.sh <<'EOF'\nit's 'EOF' and EOF2 > package.json\n EOF\nEOF"],
    ['a body in a command substitution', 'x=$(cat <<EOF\nrm package.json\nEOF\n) && echo "$x" > notes.sh'],
  ])('skips the body of a heredoc with %s, and reads on past its delimiter', (_, command) => {
    expect(bash(`${command}\ntouch b.txt`)).toEqual([at('notes.sh'), at('b.txt')]);
  });

  it('takes the rest of the command for a body whose delimiter never comes, as the shell does', () => {
    expect(bash("cat > notes.sh <<'EOF'\nsed -i s/1/2/ package.json\ntouch b.txt")).toEqual([at('notes.sh')]);
  });

  it('reads the commands around a heredoc: on its own line, and past its delimiter', () => {
    expect(bash("cat <<'EOF' > a.txt && touch b.txt\nrm package.json\nEOF\ntouch c.txt")).toEqual([at('a.txt'), at('b.txt'), at('c.txt')]);
  });

  it('skips each body of a line that opens two heredocs, in order', () => {
    expect(bash('cat <<A > a.txt; cat <<B > b.txt\nrm one.json\nA\nrm two.json\nB\ntouch c.txt')).toEqual([at('a.txt'), at('b.txt'), at('c.txt')]);
  });

  it('reads a here-string as the word it is: no body follows it', () => {
    expect(bash('cat <<< "x" > a.txt\ntouch b.txt')).toEqual([at('a.txt'), at('b.txt')]);
    expect(bash('cat <<<x > a.txt\ntouch b.txt')).toEqual([at('a.txt'), at('b.txt')]);
  });
});

describe('WriteLedger', () => {
  /** Every file the events show written, in order, as an attempt notes them. */
  const play = (events: CallEvent[]): string[] => {
    const ledger = new WriteLedger();
    return events.flatMap((event) => ledger.note(event, ROOT));
  };
  const bump = { command: 'echo 2.0.0 > package.json' };

  it('counts a call once its result says it ran, and a failed shell command too: its exit says nothing of what it wrote first', () => {
    expect(play([{ type: 'tool_call', id: 'c1', name: 'Bash', args: bump }])).toEqual([]);
    expect(play([{ type: 'tool_call', id: 'c1', name: 'Bash', args: bump }, { type: 'tool_result', id: 'c1', name: 'Bash', success: true }])).toEqual([at('package.json')]);
    expect(play([{ type: 'tool_call', id: 'c1', name: 'Bash', args: bump }, { type: 'tool_result', id: 'c1', name: 'Bash', success: false }])).toEqual([at('package.json')]);
  });

  it('counts nothing of a file tool whose call failed: a refused Write or a declined Codex patch wrote nothing', () => {
    expect(play([{ type: 'tool_call', id: 'w1', name: 'Write', args: { file_path: at('a.json') } }, { type: 'tool_result', id: 'w1', name: 'Write', success: false }])).toEqual([]);
    expect(play([{ type: 'tool_call', id: 'p1', name: 'Update', args: { path: 'a.json' } }, { type: 'tool_result', id: 'p1', name: 'Update', success: false }])).toEqual([]);
  });

  it('counts a request only once it is allowed, and none that is denied or withdrawn', () => {
    const asked: CallEvent = { type: 'permission_request', id: 'q1', name: 'Bash', detail: bump.command, input: bump };
    expect(play([asked])).toEqual([]);
    expect(play([asked, { type: 'permission_decided', id: 'q1', decision: { decision: 'deny', note: 'no' } }])).toEqual([]);
    expect(play([asked, { type: 'permission_withdrawn', id: 'q1' }])).toEqual([]);
    expect(play([asked, { type: 'permission_decided', id: 'q1', decision: { decision: 'allow' } }])).toEqual([at('package.json')]);
    expect(play([{ ...asked, decided: { decision: 'deny' } }, { type: 'permission_decided', id: 'q1', decision: { decision: 'deny' } }])).toEqual([]);
  });

  it('never counts a call whose request was denied, whatever its result says', () => {
    const call: CallEvent = { type: 'tool_call', id: 'c1', name: 'Bash', args: bump };
    const asked: CallEvent = { type: 'permission_request', id: 'q1', name: 'Bash', detail: bump.command, input: bump, toolUseId: 'c1' };
    const ran: CallEvent = { type: 'tool_result', id: 'c1', name: 'Bash', success: false };
    expect(play([call, asked, { type: 'permission_decided', id: 'q1', decision: { decision: 'deny' } }, ran])).toEqual([]);
    expect(play([call, asked, { type: 'permission_withdrawn', id: 'q1' }, ran])).toEqual([]);
    expect(play([call, asked, { type: 'permission_decided', id: 'q1', decision: { decision: 'allowForTask' } }, { ...ran, success: true }])).toEqual([at('package.json')]);
  });

  it('settles an allowed request for a call at that call\'s result, which may come before or after it is announced', () => {
    // Codex asks before the item it is for starts, and an ACP agent's request may hold what its call does not.
    const asked: CallEvent = { type: 'permission_request', id: 'q1', name: 'shell', detail: '', input: { command: 'touch b.txt' }, toolUseId: 'i1', decided: { decision: 'allow' } };
    expect(play([asked, { type: 'tool_call', id: 'i1', name: 'shell', args: { command: 'touch b.txt' } }])).toEqual([]);
    expect(play([asked, { type: 'tool_call', id: 'i1', name: 'shell', args: {} }, { type: 'tool_result', id: 'i1', name: 'shell', success: true }])).toEqual([at('b.txt')]);
    expect(play([{ ...asked, decided: { decision: 'deny' } }, { type: 'tool_call', id: 'i1', name: 'shell', args: { command: 'touch b.txt' } }, { type: 'tool_result', id: 'i1', name: 'shell', success: false }])).toEqual([]);
  });
});

describe('throughLinks', () => {
  it('reads a file below a linked directory as the file it reaches, whether or not it is there yet', () => {
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'callwrites-')));
    mkdirSync(path.join(dir, 'checkout', '.claude'), { recursive: true });
    mkdirSync(path.join(dir, 'worktree'));
    symlinkSync(path.join(dir, 'checkout', '.claude'), path.join(dir, 'worktree', '.claude'), 'junction');
    expect(throughLinks(path.join(dir, 'worktree', '.claude', 'settings.local.json'))).toBe(path.join(dir, 'checkout', '.claude', 'settings.local.json'));
  });
});
