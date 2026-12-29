---
status: accepted
implemented: partial
amends: ["0063", "0084"]
note: "Built: the wire format's codec (packages/core/src/remote/relay) and its shared vectors (protocol/vectors/wire.json); the relay Worker (relay/, #375) with its push endpoint, off until it has Apple's key; the Noise layer and the e2e files (packages/core/src/remote/noise) and their vectors (protocol/vectors/noise); the iOS app's foundation (ios/, #376): the phone's codec, Noise and relay client held to both vector files, demo mode, pairing, the computers list and staying connected, and following and controlling a session; the routes' phone marks and the daemon's refusal by them (packages/core/src/daemonRoutes.ts, packages/web/server/security/phoneGate.ts, #534); the daemon's relay link and its phones API (packages/web/server/phone, packages/web/server/routes/phones.ts); `ordewell pair` and Desktop's Phones, with a code to type for a phone with no camera at hand (protocol/vectors/code.json); of push, its vectors (protocol/vectors/push.json), the route by which a phone hands over its credential, the relay's endpoint (relay/src/push.ts, relay/src/pushDesk.ts), the computer's sender (packages/web/server/phone/phoneNotices.ts) and the iPhone's part (ios/Push, ios/OrdewellKit's Push). Not built: Open at login. Not yet tried: a push with a real Apple key."
---

# 0088 — Phones reach a computer's sessions through an end-to-end encrypted relay

## Problem

[ADR-0084](0084-another-machine-drives-a-session-over-ssh-and-the-session-stays-where-it-runs.md)
lets another computer drive a session over SSH and leaves "an optional relay
… for phones and laptops SSH cannot reach" for later. A phone cannot run
`ssh` with the user's keys, usually sits behind a carrier's NAT, and sleeps.
The daemon binds `127.0.0.1` and opens no port, and SECURITY.md treats any
other route off the host as a vulnerability. So a phone needs a server in the
middle that both ends dial out to, and that server sees every byte unless the
ends encrypt to each other.

Three pieces are built in parallel: the relay, the daemon's relay link and the
iOS app (#376, #375). They meet only at the bytes on the wire and the files on
the computer, so those have to be fixed first, in a form all three can test
against, while the relay is TypeScript that cannot import core and the app is
Swift.

## Decision

**A paired phone reaches every session on a computer through a relay that
both ends dial out to, end-to-end encrypted with Noise, and the relay forwards
ciphertext and stores no message.**

- **The relay.** A Cloudflare Worker with one SQLite-backed Durable Object per
  computer, its *room*, at `relay.ordewell.ai`. Its code is public in `relay/`
  of this repository, and a self-hoster deploys the same Worker;
  `ORDEWELL_RELAY_URL` points a daemon at another relay. A computer connects to the
  official one only once a person turned *Remote access* on, and to nothing before
  (*The daemon's link*). The daemon connects
  out, so nothing on the computer listens on the network. The relay stores
  only each room's allowed phone keys, for five minutes an invite sealed under
  a typed code, and, on the official relay, push registrations. Nothing is buffered for a peer that is offline: a frame for an
  absent phone is dropped and reported, and a phone reloads state when it
  reconnects.
- **End to end.** Noise rev 34, suite `25519_AESGCM_SHA256`. Pairing is
  `Noise_IKpsk1` with the QR code's secret as the psk; every later connection
  is `Noise_IK`; a push is `Noise_K`, one way, sealed to the phone's static
  key. The phone is the initiator. It is written on node:crypto and CryptoKit,
  with no native addon.
- **Pairing.** Desktop's *Settings > Phones > Pair a phone*, or `ordewell
  pair`, shows a QR code with the relay URL, the computer's two public keys, a
  pairing id and a one-time secret. The secret is single use and valid five
  minutes, and one pairing is pending at a time. The code can carry the
  computer's name. Under it is the same invite as a short code to type, for a
  phone with no camera at hand (*A typed code*, below). The phone shows the
  computer's name and pairs once you tap *Pair*, with no
  confirmation code: any web page or message can open an `ordewell://pair`
  link. The computer then shows a notice and lists the phone with *Remove*,
  which takes effect at once in every daemon. The keys live in
  `~/.ordewell/e2e/` (0700, each file 0600), shared by every daemon on the
  computer, Desktop's and each TUI's private one. The device list is re-read on
  every handshake and watched by the daemon holding the relay link, which ends
  a removed phone's live sessions itself; a pending pairing is consumed
  atomically and checked against the computer's own clock.
- **Access.** Every paired phone has full control of every session on that
  computer, run settings included: Autorun, Full or Guarded, Parallel tasks,
  the Supervisor level, *Merge automatically*, and the planner, runners and
  models. A phone is refused: adding or removing API keys and runner accounts,
  pairing or removing phones, turning remote access on or off, shutting the daemon
  down, and installing updates. That refuses the phone's own requests, not what a run does: a run a
  phone starts in Full or Guarded runs as you, as any run does, and its agent
  can read keys or add a phone to `devices.json`; the phone answers Guarded's
  approvals itself. Every `DAEMON_ROUTES` row carries a fail-closed *reachable
  from a phone* mark (`phone`), so a new route is refused from a phone until
  someone marks it, and the settings update is judged by its keys
  (`phoneSettingsRefusal`). Access levels per phone (#381) are not in the first
  version.
- **Push.** One official endpoint, on the Ordewell relay. A phone registers its
  APNs token there and gets back a push credential, which it hands, end to end,
  to its paired computers. A push needs that credential, is rate-limited and
  carries only ciphertext, beside a fixed text. Self-hosted relays use the official endpoint too.
  A computer pushes when a run needs you or has ended, and not while you are active
  on it (*Push*, below).
- **VS Code sessions** show read-only on a phone until #532 gives VS Code a
  daemon to join.
- **Open at login.** Desktop gains *Open at login*, off by default and offered
  when you pair a phone, since a phone reaches only a computer whose daemon
  runs.

## Keys

Each side has **two key pairs**: an X25519 *Noise static key* and an Ed25519
*relay key*.

- The Noise key is the end-to-end identity. Phones encrypt to the computer's;
  the computer accepts a handshake only from a phone's listed in
  `devices.json`; a push is sealed to the phone's.
- The relay key is the routing identity. Its signature opens a WebSocket into a
  room or authorises a push request, and the computer's names its room. The
  relay verifies it with WebCrypto's Ed25519 before it touches the Durable
  Object.

Why two: X25519 cannot sign, and the relay needs a signature it can check
without taking part in the handshake. Using one key for both would need a
conversion between the curves that neither WebCrypto, CryptoKit nor
node:crypto offers, or a key reused across two protocols. Apart, the relay
never sees a Noise static key, since the phone's travels encrypted inside the
handshake and the computer's only in the QR code, so the relay cannot link a
room's traffic to the keys that protect it. A phone has one relay key for all
the computers it pairs with.

## Wire format

The codec is `packages/core/src/remote/relay/`: pure encode, decode and
validate functions, no I/O and no crypto. `protocol/vectors/wire.json` holds
valid inputs with their decodes and invalid ones with the refusal code each
implementation gives. Keys, nonces, ids and signatures are 32, 16 or 64 bytes
written as unpadded base64url; a spelling with padding or stray low bits is
refused, so a key compares equal as text. Every length limit on text counts
UTF-8 bytes, which every implementation counts alike. A JSON object that names
a key twice is refused as `malformed`, at any depth and however the key is
escaped, since parsers disagree on which one wins.

### Connect and push authentication

A request to the relay carries one header, `Ordewell-Relay-Auth`:

```
v=1; action=connect; role=phone; room=<key>; key=<key>; ts=<unix s>; nonce=<16 bytes>; pairing=<16 bytes>; sig=<64 bytes>
```

The fields come in this order, separated by `; `, each at most once: `v`,
`action`, `role`, `room`, `key`, `ts`, `nonce`, `pairing`, `body`, `sig`.
`action` is `connect` (the WebSocket upgrade at `/v1/connect`), or
`push.register`, `push.send` or `push.unregister` (POSTs at `/v1/push/...`).
`role` is `computer` or `phone`, and `key` is the signer's relay key.

- `connect` names a `room`. A computer connects only to its own (`key` equals
  `room`) and never with `pairing`. A phone connects with its own key, and with
  `pairing` while it pairs.
- A push request names no room and signs `body`, the SHA-256 of its JSON body.
  `push.register` and `push.unregister` come from a phone, `push.send` from a
  computer.

`sig` is Ed25519 over these lines joined by `\n`, with `-` for an absent
field:

```
ordewell-relay-auth/1
<host the client dialled, with a port if not the default>
<action>
<role>
<room>
<key>
<ts>
<nonce>
<pairing>
<body>
```

The relay refuses a `ts` more than 60 seconds from its clock either way. The
room's Durable Object keeps the nonce of every connect it accepted for that
window and refuses a connect whose nonce it has seen, from either role: a
computer's socket carries CONTROL, which is not end to end, so a replayed
computer connect would otherwise take the room's control channel and replace
the real computer with 4001. The push endpoint refuses a seen nonce too: a
replayed `push.register` would answer whoever replays it with a credential for
the phone. Before the upgrade, refusals
are HTTP, and each names its reason in `Ordewell-Relay-Refusal` (those of
`/v1/code` are under *A typed code*):

| Status | Reasons |
|---|---|
| 400 | `bad-header` |
| 401 | `stale`, `bad-signature`, `replayed` (a seen nonce) |
| 403 | `not-allowed`: the computer has a list and this phone is not on it, or the pairing it names is not open |
| 404 | `not-found` (another path); `no-room`: the relay knows no list for this room, or a phone came to pair and the computer is away |
| 426 | `no-upgrade` |
| 429 | `address-limit`, `key-limit`, `socket-limit`, with `Retry-After: 60`; `day-limit` (this address or this room has used up its day) and `day-full` (the relay has), with the seconds to midnight UTC, at most 3600 |
| 503 | `stopped` with `Retry-After: 3600`; `limit-reached` with the seconds to midnight UTC, at most 3600; `unavailable` with 60 |

Only `not-allowed` is a 403, because the app takes a 403 for its removal and
never asks again. A limit, a stop or a forgotten room must not cost anybody
their pairing. A 403 without the header is Cloudflare's own, not the relay's.
The signed host keeps a signature for one relay from opening a room on another.

### Frames

Each binary WebSocket message is one frame. Its first byte is its kind:

| Tag | Kind | Body |
|---|---|---|
| `0x01` | DATA | the peer's 32-byte relay key, then 1 to 65535 bytes: one Noise message |
| `0x02` | CONTROL | a UTF-8 JSON object with a `type`, at most 4096 bytes |

A phone addresses DATA to its room's key and the computer to one phone's. The
relay rewrites the peer as it forwards, so the computer reads which phone sent
a frame and a phone reads its room. The relay reads no DATA payload. A frame
over 65568 bytes is closed with 1009.

CONTROL is between the relay and the computer, about the room. It is not end
to end: the relay reads it and acts on it. A phone sends none.

| Type | From | Fields | Meaning |
|---|---|---|---|
| `allowlist` | computer | `phones` | The whole allow list, sent on every connect. |
| `allow`, `revoke` | computer | `phone` | Add a phone; remove one and close its sockets. |
| `pairing.open` | computer | `pairing`, `expires` | Admit one phone not yet allowed that connects with this pairing id, until `expires`. A new one replaces the last. |
| `pairing.close` | computer | `pairing` | Stop admitting it; a phone admitted under it and not allowed is closed. |
| `ready` | relay | `allowed`, `online` | To the computer once it is in. |
| `presence` | relay | `peer`, `online` | A phone came or went (to the computer); the computer did (to a phone). |
| `undeliverable` | relay | `peer` | A DATA frame for a phone that is not connected was dropped. |
| `error` | relay | `code`, `detail`? | A refusal that does not close the socket. |

A room allows at most 8 phones and holds one computer connection and one per
phone; a newer connection for the same key replaces the older. A field a
reader does not know is ignored; an unknown type is refused.

Close codes: 1000 normal, 1001 going away, 1009 too big, 4000 bad frame, 4001
replaced, 4003 revoked, 4008 rate-limited, 4010 the pairing ended before the
phone was allowed.

### Limits

Anyone can make a key, sign as its computer and open a room, so every limit is
on what that costs the relay's owner. An honest computer or phone meets none of
them. `relay/src/limits.ts` has each with its arithmetic.

| What | Limit | Why honest use stays under it |
|---|---|---|
| Connects from one address (an IPv4 address or an IPv6 /64), before the signature is checked or a room is touched (a filter, see below) | 120 a minute | A home or an office of 60 computers and phones that each come back twice in a minute. |
| Connects from one IPv6 /48 (the same filter) | 480 a minute | A site of four such networks. Without it, whoever has a /48 has 65,536 addresses. |
| Connects of one key to one room | 20 at once, 20 a minute | A side dropped each time it gets in asks 9 times in its first minute, waiting 0.5 or 1 second and doubling to 30. By room, since a phone has one key for all its computers. |
| Sockets, those still closing included | 32 for a key, 128 for a room | One for each key is live. The rest are left by a phone whose network went away under it. |
| Frames from a computer | 4,096 at once, 512 a second | One for each event a phone follows. Three phones watching four tasks that stream 40 events a second are 480. |
| Bytes from a computer | 256 MiB at once, 4 MiB a second | Two of the largest answers (ADR-0090) at line speed are 128 MiB. |
| Frames from a phone | 4,096 at once, 128 a second | A credit for each 128 KiB read is 2,048 for the computer's whole burst; the daemon takes 256 calls at once and 64 a second. |
| Bytes from a phone | 64 MiB at once, 1 MiB a second | Request bodies are 32 MiB together. |
| Everyone in a room together | 8,192 frames at once, 768 a second; 320 MiB at once, 5 MiB a second | The computer at full rate and a phone or two beside it. |
| Frames from one address, over all its rooms | 51,200 at once, 5,120 a second; the first 128 of a connect are free | Ten computers behind one address, each at its busiest, are 4,800 a second. |
| A room's day (UTC) | 500,000 frames, a connect being 60; 750,000 of a day of 500,000 requests | Two phones watching four streaming tasks for four hours are 488,000; a tablet for eight hours, a phone for two and another for one, with 200 connects, are 683,000. |
| An address's day, over all its rooms | 1,000,000 frames, a connect being 188; 1,500,000 of a day of 500,000 requests | Two rooms at their most. In ordinary use no one computer uses up what others behind the address have. |
| Everyone's day | 1,400,000 frames or 60,000 requests to the Worker, and then nobody new is let in | It keeps the rest of the free plan's day for the website and for who is connected, but for an address that has used as much as one room may. The website shares the requests. `RELAY_DAY_REQUESTS` sets another day for a relay that pays: everyone's grows with it, a room's to 7.5 in 100 of it and an address's to 15. |
| Phones added to a list | 8 for a new room, then one each five minutes, up to 16 | A room holds 8. Removing one is never refused. |
| Phones added to lists from one address, over all its rooms | 60 at once, then one a minute | A roomful of people pairing in the same minute. The connect itself is let in. |
| Typed codes left from one address | 10 at once, then 2 a minute | One for each pairing dialog or command. |
| Typed codes left by everyone | 100 at once, then 20 a minute | 28,800 pairings a day. It bounds what is stored to 200 codes, and the rows written. One refused because its code already waits stores nothing and counts for its address alone. |
| Typed codes asked for from one address, right or wrong | 10 at once, then one a second | A person types one in ten seconds or more. |
| Typed codes asked for by everyone, right or wrong | 200 at once, then 20 a second | More than the free plan's whole day of requests allows. |

A connect past its limit is a 429. A socket past its own, or that takes the room
past the room's, is closed with 4008; both sides then wait a minute. What is left
is kept with each socket, so neither a new connect nor the room's sleep makes a
used allowance whole while a socket is open.

A close does not stop a socket on Cloudflare: frames from a client that ignores
it still reach the room, wake it and are billed. After 1,024 of them, more than
an honest side can have on its way, the room resets itself, which cuts every
socket it has. The honest ones dial again.

Rooms count these in themselves, and an address's in one more Durable Object for
each, `AddressMeter`, asked at each connect, once in 2,048 frames and when a phone
is added. An address pays for frames before it sends them, so a thousand sockets
opened first and used at once get it no more than its day.

The parts of a room and an address are smaller of a larger day, where the same
person needs less of it. At a quarter and a half, as of the free plan's, two addresses would end
a day of any size for everyone by their frames; at 7.5 and 15 in 100 it takes five. At 5 and 10
it would take seven, but the heavy user above would be locked out. Refused requests, which only
the zone's rule holds back, are not bounded by this.

Cloudflare's rate limit binding cannot hold a limit: it counts late and in each
location, and let 200 connects at once by. It stays as a filter on connects. No
object limits those by the minute, and a refused connect is still a Worker request:
only the zone's own rate limiting rule stops a flood of them (relay/README.md).

The limit on an address's frames is there because sockets stay open: one computer
could gather thousands of rooms, each within its own limit, and Cloudflare's
spending limit does not stop an open socket. A room therefore keeps each client's
address prefix beside its socket while it is connected. It never stores it. The
meter is named by it, and stores only how many phones were added, for an hour, and
how much of its day it used, until midnight UTC.

### What a room keeps

A room writes nothing until its computer allows a phone. Until then who is
connected, the open pairing and the seen nonces are only with its sockets, so a
stranger's connect, or a phone's to a room that does not exist, leaves nothing. The
pairing is never written: the daemon announces it again when it reconnects.

From the first phone on a room keeps one record, its phones' relay keys, the last
two minutes' nonces and what is left of its adds, and one alarm every 30 days. It
is forgotten when its computer was away at two looks in a row, so 30 to 60 days
after it left, or at the first look when it lists no phone. The computer sends its
whole list on every connect, so a forgotten room is whole again as soon as it
returns, and its phones are told `no-room` until then.

### Stopping it

`RELAY_STOP`, a setting of the Worker, refuses every connect with 503 before
anything else is looked at, and a room that is spoken to closes its sockets with
1001. It needs no change to the code.

### Noise inside DATA

The protocol names are `Noise_IKpsk1_25519_AESGCM_SHA256` (pair),
`Noise_IK_25519_AESGCM_SHA256` (connect) and `Noise_K_25519_AESGCM_SHA256`
(push). Each prologue is an ASCII label, `ordewell-pair/1`, `ordewell-conn/1`
or `ordewell-push/1`, then the room key's 32 bytes, then the pairing id's 16
bytes (pair) or the phone's relay key's 32 bytes (connect and push), so a
handshake made for one room, pairing or phone fails in any other. The first
handshake message's payload is only the phone's relay key, and the computer
refuses one whose key differs from the peer the relay named. A first message
is not fresh: the operator can record one and replay it at any time. So the
computer counts a phone as connected, and acts on nothing from it, until the
phone's first transport message has decrypted, which a replay cannot make.
The second handshake message's payload is empty.

Each transport message is one DATA frame, and its plaintext starts with one
byte of kind: `0x01` the last or only piece of a message, `0x02` a piece with
more to follow, which is never empty, `0x03` REKEY, with no body. A sender rekeys its sending key
(Noise's `Rekey()`) right after a REKEY frame, and the receiver its receiving
key right after decrypting one; a session rekeys by itself every 2^20 frames.
A phone with nothing to say yet sends a REKEY as its first transport frame, so
the computer counts it as connected.
The nonce is implicit, so the first frame that fails to decrypt (dropped,
replayed, reordered, changed or cut short) ends the session, and the phone
handshakes again. In a pairing, the phone's first message is the
confirmation, `{ "v": 1, "name": <the phone's name> }` as UTF-8 JSON, and
only it lists the phone. What else travels inside the session is
[ADR-0090](0090-a-phone-makes-the-daemons-own-calls-and-streams-over-one-channel.md)'s.

### Pairing

1. The computer deletes every file in `pairing/`, so a new pairing replaces
   the last on the computer whatever the relay does, then writes
   `pairing/<id>.json` (`id`, `secret`, `expires`, five minutes from its
   clock), sends `pairing.open` and shows the QR code:

   ```
   ordewell://pair?v=1&relay=wss%3A%2F%2Frelay.ordewell.ai&room=<key>&noise=<key>&id=<16 bytes>&secret=<32 bytes>&exp=<unix s>&name=<the computer's name>
   ```

   `relay` is a `wss://` URL with a host and an optional path, with no
   credentials, query, fragment or trailing slash (`ws://` only to loopback,
   for development). The host is a name of `a-z 0-9 -`, an IPv4 address or
   `[::1]`, and no part of the path is empty or has an escape or an `@`. The parameters come in this order, each once, and each
   value is written as JavaScript's `encodeURIComponent` writes it: every byte
   but `A-Z a-z 0-9 - _ . ! ~ * ' ( )` as `%` and two upper-case hex digits,
   so only `relay` and `name` have escapes. `name` may be absent, and is held to
   the rules of a phone's name in `devices.json`; the phone then asks for one.
   A phone refuses any other spelling, the code
   from the second `exp` names, and one that expires more than five minutes
   and 60 seconds ahead.
2. The phone connects with `pairing` and sends the IKpsk1 first message. The
   relay never sees the secret: it travels in the QR code, or through the relay
   sealed under the typed code.
3. The computer reads the pairing file and refuses, and deletes, one whose
   `expires` is at or before its own clock or more than five minutes past it
   (`checkPendingPairing`); the relay may admit any phone, so the five minutes
   are kept here. Otherwise the computer that opens the message deletes the
   file; whichever daemon deletes it first pairs, and a wrong secret fails the
   AEAD check. A daemon that finds an expired pairing file deletes it.
4. After the phone's first transport message, the computer adds it to
   `devices.json`, sends `allow` and `pairing.close`, and shows the notice: in
   the dialog or command that showed the code, and in every Desktop window as a
   banner for any phone the user has not yet been told of, whichever surface made
   its code. The banner offers *Remove* and stays until it is answered, over a
   restart too.

The terminal and Desktop show the same code. Desktop draws it and nothing more;
`ordewell pair` also prints the URI, to paste in the app. Each shows the code to type under it, unless the relay takes none. Both draw
it dark on light whatever the theme, and watch `phones.list` for a phone that was
not there before. A code is good only while someone would be told who used it:
closing the dialog, or stopping the command, ends it (`phones.endInvite`), unless
a phone has just taken it, which is then named. A dialog or command that is killed
ends nothing, and the code stays good until it is used, replaced or five minutes
old; Desktop's banner names a phone that uses it. A window on another machine pairs and lists that machine's
phones (ADR-0084 M10).

### A typed code

Under the QR code the computer shows twelve characters, such as
`K7QF 9MXT 3RDW`, that stand for the same invite. The phone gets the invite by
them in place of the camera, and from there on nothing differs: it asks which
computer this is, and the invite is used once, lasts five minutes and ends with
the dialog or command that shows it.

A QR code carries its secret past the relay, to the camera. Twelve characters
cannot hold it, so here the invite does travel through the relay, sealed with a
key that only the code gives:

1. The computer draws twelve characters from `0123456789ABCDEFGHJKMNPQRSTVWXYZ`
   (Crockford's base 32), each of the 32 as likely: **60 bits**. It has no `I`,
   `L`, `O` or `U`. A reader ignores case and every character that is no letter
   or digit, and takes `I` and `L` for `1`, `O` for `0` and `U` for `V`.
2. `slow` is PBKDF2-HMAC-SHA256 of the code, 32 bytes, with **2^21 = 2,097,152
   rounds** and the salt `ordewell-code/1 <day>`: the day the invite expires, as
   whole days since 1970-01-01 UTC, in decimal.
3. HKDF-SHA256 (RFC 5869) of `slow`, with the salt `ordewell-code/1` and no info,
   gives 64 bytes: the **address**, then the **key**. PBKDF2 gives one block and
   no more, since a second would cost us and spare whoever guesses.
4. The invite's URI, padded with spaces to 1,024 bytes so that its length says
   nothing, is sealed with AES-256-GCM under the key, with the address as
   associated data and a nonce of zeros: a key seals one invite and is then
   forgotten. A URI that does not fit gets no typed code.
5. The computer leaves the sealed invite at the relay under the address. The
   phone derives both from what was typed, asks for the address and opens what
   it gets.

A phone does not know the day the computer took, so it takes that of its clock
and that of six minutes later (the five the code lasts, and one for the clocks).
They differ in the last minutes before midnight UTC alone, and then it asks for
both.

`POST /v1/code`, under the relay's address as `/v1/connect` is, takes and answers
JSON. It carries no signature, since anyone can make a key: it would prove
nothing, and would tell the relay which room a code is for. The address is in the
body because Cloudflare keeps paths for a month.

| Request | Answer |
|---|---|
| `{ "type": "code.leave", "address": <32 bytes>, "sealed": <1,040 bytes> }` | 204. 409 `code-taken` where that address holds one. |
| `{ "type": "code.take", "address": <32 bytes> }` | 200 `{ "type": "code.sealed", "sealed": <1,040 bytes> }`. 404 `no-code`. |

Refusals name their reason in `Ordewell-Relay-Refusal`: 400 `bad-body`, 429
`address-limit` or `code-limit` with `Retry-After: 60`, and 503 as for a connect.
There is one `no-code`: a code never made, a wrong one, one that has expired and
one the relay lost are the same to it, as they are to itself. A take leaves the
invite where it is, so a phone whose answer was lost may ask again. A relay from
before this answers 404 with another reason, or none, and its zone may answer
403; both sides then say that this relay takes no typed codes, and offer the scan.

One Durable Object, `CodeDesk`, holds what was left, gives it out for five minutes by
its own clock, deletes it within a minute after, and counts in itself what everyone and each address may still do
(*Limits*). Codes left are counted in what it stores, one row for each code left,
so sleep forgives none; codes asked for are counted in memory, as the frames of
an address are, since those counts are whole again after ten idle seconds.

**Which relay.** The QR code names it, twelve characters do not. The app asks
`wss://relay.ordewell.ai`, and has a field for another. Beside the code a computer
on another relay shows that relay's address, to type there. This is the app's
default alone: a daemon still has none.

#### How hard a code is to guess

Everything rests on this: whoever has the code while the invite lives has what a
photograph of the QR code gives. An iPhone XR, the oldest that runs iOS 18, needs
an estimated 0.7 seconds for the 2^21 rounds: an M4 takes 0.33 with the same
CommonCrypto call, and is about twice as fast. One of the fastest graphics cards
(an RTX 4090, 8.9 thousand million rounds a second by hashcat's own figures) tries
some 4,200 codes a second, 1.3 million in five minutes.

| Who | With | 8 characters (40 bits) | 10 (50 bits) | 12 (60 bits) |
|---|---|---|---|---|
| Online: a stranger asks the relay | All its guesses for a year, 20 a second, while 200 codes wait at any time | 1 in 9 | 1 in 9,000 | 1 in 9 million |
| Offline: the relay's holder, in the five minutes | 1 card | 1 in 870,000 | 1 in 890 million | 1 in 900 thousand million |
| | 10,000 cards | 1 in 87 | 1 in 89,000 | 1 in 90 million |
| | 10,000 cards, for any one of 200 waiting codes | 9 in 10 | 1 in 440 | 1 in 450,000 |
| Offline, ahead of time: a table made for one day, then a look-up | 10,000 cards for a year, some $25 million | every code | every code | 1 in 870 of that day's |

The five-minute rows above the last of them count one chosen invite. The salt is
the day alone, so one guess is tested against every invite that waits.

Eight characters fall to a rented rack, and ten to a table. With twelve, the
table's buyer gets one pairing in 870, of one day, and must then be quick enough
to use it and be named on the computer. The day in the salt is what makes that
table worthless a day later.

A chip made for the purpose changes the picture. A round of PBKDF2 is two SHA-256
compressions, about the work of one Bitcoin hash, and one machine sold for mining
does as many of those as some 22,000 cards. With 10,000 machines that dense, on
top of holding the relay, one invite in its five minutes is at about 1 in 4,000.
This is an upper estimate, since a miner cannot run PBKDF2 and the chip would
have to be designed first. Twelve characters do not hold against such an
attacker as they do against graphics cards.

What a guess gives ends with the invite. Whoever kept the sealed bytes and finds
the code a week later reads the computer's name, its room and its Noise public
key, and a secret that pairs nothing: the computer deleted it. Recorded traffic
stays sealed, since the handshake also rests on both sides' private keys.

### Removing a phone

*Remove* deletes the phone from `devices.json`. The daemon holding the room's
connection watches the file, and before it acts on a message from a phone it
checks that phone is still listed, reading the file again when it has changed.
For a phone no longer listed it discards the keys of every live session at
once, drops its DATA frames unread, and sends `revoke`; the phone's next
handshake is refused because it is not listed. None of this waits on the
relay: one that ignores `revoke` keeps open a socket whose frames the computer
no longer reads.

### The daemon's link

`packages/web/server/phone/` holds the computer's end. What the sections above
leave open, it settles so:

- **The switch.** *Remote access*, in Desktop's *Settings > Phones* and `ordewell pair
  on|off`, and asked for once by `ordewell pair`. It is off by default, for a new install
  and an old one, and until it is on nothing connects to the relay or looks it up. On is
  the official relay and no other: no route takes an address. It is a file,
  `remote-access.json`, which every daemon reads afresh: the one that is asked acts at
  once, the one that holds the link within a second, any other within ten. No file, or one
  that does not plainly say on, is off. Off ends an open invite and the connection; the
  phones stay in `devices.json` and connect again once it is on.
- **A named relay decides.** `ORDEWELL_RELAY_URL`, in the daemon's environment or
  `~/.ordewell/.env`, read when the daemon starts, goes before the switch, which then
  changes nothing and says which relay is in use and where that is set. It also goes before
  a daemon that was started without it and still holds the link by the switch: the one with
  the named relay takes the link from it and pairs through its own. No route writes
  it. An address that is not a relay's is named as the reason and connects to nothing.
- **Only a person at the computer turns it.** `phones.setRemote` is computer-only, so a
  phone is refused, twice. A Desktop window on another machine shows that machine's switch and
  does not turn it: the daemon refuses a request that names another machine than its own, and
  whoever may use that machine runs `ordewell pair on` in a terminal there. No
  tool of a planner's or a task's does it. `ordewell pair on` and `off` are refused in a run
  (`ORDEWELL_RUNNER`) and without a terminal. The daemon also asks the system which
  process holds the other end of the request's connection and refuses one that descends
  from a live runner or planner, as `start_plan` does by the chain its caller sends
  (ADR-0083 S4): a planner's wake-up turn is its process's too. A runner of a host whose
  session lease it does not find, in a folder it does not list or before that host's next
  heartbeat, it knows by the watch every host keeps beside each runner's process group
  (ADR-0049 L3), whose command line names the group, and by `ORDEWELL_RUNNER` in the
  environment of the process or of one above it. The variable alone would miss a script task
  on macOS, which hides the environment of its own programs, the system's shell and `curl`
  among them, so there the daemon looks for the watch again, once every process of the chain is
  two seconds old, before it takes the request for a person's. A process it cannot find is
  refused as well, another user's included: one that hung up before the lookup, or any while `lsof` or `ps` does not answer. So is one that ended, or
  lost a process above it, while it was looked up: a runner that ends takes its group, its
  watch and its marker with it. And so is one where neither it nor any process above it shows
  its environment, as the system's `curl` that an agent's shell left behind on macOS. A
  person's own `curl` in Apple's Terminal looks the same and is refused too; the desktop app
  and `ordewell pair` show theirs. It goes by the token alone on Windows, and for a process
  that cut itself loose from its runner: one in a session of its own, started without the
  marker, whose runner was over before the daemon looked. An agent need not mean to: a server it
  started with only a few variables is one, if it outlives the agent. Such a process runs as
  you and can write the file itself (last row of *Threat model*). One that its runner's own
  sandbox keeps from writing there, as DeepSeek Harness's `workspace-write` does while it
  leaves the network open, cannot. The limit is accepted for it too: the check is an extra
  barrier and not a wall, since a program running as you with the daemon's token is not told
  apart from you
  ([SECURITY.md](../../../SECURITY.md#what-a-tasks-agent-can-reach)), and a new phone still
  needs a one-time code.
- **One daemon.** The daemons agree in `link.json` before any connects: the
  holder writes its process and a heartbeat every 10 seconds, and another takes
  the link once that process is gone, 45 seconds pass without a beat, or the
  holder lets go as it stops. The file also says which relay the holder is on and
  how the connection stands, so any daemon can answer its own user.
- **Only when needed.** The holder connects while a phone is paired or an invite
  is open, at once when either begins, and leaves when the last ends, once the
  relay has answered a ping sent after the removal. A daemon that takes the link on a
  computer that ever paired a phone tells the relay its list once, even an empty one,
  since the last holder may not have. A list that cannot be read counts as a
  phone. `phones.list` says `off` meanwhile, so `ordewell pair` makes its code
  first and then waits for the connection.
- **The phones API.** `phones.list`, `phones.pair`, `phones.typedCode`,
  `phones.endInvite` and
  `phones.remove` (`DAEMON_ROUTES`), all computer-only. They work on the files below, so any
  daemon serves them. `phones.pair` answers the QR code's URI, which is a secret,
  and `phones.list` names no key. The code names the computer by its host name.
  `phones.typedCode` makes the code to type for an invite that is open. It is a
  call of its own, so the QR code never waits for the relay and a relay that takes
  no typed codes costs nobody the scan. An older daemon has no such route, and its
  dialog shows the QR code alone.
- **Looking at the files.** Once a second, and before each message in either
  direction for a phone's place in `devices.json`. A list that cannot be read
  lets no phone in, and the relay is told nothing of it: a phone takes the
  relay's refusal for its removal and asks no more.
- **After every connect** the allow list goes first, then an open invite, since a
  relay that lost its storage refuses every phone until it has the list. When the
  computer's connection is lost its phones' sessions go with it, and each phone
  greets again on the socket it has.
- **A phone's requests** go to the daemon's own HTTP server over a connection made
  in memory and marked as a phone's (`phoneConnection`), so the server's parser,
  admission, body caps and routes serve it as they serve any client, and the
  daemon applies the phone's rules a second time behind the link. No port is
  opened and nothing a local caller sends can carry the mark.
- **Ordewell's own folder is no workspace for a phone.** Any folder is a
  workspace ([ADR-0071](../planner-envelope/0071-any-folder-is-a-workspace.md)), so
  `~/.ordewell` named as one would have let a phone's own file requests read
  `identity.json` or write `devices.json`. A request that names it, or a folder in
  it, is refused, by what the folder is and not how it is spelled; so is a folder
  that is there and whose real path cannot be read. A name that is not absolute, or
  has a `..` in it, is refused too: the system follows a link before it goes up from
  it, so such a name does not say which folder it opens. A body the link cannot read as
  a JSON object is answered 400, since what it cannot read it cannot judge.
- **A phone works in this computer's projects.** A request or a stream names its
  folder, and that folder must be one the computer has saved sessions in, named
  exactly as `workspaces.list` gives it: not a link to one, a folder in one or
  another spelling. A run's worktree with sessions of its own is one too, to follow
  a session and not to start one. Files and git are also refused in the home folder,
  a folder above it, its dot folders, `Library` and `AppData`, and a repository the
  home folder is in, since programs keep keys there; the sessions of such a project
  stay open. The link judges every request itself, since another daemon it hands one
  to takes the phone for a local client. Each row of `DAEMON_ROUTES` says which
  folder binds it (`PhoneAccess`), and a test lists every row a phone may call.
- **Another daemon's session** is reached as ADR-0063 H8 joins one: by its lease,
  once the holder proves to be that process and speaks the same contract.
- **Limits.** Ten greetings at once and one each two seconds after for a phone's
  key, and as many for all strangers together, who are answered only while an
  invite is out; 256 calls and streams at once and 64 a second after, then 429;
  128 calls at work for one phone, given up on or not. A phone whose
  greeting no transport frame follows is let go after 15 seconds, and one with an
  open channel after 90 of silence. One that sent its REKEY and has no channel yet
  is kept for as long as its socket. The relay may send 8192 frames that belong to
  no phone's live session and 512 a second after, its own CONTROL and pings
  included, each in at most 64 WebSocket fragments; past that the computer hangs up
  and waits a minute.
- **Reconnecting** waits half a second, doubling to 30 seconds, spread by a
  quarter either way, and starts again after a connection that lasted 30 seconds.
  A refusal's `Retry-After` is kept, up to an hour, and a 429 without one or a 4008
  waits a minute, each up to a quarter longer at random and never shorter. The app
  does the same, also when it is opened again or its network changes. Only a person
  cuts such a wait short, for one try: a new invite here, *Try now* in the app. A
  computer that slept dials again at once, or when such a wait is over.
- **The log** has the link's own words alone: no key, invite, name, address or
  message, and nothing the relay or a phone wrote but an error's code.

### The files

Under `~/.ordewell/e2e/`, a 0700 directory, each file 0600 and written whole:

- `remote-access.json`: `{ v: 1, on: true }` while remote access is on, and no file while
  it is off.
- `identity.json`: `{ v: 1, createdAt, noise: { public, private }, relay: {
  public, private } }`, made once. An Ed25519 private key is its 32-byte seed.
- `devices.json`: `{ v: 1, phones: [{ id, name, noise, relay, pairedAt, push?
  }] }`. At most 8, with no `id`, Noise key or relay key twice; `name` is one
  line of at most 64 UTF-8 bytes, with no control or direction characters;
  `push` is the phone's credential once it has handed one over.
- `pairing/<id>.json`: `{ v: 1, id, secret, expires }`.
- `seen.json`: `{ v: 1, phones: { <id>: <ISO time> } }`, when each phone was last
  connected, written once a minute while it is, by the daemon that holds the link.
  Only the lists of phones read it. It is not in `devices.json`, which says who may
  come in and is rewritten only when that changes.
- `notices.json`: `{ v: 1, phones: { <id>: { trouble?, at?, until?, missed? } } }`, why a
  phone could not be told lately (*Push*), with times in milliseconds. Written by the
  daemon that sends, read for the lists of phones alone.
- `rang.json`: `{ v: 1, sessions: { <id>: { workspace, closed?, phones: { <id>: { at, ids,
  owed? } } } } }`, when each session last rang on each phone, and in `owed` what the quiet
  after it holds back, with the notice's words (*Push*). For at most a day; the words are of what the
  session's own file holds.
- `active.json`: `{ v: 1, at: <ISO time> }`, when a person last used Ordewell on this
  computer (*Push*).
- `link.json`: `{ v: 1, host, pid, relay, link, problem?, heartbeatAt }`, the
  daemon that holds the relay link. It holds no secret.

### Push

A push goes from the computer to one endpoint, on the official relay whichever
relay carries the sessions, from there to Apple, and from Apple to the phone.
The endpoint and Apple see that a notice went, never what it says.

**The three routes.** Each is a POST at `https://relay.ordewell.ai` with a JSON
body of at most 4096 bytes and the header of *Connect and push authentication*,
whose `body` is the SHA-256 of the body's bytes as sent. No client follows a
redirect.

| Route | Signed by | Body | Answer |
|---|---|---|---|
| `/v1/push/register` | the phone | `{ type: "push.register", token, environment }`: Apple's device token in lower-case hex, `production` or `sandbox` | 200 `{ type: "push.credential", credential }`, not to be stored on the way (`Cache-Control: no-store`) |
| `/v1/push/send` | the computer | `{ type: "push.send", credential, ciphertext, collapse? }`: at most 2048 bytes of ciphertext | 202: Apple took it |
| `/v1/push/unregister` | the phone | `{ type: "push.unregister", credential }` | 204, also when there was nothing of this phone's to forget |

A credential is `pc1_` and 32 random bytes in base64url; the phone and the
computer read it as opaque. Refusals name their reason in
`Ordewell-Relay-Refusal`, and are looked for in this order:

| Status | Reason | When |
|---|---|---|
| 404 | `not-found` | Another path or method. |
| 503 | `stopped` | `RELAY_STOP`, with `Retry-After: 3600`. |
| 503 | `push-off` | To register or send, while the Worker has no Apple key at all, or while `RELAY_PUSH_STOP` is set. `Retry-After: 3600`. |
| 429 | `address-limit` | The filter on an address's requests. `Retry-After: 60`. |
| 400 | `bad-header` | No header, one that does not decode, or one for another action than the route's. |
| 401 | `stale` | Signed more than 60 seconds from the relay's clock. |
| 413 | `too-large` | A body over 4096 bytes, not read to its end. |
| 401 | `bad-signature` | A wrong signature, or a body that is not the one signed. |
| 429 | `day-limit`, `day-full` | The address, or the relay, has used up its day (*Limits*), with the seconds to midnight UTC, at most 3600. |
| 400, 413 | `bad-body`, `too-large` | A body that does not decode or is another route's; ciphertext over 2048 bytes. |
| 410 | `no-credential` | A send with a credential the endpoint does not hold, or that is another computer's. The two are told alike. |
| 401 | `replayed` | A nonce this phone registered with, or that came with this credential, and whose signature could still be good. |
| 503 | `push-off` | No Apple key for the environment that a registration names, or that the credential was registered for, or while `RELAY_PUSH_STOP` is set. |
| 429 | `push-limit`, `address-limit`, `day-full` | A limit of the table below, with the seconds until one more fits, at most 3600. The last thing asked before Apple. |
| 410 | `no-credential` | Apple says the device token is dead: 410, or 400 with `BadDeviceToken` or `DeviceTokenNotForTopic`. The credential is forgotten. |
| 429 | `push-limit` | Apple's own 429. `TooManyProviderTokenUpdates` is one too, though the fault is the relay's: the computer waits the same minute either way, and the relay's counts keep the two apart. `Retry-After: 60`. |
| 503 | `apple`, `limit-reached`, `unavailable` | Apple refused for any other reason or did not answer; Cloudflare's limit; a fault. `Retry-After` as on a connect, and 60 for `apple`. |

None is a 403, which the app would take for its removal.

**What a computer proves.** That it holds its relay key, by the signature, and
that the phone wants its notices, by the credential, which reached it end to
end. The first computer whose send gets as far as Apple owns the credential from
then on, whatever Apple says, so a copy is worth nothing without that computer's
private key. Whoever steals one before its first use can own it, and send
notices that no phone can open. The real computer's next send is then told
`no-credential`, it forgets it, and the phone registers anew and takes the
stolen one back. A notice that does not open also has the phone do so for every
computer, once each, when the app is next open.

**`PushDesk`**, one Durable Object for the relay, holds one row for each
credential: its SHA-256 and never itself, the device token and environment, the
phone's relay key, the computer's once it has sent, what is left of the
credential's limits, the day it was last used, and the nonces it was used with.
Those of registrations are kept apart, or one replayed after the phone took its
credential back would be answered. A registration refused by a limit or for want
of a key keeps no nonce. Whoever sees inside TLS, which is the relay's operator,
can send it again within its 60 seconds and be given a credential the phone does
not know of. It gives them nothing they do not have: such a notice does not open.
It goes as any other does, or when the device token is registered under another
key. A nonce is refused until 61 seconds after its `ts`, when its signature is
stale. It is deleted at the next send with that credential, or for a
registration at the next one by anybody, and at the latest shortly after midnight
UTC, so it may be stored for some 24 hours. A send writes its row once, **before** Apple is asked: owner, nonce and
counts stay whatever Apple says, so that no second computer gets in between and
no limit or replay is forgotten in the object's sleep. The row is read, checked
and written in one step, with no wait in it, after the last other wait: asking
an `AddressMeter` or signing Apple's token before it lets others in too. After
Apple's answer a row may only be deleted, or marked by an `UPDATE` that finds it
only while it is there (`proved`: Apple took a notice for it), or a credential
taken back meanwhile would return. A phone's key holds at most 32: one more takes the
place of the one unused the longest. A row goes when the phone unregisters it,
when the same device token is registered for the same environment under another
phone's key, which is the same phone after *Start over*, whose old notices it
can no longer open, when Apple says its token is dead, or after 90 days unused.
`RELAY_PUSH_STOP`, a setting of the Worker, turns push off with the keys in
place. A phone can still take a credential back.
Beside them are the day's counts of everyone, until midnight UTC, and for each
key the token Apple knows the relay by, made again every 40 minutes, or when
Apple says it has expired and it is over 20 minutes old, since Apple takes a new
one no sooner. What an address did is counted by its `AddressMeter`, so no
address is stored beside a key. The key it is made with is a secret of the
Worker: `APNS_KEY`, `APNS_KEY_ID` and `APNS_TEAM_ID`, and `APNS_SANDBOX_KEY`
with `APNS_SANDBOX_KEY_ID`.

| What | Limit |
|---|---|
| Sends with one credential | 10 at once, then one a minute; 200 a day (UTC). One at a time until Apple has taken a notice for it, since anyone can register a device token that does not exist |
| Sends from one address | 1,000 a day, so that no one place can use up everyone's. A send is counted before the credential's own limit is looked at for the last time, so of many made at the same moment the refused ones count too: 300 at once with one credential gave 10 notices and cost 300. |
| Sends by everyone | A twentieth of the day's requests (*Limits*): 5,000 of the free plan's, 25,000 of a day of 500,000 |
| Registrations from one address | 20 at once, then one a minute; 100 a day |
| Registrations by everyone | 2,000 a day |

Each of the three also costs its address 60 frames of its day, as a typed code
does, and past the relay's day all three are refused. The relay waits ten
seconds for Apple.

**What Apple gets.** `POST /3/device/<token>` at `api.push.apple.com`, or
`api.sandbox.push.apple.com`, with `apns-topic: ai.ordewell.app`,
`apns-push-type: alert`, `apns-priority: 10`, `apns-expiration` a day from now,
`apns-collapse-id` where the computer gave one, and this body, always the same
but for the ciphertext:

```json
{"aps":{"alert":{"title":"Ordewell","body":"News from one of your computers."},"sound":"default","mutable-content":1},"ordewell":{"v":1,"ciphertext":"..."}}
```

It does not say which computer sent it: the phone tries each it is paired with.

**The notice** is `{ v: 1, id, ts, kind, title, body, session?, workspace? }`:
`id` 16 random bytes, `kind` one of `needs-you`, `failed`, `blocked` and
`finished`, `title` 1 to 120 UTF-8 bytes, `body` 1 to 400, `session` 1 to 128
printable ASCII characters, and `workspace` the session's folder, one line of at
most 512 bytes, left out when it or the whole does not fit. A `session` that does
not fit is left out too, with its folder, so that one odd id holds up no other
session's notice. Every notice is
padded with spaces to 1792 bytes before it is sealed with `Noise_K`, which adds
48, so its size tells nothing: by steps of 256 the end of a run was a step
shorter than a question. One whose escapes take it past that is refused
(`too-large`).

The phone's notification extension puts the notice's title and body in place of
the fixed text. For one that does not open, whose `id` it has seen, or whose
`ts` is two days old or more than an hour ahead, it writes the fixed text itself
and clears the rest: what arrived with it is the relay's word, which could be
anything. While the app asks for Face ID to open (*Require Face ID*), it writes the
fixed text for every notice, and still notes what it saw. A tap opens what the app itself reads from the ciphertext, and nothing
beside it; there an `id` seen before is no reason to refuse, since the extension
has just seen it. An `id` is remembered for as long as its `ts` would do. **It
cannot hide one**: Apple allows that only with an entitlement it grants on
request (`com.apple.developer.usernotifications.filtering`). So repeats are
merged by Apple, by `collapse`, and an old one lapses there after a day.

The extension runs while the phone may be locked. So the shared Keychain group
holds, readable after the first unlock, the Noise private key (as today), the
phone's relay **public** key, each computer's relay and Noise public keys, the
ids seen, and for each computer whether a notice did not open since its
credential was made. That means one that fails to decrypt with the keys at hand:
not one that came before the first unlock, nor one whose kind this app does not
know. Forgetting a computer takes its keys out of there too. The relay private
key, which signs, and the push credentials stay the app's own.

**`collapse`** is one id for each session, so that a phone shows one notice of it, the
last. The endpoint and Apple both read it, so it is a keyed hash: the first
16 bytes, in base64url, of HMAC-SHA256 over the phone's relay key, the session's
id and a word, joined by `\n`. Its key is HKDF-SHA256 of the computer's
Noise private key with the salt `ordewell-push-collapse/1` and no info
(`pushCollapse`). The word is `any`; a computer from before 2026-12-26 puts the
id of what waits there, and so has a notice for each.

**What is told.** The daemon that runs a session sends for it, whether or not it
holds the relay link, and reads `devices.json` again before each send, so
nothing more goes to a removed phone.

| Kind | At once | Once the run cannot go on without the person |
|---|---|---|
| `needs-you` | An agent waits and nobody else can answer: a question (`input`, `checkpoint`, `planner`), `approval`, or a usage limit with no resume scheduled (`usage-limit`). | `merge-gate`, and a step that is the person's own (`by-hand`). |
| `failed` | | `failed` and `out-of-rounds`. |
| `blocked` | | `blocked-run`, `conflict`, `landing-failed`, `files-changed`. |
| `finished` | | A run ended by itself and nothing above waits. |

**A run cannot go on without the person** (`Session.waitsForPerson`) while no task is at
work or can start, a runner that waits for them being no work, and the planner is neither
at work nor comes by itself: a wake that is owed, a retry, and a turn its usage limit's
reset sends again all count as coming. It has to hold for five seconds, the moment between
two pieces of work. What is solved before that nobody hears of: most failures are the
planner's to solve, and one that holds up a part of the plan can wait for the rest. A child
plan at work counts as work, also while all it does is wait for its question to be answered.

Never: progress, a task that passed, a message, what waits where the person put
it (`on-hold`, `unapproved`, `no-prompt`), what the planner itself asks leave
for in its own turn, which its person is there for, Merge all (`merge-all`), which the
end of the run says, a run a person stopped, or what already waited when a
session was opened. The title is the session's goal, cut to fit; the body names
the task and says its guide's line (`Escalation.guide.why`), "Its runner asks
for your permission." It is never `reason`, `question` or `waitWords`, which hold the
command a runner asks to run and the text of a question: a locked screen may
show it. For `failed` and `out-of-rounds` the guide's line opens with the
runner's own words too, so the notice says only "It failed." and "Its loop ran
out of rounds."; for `landing-failed` and `merge-gate` that line can name a
folder, so it says "Its work could not land." and "It needs work that is not
merged yet.". What looks like a secret in a goal or a task's title is taken out,
as from a runner's text. A body too long is cut as the title is, and a session with no
goal is called "Ordewell".

**One notice, then quiet.** A phone has one notice of a session, and a later one takes
its place. So it is about all that waits there now, what the last one said included, and
counts and names the tasks: "2 things wait for you: #2 Build the endpoint, #3 Test it".
Its `kind` is the first of the table's that is in it. Two sessions have two.

After a notice nothing rings from its session on that phone for 15 minutes, unless a phone
opened the session (the pool sees its socket) or somebody was active at the computer
since. What still waits then is told once, together; what was answered is forgotten. A
notice that did not arrive begins no quiet. When a session rang, and what the quiet holds
back, is in `rang.json`: a daemon started again is as quiet and tells it, from the
session once somebody opens it, or else in the words written there, if the session is still
saved and nobody holds it; one daemon takes that on. A daemon that goes once nothing uses it
stays for what a phone is still to hear, at most some 15 minutes from when it came.

**At Act the planner comes first.** A runner's request is told once half the
planner's ten minutes for it are over, as a question is. A wait for input is held
while the planner is at work or about to be, for at most ten minutes.

**The end of a run** is one notice: that it ended, or what still waits, what was told
while it worked or waited when it was opened included. It is not told where the phone heard
of that since the last work ended. While the planner is at work or comes by
itself the run has not ended, for however long: it may start the next piece, or ask. What
waited at the end and was answered before the notice went takes the end with it.

**Silence while you are here.** A wait is sent once it has stood for five
seconds and nobody was active on the computer for two minutes; until then it is
looked at again, and forgotten if it was answered. Active is a Desktop window in
front with the keyboard or mouse used, or a key pressed in the TUI. Each says so
at most every 30 seconds, with `POST /api/server/active` (`server.active`,
computer-only, no body, answers `{ ok: true }`), and the daemon writes
`active.json`, which every daemon reads, once it has a phone. A time in it that is still to come
counts as not active. A computer whose phones have no relay, neither its own
setting's nor the link holder's (`Phones.reach`), sends nothing.

**After an answer.** A wait is told to a phone once its answer is 202, and until
then it is looked at again for as long as it stands. A run's end is for an hour
or until the next run starts, and not at all when somebody was active, or a phone opened the
session, before it could be told. One that a wait outlasted
is said in the log and beside the phone, for a day. There is no other queue.

| Answer | The computer |
|---|---|
| 410 | Forgets the credential if it is still that one (`E2eStore.dropPush(id, credential)`), and tells what still waits once it has another. |
| 429, 503 | Sends nothing to that phone for as long as `Retry-After` says: at most an hour, and a minute when it says nothing. |
| None within 20 seconds, or any other | The same, for a minute, doubled each time up to an hour, until a 202. |

Every wait is made up to a quarter longer at random, or all would return
together at midnight. Each try is a notice of its own, with a new `id`, `ts` and
nonce: the phone may have the one whose answer was lost, and `collapse` replaces
it.

**That notices do not arrive is said**, at both ends, and nothing is while they
do. The computer writes each reason to its log once until a 202, and every lost
credential, with the endpoint's word for the refusal where it is one of those
above, and never the phone or the credential. It keeps the reason in
`notices.json`, so that whichever daemon is asked says beside the phone, in
Desktop and in `ordewell pair list`, "Notices are not reaching this phone: the
relay takes no more today." It tells the phone too, which asks when it connects and when its settings
are opened (`wait`). It says so until a 202, or until the wait is over and
nothing was tried again; of a lost credential until the phone hands over another
or turns its notifications off. The app says under its switch which computers
cannot notify it yet, or when it asks the endpoint again, or that its own clock is
wrong (`PushNotifications.problem`). While the official relay is resting for the phone, a
phone that is set up says that notifications may not arrive: it cannot know.

**Who is offered it.** Notifications are off until the person turns them on, with the one
switch in the app's settings or the app's one offer of it. The offer goes to whoever has a
paired computer connected, was not offered it before and was never asked by iOS, whenever
that computer was paired: a phone updated from a build that could not notify is asked too.
It comes over a list of computers or sessions alone, not over pairing, Face ID, a session or
the demo, and one taken away before it was answered is made again. After an answer the app
never asks again by itself.

**How a computer gets a credential.** The phone registers once for each computer
it is paired with, so it can take one back and keep the others, and hands the
credential over end to end with three calls of its own (ADR-0090), at
`/api/phones/self/push`:

| Call | Body | Answer |
|---|---|---|
| `phones.push`, GET | | 200 `{ held, wait? }`: whether this computer holds a credential of this phone, and after a refusal, for how many more seconds no notice is to be expected: the wait, and a minute for the next try |
| `phones.setPush`, PUT | `{ credential }` | 200 `{ ok: true }`; 400 `refused` for what is no credential, and the last one stays |
| `phones.dropPush`, DELETE | | 200 `{ ok: true }`, also when none was held |

The path names no phone: the daemon takes the one whose Noise session the call
came through, so no phone can reach another's. 404 `phone_not_found` is a phone
removed meanwhile. A program on the computer is refused with 403, and so is
every call to a daemon from before these routes, by which the app knows that
this computer sends no notices yet. The credential is kept in that phone's entry
of `devices.json` and goes with it; no list shows it.

On each connection the phone asks `phones.push`. It gets a new credential when
none is held, when Apple gave it another device token, when a notice did not
open, or when the last registration is 60 days old. The order is: register, keep
the credential in the Keychain, hand it over, and only then take the old one
back, so that a refusal on the way leaves the old one working. One it does not
know to have arrived is handed over again, not made anew. It takes one back,
here and at the endpoint, when notifications are turned off, and at the endpoint
when it forgets a computer or a computer removed it. What is still to be taken
back stays on a list until the endpoint has answered 204. *Start over* takes all
of them back before it deletes the keys, where it still can. After a refusal the
app waits as the computer does, but a minute each time for a clock of its own that is wrong, or
until it next comes to the front. One its computer says it has lost is taken back
first: nobody holds it. A build that cannot be notified tells its computers to
forget theirs and asks the endpoint nothing, which may not be the one it was made
for; what is left there goes after 90 days, or when a build that can is installed.

## Threat model

| Who | Can | Cannot |
|---|---|---|
| The relay's operator (the official one, or a self-hoster) | See which room keys and phone relay keys connect, when, from which IP, and the size and timing of frames. Drop, delay or reorder frames, or refuse service. Admit a phone key the computer did not allow, or keep a removed phone's socket open. Replay a phone's first handshake message. On the official relay, see device tokens, which computer pushes to which phone and when, and which notices are of one session, though not which session that is (`collapse`). Hold or drop a notice, or send an old one again, which puts the fixed text in its place, or send a phone one of its own: the extension then shows the fixed text, unless the relay asks iOS not to run it (no `mutable-content`), when the phone shows whatever words the relay wrote. | Read or change a session: DATA is Noise ciphertext, and a changed frame fails its AEAD check and ends the session. Pair a phone or impersonate a side: that needs a Noise private key, which never reaches it, or the invite's secret, which reaches it only sealed under the typed code, to be guessed within five minutes (*How hard a code is to guess*: 1 in 90 million with 10,000 graphics cards). Make the computer act on a replayed handshake, or on a removed phone's frames. Link a room to its Noise keys. Read a notice, write one a phone opens, or tell from `collapse` which session or task it is about. |
| Cloudflare | What the operator can, for the official relay and for self-hosters on Cloudflare. | The same as the operator. |
| Apple (APNs) | See that some computer pushed to a device, when, and which notices replace each other. Show the phone words of its own, as for any app. | Read a notice: it is sealed to the phone's Noise key before it leaves the computer. |
| A stranger with many keys and addresses | Open rooms of their own and send into them up to the limits, which costs the relay's owner money on a paid plan. On Cloudflare's free plan, use up the day's allowance, after which nobody connects until 00:00 UTC (relay/README.md, "What an attacker can cost"), or from five addresses the day's pushes, and from twenty its registrations. Of a day of 500,000 requests the first takes five addresses by frames, or two that send requests all day, and the pushes 25. Behind one address with others, as on a mobile network, use up what that address may register and send that day. Register device tokens that do not exist and have the relay ask Apple with them, once for each, at most 100 a day from one address and 2,000 from all, for which Apple may slow or close the relay's connection. With a room's key, which only its phones and its QR codes hold, tell from the refusals whether its computer is connected. | Enter a room that has not allowed their key, make the relay store anything for a room without a phone, or cost a phone its pairing. |
| A stranger who guesses typed codes | Ask the relay, up to its limits, with a chance of 1 in 9 million in a year. With some ten addresses, use up everyone's typed codes for as long as they keep at it: people then scan. | Tell a wrong code from an expired one, learn whether anyone is pairing, aim at one computer, or get a sealed invite to work on without its code. |
| Whoever has a stolen push credential | Before its computer first uses it: own it, and make the phone show the fixed text up to its limits, until the app is next open and connected to that computer, which replaces it. | Use it once its computer has; learn from the endpoint whether it is good; write a notice the phone opens; take it back, or have the phone's other credentials. |
| Whoever knows a phone's device token (Apple, the relay, the phone itself) | Register it under a key of their own. That ends the phone's credentials for that environment, so its computers' notices stop until the app is next open and connected, and lets them make the phone show the fixed text, up to the limits. They can do it again. | Read a notice, write one the phone opens, or keep the token once the phone has registered again. |
| A removed phone | Take back its own credential, and show what was sent before *Remove*, which Apple may bring up to a day later. Be listed again, with its old credential, by a backup of `~/.ordewell/e2e/` from before *Remove*: look at the list after restoring one. Its notices stay off if its app has taken the credential back since. | Get another notice: its entry and its credential are gone before the next send. Hand over a credential, or be listed again by a call under way. |
| Someone on the network | See that a computer and a phone talk to the relay, over TLS. | More than the operator. |
| A lost or stolen phone | While unlocked, drive every session on every computer it is paired with, as the owner can. That includes starting a run in Full or Guarded and answering its approvals: the run's agent runs as you and can do what the last row says, read the keys or add another phone to `devices.json` included. | Ask the daemon itself to add or remove keys or runner accounts, pair phones, stop the daemon or install updates: those requests are refused from a phone, but what a run it started does is not. Keep access once *Remove* is pressed on the computer: the computer drops its live sessions and refuses its handshakes, whatever the relay does. After *Remove*, check the list for phones you did not pair and rotate keys a run could have read. |
| A photographed QR code, or a typed code read over a shoulder | Pair a phone of its own, if it is used before the owner's phone and within five minutes. The computer then shows the notice and lists that phone with *Remove*. | Pair after the five minutes, once the dialog or command that showed the code is closed, after any phone has used the code, or once another pairing has replaced it: the computer checks each against its own clock and files, whatever the relay admits. Learn anything from the code once used. |
| Another user on the computer | Nothing more than today: `~/.ordewell/e2e/` is 0700 in your home, each file in it 0600. | Read the keys, or list or pair phones. |
| A process running as you, a task's agent in Full or Guarded included | Read `identity.json`, add a phone to `devices.json` and turn remote access on by its file, as it can already read the daemon's token and drive it ([SECURITY.md](../../../SECURITY.md#what-a-tasks-agent-can-reach)). A phone added this way appears in Desktop's list of phones. | Nothing it cannot do today: it already runs as you. |

What stays safe against everyone but the two ends and a process running as
you: the content of every session and push, the pairing secret, and who may
connect. A compromised relay can deny service and observe metadata, and no
more. Noise K gives a push no forward secrecy if the phone's key later leaks, and
whoever has that key can also write a notice that phone opens,
and none of this resists a quantum computer.

## Testing decisions

The vectors are the seam. Core's tests (`remote/relay/__tests__/wire.test.ts`)
decode every valid entry and compare it with its decode, encode it back
(byte for byte for headers, binary frames and the QR URI; as values for JSON,
whose key order is each implementation's), refuse every invalid entry with its
code, and check each vector signature with node:crypto. The relay's tests and
the app's run the same file. `push.json` holds push in the same way, from the signed requests to what Apple is
sent, what the daemon answers and what the phone shows. The Noise layer adds its own vectors beside it,
the published cacophony vectors for `IK`, `IKpsk1` and `K` and transcripts of
our own, and runs them under Electron as well as Node, since Electron's crypto
is BoringSSL. `scripts/change-scope.mjs` runs core's suites for a change under
`protocol/`.

## Out of scope

- The relay Worker, the daemon's relay link, the routes' phone marks, every
  UI and the iOS app: each its own task.
- What a phone and the daemon say inside the Noise session (ADR-0090).
- Access levels per phone (#381).
- Android.
- A laptop through the relay: it uses SSH (ADR-0084).
- Post-quantum key exchange.

## Considered options

- **One key per side.** Rejected: X25519 cannot sign, an Ed25519-to-X25519
  conversion is in none of the three crypto libraries, and the relay would
  see the Noise key it should not link a room to.
- **A server-chosen nonce to sign instead of a timestamp.** Rejected: the
  relay would hold an unauthenticated socket and a timer per attempt, which
  keeps the Durable Object awake. The signed time and the room's record of
  the last minute's nonces refuse a replay without one.
- **Storing or buffering messages at the relay.** Rejected: ciphertext at rest,
  and per-message storage would be the relay's main cost. A phone reloads
  state on reconnect.
- **A proof of work, or an account, before a room opens.** Rejected for now: it
  makes rooms dearer for a stranger and also asks every honest phone and computer
  for it, and the limits already bound what one address can cost.
- **No ceiling on the whole relay's day.** This was the choice until 2026-12-25,
  since whoever reaches one shuts everyone else out. But the free plan has a ceiling
  of its own, which stops the website too. The relay's comes first, and no one
  address can reach it by frames alone.
- **libsodium on both sides.** Rejected: `crypto_kx` gives no forward secrecy
  or authenticated handshake, a sealed box hides the sender from the phone, and
  sodium-native is a native addon the standalone binary
  ([ADR-0065](0065-the-cli-also-ships-as-a-standalone-node-binary.md)) cannot
  `require`.
- **ChaChaPoly.** Rejected: Electron's node:crypto (BoringSSL, Electron 45.2.1)
  has no `chacha20-poly1305` (electron/electron#24024, closed won't fix).
- **HPKE for push.** Rejected: CryptoKit's HPKE needs iOS 17, node:crypto has
  none, and it would be a second construction with the same security as Noise
  K.
- **`XX` or `IKpsk2`.** Rejected: XX adds a round trip the QR code makes
  unneeded, and IKpsk2 proves the secret only in the first transport message.
- **A computer named when the phone registers**, in place of the first that sends.
  Not now: it would close the gap before the first use, but tell the endpoint which
  computers a phone has before any of them pushes.
- **A forwarder between the relay and Apple.** Not needed: a Worker on Cloudflare's
  edge reached Apple's push service on 2026-12-25. It stays the way out if Apple
  refuses tokens there once there is a key.
- **Push registration as a CONTROL frame.** Rejected: a phone paired only
  through a self-hosted relay has no socket to the official one; one HTTPS
  endpoint serves both.
- **Self-hosted relays sending APNs themselves.** Rejected: the APNs key belongs
  to the app's publisher and cannot be handed out.
- **A confirmation code at pairing.** Rejected by the owner: the phone asks
  which computer it is, and nothing is typed or compared. The secret's five
  minutes, single use, one pending pairing, the notice and *Remove* bound what
  a photographed code gives.
- **A password-authenticated key exchange for the typed code** (SPAKE2, CPace,
  OPAQUE). It is the better tool on paper: whoever sits in the middle gets one
  guess for each attempt and nothing to work on offline, so six digits would do.
  Rejected, because each needs what neither CryptoKit nor node:crypto offers,
  adding points or hashing to a curve, so we would write elliptic-curve
  arithmetic ourselves, twice, in constant time, or add a native library that
  [ADR-0065](0065-the-cli-also-ships-as-a-standalone-node-binary.md)'s binary cannot
  load. It also needs both sides present in turn, with state between them at the relay. Twelve
  characters under a slow function reach what is needed with functions both sides
  have. If both libraries gain one, `ordewell-code/2` can use it.
- **A typed code with a public part to look it up by, and a random salt.** Rejected:
  the salt would end tables made ahead of time, but the public part has to be short,
  so anyone could walk through the addresses, collect every sealed invite and work
  on them offline. Now only whoever holds the relay can. The day in the salt takes
  most of what a table gives.
- **scrypt or Argon2id for the slow function.** Rejected: they would cost a
  graphics card far more than PBKDF2 does, but neither CryptoKit nor CommonCrypto
  has one, and one of our own in Swift would be slower than the attacker's.
- **A link carried by Apple's shared clipboard.** Rejected by the owner: it helps
  only whoever has a Mac.
- **Refusing a typed code only to whoever guesses wrong.** Rejected: a right guess
  past the limit would then stand out, so every code asked for is counted.
- **The official relay on by default, or once a phone is to be paired without asking.** Rejected
  by the owner: nothing connects anywhere for a feature nobody turned on.
- **The switch as a line in `~/.ordewell/.env`.** Rejected: a daemon reads that file as it
  starts, so turning it would need a restart, which ends runs, and whoever named their own
  relay there would have it written over.
- **A daemon that takes the caller's word for who it is**, as `start_plan` does. Rejected for the
  switch: a plain request with the token says nothing of itself, and would pass.
- **A port on the computer, or a mesh VPN.** Rejected: the daemon listens on
  loopback only, and a phone on a carrier network cannot reach a port anyway.
- **Data frames as JSON text.** Rejected: base64 inflates every frame, and the
  relay needs only the peer key, which a fixed binary header gives it.

## Consequences

- The relay, the daemon's link and the app can be built against the vectors
  alone. A change to the format changes `wire.json`, and every
  implementation's tests then fail until it follows.
- One daemon on the computer holds the room's computer connection at a time; a
  second replaces the first. The daemons sharing `~/.ordewell/e2e/` decide
  which one connects, and that one reaches sessions other daemons hold as
  [ADR-0063](0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md)
  H8 joins them.
- A push with a real key from a deployed Worker is still to be tried, and is the first
  check once there is one.
- `PushDesk` is a new kind of Durable Object, so no version from before it can come back:
  it is deployed without Apple's keys first (`push-off`). Both of the zone's rules have to
  name the three push paths: the one lets by, and the other limits, only what it names
  (relay/README.md). What `PushDesk` keeps goes on that file's list for the privacy page.
- Every pairing dialog leaves a sealed invite at the relay, one that is scanned
  too, since the code is there before anyone says which way they will take. What
  that gives the relay's holder is in *How hard a code is to guess*.
- A relay has to be deployed again before it takes typed codes, and the official
  one's two rules in the zone have to name `/v1/code` (relay/README.md).
- A self-hosted relay still sends pushes through the official endpoint, which
  then sees that computer's push timing, IP and relay key, and the phone's.

## History

- 2026-12-18 — accepted; the wire format's codec and vectors built.
- 2026-12-19 — the relay Worker built in `relay/`: connect authentication, one room per computer, allow list and pairing, forwarding and close codes; the push endpoint is not.
- 2026-12-19 — the Noise layer, the e2e files and their vectors built; the
  transport frame kinds and the pairing confirmation defined.
- 2026-12-19 — the iOS app's foundation built in `ios/`: OrdewellKit ports the
  phone's half of the codec and the Noise layer to Swift and CryptoKit and runs
  both vector files; the app opens in demo mode and checks a scanned pairing
  code, and the `ios` CI job builds and tests it on macOS.
- 2026-12-23: what travels inside the Noise session is ADR-0090; the status
  note corrected: the routes' phone marks were built on 2026-12-18 (#534).
- 2026-12-23: the daemon's relay link and the phones API built in
  `packages/web/server/phone`, tested through the real relay under `wrangler
  dev`; no default relay until the official one runs.
- 2026-12-23: the iOS app pairs, remembers its computers and reconnects. The
  pairing code gained an optional `name`, so the phone can ask which computer it
  is about to pair with.
- 2026-12-23: `ordewell pair` and Desktop's *Settings > Phones*; the daemon
  writes down when each phone was last connected (`seen.json`), and
  `DAEMON_CONTRACT` is 12.
- 2026-12-23: a security review of the link and the pairing: closing the dialog or
  the command ends its code, Desktop announces every phone the user has not been
  told of, and the relay's flood and a phone's unread answers are limited.
- 2026-12-23: its second round: a phone names a workspace by an absolute path with no
  `..`, and a relay's message comes in at most 64 fragments.
- 2026-12-23: the iOS app lists a computer's sessions, and follows and controls
  one (ADR-0090).
- 2026-12-24: the relay made ready for the open internet: limits by address, key,
  socket and room, 4008 in use, refusals that name their reason, a phone of an
  unknown room told 404 and not 403, nothing stored before the first phone, unused
  rooms forgotten, a stop switch, and counts that hold no key or address.
- 2026-12-24: after a test on Cloudflare, no limit but the filter on an address's
  connects rests on its rate limit binding: rooms count a key's connects, and
  `AddressMeter` an address's frames and added phones.
- 2026-12-24: a phone works only in this computer's projects, on every route and
  stream and not only to start a session. The mark `in-project` of ADR-0084 now
  means that, and a start's is `new-session`.
- 2026-12-25: a code to type under the QR code: the invite, sealed under a key that
  twelve characters and a slow function give, waits at the relay for five minutes
  (*A typed code*), with vectors in `protocol/vectors/code.json`.
- 2026-12-25: both ends wait as long as the relay asks, and the computer connects
  only while a phone is paired or an invite is open.
- 2026-12-25: budgets for a day, of a room, an address and the whole relay
  (*Limits*).
- 2026-12-25: push settled for the three that build it (*Push*): the routes, what
  `PushDesk` keeps, what Apple is sent, what is told and when, with vectors in
  `protocol/vectors/push.json`. The daemon takes a phone's credential. Corrected: the
  phone's extension cannot hide an old or repeated notice.
- 2026-12-26: the iPhone's part of push built (*Push*): the switch, the credentials, the
  extension and the tap. New: with *Require Face ID* on, every notice shows the fixed text.
  A tap checks a notice's `ts` against the time it arrived, since one may be tapped days later.
- 2026-12-26: the relay's push endpoint built (`PushDesk`, migration v4), off until the owner
  sets Apple's key; `RELAY_PUSH_STOP` turns it off again. A security review of the four parts
  together: notices that do not arrive are said at both ends, and an id that does not fit
  leaves out the session.
- 2026-12-26: *Remote access*, the switch for the official relay, off by default, and who may
  turn it (*The daemon's link*). The relay's daily limit is said in a sentence of its own.
  Its security review: a runner is also known by its marker, a caller that cannot be found is
  refused, a window on another machine only shows the switch, and a named relay takes the link
  from a daemon that holds it by the switch.
- 2026-12-26: of a day larger than the free plan's a room and an address have smaller parts, and
  everyone's notices follow the day (*Limits*, *Push*).
- 2026-12-26: fewer notices (*What is told*, *One notice, then quiet*): what no agent waits
  for is told once the run cannot go on without its person, a session has one notice on a
  phone, and it keeps quiet for 15 minutes after one. In the test's day of 40 tasks four
  notices ring where eight did.
- 2026-12-27: notifications are offered to every phone that was never asked, not only after
  its first pairing (*Who is offered it*).
