import type { ConnectedMachine } from '@ordewell/core';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The connected machines of a row or a frame; an entry that is not one is left out. */
export function parseMachines(value: unknown): ConnectedMachine[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((m: unknown) => (isRecord(m) && typeof m.id === 'string' && typeof m.name === 'string' && typeof m.since === 'string'
    ? [{ id: m.id, name: m.name, since: m.since }]
    : []));
}
