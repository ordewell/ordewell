import { describe, expect, it } from 'vitest';
import { TASK_DIFF_RUN_CLOSED, TASK_DIFF_RUN_MERGED } from '../../../../core/src/services/taskDiffRead';
import type { DaemonTransport } from '../../host/daemonTransport';
import { runSettingRiskConfirmations } from '../../host/confirmations';
import { MAX_PATCH_LINES, patchLines, readTaskFiles } from '../changes';

describe('what the phone says', () => {
  it('of a task whose session has not run, without the daemon\'s own terms', async () => {
    const transport = { call: async () => ({ ok: true, status: 200, data: { available: false, cause: 'no-run', reason: 'Task diff is not available: this session has no isolated run.' } }) } as unknown as DaemonTransport;
    expect(await readTaskFiles(transport, { sessionId: 's1', taskId: 't1' })).toEqual({ nothing: 'No changes to show: this session has no run to read them from.' });
  });

  it('of a task whose run is over, where its changes are now', async () => {
    const of = (reason: string) => readTaskFiles({ call: async () => ({ ok: true, status: 200, data: { available: false, cause: 'not-attributable', reason } }) } as unknown as DaemonTransport, { sessionId: 's1', taskId: 't1' });
    expect(await of(TASK_DIFF_RUN_MERGED)).toEqual({ nothing: 'No changes kept for this task. What this run merged is in your branch on the computer.' });
    expect(await of(TASK_DIFF_RUN_CLOSED)).toEqual({ nothing: 'This run has ended. If its changes were merged, they are in your branch on the computer.' });
  });

  it('before Subplanners are turned on, once', () => {
    const [asked] = runSettingRiskConfirmations({ delegationTokens: 200_000_000 }, 0, true);
    expect(asked!.detail!.match(/no person reads it/g)).toHaveLength(1);
    expect(asked!.detail).toMatch(/keep their usual network access.*in a container only with the containers setting/s);
  });
});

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
