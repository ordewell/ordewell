import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { RunnerNamesContext } from '@ordewell/ui/design';
import type { DaemonHost } from './DaemonHost';

/**
 * The daemon's runner list as the names every view draws a runner by, so an
 * account's runner reads the same on a card, a tab and a badge (ADR-0082).
 */
export function RunnerNames({ host, children }: { host: DaemonHost; children: ReactNode }): JSX.Element {
  const list = useSyncExternalStore(host.subscribe, () => host.getSnapshot().state.runnerList);
  const names = useMemo(() => Object.fromEntries(list.map((runner) => [runner.id, runner.displayName])), [list]);
  return <RunnerNamesContext.Provider value={names}>{children}</RunnerNamesContext.Provider>;
}
