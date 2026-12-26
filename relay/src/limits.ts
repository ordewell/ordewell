/**
 * What the relay allows, and why each number is what it is (ADR-0088, "Limits").
 *
 * An honest computer or phone never meets one of these. They bound what a
 * stranger can make the relay's owner pay for, since anyone can make a key.
 * All of these are counted in Durable Objects, exactly. The filter on connects in
 * wrangler.jsonc is Cloudflare's rate limit binding, which is not exact: nothing
 * here rests on it.
 */

/** Holds at most `burst`, and gets `perSecond` back. */
export interface Rate {
  burst: number;
  perSecond: number;
}

/** What a socket or a room may send: messages, and the bytes in them. */
export interface Flow {
  frames: Rate;
  bytes: Rate;
}

const MiB = 1024 * 1024;

/**
 * A daemon up to 0.18.6 sends one frame for each event of a session a phone
 * follows, and a streamed reply is some 20 to 40 events a second. Three phones
 * that watch a run of four tasks at once are 3 x 4 x 40 = 480 frames a second.
 * A later one gathers what streams (ADR-0090) and stays far below that.
 * The largest answer is 64 MiB, 1,025 frames of 64 KiB; a phone may be sent two
 * at once (`MAX_UNREAD_BYTES`), so 128 MiB may go at line speed, and twice that
 * is let through before 4 MiB a second is the rule: 4,096 full frames.
 */
export const COMPUTER_FLOW: Flow = {
  frames: { burst: 4096, perSecond: 512 },
  bytes: { burst: 256 * MiB, perSecond: 4 * MiB },
};

/**
 * A phone sends calls (the daemon takes 256 at once, then 64 a second), one
 * credit for each 128 KiB it reads (2,048 for the computer's whole burst), and
 * at most 32 MiB of request bodies at once, 513 frames.
 */
export const PHONE_FLOW: Flow = {
  frames: { burst: 4096, perSecond: 128 },
  bytes: { burst: 64 * MiB, perSecond: 1 * MiB },
};

/** Everyone in the room together: its computer at full rate and a phone or two beside it. */
export const ROOM_FLOW: Flow = {
  frames: { burst: 8192, perSecond: 768 },
  bytes: { burst: 320 * MiB, perSecond: 5 * MiB },
};

/**
 * Frames from one address over all its rooms, counted by its `AddressMeter`. A
 * room's own limit does not bound a stranger who holds a thousand rooms open,
 * and Cloudflare's spending limit does not stop an open socket. Ten computers
 * behind one address, each at its busiest, are 4,800 a second. The burst is
 * what ten seconds give back, which is as long as the meter remembers.
 */
export const ADDRESS_FRAMES: Rate = { burst: 51_200, perSecond: 5120 };

/**
 * How many frames of a socket its address pays for at a time, before they come:
 * billed as 102 requests, so that the asking is one more.
 */
export const FRAMES_PER_LOT = 2048;

/**
 * The frames a connect pays for itself. A phone that only looks sends fewer, and
 * so asks nothing more. A side that is dropped each time it gets in, twice a
 * minute, uses some half of its address's day.
 */
export const FIRST_FRAMES = 128;

/** What a connect is billed for, in frames: the requests to its room, to its address's meter and, at times, to everyone's. */
export const CONNECT_FRAMES = 60;

/**
 * The day (UTC). `requests` is what Cloudflare's free plan gives an account, of
 * Worker requests and again of Durable Object requests; the setting
 * RELAY_DAY_REQUESTS puts another number in its place. The rest are parts of it.
 *
 * One phone that watches four streaming tasks costs 1,017 frames a minute.
 * - A room, 500,000 frames: that for eight hours, or two such phones for four.
 * - An address, 1,000,000: two rooms at their most, or four people who each watch
 *   so for four hours. No one computer can use up what others behind the address
 *   have. Two addresses at their most end everyone's day; one alone cannot.
 * - Everyone, 1,400,000 frames: what is left is for those already connected,
 *   but for an address that has used as much as a room may.
 * - Everyone, 60,000 requests to the Worker. The website shares these, and a
 *   refused request is one too, so 40,000 are left for it and for refusals.
 * A count is written, and told to everyone's, once in 1/128 of the day's frames
 * (15,625) on average; of requests, once in 1/2,000 (50).
 */
export const DAY = {
  requests: 100_000, framesPerRequest: 20, room: 0.25, address: 0.5, everyoneFrames: 0.7, everyoneRequests: 0.6, lots: 128, requestLots: 2000,
} as const;

/**
 * How long a front Worker goes by what it was told of a day, everyone's or an
 * address's that is used up. No longer, or an answer from an object whose clock
 * is still before midnight would refuse people for all of the next day.
 */
export const REMEMBER_DAY_MS = 10 * 60 * 1000;

/**
 * Connects of one key that its room lets in. A phone or a computer that is
 * dropped each time it gets in asks 9 times in its first minute, and then twice
 * a minute. In a room that keeps a list each writes a row and adds a nonce to
 * the record. The room counts them itself: Cloudflare's rate limit binding,
 * asked before the room (wrangler.jsonc), counts late and may let any number by.
 */
export const CONNECTS: Rate = { burst: 20, perSecond: 20 / 60 };

/**
 * Phones added to a room's list. Each is a write to storage, the dearest thing
 * a frame can cause. A room starts with one for each phone it can hold.
 * Removing one is never refused, and there are never more removals than adds.
 */
export const NEW_PHONES: Rate & { start: number } = { burst: 16, perSecond: 1 / 300, start: 8 };

/**
 * The same from one address over all its rooms, so that a stranger's rooms
 * cannot use up the rows Cloudflare lets the relay write in a day: 1,500 phones
 * a day at most, each some four rows. A roomful of people pair in one minute.
 */
export const ADDRESS_NEW_PHONES: Rate = { burst: 60, perSecond: 1 / 60 };

/**
 * Sockets a room or one key holds, those still closing included. One at a time
 * is live for each key; the rest are of a phone whose network went away under
 * it, which stay until Cloudflare finds them dead.
 */
export const MAX_SOCKETS = { room: 128, key: 32 } as const;

/**
 * Frames read from a socket after the relay closed it. An honest one has at
 * most what was on the way, a second or two of it. Past this the sender ignores
 * the close, and each frame would still wake the room and be billed.
 */
export const MAX_FRAMES_AFTER_CLOSE = 1024;

/** The same once the socket's address may send nothing more: these frames nobody has paid for. */
export const MAX_UNPAID_FRAMES = 64;

/**
 * How often a room that keeps a list wakes to see whether it is still used. It
 * is forgotten when its computer was away at two looks in a row: 30 to 60 days.
 */
export const LOOK_EVERY_MS = 30 * 24 * 60 * 60 * 1000;

/** A sealed invite waits as long as an invite lives (core's `pairingTtlSeconds`). */
export const CODE_TTL_MS = 5 * 60 * 1000;

/**
 * How often, at most, the desk wakes to forget what is over while more is
 * waiting. Nobody gets an expired code meanwhile; its bytes stay a minute longer.
 */
export const SWEEP_CODES_EVERY_MS = 60 * 1000;

/**
 * Typed codes left from one client address: one for each pairing dialog or
 * command. A roomful of ten pairs at once. Whole again after five minutes, when
 * the codes themselves are over, so nothing about the address outlives them.
 */
export const ADDRESS_CODES_LEFT: Rate = { burst: 10, perSecond: 2 / 60 };

/**
 * The same of everybody together: 28,800 pairings a day. At most 200 wait at a
 * time, some 280 KB, and of the 100,000 rows the free plan writes in a day this
 * takes under 35,000. Ten addresses can hold it at nothing, and people then scan:
 * a limit on everyone is right here, where it would not be on connects, because
 * the QR code beside the typed one does without it.
 */
export const CODES_LEFT: Rate = { burst: 100, perSecond: 20 / 60 };

/**
 * Typed codes asked for from one address, right or wrong. A person types one in
 * ten seconds or more, and an office has ten who do at once.
 */
export const ADDRESS_CODES_TAKEN: Rate = { burst: 10, perSecond: 1 };

/**
 * The same of everybody together. At this rate all year, with 200 codes waiting
 * at any time, the chance of one right guess among 2^60 codes is 1 in 9 million.
 * Both are whole again after ten seconds, so they are counted in memory.
 */
export const CODES_TAKEN: Rate = { burst: 200, perSecond: 20 };

/** Sends with one credential: a run that waits on several things at once, and then one a minute. */
export const CREDENTIAL_SENDS: Rate = { burst: 10, perSecond: 1 / 60 };
export const CREDENTIAL_SENDS_A_DAY = 200;

/**
 * Until Apple has taken a notice for a credential it has one send with Apple at
 * a time: anyone can register a device token that does not exist, and Apple
 * slows down whoever asks for many. A send that its Worker did not finish holds
 * the credential for this long, which is longer than one waits for Apple.
 */
export const UNPROVED_SEND_MS = 15_000;

/**
 * Notices and registrations of everyone in a day (UTC). 5,000 sends are a
 * twentieth of the free plan's requests, and with 2,000 registrations far below
 * the 60,000 at which the relay takes nothing new (`DAY`). In rows, of 100,000:
 * a send writes three, a registration some ten, and a credential's first notice one more.
 */
export const PUSHES_A_DAY = { sends: 5000, registrations: 2000 } as const;

/** The same from one address, so that no one place can use up everyone's. */
export const ADDRESS_PUSHES_A_DAY = { sends: 1000, registrations: 100 } as const;

/** Registrations from one address: a phone registers once for each of its computers. */
export const ADDRESS_REGISTRATIONS: Rate = { burst: 20, perSecond: 1 / 60 };

/** Credentials one phone's key holds: one for each computer. One more takes the place of the one unused the longest. */
export const MAX_CREDENTIALS = 32;

/** A phone registers anew after 60 days, so one unused for this long is of nobody any more. */
export const CREDENTIAL_UNUSED_MS = 90 * 24 * 60 * 60 * 1000;

/** How long after midnight UTC the desk forgets what is over: yesterday's last nonces, too, are over by then. */
export const SWEEP_PUSHES_AFTER_MS = 5 * 60 * 1000;

/** Apple takes a token for an hour, and a new one no sooner than after twenty minutes. */
export const APPLE_TOKEN_MS = 40 * 60 * 1000;
export const APPLE_TOKEN_SOONEST_MS = 20 * 60 * 1000;

/** How long the relay waits for Apple; the computer waits twenty seconds for the relay. */
export const APPLE_ANSWER_MS = 10_000;

/** How long Apple keeps a notice for a phone that is off. */
export const NOTICE_LASTS_SECONDS = 24 * 60 * 60;

/** Seconds a refused client is asked to wait. */
export const RETRY_AFTER = {
  /** A rate limit counts by the minute. */
  limited: 60,
  /** Cloudflare could not run the room this time. */
  unavailable: 60,
  /** The owner turned the relay off, or a daily or spending limit is used up. */
  closed: 3600,
} as const;
