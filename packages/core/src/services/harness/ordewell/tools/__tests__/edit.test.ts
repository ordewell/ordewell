import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { editTool } from '../edit';
import { runTool } from '../run';
import { scratch } from './helpers';

function setup(content: string, name = 'f.txt') {
  const s = scratch();
  const file = path.join(s.worktree, name);
  writeFileSync(file, content);
  const edit = (args: Record<string, unknown>) => runTool(editTool, { path: name, ...args }, s.context);
  return { ...s, file, edit, content: () => readFileSync(file, 'utf8') };
}

describe('edit matching', () => {
  it('replaces an exact, unique match', async () => {
    const t = setup('alpha\nbeta\ngamma\n');
    const result = await t.edit({ oldString: 'beta', newString: 'BETA' });
    expect(result.isError).toBe(false);
    expect(t.content()).toBe('alpha\nBETA\ngamma\n');
    expect(result.details).toMatchObject({ replacements: 1, tier: 'exact' });
  });

  it('refuses an ambiguous match and says how to fix it', async () => {
    const t = setup('x = 1\ny = 1\n');
    const result = await t.edit({ oldString: '= 1', newString: '= 2' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('found 2 matches, add surrounding context or set replaceAll');
    expect(t.content()).toBe('x = 1\ny = 1\n');
  });

  it('replaces every match with replaceAll', async () => {
    const t = setup('x = 1\ny = 1\n');
    const result = await t.edit({ oldString: '= 1', newString: '= 2', replaceAll: true });
    expect(t.content()).toBe('x = 2\ny = 2\n');
    expect(result.details).toMatchObject({ replacements: 2 });
  });

  it('matches through curly quotes, dashes and special spaces (tier 2), keeping the rest of the file', async () => {
    const t = setup('say “hello” — it’s fine\nnext\n');
    const result = await t.edit({ oldString: 'say "hello" - it\'s fine', newString: 'say hi' });
    expect(result.isError).toBe(false);
    expect(result.details).toMatchObject({ tier: 'normalized' });
    expect(t.content()).toBe('say hi\nnext\n');
  });

  it('matches lines that differ only in trailing whitespace (tier 3)', async () => {
    const t = setup('function f() {  \n  return 1;\t\n}\n');
    const result = await t.edit({ oldString: 'function f() {\n  return 1;\n}', newString: 'const f = () => 1;' });
    expect(result.isError).toBe(false);
    expect(result.details).toMatchObject({ tier: 'trailing-whitespace' });
    expect(t.content()).toBe('const f = () => 1;\n');
  });

  it('first tier with a hit wins, even if a later tier would match more', async () => {
    const t = setup('a - b\na – b\n');
    const result = await t.edit({ oldString: 'a - b', newString: 'X' });
    expect(result.isError).toBe(false);
    expect(t.content()).toBe('X\na – b\n');
  });

  it('says the edit may already be applied when newString is in the file', async () => {
    const t = setup('const answer = 42;\n');
    const result = await t.edit({ oldString: 'const answer = 41;', newString: 'const answer = 42;' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('newString is already in the file');
  });

  it('offers the closest lines when nothing matches', async () => {
    const t = setup('import a from "a";\nconst totalCount = items.length;\nexport default a;\n');
    const result = await t.edit({ oldString: 'const totalcount = items.size;', newString: 'x' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Closest lines');
    expect(result.text).toContain('2: const totalCount = items.length;');
  });

  it('refuses an edit that changes nothing, and an empty oldString', async () => {
    const t = setup('abc\n');
    expect((await t.edit({ oldString: 'abc', newString: 'abc' })).text).toContain('identical');
    expect((await t.edit({ oldString: '', newString: 'abc' })).text).toContain('empty');
  });

  it('preserves CRLF line endings when the model writes LF', async () => {
    const t = setup('one\r\ntwo\r\nthree\r\n');
    await t.edit({ oldString: 'one\ntwo', newString: 'uno\ndos\ndos-bis' });
    expect(t.content()).toBe('uno\r\ndos\r\ndos-bis\r\nthree\r\n');
  });

  it('keeps LF files LF and mixed files as they were outside the edit', async () => {
    const t = setup('a\r\nb\nc\r\n');
    await t.edit({ oldString: 'b', newString: 'B' });
    expect(t.content()).toBe('a\r\nB\nc\r\n');
  });

  // Bug: the file was read and written back as UTF-8, so one edit turned every é of a Windows-1252 file into U+FFFD.
  it('keeps every other byte of a file that is not UTF-8', async () => {
    const t = setup('');
    writeFileSync(t.file, Buffer.from('titre=Caf\xe9 \x80\r\nport=80\r\nville=Orl\xe9ans\r\n', 'latin1'));
    const result = await t.edit({ oldString: 'port=80\n', newString: 'port=81\nhost=a\n' });
    expect(result.isError).toBe(false);
    expect(readFileSync(t.file, 'latin1')).toBe('titre=Caf\xe9 \x80\r\nport=81\r\nhost=a\r\nville=Orl\xe9ans\r\n');
  });

  it.each([
    ['oldString', { oldString: 'Caf\uFFFD', newString: 'Bar' }],
    ['newString', { oldString: 'port=80', newString: 'port=80 # é' }],
  ])('refuses a character that is not ASCII in the %s of an edit to a file that is not UTF-8, and says why', async (_name, args) => {
    const t = setup('');
    const before = Buffer.from('titre=Caf\xe9\nport=80\n', 'latin1');
    writeFileSync(t.file, before);
    const result = await t.edit(args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('is not UTF-8');
    expect(readFileSync(t.file).equals(before)).toBe(true);
  });

  it('never matches half a character of a file that is not UTF-8', async () => {
    const t = setup('');
    // `à` is C3 A0, and A0 alone is a no-break space; the last byte is what makes the file not UTF-8.
    const before = Buffer.from('d\xc3\xa0 x\n\xe9\n', 'latin1');
    writeFileSync(t.file, before);
    expect((await t.edit({ oldString: '  x', newString: 'y' })).isError).toBe(true);
    expect(readFileSync(t.file).equals(before)).toBe(true);
  });

  // In Shift-JIS \x83\x41 is one character and \x95\x5c another: their second bytes are "A" and a backslash.
  it.each([
    ['a letter', '\x83\x41 = "A"\n', 'A'],
    ['a backslash', '\x95\x5c\n', '\\'],
  ])('refuses a match that may be the second half of a two-byte character: %s', async (_name, text, oldString) => {
    const t = setup('');
    const before = Buffer.from(text, 'latin1');
    writeFileSync(t.file, before);
    const result = await t.edit({ oldString, newString: 'B', replaceAll: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('two-byte character');
    expect(readFileSync(t.file).equals(before)).toBe(true);
  });

  it('keeps a trailing 0xA0 of a file that is not UTF-8 when lines are matched by trailing whitespace', async () => {
    const t = setup('');
    const before = Buffer.from('abc\xa0\ndef\n\xe9\n', 'latin1');
    writeFileSync(t.file, before);
    const result = await t.edit({ oldString: 'abc\ndef', newString: 'x' });
    expect(result.isError).toBe(true);
    expect(readFileSync(t.file).equals(before)).toBe(true);
  });

  it('shows the closest lines of a file that is not UTF-8 as read shows them', async () => {
    const t = setup('');
    writeFileSync(t.file, Buffer.from('titre=Caf\xe9 au lait\n', 'latin1'));
    const result = await t.edit({ oldString: 'titre=Cafe au lait', newString: 'x' });
    expect(result.text).toContain('1: titre=Caf\uFFFD au lait');
  });

  it('keeps a byte-order mark and characters past U+FFFF', async () => {
    const t = setup('\uFEFF// 😀 é\nport = 80\n');
    expect((await t.edit({ oldString: 'port = 80', newString: 'port = 81 // 😀' })).isError).toBe(false);
    expect(t.content()).toBe('\uFEFF// 😀 é\nport = 81 // 😀\n');
  });

  it('reports a missing file and a directory', async () => {
    const t = setup('x');
    expect((await runTool(editTool, { path: 'nope.txt', oldString: 'a', newString: 'b' }, t.context)).text).toContain('does not exist');
    expect((await runTool(editTool, { path: '.', oldString: 'a', newString: 'b' }, t.context)).text).toContain('directory');
  });

  it('serializes parallel edits to one file so none is lost', async () => {
    const t = setup(Array.from({ length: 20 }, (_, i) => `<line${i}>`).join('\n') + '\n');
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => t.edit({ oldString: `<line${i}>`, newString: `<LINE${i}>` })));
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(t.content()).toBe(Array.from({ length: 20 }, (_, i) => `<LINE${i}>`).join('\n') + '\n');
  });
});

describe('edit confinement', () => {
  it('refuses a path outside the worktree, absolute or via ..', async () => {
    const t = setup('x');
    const outside = path.join(t.root, 'outside.txt');
    writeFileSync(outside, 'keep');
    for (const target of [outside, '../outside.txt']) {
      const result = await runTool(editTool, { path: target, oldString: 'keep', newString: 'gone' }, t.context);
      expect(result.isError).toBe(true);
      expect(result.text).toContain('outside the worktree');
    }
    expect(readFileSync(outside, 'utf8')).toBe('keep');
  });

  it.skipIf(process.platform === 'win32')('refuses a symlink that leads out of the worktree', async () => {
    const t = setup('x');
    const outside = path.join(t.root, 'outside.txt');
    writeFileSync(outside, 'keep');
    symlinkSync(outside, path.join(t.worktree, 'escape.txt'));
    const result = await runTool(editTool, { path: 'escape.txt', oldString: 'keep', newString: 'gone' }, t.context);
    expect(result.text).toContain('outside the worktree');
    expect(readFileSync(outside, 'utf8')).toBe('keep');
  });
});
