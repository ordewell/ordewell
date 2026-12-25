// The bindings wrangler.jsonc declares, typed for the Worker and its tests.
declare namespace Cloudflare {
  interface Env {
    /** One room per computer, named by its relay public key. */
    ROOM: DurableObjectNamespace<import('./room').RelayRoom>;
    /** One counter per client address, over all its rooms. */
    ADDRESS_METER: DurableObjectNamespace<import('./addressMeter').AddressMeter>;
    /** Where sealed pairing invites wait for a typed code: one object for the relay (src/codeDesk.ts). */
    CODE_DESK: DurableObjectNamespace<import('./codeDesk').CodeDesk>;
    /** Connects per address (an IPv4 address or an IPv6 /64), counted before any room is touched. */
    ADDRESS_LIMITER: RateLimit;
    /** Connects per IPv6 /48. */
    SITE_LIMITER: RateLimit;
    /** Connects per signing key and room, counted before the room is touched. */
    CONNECT_LIMITER: RateLimit;
    /** The relay's own counts. The official relay's only: Analytics Engine has to be turned on in an account. */
    COUNTS?: AnalyticsEngineDataset;
    /** The stop switch. Set to anything but `0`, `off` or nothing, the relay takes no connection. */
    RELAY_STOP?: string;
    /** How many requests a day the relay's budgets are parts of. Digits alone, 1,000 or more; anything else is the free plan's 100,000. */
    RELAY_DAY_REQUESTS?: string;
  }
}

type Env = Cloudflare.Env;
