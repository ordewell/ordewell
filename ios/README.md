# ios/

The Ordewell iOS app (#376): a phone that reaches a computer's sessions through
the end-to-end encrypted relay of
[ADR-0088](../docs/adr/surfaces/0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md).
It pairs with a computer, remembers it and stays connected to it, and opens in
demo mode (a recorded sample session, no computer needed). It shows no real
session yet, and no released version of Ordewell shows a pairing code yet.

| Path | What |
|---|---|
| `Signing.xcconfig` | The team and bundle id the app is signed with, and where your own go (below). |
| `project.yml` | The Xcode project, for [XcodeGen](https://github.com/yonaskolb/XcodeGen). `Ordewell.xcodeproj`, `App/Info.plist` and `App/Ordewell.entitlements` are generated from it and never committed. |
| `App/` | The SwiftUI app: the computers list, one computer, the QR scanner and pairing, demo mode and settings, with the icon and the privacy manifest. |
| `OrdewellKit/` | A SwiftPM package with everything testable without a UI. It builds for iOS and macOS, so `swift test` runs with no iOS SDK. |

OrdewellKit holds:

- `Wire/`: the relay wire codec, a port of `packages/core/src/remote/relay`
  (connect auth, frames, the pairing URI, push bodies and notices). The
  computer's own files (`identity.json`, `devices.json`, `pairing/`) are the
  daemon's and are not ported.
- `Noise/`: Noise rev 34 `IK`, `IKpsk1` and `K` (and `NN`, `KN` for the
  published vectors) on CryptoKit with AES-GCM and SHA-256, the transport
  session and its frame kinds, and the phone's side of pairing, connecting and
  opening a push.
- `Keychain/`: the phone's keys. The Noise static key also decrypts pushes, so
  it is readable after first unlock, never biometry-gated, and stored in an
  access group the Notification Service Extension will share; the relay key
  signs connects, stays in the app, and is Face ID-gated while *Require Face ID*
  is on. It is stored in the app's default group, the first
  `keychain-access-groups` lists, so `project.yml` keeps the app's own group
  (its bundle id) ahead of the shared one (its bundle id and `.shared`). A key
  that is missing is never replaced by itself: new keys are a new phone to every
  computer. iOS deletes the gated key when a face or finger is added or removed,
  and the app then offers to start over.
- `Relay/`: the relay WebSocket on `URLSessionWebSocketTask`: a fresh signed
  connect for every attempt, only while the app is in the foreground,
  WebSocket pings, and a jittered reconnect that a network change skips. A phone
  the computer removed (HTTP 403, or close code 4003) stops asking.
- `Pairing/`: the phone's side of the pairing handshake, the list of paired
  computers, and a `ComputerLink` for each: it handshakes with the computer when
  the relay says it is there, and says *connected* only once the computer has
  answered. `ComputerLink.send` and `onMessage` carry whole messages inside the
  session. `ComputerLinks` holds them all, and the phone's keys, only while the
  app is in front and unlocked.
- `Channel/`: the calls and streams a phone makes inside the session
  ([ADR-0090](../docs/adr/surfaces/0090-a-phone-makes-the-daemons-own-calls-and-streams-over-one-channel.md)),
  a port of `packages/core/src/remote/channel` held to
  `protocol/vectors/channel.json`. Nothing in the app uses it yet.
- `Demo/` and `Resources/demo-recording.json`: demo mode's recording and player.
- `Security/AppLock.swift`: the optional Face ID lock.

## Test OrdewellKit

The tests are swift-testing, and read the shared vectors in place
(`protocol/vectors/wire.json` and `protocol/vectors/noise/`), so a change to
the format fails here until the app follows.

With Xcode installed:

```sh
cd ios/OrdewellKit
swift test
```

With only the Command Line Tools (no Xcode), swift-testing is outside the
default search paths; this script adds them:

```sh
ios/OrdewellKit/scripts/swift-test-clt.sh
```

`FakeComputer.swift` is a computer on the vectors' test keys, behind a relay in
memory. To run it behind the real relay too, start one and name it (this needs
Node, so CI skips it):

```sh
(cd relay && npm ci && npx wrangler dev --port 8787)   # in another terminal
cd ios/OrdewellKit
ORDEWELL_TEST_RELAY=ws://127.0.0.1:8787 swift test --filter RealRelayTests
```

On a simulator, as CI does:

```sh
cd ios/OrdewellKit
xcodebuild test -scheme OrdewellKit -destination 'platform=iOS Simulator,name=iPhone 17'
```

## Build and run the app

You need Xcode 26 and XcodeGen (`brew install xcodegen`, or the release CI
pins in `.github/workflows/ci.yml`, unpacked into `ios/.tools/`, which git
ignores).

```sh
cd ios
xcodegen generate
open Ordewell.xcodeproj
```

Run the `Ordewell` scheme on an iPhone or iPad simulator, and tap *Try the
demo*. The simulator has no camera, so *Pair a computer* takes a pasted
`ordewell://pair?...` link; the vectors in `protocol/vectors/wire.json` under
`pairingUri` are valid ones, though each has long expired.

From the command line, as CI builds it:

```sh
xcodebuild build -project Ordewell.xcodeproj -scheme Ordewell \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO
```

## Run it on your own iPhone

A free Apple ID is enough.

1. In Xcode, open *Settings > Accounts* and add your Apple ID.
2. Find your team id: in *Keychain Access*, open your *Apple Development*
   certificate and read *Organizational Unit*. If there is none yet, select your
   team in Xcode's *Accounts*, then *Manage Certificates > + > Apple Development*.
3. Create `ios/Local.xcconfig`, which git ignores, with that id and a bundle id
   nobody else uses:

   ```
   DEVELOPMENT_TEAM = ABCDE12345
   ORDEWELL_BUNDLE_ID = com.example.yourname.ordewell
   ```

4. Run `xcodegen generate` in `ios/`, and open `Ordewell.xcodeproj`.
5. Connect the iPhone, turn on *Settings > Privacy & Security > Developer Mode*
   on it, choose it in Xcode and press Run.
6. The first time, trust yourself on the iPhone under *Settings > General > VPN &
   Device Management*.

With a free Apple ID the app stops opening after 7 days: press Run again.
The app needs one capability, Keychain Sharing, which Apple's
[table of capabilities](https://developer.apple.com/help/account/reference/supported-capabilities-ios/)
lists for free teams too.

The deployment target is iOS 18, the previous major release, so the app runs
on iOS 18 and iOS 26.

## CI

The `ios` job in `.github/workflows/ci.yml` runs on `macos-26`. It generates
the project, runs OrdewellKit's tests on a simulator, and builds the app for
the simulator. It checks out `ios/`, `protocol/` and `scripts/` alone, so
nothing here can read a file from the rest of the repository.
`scripts/change-scope.mjs` runs it for a change under `ios/` or `protocol/`, and
for one it cannot judge, such as to the workflow or the scope scripts; a change
to this README runs nothing.
`npm run ci` skips its steps, and `npm run test:changed` names them as
unverified: run them by hand as above.

## Not here yet

The daemon's side of pairing and the relay link, sessions, the shared web views
and their phone-width styles, push and the Notification Service Extension, and App
Store and TestFlight builds are later tasks.
