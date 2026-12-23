import { describe, expect, it } from 'vitest';
import { MAX_PATCH_LINES, patchLines } from '../changes';

describe('a file\'s patch on the phone', () => {
  it('is its hunks, without git\'s own lines', () => {
    const patch = 'diff --git a/a.ts b/a.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@ f()\n same\n-old\n+new\n\\ No newline at end of file\n';
    expect(patchLines(patch)).toEqual([
      { kind: 'head', text: '@@ -1,2 +1,2 @@ f()' }, { kind: 'same', text: 'same' }, { kind: 'removed', text: 'old' }, { kind: 'added', text: 'new' },
    ]);
  });

  it('is cut where a phone is no place to read on, and says so', () => {
    const lines = patchLines(`@@ -0,0 +1,9000 @@\n${'+x\n'.repeat(9000)}`);
    expect(lines).toHaveLength(MAX_PATCH_LINES + 1);
    expect(lines.at(-1)).toMatchObject({ kind: 'head', text: expect.stringContaining('on the computer') });
  });
});
