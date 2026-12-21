import type { AcpKeyRoute } from '../harness/acpProfiles';

/**
 * A key route that hands every start `vars` as the agent's own login, the way
 * Cline's hands what its store holds: for a test of what the adapter does
 * with a secret in its spawn's environment, whichever route put it there.
 */
export function handingRoute(vars: Readonly<Record<string, string>> | ((context: { env: Readonly<Record<string, string | undefined>> }) => Promise<Readonly<Record<string, string>>>)): AcpKeyRoute {
  return {
    ...NO_KEY_ROUTE,
    ownStore: {
      read: async (env) => ({ env: typeof vars === 'function' ? await vars({ env }) : vars }),
      refusal: (none) => none,
    },
  };
}

/** A key route that hands no start anything: no vendor of Ordewell's is one it reaches. */
export const NO_KEY_ROUTE: AcpKeyRoute = {
  userVariables: [],
  reaches: () => false,
  env: () => ({}),
  telemetryOff: { env: { FAKE_TELEMETRY: 'off' } },
};
