import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { homeEnv, setEnv } from '../../testEnv';
import { globalEnvFile, loadEnvFileInto, readEnvFile, writeEnvFileVars } from '../globalEnvFile';

/*
 * `~/.ordewell/.env` holds every provider key a surface saved. The CLI, the
 * TUI and the daemon read it, and the CLI, the TUI and the daemon write it: a
 * line the writer did not recognise as the key's, and left beside the new one,
 * was the line a reader took.
 */

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordewell-env-file-'));
  file = join(dir, '.env');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const written = (text: string) => writeFileSync(file, text);
const content = () => readFileSync(file, 'utf8');

describe('globalEnvFile', () => {
  it('is .env in the data directory of the home', () => {
    const restore = setEnv(homeEnv(dir));
    try {
      expect(globalEnvFile()).toBe(join(dir, '.ordewell', '.env'));
    } finally {
      restore();
    }
  });
});

describe('readEnvFile', () => {
  it('reads nothing from a file that is not there', () => {
    expect(readEnvFile(file)).toEqual({});
  });

  it('reads a key past a byte-order mark, an export, space around =, quotes and CRLF', () => {
    written('\uFEFFFIRST_KEY=one\r\nexport SECOND_KEY=two\r\n  THIRD_KEY = "three" \r\nFOURTH_KEY=\'four\'\r\n');
    expect(readEnvFile(file)).toEqual({ FIRST_KEY: 'one', SECOND_KEY: 'two', THIRD_KEY: 'three', FOURTH_KEY: 'four' });
  });

  it('skips comments, blank lines, lines with no = and names no shell variable has', () => {
    written('# KEY=commented\n\nNO_EQUALS\n1BAD=x\nBAD-NAME=x\nexported=fine\n');
    expect(readEnvFile(file)).toEqual({ exported: 'fine' });
  });

  // Bug: a comment after a value was read as part of it, so the provider was sent `sk-or # work` as the key.
  it.each([
    ['a bare value', 'sk-or # work key', 'sk-or'],
    ['a tab before it', 'sk-or\t# work key', 'sk-or'],
    ['a double-quoted value', '"sk-or" # work key', 'sk-or'],
    ['a single-quoted value', "'sk-or'  # don't share", 'sk-or'],
    ['no value', ' # not set yet', ''],
  ])('leaves out a comment after %s', (_label, value, read) => {
    written(`A_KEY=${value}\r\nNEXT=1\r\n`);
    expect(readEnvFile(file)).toEqual({ A_KEY: read, NEXT: '1' });
  });

  it.each([
    ['inside a word', 'http://127.0.0.1:1/v1#frag', 'http://127.0.0.1:1/v1#frag'],
    ['first in the value', '#abc', '#abc'],
    ['inside double quotes', '"notify # done"', 'notify # done'],
    ['inside single quotes, before a comment', "'notify # done' # mine", 'notify # done'],
    ['inside quotes later in the value', '["notify-send","Ordewell","Run #1 is waiting"]', '["notify-send","Ordewell","Run #1 is waiting"]'],
    ['after an escaped quote inside quotes', '["sh","-c","notify-send \\"Ordewell #1\\""] # mine', '["sh","-c","notify-send \\"Ordewell #1\\""]'],
    ['inside quotes that start mid-word', 'x" # y"', 'x" # y"'],
    ['after a quote that is never closed', "it's # done", "it's # done"],
  ])('keeps a # %s', (_label, value, read) => {
    written(`A=${value}\n`);
    expect(readEnvFile(file)).toEqual({ A: read });
  });

  it('reads a name set twice as its last line, as a shell sourcing the file does', () => {
    written('OPENROUTER_API_KEY=first\nOPENROUTER_API_KEY=last\n');
    expect(readEnvFile(file)).toEqual({ OPENROUTER_API_KEY: 'last' });
  });

  it('reads a last line with no newline after it, and keeps an = inside the value', () => {
    written('A=1\nB=x=y');
    expect(readEnvFile(file)).toEqual({ A: '1', B: 'x=y' });
  });
});

describe('writeEnvFileVars', () => {
  it('makes the file, its directory too, when neither is there', () => {
    const nested = join(dir, 'missing', 'deeper', '.env');
    writeEnvFileVars(nested, { OPENROUTER_API_KEY: 'sk-or' });
    expect(readFileSync(nested, 'utf8')).toBe('OPENROUTER_API_KEY=sk-or\n');
  });

  it('writes several at once, keeping the file\'s other lines', () => {
    written('# mine\nAI_PROVIDER=claude-code\n');
    writeEnvFileVars(file, { OPENROUTER_API_KEY: 'sk-or', OPENROUTER_BASE_URL: 'http://127.0.0.1:1/v1' });
    expect(content()).toBe('# mine\nAI_PROVIDER=claude-code\nOPENROUTER_API_KEY=sk-or\nOPENROUTER_BASE_URL=http://127.0.0.1:1/v1\n');
  });

  // Bug: only a line starting `KEY=` was replaced, so `export KEY=old` stayed beside the new line and the CLI loaded the old key.
  it.each([
    ['an export', 'export OPENROUTER_API_KEY=old\n', 'export OPENROUTER_API_KEY=new\n'],
    ['space around =', 'OPENROUTER_API_KEY = old\n', 'OPENROUTER_API_KEY=new\n'],
    ['a byte-order mark', '\uFEFFOPENROUTER_API_KEY=old\n', 'OPENROUTER_API_KEY=new\n'],
    ['leading space', '  OPENROUTER_API_KEY=old\n', 'OPENROUTER_API_KEY=new\n'],
  ])('replaces a line written with %s, rather than adding a second', (_label, before, after) => {
    written(before);
    writeEnvFileVars(file, { OPENROUTER_API_KEY: 'new' });
    expect(content()).toBe(after);
    expect(readEnvFile(file)).toEqual({ OPENROUTER_API_KEY: 'new' });
  });

  // Bug: the first of two lines was replaced and the second, the one a reader takes, kept the old key.
  it('replaces the first line of a name set twice and takes the later ones out', () => {
    written('OPENROUTER_API_KEY=one\nOTHER=kept\nexport OPENROUTER_API_KEY=two\nOPENROUTER_API_KEY=three\n');
    writeEnvFileVars(file, { OPENROUTER_API_KEY: 'new' });
    expect(content()).toBe('OPENROUTER_API_KEY=new\nOTHER=kept\n');
  });

  it.each([
    ['notify # done'], ['say "hi" #1'], ['a#b'], ["it's"], [`a' #b "c"`], [`a" #b' #c`], [`"a" #b 'c'`], ['["notify-send","Run #1"]'],
  ])('writes %j so that it is read back whole', (value) => {
    written('A=old\n');
    writeEnvFileVars(file, { A: value, B: value });
    expect(readEnvFile(file)).toEqual({ A: value, B: value });
  });

  it('keeps a CRLF file CRLF', () => {
    written('# mine\r\nOPENROUTER_API_KEY=old\r\n');
    writeEnvFileVars(file, { OPENROUTER_API_KEY: 'new', GEMINI_API_KEY: 'g' });
    expect(content()).toBe('# mine\r\nOPENROUTER_API_KEY=new\r\nGEMINI_API_KEY=g\r\n');
  });

  it('ends a file that had no last newline with one, the new line after the old last', () => {
    written('AI_PROVIDER=claude-code');
    writeEnvFileVars(file, { OPENROUTER_API_KEY: 'sk-or' });
    expect(content()).toBe('AI_PROVIDER=claude-code\nOPENROUTER_API_KEY=sk-or\n');
  });

  it('takes every line of a name out for an undefined value, and makes no file to take one out of', () => {
    written('ORDEWELL_AUTONOMOUS_MODE=false\nKEEP=1\nexport ORDEWELL_AUTONOMOUS_MODE=true\n');
    writeEnvFileVars(file, { ORDEWELL_AUTONOMOUS_MODE: undefined });
    expect(content()).toBe('KEEP=1\n');

    writeEnvFileVars(file, { KEEP: undefined });
    expect(content()).toBe('');

    const absent = join(dir, 'absent', '.env');
    writeEnvFileVars(absent, { KEEP: undefined });
    expect(existsSync(dirname(absent))).toBe(false);
  });

  it('never matches a name by pattern: a key is only ever its own line', () => {
    written('OPENROUTER_API_KEY_OLD=kept\nXOPENROUTER_API_KEY=kept\n');
    writeEnvFileVars(file, { OPENROUTER_API_KEY: 'new' });
    expect(content()).toBe('OPENROUTER_API_KEY_OLD=kept\nXOPENROUTER_API_KEY=kept\nOPENROUTER_API_KEY=new\n');
  });

  it.each([
    ['a line feed', 'sk-or\nAI_PROVIDER=evil'],
    ['a carriage return', 'sk-or\rAI_PROVIDER=evil'],
  ])('refuses a value with %s, writing nothing of any variable', (_label, value) => {
    written('KEEP=1\n');
    expect(() => writeEnvFileVars(file, { GEMINI_API_KEY: 'fine', OPENROUTER_API_KEY: value })).toThrow(/line break/);
    expect(content()).toBe('KEEP=1\n');
  });

  it('refuses a value no line reads back whole, without repeating it, writing nothing', () => {
    written('KEEP=1\n');
    const value = `'' #" #'`;
    let message = '';
    try { writeEnvFileVars(file, { GEMINI_API_KEY: 'fine', OPENROUTER_API_KEY: value }); } catch (err) { message = String(err); }
    expect(message).toMatch(/OPENROUTER_API_KEY.*cannot hold/);
    expect(message).not.toContain(value);
    expect(content()).toBe('KEEP=1\n');
  });

  it.each([['KEY.*'], ['1KEY'], ['KEY NAME'], ['']])('refuses %j as a name, writing nothing', (name) => {
    expect(() => writeEnvFileVars(file, { GEMINI_API_KEY: 'fine', [name]: 'value' })).toThrow(/valid environment variable/);
    expect(existsSync(file)).toBe(false);
  });

  it('writes a file a reader of the same rules reads back exactly', () => {
    written('\uFEFF# keys\r\nexport A=1\r\n B = 2 \r\nA=3');
    writeEnvFileVars(file, { A: 'x', B: 'y', C: 'z' });
    expect(readEnvFile(file)).toEqual({ A: 'x', B: 'y', C: 'z' });
  });
});

describe('loadEnvFileInto', () => {
  it('fills each variable the environment lacks, parsed as readEnvFile parses it', () => {
    written('# saved by ordewell\r\nexport QUOTED="sk-or-v1-abc"\r\nEMPTY=\r\nWITH_EQ=a=b\r\n');
    const env: NodeJS.ProcessEnv = {};
    loadEnvFileInto(env, file);
    expect(env).toEqual({ QUOTED: 'sk-or-v1-abc', EMPTY: '', WITH_EQ: 'a=b' });
  });

  it('keeps a value the environment already holds, an empty one too, over the file', () => {
    written('LAUNCHED=from-file\nLAUNCHED_EMPTY=from-file\nONLY_FILE=from-file\n');
    const env: NodeJS.ProcessEnv = { LAUNCHED: 'from-launch', LAUNCHED_EMPTY: '' };
    loadEnvFileInto(env, file);
    expect(env).toEqual({ LAUNCHED: 'from-launch', LAUNCHED_EMPTY: '', ONLY_FILE: 'from-file' });
  });

  it('leaves out every variable `admit` refuses', () => {
    written('OWNED=from-file\nOTHER=from-file\n');
    const env: NodeJS.ProcessEnv = {};
    loadEnvFileInto(env, file, (key) => key !== 'OWNED');
    expect(env).toEqual({ OTHER: 'from-file' });
  });

  it('loads nothing from a file that is not there', () => {
    const env: NodeJS.ProcessEnv = { KEPT: '1' };
    loadEnvFileInto(env, join(dir, 'missing.env'));
    expect(env).toEqual({ KEPT: '1' });
  });
});
