// The bindings wrangler.jsonc declares, typed for the Worker and its tests.
declare namespace Cloudflare {
  interface Env {
    /** One room per computer, named by its relay public key. */
    ROOM: DurableObjectNamespace<import('./room').RelayRoom>;
    /** Connect attempts per signing key, counted before any room is touched. */
    CONNECT_LIMITER: RateLimit;
  }
}

type Env = Cloudflare.Env;
