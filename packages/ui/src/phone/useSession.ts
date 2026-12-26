import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { SessionSnapshotView } from '../host/DaemonSessionHost';
import type { PhoneSessionHost } from './phoneSessionHost';

export function useSession(host: PhoneSessionHost): SessionSnapshotView {
  return useSyncExternalStore(host.subscribe, host.getSnapshot);
}

/** One change at a time: what is on its way holds the controls, and the computer's answer is what they show next. */
export function useSaving(host: PhoneSessionHost): [boolean, (send: () => Promise<void>) => void] {
  const [saving, setSaving] = useState(0);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, [host]);
  return [saving > 0, (send) => {
    setSaving((n) => n + 1);
    void send().finally(() => { if (live.current) setSaving((n) => n - 1); });
  }];
}
