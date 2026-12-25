import { describe, expect, it } from 'vitest';
import { SpendNews } from '../SpendNews';

describe('what a planner is told of its spending (ADR-0056 M5)', () => {
  const yours = (spent: number) => ({ id: '', name: 'yours', spent, limit: 30_000_000 });

  it('says it once it moved by a tenth of the budget, and then not until it did again', () => {
    const news = new SpendNews();
    expect(news.line([yours(2_900_000)])).toBeUndefined();
    expect(news.line([yours(12_000_000)])).toBe('Tokens spent: yours 12M of 30M, 18M left');
    expect(news.line([yours(14_900_000)])).toBeUndefined();
    expect(news.line([yours(15_000_000)])).toBe('Tokens spent: yours 15M of 30M, 15M left');
  });

  it('says nothing of a budget of nothing', () => {
    expect(new SpendNews().line([{ id: 'd', name: '#3', spent: 0, limit: 0 }])).toBeUndefined();
  });

  it('names only the child that moved, and marks an estimate', () => {
    const news = new SpendNews();
    news.line([yours(12_000_000)]);
    expect(news.line([yours(12_100_000), { id: 'd', name: '#3', spent: 4_100_000, limit: 4_000_000, estimated: true }])).toBe('Tokens spent: #3 ≈4.1M of 4M, ≈0 left');
  });
});
