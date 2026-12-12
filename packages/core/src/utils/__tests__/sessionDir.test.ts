import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { getStateDir } from '../fsHelpers';
import { getSessionsDir, idSegment } from '../sessionDir';

function encoded(id: string): string {
  return `~${Buffer.from(id, 'utf-8').toString('hex')}`;
}

describe('idSegment', () => {
  it('returns a plain id unchanged', () => {
    expect(idSegment('session-abc_1.2')).toBe('session-abc_1.2');
  });

  it('hex-encodes ids that could climb out of a directory or are not portable', () => {
    expect(idSegment('../x')).toBe(encoded('../x'));
    expect(idSegment('a/b')).toBe(encoded('a/b'));
    expect(idSegment('a\\b')).toBe(encoded('a\\b'));
    expect(idSegment('.hidden')).toBe(encoded('.hidden'));
    expect(idSegment('')).toBe(encoded(''));
    expect(idSegment('has space')).toBe(encoded('has space'));
    expect(idSegment('a'.repeat(129))).toBe(encoded('a'.repeat(129)));
  });

  it('leaves a 128-character plain id unchanged', () => {
    const id = 'a'.repeat(128);
    expect(idSegment(id)).toBe(id);
  });

  it('is deterministic and does not collide on the cases above', () => {
    const inputs = [
      'session-abc_1.2',
      '../x',
      'a/b',
      'a\\b',
      '.hidden',
      '',
      'has space',
      'a'.repeat(129),
      'a'.repeat(128),
    ];
    const outputs = inputs.map((id) => idSegment(id));

    for (const id of inputs) {
      expect(idSegment(id)).toBe(idSegment(id));
    }
    expect(new Set(outputs).size).toBe(inputs.length);
  });
});

describe('getSessionsDir', () => {
  it('places sessions under getStateDir for the same base', () => {
    expect(getSessionsDir('/tmp/base')).toBe(path.join(getStateDir('/tmp/base'), 'sessions'));
  });
});
