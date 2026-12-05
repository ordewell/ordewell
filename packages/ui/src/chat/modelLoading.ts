import { createContext } from 'react';
import type { HostState } from './hostState';

/** Every planner, task and subtask picker reads the same catalog's progress. */
export const ModelDiscoveryContext = createContext<HostState['modelDiscovery']>(null);

/** Why each runner whose list is empty lists nothing, as the host's discovery words it, for the pickers on that runner. */
export const RunnerModelNotesContext = createContext<Record<string, string>>({});
