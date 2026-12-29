# ios/

The Ordewell iOS app (#376): a phone that reaches a computer's sessions through
the end-to-end encrypted relay of
[ADR-0088](../docs/adr/surfaces/0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md).
It pairs with a computer, remembers it and stays connected to it, lists the
computer's sessions, starts new ones, and follows and controls each one. *Try the demo* opens
the same screens over a recording, with no computer needed, and *No computer? Use GitHub.*
opens [ordewell.ai/github](https://ordewell.ai/github) in the browser. It reaches a computer
through Ordewell's relay or one you run.

To use the app, [install it from the App Store](https://apps.apple.com/app/id6852482132);
the computer needs Ordewell 0.19.0 or newer. The rest of this page is for
developers who build it.

| Path | What |
|---|---|
| `Signing.xcconfig` | The team and bundle id the app is signed with, and where your own go (below). |
| `project.yml` | The Xcode project, for [XcodeGen](https://github.com/yonaskolb/XcodeGen). `Ordewell.xcodeproj`, both `Info.plist`s and the extension's entitlements are generated from it and never committed. The app's entitlements are two files, of which a build takes one (*Notifications*, below). |
| `App/` | The SwiftUI app: the computers list, a computer's sessions, one session, the QR scanner, the code to type and pairing, demo mode and settings, with the icon and the privacy manifest. |
| `Push/` | The Notification Service Extension, `ai.ordewell.app.push`: it opens a notice before iOS shows it. |
| `store/` | The App Store page: one file for each of its fields, its pictures, and the video for App Review (*The App Store page*, below). |
| `screenshots/` | What takes those pictures: a UI test that walks the demo, and the frame around each. |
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
  access group the Notification Service Extension shares; the relay key
  signs connects, stays in the app, and is Face ID-gated while *Require Face ID*
  is on. It is stored in the app's default group, the first
  `keychain-access-groups` lists, so `project.yml` keeps the app's own group
  (its bundle id) ahead of the shared one (its bundle id and `.shared`). A key
  that is missing is never replaced by itself: new keys are a new phone to every
  computer. iOS deletes the gated key when a face or finger is added or removed,
  and the app then offers to start over.
- `Relay/`: the relay WebSocket on `URLSessionWebSocketTask`: a fresh signed
  connect for every attempt, only while the app is in the foreground,
  WebSocket pings, and a jittered reconnect that a network change skips, unless the relay asked for the wait. A phone
  the computer removed (HTTP 403, or close code 4003) stops asking.
- `Pairing/`: a typed code's invite taken from the relay (`TypedCodeLookup`, with
  `Wire/TypedCode`), the phone's side of the pairing handshake, the list of paired
  computers, and a `ComputerLink` for each: it handshakes with the computer when
  the relay says it is there, and says *connected* only once the computer has
  answered. `ComputerLink.send` and `onMessage` carry whole messages inside the
  session. `ComputerLinks` holds them all, and the phone's keys, only while the
  app is in front and unlocked.
- `Push/`: notifications (below).
- `Channel/`: the phone's end of
  [ADR-0090](../docs/adr/surfaces/0090-a-phone-makes-the-daemons-own-calls-and-streams-over-one-channel.md).
  `PhoneChannel` is its messages and state, a port of
  `packages/core/src/remote/channel` held to `protocol/vectors/channel.json`.
  `ComputerChannel` is what a screen holds: it calls and follows over whichever link the computer has now, keeps
  the clocks, and says what is known of a call the connection cut off. It never
  sends one again.
- `Sessions/`: the sessions list, `NewSession` (a session still to be started: its
  id, and the projects it may start in), and `SessionRoutes`, the one place a daemon
  route becomes a request. Its table, `Resources/session-routes.json`, is
  written from `packages/ui/src/phone/routes.ts` (`npx vitest run src/phone -u`
  in `packages/ui`).
- `Web/`: the session screen's web view and the walls around it (below).
- `Demo/` and `Resources/demo-recording.json`: the demo (below).
- `Security/AppLock.swift`: the optional Face ID lock. A locked app takes its
  screens away; `Security/ScreenKeeper.swift` keeps what they hold, in memory
  alone, so a draft is there again once it is unlocked.
  `Security/SessionDrafts.swift` keeps what was typed in a session and not sent,
  with its photos and PDFs, after its screen is left too, for as long as the app
  runs.
  `Security/SessionMemory.swift` keeps what a session looked like when it was left,
  for the next time it is opened, until the app locks or iOS asks for memory.
- `Files/`: what a picked photo or PDF becomes before it is sent, and one a message was
  sent with as it is opened again (below).

## Test OrdewellKit

The tests are swift-testing, and read the shared vectors in place
(`protocol/vectors/wire.json` and `protocol/vectors/noise/`), so a change to
the format fails here until the app follows.

With Xcode installed (the wrapper gives SwiftPM, which leaves folders behind on
each run, a temporary folder that is removed as the run ends):

```sh
cd ios/OrdewellKit
node ../../scripts/test-temp.mjs swift test
```

With only the Command Line Tools (no Xcode), swift-testing is outside the
default search paths; this script adds them:

```sh
ios/OrdewellKit/scripts/swift-test-clt.sh
```

`FakeComputer.swift` is a computer on the vectors' test keys, behind a relay in
memory. To run it behind the real relay too, start one and name it (CI skips
it: its job has no `relay/` nor its npm packages):

```sh
(cd relay && npm ci && npx wrangler dev --port 8787)   # in another terminal
cd ios/OrdewellKit
ORDEWELL_TEST_RELAY=ws://127.0.0.1:8787 node ../../scripts/test-temp.mjs swift test --filter RealRelayTests
```

On a simulator, as CI does:

```sh
cd ios/OrdewellKit
xcodebuild test -scheme OrdewellKit -destination 'platform=iOS Simulator,name=iPhone 17'
```

CI first boots its new simulator with `scripts/boot-quiet-simulator.mjs`, which
leaves out the home screen, widgets, Siri and every other service the tests do
not use. Starting them all keeps a runner's three processors busy for about ten
minutes, and the first web view test waited 10 to 15 minutes for its turn. The
services stay off in that simulator, so give it one of its own:

```sh
udid=$(xcrun simctl create quiet 'iPhone 17')
node ios/OrdewellKit/scripts/boot-quiet-simulator.mjs "$udid"
(cd ios/OrdewellKit && xcodebuild test -scheme OrdewellKit -destination "id=$udid")
xcrun simctl delete "$udid"
```

## The session screen

One session is drawn by `packages/ui`, the view Desktop and the editor use, in a
web view. Its phone half is `packages/ui/src/phone`: the layout, the few
messages of the bridge (`bridge.ts`), and the session's logic over them. The
rest is native: the list, the title, the connection's state, questions to
confirm, and every key and socket.

`npm run build:phone` writes the page's script and stylesheet into `App/Web/`,
which git ignores, and the app ships them. Nothing of the page comes from the
network or the computer. Everything a session says is untrusted, so the walls
are these, and `SessionWebViewTests.swift` attacks each:

- The page allows no script. The app's own runs in a content world of its own,
  which alone has the bridge.
- A content policy and a content rule list block every load but the page's own
  two files, and no navigation but the app's own is let through.
- The bridge takes the few messages of `bridge.ts`. A call names a route by its
  id, and `SessionRoutes` holds it to the session on screen and to the table. A
  file goes by an id the app gave it when the person picked it.
- A link opens outside the app, after a tap, when it is `https`.

On a screen wider than 740 pt, as a whole iPad is, the page and the app's own
lists keep to a column of 700 pt in the middle (`--phone-side` in `phone.css`,
`columnWidth` in `App/Notice.swift`). A swipe beside it still scrolls.

To see a change to the page without a phone, draw it at iPhone sizes:

```sh
npm run build:core && npm run build:web && npm run build:phone   # in the repository's root
node bench/live/webview-phone.mjs                                # writes .scratch/phone-screens/index.html
```

It draws a generated session, 393 and 320 points wide, light, dark and at a large text
size, over an Ordewell of its own in a throwaway home. It also names text that is cut
off and controls too small to tap, and fails when an empty chat is shown while a
session opens. It uses Chromium (`npx playwright install chromium` once), so WebKit's
own controls and the keyboard are still to be looked at on a simulator or a phone.

### Photos and PDFs

The + in the planner's chat, a new session and a running task asks for Photos,
Camera or Files, with the system's pickers (`App/FilePicker.swift`): the app sees
only what is picked and asks for no access to the library. The kinds and caps are
the computer's own (`packages/core/src/models/Attachment.ts`).

A photo is drawn again before it leaves the phone: HEIC becomes JPEG, it is at most
2000 pixels long and 5 MB, and its place, camera and every other word in it stay
behind. A PDF goes as it is. The page never has the bytes: it knows a file by an id
and a small picture. Nothing is uploaded before the message is sent, and the message
goes after the last of its files. An upload the connection cut off is made again; a
message never is (`packages/ui/src/chat/fileDraft.ts`).

A file already sent is opened with a tap (`App/FileViewer.swift`): the app reads it from
the computer, checks it against its hash and shows it from memory, with zoom and the
share button. The chat draws a picture small from pixels the app hands it, since the
page may load no image (`OrdewellKit/Files/SentFile.swift`). Closed, nothing of it is
left on the phone.

A message to a running task takes files by a route of its own, `plans.taskMessage`,
which names each to the runner by its path. A computer before it refuses, and the page
says to update Ordewell there. A subplanner's chat and tasks take words only.

### New session and settings

*New session* on the list asks for a project and a goal. The projects are the
folders the computer has saved sessions in, the last used first, and the
computer refuses a phone every other folder. Nothing is typed as a path and
nothing of the disk is browsed. The planner, model and runners are the last
session's, in one line that opens onto the choice. The app makes the session's
id once and the computer takes each id once, so a double tap or a lost
connection cannot start it twice.

A subplanner, one inside it, a task of any of them and the settings are screens
inside the session: the page names each to the app, which draws the title and the
one way back, a level up at a time. The page also says where it is in words of its
own (`place`). The app keeps them unread, in memory, and hands them to the page
it makes when iOS has ended the last one.

A subplanner has the main planner's own chat and plan, under the same filter. The
changes of a subplanner's task are read by `children.taskDiff`, which a computer
before that route refuses: the page then says to update Ordewell there.

The sliders button in a session opens its settings, in the words of Desktop's
Settings: Planner, Runners, Run and, where the computer offers them,
Subplanners. Full autonomy, a supervisor that acts,
Autorun, merging at gates and turning Subplanners back on are confirmed first. A tree
budget under the 3 million tokens a delegated task needs is refused. A task's runner and model are
under *Details* on the task, for as long as Desktop's card lets them change. All
names, their order and what is chosen come from the computer.

Left to the computer on purpose:

- API keys, runner accounts and sign-ins, containers, the relay and the paired
  phones, updates, and the claude.ai connectors of the account. The computer
  refuses a phone all of these.
- Skills are neither added nor removed from a phone, which has no route for it.
  It does read their names, for the composer's `/` list.
- The rest of what Desktop keeps under *Advanced* (log cleanup, the commit
  trailer, wake-up reads), the models each runner may offer, and typing a model
  id that is not listed.

## The demo

*Try the demo* opens the real list, session page and new session over
`DemoComputer`, which answers their calls from `Resources/demo-recording.json` in
place of a channel to a computer. It touches no network and no file, asks iOS for
nothing, and is thrown away as it is left. A small *Demo* mark stands under every title.

What it plays is `packages/ui/src/phone/demo/recording.ts`, in the daemon's own
types. After a change there or to the player, run `npx vitest run src/phone -u` in
`packages/ui`: it writes the recording, and `Tests/demo-trace.json`. That suite plays
the whole demo in the real page over a player of its own
(`src/phone/__tests__/demoComputer.ts`), and the trace holds `DemoComputer.swift` to
the same answers, so a change to one player is a change to both.

## Notifications

One switch in the app's settings, and one offer of it, made once over a list of
computers or sessions, to whoever has a computer connected and was never asked by iOS.
Apple's question comes only from those two. `PushNotifications` does the rest: it
registers with the push endpoint once for each paired computer, hands each its own
credential inside its session, and takes back what is not wanted any more, at once
or when there is a connection again. While a computer cannot notify the phone, the
switch says why under it (`PushTrouble.swift`). The rules are ADR-0088's (*Push*), and
`protocol/vectors/push.json` holds the app to them.

A notice arrives sealed. The extension opens it with the phone's Noise key and the
computers' public keys, which the app leaves in the shared Keychain group, and
puts its words in place of Apple's fixed text. Whatever it cannot open, or has shown before, stays the fixed text.
So does everything while *Require Face ID* is on. A tap opens the session at what waits, after Face ID where it is on.

**Which builds can be notified.** The relay sends to one app, `ai.ordewell.app`, so
only a build with that bundle id and Apple's push permission can. `ORDEWELL_PUSH`
in `Signing.xcconfig` says whether to sign for it, and is `NO`: a free team has no
such permission, and Xcode would not sign the app. The switch then says that this
build cannot notify, and the app asks the push endpoint nothing. A TestFlight build is made with `YES`. If `ai.ordewell.app`
is your team's, put `ORDEWELL_PUSH = YES` in `Local.xcconfig`; the relay needs
Apple's sandbox key for a build run from Xcode (`relay/README.md`).

To try it on a simulator, with a relay of your own in place of Ordewell's,
which is the default whenever `ORDEWELL_PUSH_URL` is not given:

```sh
xcodebuild build -project Ordewell.xcodeproj -scheme Ordewell -destination 'generic/platform=iOS Simulator' \
  ORDEWELL_PUSH=YES 'ORDEWELL_PUSH_URL=http:/$()/127.0.0.1:8787'
```

`xcrun simctl push` shows what it is given and never starts a service extension
(seen on iOS 27.3), so it tests the tap and the fixed text, not the opening.

## Build and run the app

You need Xcode 26 and XcodeGen (`brew install xcodegen`, or the release CI
pins in `.github/workflows/ci.yml`, unpacked into `ios/.tools/`, which git
ignores). The session screen comes from the repository's npm packages, so build
it first, and again after a change under `packages/ui`:

```sh
npm ci && npm run build:core && npm run build:phone   # in the repository's root
cd ios
xcodegen generate
open Ordewell.xcodeproj
```

Run the `Ordewell` scheme on an iPhone or iPad simulator, and tap *Try the
demo*. The simulator has no camera, so *Pair a computer* offers to type the code, and takes
a link from the clipboard, `ordewell://pair?...`. The app asks `relay.ordewell.ai` for
a typed code: for a relay of your own, tap *I run my own relay* first. For the link, the vectors in `protocol/vectors/wire.json` under
`pairingUri` are valid ones, though each has long expired.

From the command line, as CI builds it:

```sh
mkdir -p App/Web && xcodegen generate   # Xcode copies the page's folder, empty or not
xcodebuild build -project Ordewell.xcodeproj -scheme Ordewell \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO ORDEWELL_WITHOUT_WEB=YES
```

`ORDEWELL_WITHOUT_WEB=YES` leaves the session page out, for a build with no npm
packages: such an app says the page is missing when a session is opened.

## Run it on your own iPhone

For a change to the app: to only use it, install it from the App Store (above).
A free Apple ID is enough. Build the session page first, with the `npm` line
above: Xcode stops and says so without it.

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
The app and its extension need one capability, Keychain Sharing, which Apple's
[table of capabilities](https://developer.apple.com/help/account/reference/supported-capabilities-ios/)
lists for free teams too.

The deployment target is iOS 18, the previous major release, so the app runs
on iOS 18 and iOS 26.

## Send a build to TestFlight

`.github/workflows/ios-testflight.yml` builds the app from `main`, with its
session page, signs it in Apple's cloud and uploads it. A release that changed the app
starts it (*Update the app*, below), and so can you:

```sh
gh workflow run ios-testflight.yml --ref main
```

The version is the repository's own, from the root `package.json`. The build
number is the time in UTC (`20261225.173015`), so it rises without a commit; the
run's summary names it with the commit. App Store Connect then takes a while to
process a build before testers see it.

It needs, once:

1. The app in App Store Connect, under the bundle id in `Signing.xcconfig`. The
   export makes certificates and profiles, but registers no app id: under
   *Identifiers*, tick *Push Notifications* on `ai.ordewell.app`, and register
   `ai.ordewell.app.push` for the extension.
2. A **team** key for the App Store Connect API (*Users and Access >
   Integrations*). Apple documents cloud signing for the Admin role; whether a
   key with a lesser role can sign is not documented.
3. A GitHub environment named `testflight` whose deployment branches are the
   branch `main` and nothing else, with these as **environment** secrets, never
   repository ones, which a workflow on any branch can read:

| Secret | What |
|---|---|
| `IOS_APP_STORE_KEY` | The text of the `.p8` file, its BEGIN and END lines included |
| `IOS_APP_STORE_KEY_ID` | The key's id |
| `IOS_APP_STORE_ISSUER_ID` | The issuer id above the list of team keys |
| `IOS_TEAM_ID` | The team id |

A required reviewer on the environment is worth having too: without one, a
change merged to `main` can reach the key with nobody asked. The workflow stops
and says what is wrong when the environment is missing or open to another
branch, and when a secret is missing.

The workflow builds with the Xcode its `XCODE_VERSION` names, whatever the runner
image has made its default, and stops if the image no longer has it. Apple takes
uploads from Xcode 26 or later.

The work is in `scripts/ios-testflight.sh`. The archive is made without the key
and signed ad hoc, so that it keeps its entitlements; only the export, which
runs none of our code, gets the key. The notification extension is signed first,
with entitlements of its own; the script stops at anything else in the app that
would need a signature.

`project.yml` answers App Store Connect's encryption question with
`ITSAppUsesNonExemptEncryption: false`, because all the cryptography is iOS's
own. Answer it again before adding a cryptographic library or a cipher.

## The App Store page

`store/` is the page: a file for each field, in Apple's limits, the answers to the
age rating, and the pictures. Change it here and never on Apple's website, where the
next upload would undo it.

```sh
node scripts/app-store.mjs --check                # limits, words and pictures; no key, no network
node scripts/app-store-preview.mjs <folder>       # the page as the store draws it, to look at first
node scripts/app-store-screenshots.mjs            # takes the pictures again, after a change to a screen
node scripts/app-store-screenshots.mjs --frame    # only draws headlines and frames again
node scripts/app-store-screenshots.mjs --light    # the same with the app in light; the page has it in dark
```

The pictures are the demo's own screens on three simulators the script makes for
itself, with a headline of `store/headlines.json` and a plain frame. It takes about
five minutes, and builds the app with no server to talk to.

`scripts/app-store.mjs` sends the page to App Store Connect. It needs a **team** key of
the role App Manager, not the Admin key that signs builds:

```sh
export ORDEWELL_APP_STORE_KEY_FILE=~/keys/AuthKey_ABC123.p8   # outside the repository
export ORDEWELL_APP_STORE_KEY_ID=ABC123
export ORDEWELL_APP_STORE_ISSUER_ID=...
node scripts/app-store.mjs             # what differs; changes nothing
node scripts/app-store.mjs --upload    # makes App Store Connect the same; submits nothing
```

### Update the app

Nobody has to: once a release is out, `.github/workflows/app-store-update.yml` compares
what goes into the app with the version Apple has. If it changed, it builds the released
commit, submits it, and Apple releases it once it is approved. All a release needs is
`store/whats-new.txt`: what changed in the app since the version in the store, in English,
the page's one language.

The run's summary says what it did. It ends green and sends nothing when nothing in the
app changed, and when a version is with Apple already, which it leaves alone. It ends red
when the app changed and `whats-new.txt` still says what Apple's version said: write it
and merge it to `main`.

Once a day it looks again, with `main`'s page, and sends what had to wait: for a version
under review to come out, or for its What's New. What still needs a person is a warning
there, not a failure. Sooner, or only to see what it would do, which changes nothing at
Apple:

```sh
gh workflow run app-store-update.yml --ref main
gh workflow run app-store-update.yml --ref main -f check=true
```

A run that failed says how things are at Apple and what to do; rerunning its failed jobs
goes on from there. A version Apple turned down is a person's: read why in App Store
Connect, answer or cancel the submission there, put it right on `main`, and start it by hand.

It needs, once, beside what the TestFlight build needs, a GitHub environment named
`app-store`, whose deployment branches are the branch `main` and nothing else: no tags,
since whoever can push one could then reach the key. The workflow refuses to start otherwise.
Leave it without a required reviewer, who would be asked at every release. Its
**environment** secrets, never repository ones, are the App Manager key above:

| Secret | What |
|---|---|
| `APP_MANAGER_KEY` | The text of the `.p8` file, its BEGIN and END lines included |
| `APP_MANAGER_KEY_ID` | The key's id |
| `APP_MANAGER_ISSUER_ID` | The issuer id above the list of team keys |

The same by hand, with the key above and no step on Apple's website:

1. Write in `store/whats-new.txt` what changed in the app since the version in the
   store, in English, the page's one language. Run `--check`, and merge it to `main`.
2. [Send a build to TestFlight](#send-a-build-to-testflight). The run's summary names its
   number. Its version is the root `package.json`'s, and must be higher than the
   store's: if it is not, a release comes first.
3. On that same commit, once Apple has processed the build:

```sh
node scripts/app-store.mjs --new-version --release-after-approval
node scripts/app-store.mjs --upload --release-after-approval
node scripts/app-store.mjs --submit-for-review --build 20261225.173015 --release-after-approval
```

The first opens the next version, the second fills in its page, and the third sends
the build to App Review, only when App Store Connect holds exactly this page. Apple
then releases it once it is approved. Without `--release-after-approval`, on all three,
an approved version waits until a person releases it on the website.

A new version starts with the last one's page, but without the video the review notes
name. `--upload` attaches `store/review-video.mp4`, and nothing is submitted unless Apple
holds that very file, by its size and checksum.

The script leaves alone what is set once and stays: the price (free) and the countries,
which are all but China mainland, where Apple asks for declarations and filings on AI
content and encrypted messages.

Apple's website alone takes the rest, once: the app record with its bundle id, the EU
trader status, the name, phone and email for App Review, and the privacy answers. Those are: *Device ID*, for *App Functionality*,
not linked to the person, not used for tracking, as `App/PrivacyInfo.xcprivacy` says.

## CI

The `ios` job in `.github/workflows/ci.yml` runs on `macos-26-intel`. It generates
the project, runs OrdewellKit's tests on a simulator, and builds the app for
the simulator. It checks out `ios/`, `protocol/` and `scripts/` alone, so
nothing here can read a file from the rest of the repository, and the app is
built there without its session page. `packages/ui`'s suite proves that page
builds and loads nothing else, and OrdewellKit's proves the web view around it.
`scripts/change-scope.mjs` runs it for a change under `ios/` or `protocol/`, and
for one it cannot judge, such as to the workflow or the scope scripts; a change
to this README runs nothing.
`npm run ci` skips its steps, and `npm run test:changed` names them as
unverified: run them by hand as above.
