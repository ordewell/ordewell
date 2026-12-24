import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { ChildPlanHandle, SessionMessage } from '@ordewell/core';
import { ChildStreams } from '../childStreams';
import { StreamSequence } from '../streamSequence';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function openChild(metered: boolean) {
  const frames: Array<Record<string, unknown>> = [];
  const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (payload: string) => frames.push(JSON.parse(payload) as Record<string, unknown>), close: vi.fn() } as unknown as WebSocket;
  let tell: (message: SessionMessage) => void = () => undefined;
  const child = { view: () => ({ run: {} }), watch: (listener: typeof tell) => { tell = listener; return () => undefined; } } as unknown as ChildPlanHandle;
  const streams = new ChildStreams(new StreamSequence('stream'), () => true, () => metered);
  streams.join('root', 'child', child, ws, undefined);
  return { streams, ws, tell: (text: string) => tell({ type: 'planner_text_delta', turnId: 't', segmentId: 's', text }), texts: () => frames.filter((f) => f.type === 'planner_text_delta').map((f) => `${f.seq}:${f.text}`) };
}

describe('a child plan a metered socket follows', () => {
  it('tells what streams in fewer frames, on its own numbers', () => {
    const { tell, texts } = openChild(true);
    tell('One'); tell(' two'); tell(' three');
    vi.advanceTimersByTime(250);
    expect(texts()).toEqual(['1:One', '2: two three']);
  });

  it('accounts for what it holds in the position it gives', () => {
    const { streams, tell, texts } = openChild(true);
    tell('One'); tell(' two');
    expect(streams.position('root', 'child').seq).toBe(2);
    vi.advanceTimersByTime(1000);
    expect(texts()).toEqual(['1:One', '2: two']);
  });

  it('tells what it holds before the root closes', () => {
    const { streams, tell, texts } = openChild(true);
    tell('One'); tell(' two');
    streams.closeRoot('root', 1012);
    expect(texts()).toEqual(['1:One', '2: two']);
  });

  it('is told piece by piece when no socket on it is metered', () => {
    const { tell, texts } = openChild(false);
    tell('One'); tell(' two');
    expect(texts()).toEqual(['1:One', '2: two']);
  });
});
