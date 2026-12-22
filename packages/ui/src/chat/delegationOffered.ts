import { createContext, useContext } from 'react';

/**
 * Whether delegation is offered (ADR-0056 M9): every build offers it unless
 * the kill switch `ORDEWELL_DELEGATION=0` is set. A webview cannot read the
 * environment, so its host says, with the run settings, what its daemon
 * answered. Until it has said, nothing about delegation shows.
 */
export const DelegationOfferedContext = createContext(false);

export function useDelegationOffered(): boolean {
  return useContext(DelegationOfferedContext);
}
