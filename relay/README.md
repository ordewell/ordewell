# relay/

The Ordewell relay: a Cloudflare Worker that lets a computer's daemon and its
paired phones meet and pass end-to-end encrypted frames. It forwards ciphertext
it cannot read and stores no message. The decision, the wire format and the
threat model are
[ADR-0088](../docs/adr/surfaces/0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md).

It is not an npm workspace. It has its own `package.json` and lockfile, so
installing Ordewell does not install wrangler.

## What it does

- **`GET /v1/connect`**, a WebSocket upgrade, `POST /v1/code` and the three
  `POST /v1/push/...` (both below) are the only routes. Anything else is 404, a request without an upgrade is 426 and a malformed header is 400.
- The `Ordewell-Relay-Auth` header carries an Ed25519 signature by the
  caller's *relay key*. The front Worker verifies it with WebCrypto (the signed
  host, the 60 second window), filters by address and by the proven key and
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
    room (ADR-0088, "Limits"). The room also counts each key's connects.
  - Only protocol-level WebSocket pings keep a socket alive.

- **`POST /v1/code`** leaves and takes a pairing invite sealed under the code a
  person types into the phone (ADR-0088, "A typed code"). One `CodeDesk` Durable
  Object holds them all: at most 200, 1,040 bytes each, for five minutes, in one row.
  It cannot read them, asks nobody who they are, and counts by itself what each
  address and everyone together leave and ask for. A wrong code, an expired one and one
  never made get the same 404, `no-code`.
- **`POST /v1/push/register`, `/send` and `/unregister`** bring a sealed notice from a
  computer to a phone through Apple (ADR-0088, "Push"). A phone gives Apple's device
  token and gets a credential for one of its computers; the first computer that sends
  with it owns it. One `PushDesk` Durable Object holds a row for each, and the hourly
  token Apple knows the relay by. The front Worker asks Apple and waits up to ten
  seconds. A credential sends 10 at once, then one a minute and 200 a day; an
  address 1,000 a day and everyone a twentieth of the day's requests: 5,000 of the free
  plan's. Until Apple has taken a notice for it, a
  credential has one send with Apple at a time. Without Apple's key, as on every
  self-hosted relay, the first two answer 503 `push-off`.
- **One `AddressMeter` Durable Object per client address** counts what no room can
  see: the frames, and the phones added to lists, of one address over all its
  rooms, and what it sent and registered for push. It is asked at each connect, once
  in 2,048 frames after that, when a phone is added, and for each push request. One more of them, `everyone`, counts the relay's day.
- **A day has a budget** for each address, each room and the whole relay ("The
  day's budgets" below). Past it a connect gets a 429 whose `Retry-After` is the time
  to midnight UTC, or an hour when that is further away.
- **The front Worker's filter is not a limit.** It is Cloudflare's rate limit
  binding, which counts late: 200 connects at once from one address all got by.
  `wrangler dev` counts exactly, so the tests and `npm run attack` also run with a
  binding that stops nobody. What has to hold is counted in the two objects; what
  no Worker can stop, a flood of connects, is for the zone's rule (below).

The daemon's end is
`packages/web/server/phone/`, whose `phoneLink.relay.test.ts` runs this Worker
with `wrangler dev`, two daemons and a phone.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | The front Worker: route, stop switch, header, signature, the filter on connects. |
| `src/limits.ts` | What a room and its sockets may do, each number with its reason. |
| `src/address.ts`, `src/allowance.ts`, `src/stop.ts` | What an address is counted under; what is left of an allowance; the stop switch. |
| `src/counts.ts` | The relay's own counts, which hold no key, address or content. |
| `src/room.ts` | The `RelayRoom` Durable Object. |
| `src/day.ts` | The day's budgets: who has used up theirs, and until when. |
| `src/addressMeter.ts` | The `AddressMeter` Durable Object. |
| `src/codeDesk.ts` | The `CodeDesk` Durable Object. |
| `src/push.ts`, `src/body.ts` | The three push routes, up to the `PushDesk` and from there to Apple; a request's body, read no further than it may be long. |
| `src/pushDesk.ts` | The `PushDesk` Durable Object. |
| `src/apple.ts` | Apple's push service: the keys, the token made from one, one request for one notice. |
| `src/auth.ts` | The WebCrypto signature check. |
| `src/codec.ts` | The wire codec: the header, the frames and the requests about a typed code and push. A port of `packages/core/src/remote/relay`, which this folder cannot import. |
| `test/` | Tests that run inside the Workers runtime. |
| `test/apple.ts` | Stands in for Apple, its refusals included. No test asks Apple itself. |
| `scripts/attack.mjs` | Attacks a relay under `wrangler dev` and says which limits held. |
| `scripts/counts.mjs` | Prints the official relay's counts. |
| `wrangler.jsonc` | The Worker, its Durable Objects and their migrations, the filter on connects and the `production` environment. |

`test/codec.test.ts` and `test/auth.test.ts` read
[`protocol/vectors/wire.json`](../protocol/README.md), the file core's codec
tests and the iOS app read too, so the three cannot drift. `test/push.test.ts` plays
`protocol/vectors/push.json` against the push routes in the same way.

## Run it locally

You need Node 22.19 or newer (wrangler's floor).

```bash
cd relay
npm ci
npm test            # vitest, inside the Workers runtime (@cloudflare/vitest-plugin)
npm run typecheck
npm run attack      # floods, many keys, many addresses, against its own wrangler dev; some four minutes
npm run attack -- push push-day   # some of its parts alone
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
place of `--env production`. The day's budgets are parts of the free plan's 100,000
requests: on the paid plan, say how many a day you are ready to pay for, in digits alone, with
`echo 5000000 | npx wrangler secret put RELAY_DAY_REQUESTS --env=""`. "The day's budgets"
below says what each then has.

Point a daemon at it with `ORDEWELL_RELAY_URL=wss://<your relay>`, exported or in
`~/.ordewell/.env`, and restart it. Without it, a daemon uses the official relay once
its user turns **Remote access** on, and none before. Pairing, the keys and the end-to-end encryption do not change.
A self-hosted relay stores only what "What is logged, and where" lists.

Its push routes answer `push-off`: only the app's publisher has the key Apple asks
for. A computer sends its notices through the official relay, whichever relay carries
its sessions (ADR-0088), and that relay then sees when, from which address, and the
relay keys of the computer and the phone.

## The official relay

`relay.ordewell.ai` is the `production` environment, a Worker named
`ordewell-relay-official`. Its owner deploys it by hand from a clean checkout of
`main`; nothing in CI does, and `test/config.test.ts` fails if a workflow starts
to. Run these in `relay/`, after `npm ci` and `npx wrangler login`.

### Once, before it starts

Four steps in the dashboard, about seven minutes, all on the free plan (checked
against Cloudflare's documentation on 2026-12-24). None changes anything for
`ordewell.ai` itself. Each link asks which account and site: choose `ordewell.ai`.

1. **Bot Fight Mode off** (1 minute). Open
   [Security > Settings](https://dash.cloudflare.com/?to=/:account/:zone/security/settings),
   filter by *Bot traffic*, and leave **Bot fight mode** off. It challenges clients
   that are not browsers with a 403, no rule can exempt the relay from it, and the
   app takes a 403 for its removal and never asks again. For the same reason no
   other custom rule, Access policy or Under Attack mode may cover
   `relay.ordewell.ai/v1/connect`, `/v1/code` or `/v1/push/`.
2. **Rate limiting rule** (3 minutes; the free plan has one). Open
   [Security > Security rules](https://dash.cloudflare.com/?to=/:account/:zone/security/security-rules),
   **Create rule > Rate limiting rules**, name it `relay connects`, choose **Edit
   expression** and paste:

   ```
   (http.request.uri.path in {"/v1/connect" "/v1/code" "/v1/push/register" "/v1/push/send" "/v1/push/unregister"})
   ```

   With the same characteristics: **IP**. When rate exceeds: **20** requests in
   **10 seconds**. Then take action: **Block**, for **10 seconds**. **Deploy**. The
   free plan matches a rate limiting rule by path alone, not by host; the website
   has nothing at those paths. What the rule blocks never reaches the Worker, so it is
   neither counted nor billed. Nothing in the Worker can do this: a request it
   refuses is still a request.
3. **Custom rule** (2 minutes; the free plan has five). On the
   [same page](https://dash.cloudflare.com/?to=/:account/:zone/security/security-rules),
   **Create rule > Custom rules**, name it `relay other paths`, **Edit expression**:

   ```
   (http.host eq "relay.ordewell.ai" and not http.request.uri.path in {"/v1/connect" "/v1/code" "/v1/push/register" "/v1/push/send" "/v1/push/unregister"})
   ```

   Then take action: **Block**. **Deploy**. Nothing honest asks for another path, and
   scanners do. A rule from before typed codes or push does not name their paths. This
   one then answers 403 to every such request, and the one in step 2 does not limit
   them: change **both** before the deploy that brings them.
4. **Look from outside** (1 minute), whether the relay runs or is stopped:

   ```bash
   # The custom rule: 403 and no ordewell-relay-refusal line. Without it: 404 and "not-found".
   curl -si https://relay.ordewell.ai/ | grep -iE '^HTTP|refusal'
   # The rate limiting rule: 426 at first, then 429. Without it: 60 times 426.
   for i in $(seq 60); do curl -so /dev/null -w '%{http_code}\n' https://relay.ordewell.ai/v1/connect; done | sort | uniq -c
   # The website: 200.
   curl -so /dev/null -w '%{http_code}\n' https://ordewell.ai/
   ```

   Ten seconds later the address is let in again. The rule counts in each Cloudflare
   location on its own and a few seconds late, so a few more than 20 get by. Bot
   Fight Mode cannot be proved off from outside, since it challenges only what it
   takes for a bot; a `cf-mitigated: challenge` header means that it is on.

On a paid plan, also set a **spending limit** for Workers and one for Durable
Objects, and an email alert below each (Billing > Spend Management). Each holds for
the whole account, so when it is reached the website's Worker stops too. It does not
stop frames on sockets that are already open: the stop switch does.

### Deploy

```bash
git switch main && git pull && git status --short   # nothing listed
npm ci && npm test && npm run attack
npx wrangler deploy --env production --dry-run      # reads the config, sends nothing
npx wrangler deploy --env production
```

The deploy that brings push (migration v4) ends rollback to any version before it, so
it goes out with push off: change both zone rules ("Once", steps 2 and 3), deploy
without Apple's key, run "Check", and only then turn push on (below).

A version that gives an address or a room less of the day refuses at once, until midnight UTC, who has
used more than that today: deploy it soon after midnight, or on a day of little use.

The first deploy also makes the domain's DNS record and certificate, which can
take a few minutes. Open sockets move to new code within five minutes; the rooms
that are awake then drop theirs, and both sides dial again.

### Check

```bash
curl -si --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://relay.ordewell.ai/v1/connect | grep -iE '^HTTP|refusal'
#   400 and bad-header: it runs. 503 and stopped: the switch is on. No refusal
#   header: Cloudflare answered in its place, as it does with a 400 when the last
#   two headers are missing; for a 403 see "Once" above.
curl -s -D - -o /dev/null -X POST -d '{}' https://relay.ordewell.ai/v1/code | grep -iE '^HTTP|refusal'
#   400 and bad-body: it takes typed codes. 403 and no refusal header: the custom
#   rule in "Once" does not let the path by. 404 and not-found: an older version runs.
for route in register send unregister; do curl -s -D - -o /dev/null -X POST https://relay.ordewell.ai/v1/push/$route | grep -iE '^HTTP|refusal'; done
#   503 and push-off twice, then 400 and bad-header: push is there and off. 400 and
#   bad-header three times: it is on. 403 and no refusal header: the custom rule does not
#   let the paths by. 404 and not-found: an older version runs.
npx wrangler deployments list --env production
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run counts -- 7
```

`counts` prints connects by role, refusals and cut sockets by reason, rooms
stored and forgotten, phones registered for push, and what Apple said to each notice,
by day. Its token needs Account Analytics: Read alone. Many
`address-limit`, `frames`, `address-frames` or `ignored-close` are an attack; `day-limit` is an
address or a room that used up its part of the day, `day-full` the relay's own budget, and
many `limit-reached` the free plan's day used up. What is left of the day is in the dashboard, under
Workers & Pages and Durable Objects. A count can take some minutes to show.

### Turn push on

Once, by the owner. The key is made in Apple's developer account, under
[Keys](https://developer.apple.com/account/resources/authkeys/list): tick **Apple Push
Notifications service**, environment **Production**, type **Topic Specific**, topic
`ai.ordewell.app`. Apple gives the `.p8` file once; it is not the key TestFlight uses.

```bash
npx wrangler secret put APNS_KEY --env production < AuthKey_XXXXXXXXXX.p8
npx wrangler secret put APNS_KEY_ID --env production
npx wrangler secret put APNS_TEAM_ID --env production
```

The last two ask for their value: the ten characters in the file's name, and the ten of
the team's id. The file goes in by `<`, never on the command line, which the shell remembers. Keep it
where the account's other keys are and nowhere in this repository. Push is on once the last
of the three is there. A build run from Xcode has a *sandbox* device token and
needs a second key, `APNS_SANDBOX_KEY` with `APNS_SANDBOX_KEY_ID`; without it such a
phone is told `push-off`. TestFlight and the App Store use Production. To change a key,
switch push off (below), set the new one and its id, and switch it on again: the relay
makes a new token at the next notice. Then revoke the old one at Apple, which may say
`UnrelatedKeyIdInToken` for a while on a connection that the old one opened.

**The first live check**, the same day. Until it is done nothing proves that Apple takes
a notice from a Worker with a real key: Apple wants one connection to carry one
developer's tokens, and whether Cloudflare shares its connections to Apple with other
customers' Workers is not known.

1. Pair a phone with a computer, allow notifications, and let one question wait: the
   phone shows it with its own words, not "News from one of your computers."
2. Let some 20 notices go in an hour, a few at a time: 10 fit at once, then one a minute.
3. A few minutes later run `npm run counts -- 1` and read the `apple` rows, and `unavailable` among the `refused` ones.

| Apple said | It means |
|---|---|
| `Taken` alone | It works. |
| Nothing, and each notice is refused as `unavailable` | The key is damaged: what was set is not the whole `.p8` file. Set it again. |
| `InvalidProviderToken`, each time | The key, its id or the team's id is wrong. |
| `BadEnvironmentKeyInToken`, `BadEnvironmentKeyIdInToken` or `TopicDisallowed`, each time | The key is for the other environment, or for another app. |
| `InvalidProviderToken`, `UnrelatedKeyIdInToken` or another 403 **now and then**, between `Taken` | A shared connection. Switch push off and send through a forwarder of our own (ADR-0088, "Considered options"). |
| `BadDeviceToken` or `DeviceTokenNotForTopic` | A phone of the other environment, or another app's. The credential is forgotten. Many of them are a stranger who registers device tokens that do not exist: switch push off if they go on. |
| `TooManyProviderTokenUpdates` | The relay's token is made anew too often: a fault here. |
| `NoAnswer` | Apple could not be reached, or not in ten seconds. |
| `Other` | A word the relay does not know (`REASONS` in `src/apple.ts`). |

**Switch push off**, and only push:

```bash
echo on | npx wrangler secret put RELAY_PUSH_STOP --env production   # off
npx wrangler secret delete RELAY_PUSH_STOP --env production          # on again
```

Phones and computers are told `push-off` and ask again an hour later. A phone can
still take a credential back, and nothing that is stored is lost.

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

Cloudflare goes back to no version from before a new kind of Durable Object, so none
from before `PushDesk` (migration v4): there, switch push off or stop the relay, and
deploy a fix. The day's
budgets came without a migration, so a version from before them can come back.
A version carries its own settings, so check `RELAY_STOP`, `RELAY_PUSH_STOP` and `RELAY_DAY_REQUESTS`
after it. One from before the notices followed the day takes 5,000, whatever the day. Storage is not
rolled back: a change to what a room stores must be readable by the version before
it. A room whose record is lost is whole again once its computer connects.

## What an attacker can cost

Cloudflare's prices and limits of 2026-12-24. The free plan never sends a bill:
when a day's allowance is gone, what needs it fails until 00:00 UTC. All of it is
the account's, shared with every other Worker in it, **the website's included**.

| A day on the free plan | Is used up by |
|---|---|
| 100,000 Worker requests, refused ones too | 1.2 requests a second. With the rate limiting rule, one address at one Cloudflare location needs 14 hours and ten need 84 minutes; without it, one address needs minutes, and nothing in the Worker stops it. The relay takes no new connects after 60,000, which one address reaches in 8 hours; what is refused after that still counts. |
| 100,000 Durable Object requests: a connect that reaches its room, a question to an `AddressMeter`, an alarm, or 20 frames | No one address or room: their budgets end at a half and a quarter of it. An address reaches its own in 3 minutes at its limit of 5,120 frames a second, a room in 11 at 768. Two addresses close the relay to new connects. |
| 13,000 GB-s of Durable Objects at work | 28 hours of one object that never pauses, or one hour of 28. A room that waits for the next frame may sleep and is not counted. |
| 100,000 rows written | Typed codes at their limit for everyone, 20 a minute: at most some 35,000 a day. Connects into rooms that keep a list, a row each: 14 hours at the rule's 120 a minute. One address that adds and removes phones at its limit writes some 6,000 a day. Push at its limits for everyone: some 37,000 a day, three for a notice, ten for a registration and one more for a credential's first notice. |

Ten addresses that leave typed codes, or twenty that guess them, at their limits keep
everyone else from using one, and people scan instead. Connects do not go by those
limits.

Push is bounded by its own limits, below the day: 5,000 notices and 2,000
registrations are 7,000 requests, and 420,000 of everyone's frames. What is refused is a request
too, and counts to the 60,000 after which push is refused with everything else. Five addresses can
use up a day's notices, and twenty its registrations; the sessions go on. The notices follow
`RELAY_DAY_REQUESTS`, so of a day of 500,000 there are 25,000, for which it takes 25 addresses.
The registrations do not. Apple slows down whoever asks it
for devices that do not exist, and anyone can register one: Apple is asked once for each,
so at most 100 times a day for one address and 2,000 for everyone. Of what one address may
send, it also pays for notices that it sends with one credential at the same moment and
that are then refused.

### The day's budgets

Counted in frames, 20 to a request, from midnight to midnight UTC (`DAY` in `src/limits.ts`):

| Who | Of the free plan's 100,000 requests | Of 500,000 (`RELAY_DAY_REQUESTS`) | Which is |
|---|---|---|---|
| One room | 500,000 frames | 750,000 | One phone that watches four streaming tasks for 8 hours, or for 12; three at once for 2 hours and 40 minutes, or for 4 hours. Then everyone in it is closed with 4008. |
| One address | 1,000,000 frames | 1,500,000 | Two rooms at their most, or ten people who each watch so for an hour and a half, or for two hours and 20 minutes. A connect costs it 188, its first 128 frames included. |
| Everyone, frames | 1,400,000 | 7,000,000 | New connects end. The rest is for who is connected, but for an address that has used as much as one room may. |
| Everyone, requests to the Worker | 60,000 | 300,000 | New connects end. The rest is for the website and for refusals, which count too. |
| Everyone, notices | 5,000 | 25,000 | Push alone ends. |

A room has 7.5 in 100 of a day and an address 15, but not less than of the free plan's day. Of a
day so small that this would be much of it, they have at most a quarter and a half.

A push request costs its address 60 frames, as a typed code does. People behind one address share its budget, because the relay cannot tell a home from
a stranger with many keys. A room that has never listed a phone keeps nothing, so only its
addresses are held to a day. In ordinary use no one computer uses up more than half of it, so a
heavy user does not lock out the others. Somebody who means to can, in minutes, until
midnight; that was so by the minute before, and a larger part of the day would let
fewer addresses end everyone's. When every frame counts as a request (below), Cloudflare's own
limit comes first, and the website is not touched by it.

Two addresses at their most, which one home can have, still end the free plan's day for
new connects, in minutes. It is too small to prevent that; the website stays
up. Of a day of 500,000 requests it takes five by frames. Refused requests still end it from two,
at the rate limiting rule's limit, but in 21 hours. A computer up to 0.18.6 sends so many frames that two phones watching four tasks use
up its room, on the free plan, in about 70 minutes: update it.

Frames are paid for before they come, so none are used unpaid. An address's count is written
once in a 256th of its day, by chance (some 4,000 frames, or 6,000), and is right on average
after its object slept: some 16 rows for each hour of four tasks, or 10, and as many of everyone's.
An address that has used eight tenths of its day is refused by mistake in one of 3,000 such days.

So one determined person can take the relay down for the rest of a day on the free
plan, whatever the relay does, and no bill comes of it. Honest use has the same
ceiling, for all users together. The computer gathers what streams for up to 250 ms
before it sends it to a phone (ADR-0090, "Fewer frames"), so what one phone costs
while it watches is, measured through `wrangler dev` on 2026-12-24:

| One phone watches | Frames a minute, to it and from it | The day lasts, at 20 frames a request | The day lasts, if every frame counts |
|---|---|---|---|
| One reply that streams 30 events a second | 246 and 3 | 134 hours | 6.7 hours |
| Four tasks at once, each such a reply | 1,011 and 6 | 33 hours | 1.6 hours |
| The same reply from a daemon up to 0.18.6 | 1,806 and 6 | 18 hours | 55 minutes |
| The same four tasks from a daemon up to 0.18.6 | 3,690 and 9 | 9 hours | 27 minutes |

The last column is there because Cloudflare's pricing page gives the ratio of 20 to one
"for billing purposes" and does not say that the free daily limit uses it. If it does
not, the day ends after 100,000 frames. Compare the Durable Objects page of the
dashboard with the time watched after the first real hour.

On the paid plan nothing stops, and the limits bound the bill, beyond the $5 a month
and what it includes:

| Attack | At most |
|---|---|
| A million connects let in | $0.50, or $1.50 into rooms that keep a list |
| One address at the rate limiting rule's limit, 172,800 connects a day at each Cloudflare location it reaches | $0.26 a day |
| The same address adding phones to its rooms' lists at its limit | $0.01 a day more |
| All frames in a day, from everyone | About what `RELAY_DAY_REQUESTS` says: 100,000 requests are $0.015. Sockets already open may go on to their own budgets. |
| Requests the Worker refuses, with no rate limiting rule | $0.30 a million, without end |
| A million abandoned rooms, 16 KB each, until they are forgotten | $3.20 a month |

A spending limit stops new connects and refused requests, and nothing in a room
that is already open. `RELAY_STOP` stops those rooms and new connects. Only the
rate limiting rule, or removing the domain, stops requests from being counted.

## What is logged, and where

For the privacy page. The relay itself writes no log line.

| Where | What | How long |
|---|---|---|
| A room's storage | The relay keys of the phones a computer allowed; the nonces of the last two minutes' connects, and how many each key made; how much of its day the room used. Never a message, an address or a name. | Until the computer removes the phone, or 30 to 60 days after the computer was last there. Cloudflare can restore a Durable Object's storage to any point of the last 30 days, so what was deleted exists that much longer. |
| The `CodeDesk`'s storage | Pairing invites sealed under typed codes, which it cannot read, each under an address derived from its code; and what each client address (an IPv6 one as its /48) that left one may still leave. | Up to six minutes, and then recoverable for 30 days as above. A code found by then pairs nothing: it shows the computer's name and public keys. |
| The `PushDesk`'s storage | For each computer that a phone gave a credential: the credential's SHA-256, never itself; Apple's device token for the phone; the phone's relay key, and the computer's once it has sent; when it last sent, how many that day, whether Apple ever took one, and the nonces it last sent with. The nonces a phone registered with, with its key. How many notices and registrations there were today. The token Apple knows the relay by, good for an hour. Never a notice, an address or a name. | Until the phone takes it back or registers with another key, until Apple says the phone is gone, or 90 days after it was last used. Nonces and the day's numbers, some 24 hours at most: until shortly after midnight UTC. Then recoverable for 30 days as above. |
| A room's sockets | The connected keys, each client's address (an IPv6 one as its /48), the open pairing's id, what each may still send. In memory, never in storage. | While they are connected. |
| The filter on connects | The client's address (an IPv6 one as its /64 and /48), and the signing key with its room. | A counter for a minute. |
| An `AddressMeter`, named by a client's address (an IPv6 one as its /48) | How many frames it sent, in memory. How much of its day it used, one number, in storage once it is some 4,000 frames, or a 256th of a larger day. Once its computers add a phone to a list, how many they added, in storage. How many notices and registrations for push came from it today, in storage. | Ten seconds after the last frames; until midnight UTC; an hour or less after the last phone; until midnight UTC, or 20 minutes after the last registration. What was stored is then recoverable for 30 days as above. |
| The `AddressMeter` named `everyone` | How many frames and requests the relay took today. Nothing about anyone. | Until the next day's are written over it. |
| The front Worker's memory | The client addresses (an IPv6 one as its /48) that used up their day. | Until midnight UTC, or until Cloudflare ends that copy of the Worker. |
| The `CodeDesk`'s memory | How many typed codes each client address asked for. | Ten to twenty seconds. |
| The relay's own counts, in Analytics Engine | What happened and why (`connect`, `phone`), Apple's word for why it refused a notice, and the time. No key, room, address, size or content. | Three months. |
| Workers Logs | Nothing: it is turned off. Turned on, it would keep each request's headers, and so addresses and keys, for up to 7 days. | |
| Cloudflare's metrics for the Worker and its rooms | Numbers of requests, statuses, errors, times, and the data center. Those of a room and of an `AddressMeter` are kept by the object's id, which is derived from the computer's relay key or from the address. | 32 days in the dashboard. |
| Cloudflare's analytics for the zone | A sample of requests with the client's address, country, user agent, path and status. The site's visitors are in the same data. | 31 days. |
| Cloudflare's security events | Each request a rule blocked or limited, with the same details. | 31 days. |
| `wrangler tail`, or the dashboard's live view | Every request's headers, shown to whoever runs it, while they do. | Not stored. |

Apple is sent, for each notice, the phone's device token, the sealed notice, a fixed text
and an id that says which notices replace each other. What it keeps is in its own policy.

What Cloudflare keeps for itself as the network's operator is in its own privacy
policy and data processing addendum.
