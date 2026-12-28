import { useEffect, useRef, useState } from 'react';
import type { PlanList } from '@ordewell/core';
import { arrange, isCalm, type Arrangement } from './graphLayout';

const LOOK_AGAIN_MS = 5_000;
const EMPTY: Arrangement = { over: new Set(), live: new Set(), rank: new Map() };

const same = (a: Arrangement, b: Arrangement): boolean => a.over.size === b.over.size && a.live.size === b.live.size && a.rank.size === b.rank.size
  && [...a.rank].every(([id, at]) => b.rank.get(id) === at) && [...b.over].every((id) => a.over.has(id)) && [...b.live].every((id) => a.live.has(id));

interface Held { sessionId: string | null; heard: boolean; arrangement: Arrangement; turn: number }

/**
 * The arrangement the graph is drawn by: taken as it opens and kept until a
 * calm moment ({@link isCalm}), whatever finishes or starts meanwhile. `turn`
 * counts the times it was taken anew. `heard` is whether the run has said how
 * its tasks stand: a session opens with its plan's file first, whose tasks may
 * be long over, and that is put right at once. A run that only starts is not.
 */
export function useArrangement(list: Pick<PlanList<{ id: string }>, 'groups'> | undefined, sessionId: string | null, heard: boolean): { arrangement: Arrangement; turn: number } {
  const [held, setHeld] = useState<Held | null>(null);
  const latest = useRef(list);
  latest.current = list;
  const touched = useRef(Date.now());
  const changed = useRef(Date.now());
  /** The first change since the graph was last put in order; null while there is none. */
  const behind = useRef<number | null>(null);
  const stood = useRef(EMPTY);
  // A run speaks every few seconds; only what moves a task between the List's groups is news here.
  useEffect(() => {
    const now = list ? arrange(list) : EMPTY;
    if (!same(stood.current, now)) {
      changed.current = Date.now();
      behind.current ??= changed.current;
    }
    stood.current = now;
  }, [list]);

  let current = held;
  if (list && (!held || held.sessionId !== sessionId)) current = { sessionId, heard, arrangement: arrange(list), turn: 0 };
  else if (list && held && heard && !held.heard) {
    const arrangement = arrange(list);
    current = { ...held, heard, arrangement: [...arrangement.over].every((id) => held.arrangement.over.has(id)) ? held.arrangement : arrangement };
  }
  if (current !== held) setHeld(current);

  useEffect(() => {
    const touch = (): void => { touched.current = Date.now(); };
    const settle = (): void => {
      const now = latest.current;
      const moments = { touched: touched.current, changed: changed.current, behind: behind.current ?? changed.current };
      if (!now || !isCalm({ now: Date.now(), ...moments, hidden: document.visibilityState === 'hidden' })) return;
      behind.current = null;
      setHeld((was) => {
        const arrangement = arrange(now);
        return !was || same(was.arrangement, arrangement) ? was : { ...was, arrangement, turn: was.turn + 1 };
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
  return { arrangement: current?.arrangement ?? EMPTY, turn: current?.turn ?? 0 };
}
