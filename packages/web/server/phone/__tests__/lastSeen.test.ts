import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeDir } from '@ordewell/core/testing';
import { LastSeen } from '../lastSeen';

const NOON = Date.parse('2026-12-23T12:00:00.000Z');

describe('LastSeen', () => {
  let dir: string;
  let seen: LastSeen;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ordewell-seen-'));
    seen = new LastSeen(dir);
  });
  afterEach(() => removeDir(dir));

  it('keeps the minute each phone was last here', () => {
    seen.note(['a'], ['a', 'b'], NOON);
    seen.note(['b'], ['a', 'b'], NOON + 3_600_000);

    expect([...new LastSeen(dir).all()]).toEqual([['a', '2026-12-23T12:00:00.000Z'], ['b', '2026-12-23T13:00:00.000Z']]);
  });

  it('writes at most once a minute for a phone that stays, and again when the clock was put back', () => {
    seen.note(['a'], ['a'], NOON);
    seen.note(['a'], ['a'], NOON + 59_000);
    expect(seen.all().get('a')).toBe('2026-12-23T12:00:00.000Z');
    seen.note(['a'], ['a'], NOON + 60_000);
    expect(seen.all().get('a')).toBe('2026-12-23T12:01:00.000Z');
    seen.note(['a'], ['a'], NOON - 3_600_000);
    expect(seen.all().get('a')).toBe('2026-12-23T11:00:00.000Z');
  });

  it('forgets a phone that is no longer paired', () => {
    seen.note(['old'], ['old'], NOON);
    seen.note(['a'], ['a'], NOON);
    expect([...seen.all().keys()]).toEqual(['a']);
  });

  it.each(['not json', '{"v":2,"phones":{"a":"2026-12-23T12:00:00.000Z"}}', '{"v":1,"phones":{"a":"never"}}', '{"v":1,"phones":null}'])('starts again from a file it cannot use: %s', (text) => {
    writeFileSync(join(dir, 'seen.json'), text);
    expect(seen.all().size).toBe(0);
    seen.note(['a'], ['a'], NOON);
    expect(JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8'))).toEqual({ v: 1, phones: { a: '2026-12-23T12:00:00.000Z' } });
  });
});
