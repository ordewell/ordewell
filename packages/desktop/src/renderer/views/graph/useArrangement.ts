import { useEffect, useRef, useState } from 'react';
import type { PlanList } from '@ordewell/core';
import { arrange, isCalm, type Arrangement } from './nowLayout';

const LOOK_AGAIN_MS = 5_000;
const EMPTY: Arrangement = { over: new Set(), live: new Set(), rank: new Map() };

const same = (a: Arrangement, b: Arrangement): boolean => a.over.size === b.over.size && a.live.size === b.live.size && a.rank.size === b.rank.size
  && [...a.rank].every(([id, at]) => b.rank.get(id) === at) && [...b.over].every((id) => a.over.has(id)) && [...b.live].every((id) => a.live.has(id));

/**
 * The arrangement the graph is drawn by: taken as it opens and kept until a
 * calm moment ({@link isCalm}), whatever finishes or starts meanwhile.
 * `ready` is whether the run has said how its tasks stand: before that there
 * is nothing to keep still.
 */
export function useArrangement(list: Pick<PlanList<{ id: string }>, 'groups'> | undefined, sessionId: string | null, ready: boolean, beforeSettle: () => void): Arrangement {
  const [held, setHeld] = useState<{ sessionId: string | null; ready: boolean; arrangement: Arrangement } | null>(null);
  const latest = useRef({ list, beforeSettle });
  latest.current = { list, beforeSettle };
  const touched = useRef(Date.now());
  const changed = useRef(Date.now());
  useEffect(() => { changed.current = Date.now(); }, [list]);

  let current = held;
  if (list && (!held || held.sessionId !== sessionId || (ready && !held.ready))) {
    current = { sessionId, ready, arrangement: arrange(list) };
    setHeld(current);
  }

  useEffect(() => {
    const touch = (): void => { touched.current = Date.now(); };
    const settle = (): void => {
      const { list: now, beforeSettle: before } = latest.current;
      if (!now || !isCalm({ now: Date.now(), touched: touched.current, changed: changed.current, hidden: document.visibilityState === 'hidden' })) return;
      setHeld((was) => {
        const arrangement = arrange(now);
        if (!was || same(was.arrangement, arrangement)) return was;
        before();
        return { ...was, arrangement };
      });
    };
    const kinds = ['pointermove', 'pointerdown', 'keydown', 'wheel'] as const;
    kinds.forEach((kind) => window.addEventListener(kind, touch, { capture: true, passive: true }));
    document.addEventListener('visibilitychange', settle);
    const timer = setInterval(settle, LOOK_AGAIN_MS);
    return () => {
      kinds.forEach((kind) => window.removeEventListener(kind, touch, { capture: true }));
      document.removeEventListener('visibilitychange', settle);
      clearInterval(timer);
    };
  }, []);
  return current?.arrangement ?? EMPTY;
}
