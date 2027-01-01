import { describe, it, expect } from 'vitest';
import { flag, flagGiven, hasFlag, flags, positionals } from '../args';

describe('flag', () => {
  it('returns the value after the flag', () => {
    expect(flag(['--goal', 'my task', '--other'], '--goal')).toBe('my task');
  });

  it('returns undefined for missing flag', () => {
    expect(flag(['--goal', 'my task'], '--runner')).toBeUndefined();
  });

  it('refuses a flag with no value', () => {
    expect(() => flag(['--goal'], '--goal')).toThrow('Missing value for --goal');
  });

  it('does not take the next option as the value', () => {
    expect(() => flag(['--goal', '--reply', 'yes'], '--goal')).toThrow('Missing value for --goal');
  });

  it('refuses an empty value, except for the optional notes', () => {
    expect(() => flag(['--goal', ''], '--goal')).toThrow('Missing value for --goal');
    expect(() => flag(['--goal='], '--goal')).toThrow('Missing value for --goal');
    expect(flag(['--description', ''], '--description')).toBe('');
    expect(flag(['--reason='], '--reason')).toBe('');
  });

  it('still takes a value that starts with -- after an equals sign', () => {
    expect(flag(['--goal=--reply'], '--goal')).toBe('--reply');
  });

  it('does not read options after a lone --', () => {
    expect(flag(['--', '--goal'], '--goal')).toBeUndefined();
  });

  it('returns undefined for empty args', () => {
    expect(flag([], '--goal')).toBeUndefined();
  });

  it('reads --name=value as the same flag', () => {
    expect(flag(['--goal=my task', '--other'], '--goal')).toBe('my task');
    expect(flag(['--port=4242'], '--port')).toBe('4242');
  });

  it('does not match a longer flag that starts with the same name', () => {
    expect(flag(['--goal-file=x'], '--goal')).toBeUndefined();
  });
});

describe('the message for an option where the value should be', () => {
  it('does not repeat a value with spaces, which may be a whole prompt', () => {
    expect(() => flag(['--prompt', '--help must\nlist every option'], '--prompt'))
      .toThrow(/^Missing value for --prompt\. A value that starts with -- is written --prompt=<value>\.$/);
  });
});

describe('flags', () => {
  it('returns empty array when flag is not present', () => {
    expect(flags(['--goal', 'my task'], '--runner')).toEqual([]);
  });

  it('returns single value when flag appears once', () => {
    expect(flags(['--runner', 'claude-code', '--other'], '--runner')).toEqual(['claude-code']);
  });

  it('returns multiple values when flag appears multiple times', () => {
    expect(flags(['--runner', 'claude-code', '--runner', 'opencode'], '--runner')).toEqual(['claude-code', 'opencode']);
  });

  it('returns empty array for empty args', () => {
    expect(flags([], '--runner')).toEqual([]);
  });

  it('refuses an occurrence with no value, or with another option after it', () => {
    expect(() => flags(['--runner'], '--runner')).toThrow('Missing value for --runner');
    expect(() => flags(['--runner', 'codex', '--runner', '--yes'], '--runner')).toThrow('Missing value for --runner');
  });

  it('refuses an empty occurrence', () => {
    expect(() => flags(['--runner='], '--runner')).toThrow('Missing value for --runner');
    expect(() => flags(['--runner', ''], '--runner')).toThrow('Missing value for --runner');
  });

  it('does not read options after a lone --', () => {
    expect(flags(['--runner', 'codex', '--', '--runner'], '--runner')).toEqual(['codex']);
  });

  it('reads repeated --name=value occurrences', () => {
    expect(flags(['--runner=a', '--runner', 'b', '--runner=c'], '--runner')).toEqual(['a', 'b', 'c']);
  });
});

describe('hasFlag', () => {
  it('returns true when flag exists', () => {
    expect(hasFlag(['--daemon', '--port', '8080'], '--daemon')).toBe(true);
  });

  it('returns false when flag does not exist', () => {
    expect(hasFlag(['--port', '8080'], '--daemon')).toBe(false);
  });

  it('returns false for empty args', () => {
    expect(hasFlag([], '--daemon')).toBe(false);
  });
});

describe('positionals', () => {
  it('skips flags and their values', () => {
    expect(positionals(['--session-id', 's1', '3'])).toEqual(['3']);
  });

  it('keeps positionals that precede flags', () => {
    expect(positionals(['load', 'session-42', '--workspace', '/tmp'])).toEqual(['load', 'session-42']);
  });

  it('does not swallow the argument after a boolean flag', () => {
    expect(positionals(['--json', 'list'])).toEqual(['list']);
  });

  it('returns an empty array when only flags are present', () => {
    expect(positionals(['--port', '4242', '--json'])).toEqual([]);
  });

  it('does not read the second half of --name=value as a positional', () => {
    expect(positionals(['delete', '--workspace=/tmp', '--json'])).toEqual(['delete']);
  });
});

describe('flagGiven', () => {
  it('tells a flag with no value from one that is absent', () => {
    expect(flagGiven(['--title', 'x', '--type'], '--type')).toBe(true);
    expect(() => flag(['--title', 'x', '--type'], '--type')).toThrow('Missing value for --type');
    expect(flagGiven(['--title', 'x'], '--type')).toBe(false);
  });

  it('counts --name=value and ignores a longer flag with the same prefix', () => {
    expect(flagGiven(['--type=user'], '--type')).toBe(true);
    expect(flagGiven(['--type-x=user'], '--type')).toBe(false);
  });
});
