/**
 * The owner's stop switch, read from the configuration: `wrangler secret put
 * RELAY_STOP`. Any value stops the relay but the few that plainly say no, so a
 * switch thrown in a hurry with the wrong word still stops it.
 */
export function stopped(env: Env): boolean {
  return !['', '0', 'off', 'no', 'false'].includes((env.RELAY_STOP ?? '').trim().toLowerCase());
}
