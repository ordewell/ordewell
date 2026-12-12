import type { Context } from 'hono';
import { labelFrom, machineFromHeaders, type ExecutionActor, type MachineLabel } from '@ordewell/core';
import type { OrchestratorPool } from '../pool/orchestratorPool';

/** The machine a request says it comes from, against the one doing the work (ADR-0084 M9); undefined for a client that names none. */
export function callerMachine(c: Context, pool: OrchestratorPool): MachineLabel | undefined {
  const caller = machineFromHeaders(c.req.header());
  return caller && pool.machine ? labelFrom(caller, pool.machine) : undefined;
}

/**
 * For an act that has no other record, a plan edit or an answer to the planner:
 * kept when it came from another machine, or while one is connected, so who did
 * what can be told apart. A session nobody else is on gains no lines.
 */
export function recordedMachine(c: Context, pool: OrchestratorPool, sessionId: string): MachineLabel | undefined {
  const from = callerMachine(c, pool);
  return from && (from.elsewhere || pool.connectedTo(sessionId).length > 0) ? from : undefined;
}

export function userActor(from: MachineLabel | undefined): ExecutionActor {
  return from ? { kind: 'user', from } : { kind: 'user' };
}
