# protocol/

The wire format that the relay, the daemon's relay link and the iOS app share,
as data every implementation tests against. The decision and the spec are
[ADR-0088](../docs/adr/surfaces/0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md).
The TypeScript codec is `packages/core/src/remote/relay/`, and its tests read
these files.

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
