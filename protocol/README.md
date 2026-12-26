# protocol/

The wire format that the relay, the daemon's relay link and the iOS app share,
as data every implementation tests against. The decision and the spec are
[ADR-0088](../docs/adr/surfaces/0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md),
and for what the phone and the daemon say inside the encryption
[ADR-0090](../docs/adr/surfaces/0090-a-phone-makes-the-daemons-own-calls-and-streams-over-one-channel.md).
The TypeScript codec is `packages/core/src/remote/relay/`, the Noise layer
`packages/core/src/remote/noise/`, the phone's channel
`packages/core/src/remote/channel/`, and their tests read these files.

Nothing here is code. The relay Worker, which cannot import core, and the iOS
app, which is Swift, read the same files, so the three agree byte for byte.

## vectors/wire.json

One object per part of the format, each with `valid` inputs and the `invalid`
ones every implementation must refuse:

| Key | What |
|---|---|
| `keys` | Test-only key pairs the other entries use. Ed25519 private keys are 32-byte seeds. |
| `auth` | The `Ordewell-Relay-Auth` header: `header`, its `decoded` fields, the exact `signingString` and an Ed25519 signature by `signer` over it. `stale` holds headers to refuse at `now`. |
| `frames` | WebSocket frames as `hex`, read as sent by `sender` (`computer`, `phone` or `relay`). |
| `pairingUri` | The pairing QR code's URI, read at `now` (Unix seconds). |
| `computerIdentity`, `pairedPhones`, `pendingPairing` | The files under `~/.ordewell/e2e/`. `pendingPairing.stale` holds pairings the computer refuses at `now` by its own clock. |
| `push` | The push endpoint's request and response bodies. |
| `pushNotice` | The plaintext a computer seals to a phone. |

How to read an entry:

- Bytes are lower-case hex. Keys, nonces and signatures are unpadded
  base64url.
- A `fill` of `{ "byte": "07", "count": 65536 }` appends that many copies of
  the byte after `hex`; a `payloadFill` does the same for a decoded payload. It
  keeps the oversize cases small.
- `error` is the refusal code, one of the `WireError` values in
  `packages/core/src/remote/relay/codec.ts`. An implementation gives the same
  code.
- A header, a binary frame and a pairing URI have one encoding: encoding the
  decoded value gives the input back byte for byte, and any other spelling is
  refused. JSON (control frames, files, push bodies) is compared as values,
  since key order and spacing are each implementation's own. A field a reader
  does not know is ignored; a key twice in one object is refused.
- Text limits count UTF-8 bytes, not characters.

Adding a vector: edit the JSON by hand, and re-sign an `auth` entry with its
`signer`'s seed from `keys` if you change its signed fields. Run core's tests
(`npm exec -w packages/core -- vitest run src/remote/relay`).

## vectors/code.json

A pairing code to type (ADR-0088, "A typed code"). The computer's half is
`packages/core/src/remote/noise/typedCode.ts`, the phone's OrdewellKit's
`TypedCode`, and the relay's `relay/src/codec.ts`.

| Key | What |
|---|---|
| `typed` | What a person types and the characters of a `code` a reader takes from it, whole or not. |
| `days` | The days whose key a phone tries at `now`. |
| `sealed` | A `code` and the invite's `uri` with each step: the `day` it `expires` on, `slow` (PBKDF2's 32 bytes), the `address`, the `key` and the `sealed` bytes. |
| `refused` | Sealed bytes that `code` does not open on `day`. |
| `requests` | The bodies of `POST /v1/code`, as the relay reads them. |
| `answers` | The body of its 200, as the phone reads it. |

`slow` and `key` are lower-case hex; `address` and `sealed` are unpadded base64url,
as on the wire. The values were made with Python's `hashlib` and `cryptography`
from the ADR's steps, not with our code. Make a new one the same way.

## vectors/push.json

Push from end to end (ADR-0088, "Push"). Its keys are `wire.json`'s and those in
`keys`. The bodies' codec is held to `wire.json` too.

| Key | What | Whose |
|---|---|---|
| `requests` | The three requests with `header`, `signingString` and `body`, and the `answer`. | relay, computer, phone |
| `refused` | Requests the endpoint refuses before it looks at what it holds, with `status` and `reason`. | relay |
| `story` | Requests in order to one endpoint that starts empty, `by` `phone`, `otherPhone`, `computer` or `other` (another computer). `gets` names the credential a registration answers and `credential` the one a request uses; `again` sends that sender's own last request once more, byte for byte, and `apple` is the status Apple gives this one, 200 where it is absent. A phone registers its own device token, or that of `device`. | relay |
| `off` | What the endpoint answers while it has Apple's `keys` for these environments alone; `environment` is the registration's. | relay |
| `apple` | `requests`: what Apple is sent for a registration and a send, but for the `authorization` header. `answers`: what the computer is told for each answer of Apple's, and whether the credential is forgotten. | relay |
| `handover` | Calls a phone makes to its computer in order, and the answers. | computer, phone |
| `notices` | Ciphertexts as they reach `phoneNoise`, which is paired with `computerNoise` alone: `shown` with the `notice` they hold, or `fixed`, where the phone shows the fixed text, and `why` (`sealed`: it does not open; `notice`: what it holds does not decode; `seen`: its id is in `seen`; `old` or `early`: at `now`). | phone |
| `collapse` | The id for a `phone`, a `session` and a `wait`, by `computerNoise`'s private key. | computer |

The values were made from the ADR's steps on node:crypto, not with our code, whose
Noise K gave `noise/ordewell.json`'s push first. Make a new one the same way.

## vectors/noise/

The end-to-end layer inside DATA frames: Noise rev 34 on
`25519_AESGCM_SHA256`. Core's implementation is
`packages/core/src/remote/noise/`, and its checker
(`packages/core/src/remote/noise/vectors.ts`) runs both files under Node in
core's tests and under Electron in CI (`node scripts/noise-vectors.mjs
--electron`), since Electron's crypto is BoringSSL.

All bytes, keys included, are lower-case hex. Private keys are raw 32-byte
X25519 scalars, as the Noise spec writes them; public keys are 32 bytes.

### published.json

Vectors from other Noise implementations, copied verbatim and filtered to
`Noise_{NN,KN,K,IK,IKpsk1}_25519_AESGCM_SHA256`. `sources` pins each upstream
file by commit and SHA-256, with its licence: cacophony (public domain) and
snow (MIT or Apache-2.0). Each vector keeps its source's format, plus `source`:

- `init_*` and `resp_*` are each party's `prologue`, `psks`, `static` and
  `ephemeral` private keys, and `remote_static`, the peer's public key where
  the pattern gives it before the first message.
- `messages` alternate, the initiator first, transport messages included,
  except in a one-way pattern (`K`), where the initiator writes every one. The
  writer encrypts `payload` to `ciphertext`; the reader decrypts it back.
  Transport messages use the split CipherStates with empty associated data.
- `handshake_hash`, where given, is `h` once the handshake ends, on both sides.

To refresh them, filter the same upstream files at a newer commit with the
same names, and update `sources`. Never regenerate them with our own code.

### ordewell.json

Ordewell's own transcripts, made by core's implementation from the test keys
in `wire.json` (`computerNoise`, `phoneNoise`, `computerRelay`, `phoneRelay`,
and the `pendingPairing` id and secret) and fixed ephemerals. They pin what
the published vectors cannot: our prologues and payloads, the frame kinds and
rekeying.

`transcripts` holds `pair` (`Noise_IKpsk1`), `connect` (`Noise_IK`) and `push`
(`Noise_K`). Each has:

- `use`, `room` and `bound`: the prologue is the ASCII label for `use`
  (`ordewell-pair/1`, `ordewell-conn/1`, `ordewell-push/1`), then `room` (the
  computer's relay key), then `bound` (the pairing id, or the phone's relay
  key). `prologue` is the result, which an implementation builds and compares.
- `psks`, `init_static`, `init_ephemeral`, `init_remote_static`,
  `resp_static`, `resp_ephemeral` and `resp_remote_static`, as in
  published.json. The phone is the initiator of `pair` and `connect`; the
  computer of `push`.
- `handshake_hash`.
- `messages`, each with its `sender`: the handshake's messages, then
  transport frames. The first handshake payload is the phone's relay key; the
  second is empty. A transport `payload` is the whole decrypted frame: a kind
  byte, then the body. Kind `01` ends a message, `02` is a piece with more to
  follow, and `03` is REKEY, with no body: the sender rekeys its sending
  CipherState (Noise's `Rekey()`, section 4.2) right after it, and the
  receiver its receiving one right after decrypting it. In `pair`, the phone's
  first frame is the confirmation, `{"v":1,"name":...}` as UTF-8 JSON.

`refusals` are messages an implementation must refuse. `party` plays its part
of `transcript`: it writes its own handshake messages as the transcript does,
and reads `received`, in order, in place of what it would have read, handshake
messages first and transport frames after. Every entry but the last is read
without error; the last is refused with `error`:

| `error` | Why |
|---|---|
| `decrypt` | An AEAD check failed: a wrong secret, key, room, pairing or phone, or a frame replayed, reordered, changed, cut short or sent after a dropped REKEY. |
| `short` | Shorter than its fixed parts: a handshake message cut inside a key, or a frame under 17 bytes (a kind byte and a tag). |
| `low-order` | A peer key whose X25519 result is all zeros. Check the result yourself: not every library refuses it. |
| `bad-frame` | A frame that decrypts to an unknown kind, or to a piece with more to follow and nothing in it. |

Changing a transcript: edit
`packages/core/src/remote/noise/__tests__/makeOrdewellVectors.ts` and run
`ORDEWELL_WRITE_NOISE_VECTORS=1 npm exec -w packages/core -- vitest run
src/remote/noise/__tests__/ordewellVectors.test.ts`. Every implementation's
tests then fail until it follows.

## vectors/channel.json

What a phone and its computer say inside a Noise session (ADR-0090). Core's
implementation is `packages/core/src/remote/channel/`, the app's
`ios/OrdewellKit/Sources/OrdewellKit/Channel/`. The relay reads none of it.

Bytes are `hex`, then `text` as UTF-8, then `fill`, each optional and joined in
that order: a message with JSON is its five header bytes in `hex` and the JSON in
`text`.

`messages` are single messages, read as sent by `sender` (`computer` or
`phone`): `valid` ones with what they decode to, and `invalid` ones with their
`error`, a `WireError`. A `more`, `end`, `credit`, `ping` or `pong` has one
encoding; the others are compared as values.

`conversations` play one end of a channel. `party` is the end under test, made
with `contract` and `since`, and each of `steps` is one of:

| Step | What |
|---|---|
| `receive`, `events` | The end reads this message (or these raw bytes, where it names no `kind`) and says exactly these events. |
| `sends` | Everything the end has to send now, taken until there is nothing more, in this order. |
| `do` | The end's own act: `call`, `stream`, `answer`, `frame`, `close`, `ping` or `end`, with its arguments. `id` is the id a `call` or `stream` gets, `refused` why it is not opened, and `queued: false` a frame that is not taken. |
| `opens` | The channel's first streams, this many, opened by the phone. |

When a step sits before a `sends`, what the end wants to send is still waiting,
credit included: that is how a peer that sends past its credit is shown. An
`end` event `by` `us` with the code `protocol` names in `detail` how the peer
broke the protocol: a `WireError`, or `out-of-turn`, `unknown-exchange`,
`over-credit`, `too-many` or `bad-length`.

Adding a vector: edit the JSON by hand, one step to a line. Run core's tests
(`npm exec -w packages/core -- vitest run src/remote/channel`) and OrdewellKit's.
