import { describe, expect, it } from 'vitest';
import { formatSize } from '../fileView';

describe('a file\'s size as the tabs write it', () => {
  it('is said in MB once the KB round up to 1024.0', () => {
    expect(formatSize(1_048_524)).toBe('1023.9 KB');
    expect(formatSize(1024 ** 2 - 1)).toBe('1.0 MB');
  });
});
