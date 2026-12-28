# The rate limiter

`src/limiter.mjs` is to export `createLimiter({ capacity, refillPerSecond, now })`,
a token bucket for each key. It does not exist yet.

- `take(key, count = 1)` answers `{ ok, retryAfterMs }`. It takes all of
  `count` or none of it. `retryAfterMs` is 0 when it took them, else the
  shortest wait after which the same call would succeed.
- A key first seen has a full bucket. A bucket never holds more than `capacity`.
- Tokens come back continuously, not once a second: half a second at 2 per
  second is one token.
- `now` answers milliseconds and may stand still or step backwards. Time never
  takes tokens away.
- A `count` above `capacity` can never succeed: `retryAfterMs` is `Infinity`.
- A `count` that is not a whole number above 0 throws a `RangeError`.
- Keys are any string, `__proto__` among them. A bucket that is full again is
  forgotten, so a million keys seen once do not stay in memory.
