import { useCallback, useEffect, useRef, useState } from 'react';
import type { TreeOverview } from '@ordewell/core';
import type { ChatBridge } from '../bridge';
import type { HostToWebview } from '../shared/protocol';

export interface TreePages {
  /** The pages read so far, in order. */
  pages: readonly TreeOverview[];
  /** Why the last read brought none. */
  error: string;
  more(): void;
}

/**
 * The tree's view a page at a time (ADR-0055 D20), read while `shown` and
 * again as `moved` changes. A tree of many plans moves often, so moves that
 * come while an answer is out are one more read, after it.
 */
export function useTreePages(bridge: ChatBridge, { under, shown, moved }: { under?: string; shown: boolean; moved: unknown }): TreePages {
  const [pages, setPages] = useState<readonly TreeOverview[]>([]);
  const [error, setError] = useState('');
  const held = useRef(pages);
  held.current = pages;
  /** The request that is out, and the page it is for. */
  const out = useRef<{ requestId: string; at: number } | null>(null);
  const stale = useRef(false);
  const prefix = useRef(Math.random().toString(36).slice(2));
  const next = useRef(0);

  const ask = useCallback((at: number, from: number) => {
    const requestId = `${prefix.current}-${next.current++}`;
    out.current = { requestId, at };
    bridge.post({ type: 'readTree', requestId, ...(under === undefined ? {} : { under }), from });
  }, [bridge, under]);

  useEffect(() => {
    if (!shown) { out.current = null; stale.current = false; return; }
    if (out.current) stale.current = true;
    else ask(0, 1);
  }, [shown, moved, ask]);

  useEffect(() => bridge.subscribe((msg: HostToWebview) => {
    if (msg.type !== 'treePage' || msg.requestId !== out.current?.requestId) return;
    const { at } = out.current;
    out.current = null;
    if (msg.view === undefined) { setError(msg.error); return; }
    const { view } = msg;
    setError('');
    const now = [...held.current.slice(0, at), view, ...(view.next === undefined ? [] : held.current.slice(at + 1))];
    held.current = now;
    setPages(now);
    if (stale.current) { stale.current = false; ask(0, 1); }
    // A move is read through every page that is open, one after the other.
    else if (view.next !== undefined && at + 1 < now.length) ask(at + 1, view.next);
  }), [bridge, ask]);

  const more = useCallback(() => {
    const last = held.current.at(-1);
    if (last?.next !== undefined && !out.current) ask(held.current.length, last.next);
  }, [ask]);

  return { pages, error, more };
}
