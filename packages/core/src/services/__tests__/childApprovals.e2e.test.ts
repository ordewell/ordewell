/*
 * What a real child session may do unasked (ADR-0056 M8): the approvals its
 * filesystem and web reads are given, on a real repository, with only the
 * planner and the runners faked.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IApproval } from '../../interfaces/IApproval';
import { removeDir } from '../../testing';
import { closeSessions, fakeFs, type PlannerTurn as Turn } from './sessionTestKit';
import { CALL_BLOCKED, roots, tree } from './delegatedTaskKit';

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const PAGE = { kind: 'url_fetch', subject: 'https://docs.example.com/a', scope: 'https://docs.example.com/*', detail: 'fetch' } as const;

/** The web read a child's session decides as its planner's turn runs. On 2026-12-25 every one was refused as "not covered by the planner allowlist in allowlist mode". */
async function childReads(config: Record<string, unknown>) {
  const given: IApproval[] = [];
  const decided: { granted: boolean; source?: string }[] = [];
  const READ: Turn = async (tools, text) => {
    const approval = given.at(-1)!;
    decided.push({ granted: await approval.request(PAGE), source: approval.peek?.(PAGE).source });
    return CALL_BLOCKED(tools, text);
  };
  const { parent } = tree([READ], { config, fsAdapter: { ...fakeFs(), setApproval: (approval: IApproval) => { given.push(approval); } } });
  await parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(decided).toHaveLength(1), { timeout: 20_000 });
  parent.destroy();
  return decided[0];
}

describe('a child session\'s web reads', () => {
  it.each([['Full', true], ['Guarded', false]] as const)('go as its parent\'s do under %s with the default setting', async (_level, autonomousMode) => {
    expect(await childReads({ approvalMode: 'auto', autonomousMode })).toEqual({ granted: true, source: 'mode' });
  });

  it('are refused, and nobody is asked, where its parent would ask', async () => {
    expect(await childReads({ approvalMode: 'ask', autonomousMode: false })).toEqual({ granted: false, source: 'no-channel' });
  });
});
