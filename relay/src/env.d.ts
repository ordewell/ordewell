// The bindings wrangler.jsonc declares, typed for the Worker and its tests.
declare namespace Cloudflare {
  interface Env {
    /** One room per computer, named by its relay public key. */
    ROOM: DurableObjectNamespace<import('./room').RelayRoom>;
    /** Connects per address (an IPv4 address or an IPv6 /64), counted before any room is touched. */
    ADDRESS_LIMITER: RateLimit;
    /** Connects per IPv6 /48. */
    SITE_LIMITER: RateLimit;
    /** Connects per signing key and room, counted before the room is touched. */
    CONNECT_LIMITER: RateLimit;
    /** Rooms per address that may start to keep a list. */
    ROOM_LIMITER: RateLimit;
    /** Lots of frames per address, over every room it is in. */
    FRAME_LIMITER: RateLimit;
    /** The relay's own counts. The official relay's only: Analytics Engine has to be turned on in an account. */
    COUNTS?: AnalyticsEngineDataset;
    /** The stop switch. Set to anything but `0`, `off` or nothing, the relay takes no connection. */
    RELAY_STOP?: string;
  }
}

type Env = Cloudflare.Env;
