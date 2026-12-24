import { useSyncExternalStore } from 'react';
import type { SessionSnapshotView } from '../host/DaemonSessionHost';
import type { PhoneSessionHost } from './phoneSessionHost';

export function useSession(host: PhoneSessionHost): SessionSnapshotView {
  return useSyncExternalStore(host.subscribe, host.getSnapshot);
}
