import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { AccountLimitSnapshot, UsageBlock } from '@ordewell/core';
import { TouchContext } from '../../touch';
import UsageLine from '../UsageLine';

const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
const limits: AccountLimitSnapshot[] = [{
  harness: 'claude-code', label: 'Claude Code', status: 'fresh', plan: 'Max', readAt: new Date().toISOString(),
  buckets: [{ id: 'account', windows: [
    { slot: 'primary', usedPercent: 24, durationMinutes: 300, resetsAt: inAnHour },
    { slot: 'secondary', usedPercent: 88, durationMinutes: 7 * 24 * 60, resetsAt: inAnHour },
  ] }],
}];
const block = {
  type: 'usage', id: 'u', totals: { reportedCost: { usd: 1.5 } }, contextFill: { usedTokens: 61_000, windowTokens: 1_000_000 },
  byModel: [{ source: 'claude-code', model: 'opus', totals: { reportedCost: { usd: 1.5 } } }], bySubagent: { explorer: { reportedCost: { usd: 0.25 } } },
} as unknown as UsageBlock;

const onPhone = (line: JSX.Element) => render(<TouchContext.Provider value={{ commands: [] }}>{line}</TouchContext.Provider>);

describe('the usage line under a finger', () => {
  it('says how full the context is and the limit closest to full, and nothing else', () => {
    onPhone(<UsageLine block={block} limits={limits} />);
    expect(screen.getByRole('button').textContent).toBe('Context 6% · Weekly limit 88%');
  });

  it('opens onto all that a hover says elsewhere, reset times included, and closes again', () => {
    onPhone(<UsageLine block={block} limits={limits} />);
    fireEvent.click(screen.getByRole('button'));
    const text = screen.getByRole('region', { name: 'Usage' }).textContent;
    for (const said of ['61,000 of 1,000,000 tokens', '5h: 24% used, resets', 'Weekly: 88% used, resets', 'Plan: Max', 'claude-code / opus: $1.50', 'explorer: $0.25']) expect(text).toContain(said);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('falls back to the cost, and draws nothing when nothing is known', () => {
    const { rerender } = onPhone(<UsageLine block={{ ...block, contextFill: undefined, bySubagent: undefined } as UsageBlock} limits={[]} />);
    expect(screen.getByRole('button').textContent).toBe('$1.50');
    rerender(<TouchContext.Provider value={{ commands: [] }}><UsageLine limits={[]} /></TouchContext.Provider>);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says what the plan\'s tasks cost in all once it is open, also before the planner has said anything of its own', () => {
    const tasks = [{ attemptUsage: [{ attempt: 1, runner: 'claude-code', startedAt: '', wallTimeMs: 1, totals: { reportedCost: { USD: 7.89 } }, byModel: [] }] }];
    onPhone(<UsageLine limits={[]} tasks={tasks} />);
    expect(screen.getByRole('button').textContent).toBe('Usage');
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('region', { name: 'Usage' }).textContent).toBe('CostTasks total: $7.89 · without planner');
  });

  it('stays the one line it was where there is a pointer', () => {
    render(<UsageLine block={block} limits={limits} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.querySelector('.usage-line')?.textContent).toContain('Planner ctx 61k (6%)');
  });
});
