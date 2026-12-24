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
  host, the 60 second window), rate-limits by address and by the proven key and
  only then reaches the room: 401 for a bad or stale signature, 429 for too many.
  Every refusal names its reason in the `Ordewell-Relay-Refusal` header.
- **One `RelayRoom` Durable Object per computer**, named by the computer's
  relay public key. It is SQLite-backed and uses the Hibernation API with no
  timer, so an idle room is evicted. It stores nothing until its computer has
  allowed a phone; from then on it wakes once in 30 days, to forget itself when
  its computer has been away for 30 to 60.
  - One computer connection at a time: a newer one closes the older with 4001.
  - A phone is let in only if the computer has allowed its key with `allowlist`
    or `allow`, or it connects with the open pairing's id (one phone per
    pairing). The allow list and the last two minutes' connect nonces are in
    the object's storage; who is connected, the open pairing and what each
    socket may still send are in the sockets' tags and attachments.
  - A replayed connect is refused (401): the room keeps each accepted nonce for
    the signature's window.
  - DATA frames pass between the computer and the phones as the envelope
    addresses them, the peer key rewritten on the way. A frame for a phone that
    is not connected is dropped and the computer is told (`undeliverable`);
    nothing is stored or buffered for a peer that is away.
  - `revoke` (or leaving a phone off a new `allowlist`) closes that phone's
    sockets at once with 4003. A frame over 65568 bytes closes with 1009, and a
    frame the relay cannot read, or a control frame from a phone, with 4000.
  - Each socket and the room have an allowance of frames and bytes. Past it a
    socket is closed with 4008, and one that ignores its close is cut with the
    room (ADR-0088, "Limits").
  - Only protocol-level WebSocket pings keep a socket alive.

The push endpoint and the iOS app are other tasks. The daemon's end is
`packages/web/server/phone/`, whose `phoneLink.relay.test.ts` runs this Worker
with `wrangler dev`, two daemons and a phone.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | The front Worker: route, stop switch, header, signature, rate limits. |
| `src/limits.ts` | What a room and its sockets may do, each number with its reason. |
| `src/address.ts`, `src/allowance.ts`, `src/stop.ts` | What an address is counted under; what is left of an allowance; the stop switch. |
| `src/counts.ts` | The relay's own counts, which hold no key, address or content. |
| `src/room.ts` | The `RelayRoom` Durable Object. |
| `src/auth.ts` | The WebCrypto signature check. |
| `src/codec.ts` | The wire codec: the header and the frames. A port of `packages/core/src/remote/relay`, which this folder cannot import. |
| `test/` | Tests that run inside the Workers runtime. |
| `scripts/attack.mjs` | Attacks a relay under `wrangler dev` and says which limits held. |
| `scripts/counts.mjs` | Prints the official relay's counts. |
| `wrangler.jsonc` | The Worker, its Durable Object, the v1 migration, the connect limits and the `production` environment. |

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
npm run attack      # floods, many keys, many addresses, against its own wrangler dev; about a minute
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
The limits and the stop switch below work for your relay too, with `--env=""` in
place of `--env production`.

Point a daemon at it with `ORDEWELL_RELAY_URL=wss://<your relay>`, exported or in
`~/.ordewell/.env`, and restart it. There is no default relay. Pairing, the keys and the end-to-end encryption do not change.
A self-hosted relay stores only each room's allowed phone keys and, for two
minutes, its connects' nonces.

The official push endpoint (APNs) is not part of this Worker yet, and a
self-hosted relay cannot hold the app publisher's APNs key (ADR-0088).

## The official relay

`relay.ordewell.ai` is the `production` environment, a Worker named
`ordewell-relay-official`. Its owner deploys it by hand from a clean checkout of
`main`; nothing in CI does, and `test/config.test.ts` fails if a workflow starts
to. Run these in `relay/`, after `npm ci` and `npx wrangler login`.

### Once, before the first deploy

In the dashboard, for the `ordewell.ai` zone:

1. **Leave Bot Fight Mode off** (Security > Settings). It challenges clients that
   are not browsers with a 403, no rule can exempt the relay from it on the free
   plan, and the app takes a 403 for its removal and never asks again. For the
   same reason no custom rule, Access policy or Under Attack mode may cover
   `relay.ordewell.ai/v1/connect`.
2. **Rate limiting rule** (the free plan has one): path equals `/v1/connect`, 20
   requests in 10 seconds by IP, action Block, for 10 seconds, response 429. What
   it blocks never reaches the Worker, so it is neither counted nor billed. The
   Worker's own limits cannot do this: a request they refuse is still a request.
3. **Custom rule**: host equals `relay.ordewell.ai` and path does not equal
   `/v1/connect`, action Block. Nothing honest asks for another path.
4. On a paid plan, set a **spending limit** for Workers and one for Durable
   Objects, and an email alert below each (Billing > Spend Management). Each holds
   for the whole account, so when it is reached the website's Worker stops too.
   It does not stop frames on sockets that are already open: the stop switch does.

### Deploy

```bash
git switch main && git pull && git status --short   # nothing listed
npm ci && npm test && npm run attack
npx wrangler deploy --env production --dry-run      # reads the config, sends nothing
npx wrangler deploy --env production
```

The first deploy also makes the domain's DNS record and certificate, which can
take a few minutes. Open sockets move to new code within five minutes; the rooms
that are awake then drop theirs, and both sides dial again.

### Check

```bash
curl -si --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' https://relay.ordewell.ai/v1/connect | grep -iE '^HTTP|refusal'
#   400 and bad-header: it runs. 503 and stopped: the switch is on. A 403, or no
#   refusal header: Cloudflare answered in its place, see "Once" above.
npx wrangler deployments list --env production
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run counts -- 7
```

`counts` prints connects by role, refusals and cut sockets by reason, and rooms
stored and forgotten, by day. Its token needs Account Analytics: Read alone. Many
`address-limit`, `frames` or `ignored-close` are an attack; many `limit-reached`
are the free plan's day used up. What is left of the day is in the dashboard, under
Workers & Pages and Durable Objects.

### Stop

```bash
echo on | npx wrangler secret put RELAY_STOP --env production    # stop
npx wrangler secret delete RELAY_STOP --env production           # start again
```

New connects are refused with 503 within seconds, and a later deploy keeps the
switch. A room closes its sockets when one of them next sends; one that is busy
when the switch is thrown can take five minutes to hear of it.
Requests still reach the Worker and count. For a stop longer than a few hours, or
under a flood, remove the domain as well (Workers & Pages > `ordewell-relay-official`
> Settings > Domains & Routes): nothing reaches the Worker then. The next deploy
puts it back.

### Roll back

```bash
npx wrangler rollback --env production              # to the version before, or name one
```

A version carries its own settings, so check `RELAY_STOP` after it. Storage is not
rolled back: a change to what a room stores must be readable by the version before
it. A room whose record is lost is whole again once its computer connects.

## What an attacker can cost

Cloudflare's prices and limits of 2026-12-23. The free plan never sends a bill:
when a day's allowance is gone, what needs it fails until 00:00 UTC. All of it is
the account's, shared with every other Worker in it, **the website's included**.

| A day on the free plan | Is used up by |
|---|---|
| 100,000 Worker requests, refused ones too | 1.2 requests a second. With the rate limiting rule, one address at one Cloudflare location needs 14 hours and ten need 84 minutes; without it, one address needs minutes. |
| 100,000 Durable Object requests, 20 frames counting as one | One address at its limit of 307,200 frames a minute: 5 to 7 minutes. One room sending 512 a second: 65 minutes. |
| 100,000 rows written | One address that opens 30 rooms a minute and adds and removes 8 phones in each, 17 rows a room: 3.3 hours. |

So one determined person can take the relay down for the rest of a day on the free
plan, whatever the relay does, and no bill comes of it. Honest use has the same
ceiling: 2,000,000 frames are about 18 hours a day of phones watching one reply
stream at 30 events a second, for all users together.

On the paid plan nothing stops, and the limits bound the bill, beyond the $5 a month
and what it includes:

| Attack | At most |
|---|---|
| A million connects let in | $0.50, or $1.50 into rooms that keep a list |
| One address at its limit, 172,800 connects a day at each Cloudflare location it reaches | $0.26 a day |
| The same address opening rooms and filling their lists | $0.75 a day more |
| The same address sending frames at its limit, and to sockets already closed | about $5 a day more |
| One room at its limit all day, 66 million frames | $0.50 for requests and $0.14 for a room that never sleeps |
| A thousand addresses doing all of this | about $6,000 a day |
| Requests the Worker refuses, with no rate limiting rule | $0.30 a million, without end |
| A million abandoned rooms, 16 KB each, until they are forgotten | $3.20 a month |

A spending limit stops new connects and refused requests, and nothing in a room
that is already open. `RELAY_STOP` stops those rooms and new connects. Only the
rate limiting rule, or removing the domain, stops requests from being counted.

## What is logged, and where

For the privacy page. The relay itself writes no log line.

| Where | What | How long |
|---|---|---|
| A room's storage | The relay keys of the phones a computer allowed; the nonces of the last two minutes' connects. Never a message, an address or a name. | Until the computer removes the phone, or 30 to 60 days after the computer was last there. Cloudflare can restore a Durable Object's storage to any point of the last 30 days, so what was deleted exists that much longer. |
| A room's sockets | The connected keys, each client's address (an IPv6 one as its /48), the open pairing's id, what each may still send. In memory, never in storage. | While they are connected. |
| The rate limits | The client's address (an IPv6 one as its /64 and /48), and the signing key with its room. | A counter for a minute. |
| The relay's own counts, in Analytics Engine | What happened and why (`connect`, `phone`), and the time. No key, room, address, size or content. | Three months. |
| Workers Logs | Nothing: it is turned off. Turned on, it would keep each request's headers, and so addresses and keys, for up to 7 days. | |
| Cloudflare's metrics for the Worker and its rooms | Numbers of requests, statuses, errors, times, and the data center. A room's are kept by its object's id, which is derived from the computer's relay key. | 32 days in the dashboard. |
| Cloudflare's analytics for the zone | A sample of requests with the client's address, country, user agent, path and status. The site's visitors are in the same data. | 31 days. |
| Cloudflare's security events | Each request a rule blocked or limited, with the same details. | 31 days. |
| `wrangler tail`, or the dashboard's live view | Every request's headers, shown to whoever runs it, while they do. | Not stored. |

What Cloudflare keeps for itself as the network's operator is in its own privacy
policy and data processing addendum.
