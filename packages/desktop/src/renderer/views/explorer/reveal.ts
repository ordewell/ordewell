import type { FrameApi, ViewScope } from '../../frame/api';
import { scopeStoreFor } from '../scope/scopeStore';

/** A file or folder the tree is to open its way down to and select, asked for from anywhere in the window. */
export interface RevealRequest {
  repo: string;
  /** From the repository's root; `''` for the root itself. */
  path: string;
}

let wanted: RevealRequest | undefined;
const listeners = new Set<() => void>();

function set(next: RevealRequest | undefined): void {
  wanted = next;
  for (const listener of listeners) listener();
}

export const revealRequests = {
  get: (): RevealRequest | undefined => wanted,
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  done: (): void => set(undefined),
};

/** Shows the Explorer on `repo` in `scope`, with `path` opened and selected in its tree. */
export function revealInTree(api: FrameApi, repo: string, path: string, scope: ViewScope): void {
  scopeStoreFor(api).select(repo, scope);
  set({ repo, path });
  api.showActivity('explorer');
}
