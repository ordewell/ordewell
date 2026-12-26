/**
 * The owner's stop switch, read from the configuration: `wrangler secret put
 * RELAY_STOP`. Any value stops the relay but the few that plainly say no, so a
 * switch thrown in a hurry with the wrong word still stops it.
 */
export const stopped = (env: Env): boolean => thrown(env.RELAY_STOP);

/**
 * The same for push alone, `RELAY_PUSH_STOP`: no version from before the `PushDesk`
 * can come back, so a fault in push has to be stopped without a rollback. The
 * endpoint then answers as one that was never given an Apple key.
 */
export const pushStopped = (env: Env): boolean => thrown(env.RELAY_PUSH_STOP);

const thrown = (setting: string | undefined): boolean => !['', '0', 'off', 'no', 'false'].includes((setting ?? '').trim().toLowerCase());
