# relay/

The Ordewell relay: a Cloudflare Worker that lets a computer's daemon and its
paired phones meet and pass end-to-end encrypted frames. It forwards ciphertext
it cannot read and stores no message. The decision, the wire format and the
threat model are
[ADR-0088](../docs/adr/surfaces/0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md).

It is not an npm workspace. It has its own `package.json` and lockfile, so
installing Ordewell does not install wrangler.

## What it does

- **`GET /v1/connect`**, a WebSocket upgrade, is the only route. Anything else
  is 404, a request without an upgrade is 426 and a malformed header is 400.
- The `Ordewell-Relay-Auth` header carries an Ed25519 signature by the
  caller's *relay key*. The front Worker verifies it with WebCrypto (the signed
  host, the 60 second window), rate-limits by the proven key and only then
  reaches the room: 401 for a bad or stale signature, 429 for too many.
  Refused requests never reach a Durable Object.
- **One `RelayRoom` Durable Object per computer**, named by the computer's
  relay public key. It is SQLite-backed and uses the Hibernation API, with no
  timer and no alarm, so an idle room is evicted and costs nothing.
  - One computer connection at a time: a newer one closes the older with 4001.
  - A phone is let in only if the computer has allowed its key with `allowlist`
    or `allow`, or it connects with the open pairing's id (one phone per
    pairing). The allow list, the open pairing and the connect nonces it has
    seen are in the object's SQLite; who is connected is in the sockets' tags
    (`daemon`, `phone:<key>`) and attachments.
  - A replayed connect is refused (401): the room keeps each accepted nonce for
    the signature's window.
  - DATA frames pass between the computer and the phones as the envelope
    addresses them, the peer key rewritten on the way. A frame for a phone that
    is not connected is dropped and the computer is told (`undeliverable`);
    nothing is stored or buffered for a peer that is away.
  - `revoke` (or leaving a phone off a new `allowlist`) closes that phone's
    sockets at once with 4003. A frame over 65568 bytes closes with 1009, and a
    frame the relay cannot read, or a control frame from a phone, with 4000.
  - Only protocol-level WebSocket pings keep a socket alive.

The push endpoint and the iOS app are other tasks. The daemon's end is
`packages/web/server/phone/`, whose `phoneLink.relay.test.ts` runs this Worker
with `wrangler dev`, two daemons and a phone.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | The front Worker: route, header, signature, rate limit. |
| `src/room.ts` | The `RelayRoom` Durable Object. |
| `src/auth.ts` | The WebCrypto signature check. |
| `src/codec.ts` | The wire codec: the header and the frames. A port of `packages/core/src/remote/relay`, which this folder cannot import. |
| `test/` | Tests that run inside the Workers runtime. |
| `wrangler.jsonc` | The Worker, its Durable Object, the v1 migration, the rate limit and the `production` environment. |

`test/codec.test.ts` and `test/auth.test.ts` read
[`protocol/vectors/wire.json`](../protocol/README.md), the file core's codec
tests and the iOS app read too, so the three cannot drift.

## Run it locally

You need Node 22.19 or newer (wrangler's floor).

```bash
cd relay
npm ci
npm test            # vitest, inside the Workers runtime (@cloudflare/vitest-plugin)
npm run typecheck
npm run dev         # wrangler dev: http://localhost:8787, ws://localhost:8787/v1/connect
```

The signed host is the one the client dialled, so a client for `wrangler dev`
dials `localhost:8787` and signs that. `vitest` prints a harmless warning that
`node:inspector` is not available: the Worker runs without `nodejs_compat`, as
it does in production.

## Host your own

A self-hosted relay is the same Worker in your own Cloudflare account. The
Workers Paid plan is the realistic choice for more than a few computers, since
the free plan stops at its daily request cap.

```bash
cd relay
npm ci
npx wrangler login
npx wrangler deploy --env=""    # the top-level config; a workers.dev URL
```

The top-level config deploys to `https://ordewell-relay.<your-subdomain>.workers.dev`.
To serve it on your own domain, add a `routes` entry with `custom_domain: true`
to a copy of `wrangler.jsonc`. The `production` environment is the official
relay's (`relay.ordewell.ai`) and needs that zone in the deploying account.

Point a daemon at it with `ORDEWELL_RELAY_URL=wss://<your relay>`, exported or in
`~/.ordewell/.env`, and restart it. There is no default relay. Pairing, the keys and the end-to-end encryption do not change.
A self-hosted relay stores only each room's allowed phone keys.

The official push endpoint (APNs) is not part of this Worker yet, and a
self-hosted relay cannot hold the app publisher's APNs key (ADR-0088).
