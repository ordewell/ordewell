import { describe, expect, it } from 'vitest';
import { suggestCommand } from '../commandSuggestion';

describe('suggestCommand', () => {
  it.each(['stauts', 'stats', 'statuts', 'statuz', 'stauzs'])('suggests status for %s', (name) => {
    expect(suggestCommand(name, ['status', 'stop', 'setup'])).toBe('status');
  });

  it('prefers the closest candidate', () => {
    expect(suggestCommand('plna', ['plan', 'play'])).toBe('plan');
  });

  it('returns no suggestion when candidates are too distant or missing', () => {
    expect(suggestCommand('zzzzzzzzzz', ['status', 'stop'])).toBeUndefined();
    expect(suggestCommand('stauts', [])).toBeUndefined();
    expect(suggestCommand('rn', ['run'])).toBe('run');
    expect(suggestCommand('x', ['run'])).toBeUndefined();
  });

  it('does not guess between equally close commands', () => {
    expect(suggestCommand('cat', ['car', 'cap'])).toBeUndefined();
    expect(suggestCommand('cat', ['cap', 'car'])).toBeUndefined();
  });

  it('does not suggest commands for flags, empty names or inherited names', () => {
    expect(suggestCommand('--stauts', ['status'])).toBeUndefined();
    expect(suggestCommand('', ['run'])).toBeUndefined();
    expect(suggestCommand('constructor', ['constructors'])).toBeUndefined();
    expect(suggestCommand('toString', ['toStrings'])).toBeUndefined();
  });
});
