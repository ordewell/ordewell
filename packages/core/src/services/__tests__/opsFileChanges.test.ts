import { describe, expect, it } from 'vitest';
import * as path from 'path';
import { sortOpsChanges, type OpsChangeInput } from '../opsFileChanges';
import { callWrites } from '../callWrites';

const ROOT = path.resolve('/ws');
const brief = (prompt: string) => ({ title: 'Tag v1', description: '', prompt });

/** What the runner reports of each call: its arguments, kept for where it reached, and what they write. */
function from(calls: Array<{ name: string; args: Record<string, unknown> }>, cwd: string | null = ROOT): Pick<OpsChangeInput, 'calls' | 'writes'> {
  return { calls: calls.map((c) => JSON.stringify(c.args)), writes: calls.flatMap((c) => callWrites(c, cwd)) };
}
const bash = (command: string) => ({ name: 'Bash', args: { command } });
const write = (file: string) => ({ name: 'Write', args: { file_path: file } });

function sorted(over: Partial<OpsChangeInput>) {
  return sortOpsChanges({ changed: [], repos: ['app', 'other'], workspaceRoot: ROOT, cwd: ROOT, brief: brief('Tag the release.'), calls: [], writes: [], ...over });
}

describe('sortOpsChanges', () => {
  it('counts a change in the workspace repo as the attempt\'s, which runs in it', () => {
    const result = sortOpsChanges({ changed: ['docs/notes.md', 'src/v.ts'], repos: ['.'], workspaceRoot: ROOT, cwd: ROOT, brief: brief('Write docs/notes.md.'), ...from([write(path.join(ROOT, 'src', 'v.ts'))]) });
    expect(result).toEqual({ foreign: [], named: ['docs/notes.md'], unrequested: ['src/v.ts'] });
  });

  it('calls a change foreign in a repo the attempt never ran in nor named', () => {
    expect(sorted({ changed: ['other/a.txt'] })).toEqual({ foreign: ['other/a.txt'], named: [], unrequested: [] });
  });

  it('reads a repo the attempt ran a command in from its calls', () => {
    expect(sorted({ changed: ['app/package.json', 'other/a.txt'], ...from([bash('cd app && sed -i s/1/2/ package.json')]) })).toEqual({ foreign: ['other/a.txt'], named: [], unrequested: ['app/package.json'] });
  });

  it('reads an absolute path in a call, but not a longer name that starts with it', () => {
    const calls = from([write(path.join(ROOT, 'other2', 'x.ts')), { name: 'Read', args: { cwd: path.join(ROOT, 'app') } }, write(path.join(ROOT, 'app', 'x.ts'))]);
    expect(sorted({ changed: ['app/x.ts', 'other/a.txt'], repos: ['app', 'other', 'other2'], ...calls })).toEqual({ foreign: ['other/a.txt'], named: [], unrequested: ['app/x.ts'] });
  });

  it('counts a repo the attempt was started in', () => {
    expect(sorted({ changed: ['app/x.ts'], cwd: path.join(ROOT, 'app', 'src'), ...from([bash('rm ../x.ts')], path.join(ROOT, 'app', 'src')) }).unrequested).toEqual(['app/x.ts']);
  });

  it('keeps what the brief names, by its workspace path, and counts the repo it names as reached', () => {
    expect(sorted({ changed: ['app/CHANGELOG.md', 'app/src/x.ts'], brief: brief('Add the entry to app/CHANGELOG.md.'), ...from([bash('cd app && git checkout -- src/x.ts')]) }))
      .toEqual({ foreign: [], named: ['app/CHANGELOG.md'], unrequested: ['app/src/x.ts'] });
  });

  it('does not take a bare word for a repo', () => {
    expect(sorted({ changed: ['app/x.ts'], brief: brief('Release the app'), ...from([bash('echo application')]) }).foreign).toEqual(['app/x.ts']);
  });

  it('never takes a file no call of the attempt spells out for its own, even in the repo it ran in', () => {
    // The person, or another session, edits the same checkout while the ops task runs.
    const result = sortOpsChanges({ changed: ['notes/user.md', 'src/v.ts', 'src/v.tsx'], repos: ['.'], workspaceRoot: ROOT, cwd: ROOT, brief: brief('Tag v1 and push the tag.'), ...from([bash('git tag v1'), write(path.join(ROOT, 'src', 'v.ts'))]) });
    expect(result).toEqual({ foreign: ['notes/user.md', 'src/v.tsx'], named: [], unrequested: ['src/v.ts'] });
  });

  it('never takes a file a call only read for its own', () => {
    // A release step reads package.json; the person edits it meanwhile.
    const result = sortOpsChanges({ changed: ['package.json'], repos: ['.'], workspaceRoot: ROOT, cwd: ROOT, brief: brief('Tag v1 and push the tag.'), ...from([bash('cat package.json'), { name: 'Read', args: { file_path: path.join(ROOT, 'package.json') } }]) });
    expect(result).toEqual({ foreign: ['package.json'], named: [], unrequested: [] });
  });

  it('keeps a bare root file the brief names', () => {
    const result = sortOpsChanges({ changed: ['package.json'], repos: ['.'], workspaceRoot: ROOT, cwd: ROOT, brief: brief('Bump the version in package.json.'), ...from([bash('npm version patch')]) });
    expect(result).toEqual({ foreign: [], named: ['package.json'], unrequested: [] });
  });

  it('gives a file to the deepest repo that holds it', () => {
    const result = sortOpsChanges({ changed: ['vendor/lib/a.c'], repos: ['.', 'vendor/lib'], workspaceRoot: ROOT, cwd: ROOT, brief: brief('Tag.'), calls: [], writes: [] });
    expect(result.foreign).toEqual(['vendor/lib/a.c']);
  });
});
