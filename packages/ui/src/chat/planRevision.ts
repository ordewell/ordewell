import { createContext } from 'react';

/**
 * The plan the surface last heard of (ADR-0084 M8). An editor reads it as it
 * opens, so its save names what was on screen then, not what arrived under it.
 */
export const PlanRevisionContext = createContext<string | undefined>(undefined);
