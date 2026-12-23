# ios/

The Ordewell iOS app (#376): a phone that reaches a computer's sessions through
the end-to-end encrypted relay of
[ADR-0088](../docs/adr/surfaces/0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md).
This is its foundation: the app installs on a simulator and opens in demo mode
(a recorded sample session, no computer needed). It reads and checks a pairing
code, but pairing finishes only once a computer runs a version of Ordewell that
supports phones.

| Path | What |
|---|---|
| `project.yml` | The Xcode project, for [XcodeGen](https://github.com/yonaskolb/XcodeGen). `Ordewell.xcodeproj`, `App/Info.plist` and `App/Ordewell.entitlements` are generated from it and never committed. |
| `App/` | The SwiftUI app: the computers list, the QR scanner, demo mode and settings. |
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
  signs connects, stays in the app, and can be Face ID-gated. It is stored in
  the app's default group, the first `keychain-access-groups` lists, so
  `project.yml` keeps the app's own group (`ai.ordewell.app`) ahead of the
  shared one (`ai.ordewell.shared`).
- `Relay/`: the relay WebSocket on `URLSessionWebSocketTask`: a fresh signed
  connect for every attempt, only while the app is in the foreground,
  WebSocket pings, and a jittered reconnect.
- `Pairing/`: the phone's side of the pairing handshake, and the list of
  paired computers.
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

To run on a device, set `DEVELOPMENT_TEAM` in `project.yml` to your team id
(it is empty: the simulator needs none) and generate again.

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

The daemon's side of pairing and the relay link, the shared web views and
their phone-width styles, push and the Notification Service Extension, and App
Store and TestFlight builds are later tasks.
