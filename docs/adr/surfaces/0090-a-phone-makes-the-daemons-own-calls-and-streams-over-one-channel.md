---
status: accepted
implemented: full
amends: ["0088"]
note: "Built: the channel's messages and state in core (packages/core/src/remote/channel) and in the iOS app's OrdewellKit (Channel/), held to one vector file (protocol/vectors/channel.json); the daemon's relay link, which holds the computer's end (packages/web/server/phone); the app's session client, which holds the phone's (OrdewellKit's Channel/, Sessions/ and Web/), and the session screen it shows (packages/ui/src/phone)."
---

# 0090 — A phone makes the daemon's own calls and follows its own streams over one channel

## Problem

[ADR-0088](0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md)
settles how a phone and its computer reach each other and encrypt: an ordered
Noise session whose frames the relay forwards. It leaves open what travels
inside. The daemon speaks HTTP and WebSocket on loopback, and a phone has one
session for all of it: several calls and session streams at once, over a
mobile network, with an app iOS suspends at any moment. The daemon's relay
link and the iOS app are built apart, in two languages, so both need one
answer, and everything a phone sends is untrusted.

## Decision

**Inside a phone's Noise session runs one channel that carries the daemon's
existing routes and session sockets unchanged, many at once, each named by the
phone with a number; a stream that breaks always starts again from the
daemon's own snapshot.**

- **No second API.** A call is a method and a path of `DAEMON_ROUTES` with its
  JSON body, answered with the daemon's status and body. A stream is a path of
  the daemon's socket, `/ws/session/:id` or a child plan's, and carries each of
  its frames as sent. No header travels: the relay link adds what the daemon
  wants, so a phone cannot name a host, a token or another machine.
- **A native screen and a web view use the same two verbs.** Call a route,
  follow a stream. A native screen uses them directly. The shared views in a
  web view reach them through a `DaemonTransport` whose native half holds the
  channel, so no key and no socket is in the web view.
- **The web view is a stranger too.** It draws what agents and files say, so it
  is trusted with one session and no more ("The session screen's web view").
- **Each side runs `PhoneChannel`.** It is handed each decrypted message and
  asked for the next to send. It holds no socket, timer or key. The computer's
  end and the phone's run one set of rules, and one file of vectors plays both.
- **What a conforming peer could not have sent ends the channel.** There is no
  repair: the phone opens a new one and reads the state again, which it must be
  able to do anyway.

## Messages

A message is one byte of kind, an exchange id (32 bits, big-endian) and a body.
It fits one Noise frame, so it is at most 65518 bytes and is always sent as one
frame of kind `0x01` (ADR-0088, "Noise inside DATA"). A call and a stream are
each an *exchange*; id 0 is the channel itself.

| Kind | Name | From | Body |
|---|---|---|---|
| `0x01` | HELLO | phone | `{ versions, contract, since }` |
| `0x02` | WELCOME | computer | `{ version, contract, since }` |
| `0x03` | CALL | phone | `{ method, path, body? }`, `body` the length of the request body that follows |
| `0x04` | STREAM | phone | `{ path }` |
| `0x05` | ANSWER | computer | `{ status }`; the response body follows |
| `0x06` | MORE | either | a piece of a body or of a stream's frame, with more to follow |
| `0x07` | END | either | the last or only piece |
| `0x08` | CREDIT | either | 32 bits: how many more bytes of this exchange may be sent |
| `0x09` | CLOSE | either | `{ code, detail?, socket? }` |
| `0x0a` | PING | phone | none |
| `0x0b` | PONG | computer | none |

JSON is read as ADR-0088 reads it: a key twice in one object is refused, a field
the reader does not know is ignored. An unknown kind is refused, so a new kind
needs a new channel version. A path is a strict request target under `/api/` or
`/ws/` with one spelling: printable ASCII with whole escapes, and before the
query no fragment, backslash, empty segment, dot segment, or escape of a letter,
a digit or one of `-._~`. A URL parser or the router would turn those into
another path or host than the one the phone's access was judged by. A client
that escapes each segment as `encodeURIComponent` does writes none of them.

A call goes CALL, its body in MORE and END if it announced one, then ANSWER and
the response body, whose END ends the exchange. A stream goes STREAM, then
MORE and END for each frame, until a CLOSE. A daemon that refuses or closes the
socket is a CLOSE of code `ended` with its close code in `socket`, after the
last frame.

## Order and several at once

Messages arrive in the order sent, or the Noise session ends. Ids start at 1 and
rise by one, so an id is never used twice and a repeated or skipped one ends the
channel. A message for an exchange its reader already closed is dropped: the
sender had not heard. CALL, CREDIT, CLOSE and the other short messages go ahead
of pieces, and pieces go one from each exchange in turn, so a large file does
not hold up a session's stream. Nothing orders two exchanges against each other:
a phone that needs one call done before another waits for its answer.

## Limits and flow control

| Limit | Value |
|---|---|
| Exchanges open at once | 64 |
| Request bodies still arriving, together, by announced length | 32 MiB |
| One response body, or one frame of a stream | 64 MiB |
| One piece from the computer | 56 KiB |
| Unread bytes of one exchange, each way | 256 KiB |
| Frames of a stream waiting on the computer, behind the one on its way | 1 MiB |
| Everything waiting on the computer for one phone | 128 MiB |
| A path | 16384 bytes |
| `detail` | 512 bytes |

Each side may have 256 KiB of an exchange on its way. The reader grants more
once it has read half of that, and never more than it read. Sending past
it, or granting past it, ends the channel. Credit counts a grant only when it is
written, so a link whose socket is full slows the phone down, and a link takes
the next message only when its socket has room.

**The computer's pieces are smaller than a message may be.** A relay may compress
what it sends a client that offers it, as iOS does, and ciphertext does not shrink:
deflate adds to it. iOS holds a message to its limit by its compressed length, and
ends the connection for one that is over. So a full frame of 65568 bytes, 22 bytes
longer once compressed, closed an app that allowed exactly 65568. 56 KiB stays
under that by zlib's own worst bound. A phone reads a piece of any size a message
may have, and the app now allows for the growth, so either end alone is enough.

A phone that reads a stream more slowly than the session writes it is behind,
not broken: the computer holds up to 1 MiB of frames behind the one on its way,
then closes the stream with `behind`. It never drops a frame from a stream that
goes on. A single frame over 1 MiB, a large plan's snapshot, still goes whole, and
what follows it at once does not count against the phone.

The computer also limits what it holds for one phone in all, since 64 whole
answers nobody reads would take the daemon's memory. A call whose answer does not
fit is closed with `failed`, since the daemon did it, and a stream whose frame does not with
`behind`: the phone asks again once it has read what came before. The daemon
does four of a phone's GETs at once, and one while a whole answer more would not
fit; the others wait their turn, and no other call waits.

The daemon's own caps still apply below these, an attachment's larger one
included. The link refuses a body over them before it parses it, and the
daemon's own listener would again.

## Fewer frames

The relay's host counts frames, and one for each event of a streamed reply is 30
a second. So while a phone follows a session, the daemon that holds it gathers
what streams there: the reply, thinking, a building plan, and a task's output and
log. The first piece after a quiet moment goes at once. What follows within 250 ms
is told as one message, or sooner once 32 KiB wait.

- **It is an ordinary message, joined before it is numbered.** Two deltas of one
  segment are one longer delta, and two batches of a task's log are one batch. No
  message, kind or version is new, so an app that knows nothing of this draws the
  same and finds no gap in the numbers, and a new app takes an old daemon's stream.
- **Whatever does not stream is never held**: an approval, a question, an error, a
  turn's end, a status. What is held goes just before it, so nothing passes what
  came first. Pieces of two tasks, or of a task and the planner, may pass each
  other, since each is drawn in a place of its own. An answer to a call is not
  part of a stream and never waits.
- **A read accounts for what is held.** It is told before the session's `position`
  is given, or a phone that opens its stream again would draw it twice.
- **`planner_liveness` goes once in 5 seconds.** It says nothing but that the
  planner lives, a CLI planner causes one with each line it prints, and no surface
  gives up on a planner before a minute of silence.
- **The link asks for it, with a header on the daemon's socket**, since another
  daemon may hold the session. One that does not know the header streams as before.
- **Every socket on that session gets the same messages**, the computer's own
  windows included, since they share one numbering. While no phone follows,
  nothing is gathered.

## A very large session

A session of weeks is tens of megabytes, read whole each time it is opened and
again when its plan changes. So the daemon sends a phone the recent part of one
over 512 KiB (`packages/web/server/phone/lightCopy.ts`), asked for with the same
header as fewer frames:

- **The conversation from its newest message back**, some 192 KiB of it with the
  steps between, each step's text cut to 600 characters, with the
  person's newest question where that fits. A line of the conversation says that earlier messages
  are on the computer.
- **Every task.** One that may still run or be changed is whole, and so are the last
  20 to end. Of one that settled before them, a line of its handoff and its
  verdict stay, and its prompt says where to read it.
- **The same of the run's snapshot, a status update and a new plan**, under the same
  number as the whole one the computer's own windows get.

It is the shape every client reads, so an app that knows nothing of it draws it. A
session under the limit is sent as it is. It is what an app older than "Opening a
session" is sent.

**A read that breaks the connection is not repeated at every return of it.** The
connection is every screen's, so one read that ends it each time keeps the list of
sessions away too. A session that did not open for two in a row is no longer opened
by itself, and says so: the person tries again. A session's page ends with
its screen: it asks for nothing more, and what it was reading is given up.

## Opening a session

A person opens a session to read its end, so that comes first and alone. The app
asks `sessions.load` for parts, and its socket for no snapshot (`?parts=1`):

- **`part=chat`** is the newest of the conversation back to one moment, some 48 KiB
  whatever the session's size, with what waits for the person, the running turn and
  the plan's progress (`SessionChatPart`). `earlier` is that moment: what is
  strictly older is still to be read ("Reading back").
- **`part=plan`** is every task once, and of its run only what the task does not say
  (`SessionPlanPart`, `planRows`). It is asked for when the chat is there, and the
  plan and a task show a loading sign of their own until it is. With `light=1` a task is
  what a list, its filters and Needs you show, and `long` names what was left out:
  its prompt, script, handoff and verdict (`outlineTask`).
- **`part=task`** is one task whole, asked for when a person opens it (`fillTask`). It
  stands for as long as the row's `long` is the same word.
- **Later only the difference.** `since` names what the client holds: a position for
  the chat, which an unchanged session answers with that word alone, and a `reading`
  for the plan, which is answered with the tasks that changed since. The daemon keeps
  a hash for each task of the sessions read last, and no frames. `after` is a moment
  a little behind the newest entry held; what began before it stays as it is held.
  Words still on their way, and a turn stopped here whose end was not told, may not be
  the computer's: until they are, the chat is asked for as if none were held.

**One state, then the stream.** The socket and the chat are asked for together. A
`parts` socket's `connected` carries its first position: a read older than that is
drawn and read once more, since nothing later need show the gap (`DaemonStream`). A
plan is shown only once the socket has told all it was read with, and what the
socket told of the run since is laid over it (`SessionParts`).

**The app asks ahead.** A web view takes longer to start than a computer to answer,
so the app itself opens the stream and asks for the chat as the screen opens, and
hands both to the page when it asks for the same.

**Going back shows the last state at once.** The page hands the app what it showed,
which the app gives its next page with nothing of it read, and the refresh is the
difference. It is in memory alone, and goes when the app locks, when iOS asks for
memory, and with its computer. The page itself is not kept alive.

## Reading back

The rest of a conversation, and of a task's log, is sent when somebody scrolls to it.

- **`part=chat&before=<earlier>`** is the newest 48 KiB of what is drawn strictly before
  that moment, with its own `earlier`; without one, it reaches the first message. A
  moment is a place that stays: nothing said later, no reconnect and no compaction moves
  it. A moment is never split, a reply told in runs is cut between them, and a
  subagent's steps go with it, a line of each where they are very many
  (`conversationWithin`). A summary that took the place of
  an old transcript's beginning comes with the last page.
- **A log is cut from what is drawn of it**, since an event may end what began long
  before (`taskLogTail`, `taskLogPage`; `blocks=1`, and `before` a block's id). What is
  still open goes with its end, and so do the model it runs on and the commands its
  agent offers, which only its beginning says.
- **The page keeps what it read back apart from the part it goes on from**, so a
  reconnect joins the newest and touches nothing above it. When the newest does not join,
  because too much came or messages were taken back, reading back starts over. Leaving
  the session lets go of it.
- **The text under the thumb stays** (`useReadBack`). A page is asked for two and a half
  screens before the top, and drawn once neither a finger nor its momentum moves the
  list, since setting the scroll place then would stop the one or be undone by the other.
  A screen its end does not fill fetches two pages by itself, and more when it is pulled
  at: a planner's hundred steps are one closed line.

**Either side may be older.** A daemon with parts and no pages answers its newest part
again, without the `before` it was asked: the app then says that the rest is on the
computer. One without `light` or `blocks` sends all of it. An older daemon does not know `part` and answers the
whole session, with no `part` in it, and its socket sends the snapshot: the app reads
both as before. An older app names no part and is answered as before. No contract is
raised. Desktop does not ask for parts (`inParts`), and nothing of it changes.

## Errors, close and cancel

A route's own refusal is an ANSWER with its status and `ErrorBody`, as on
loopback. CLOSE is for what has no answer:

| Code | Meaning | The phone then |
|---|---|---|
| `cancelled` | The phone no longer wants it. | |
| `ended` | The daemon closed the socket, with `socket` its code. | Reads the code as any client does: 4410 (Disconnect) is not reopened by itself. |
| `refused` | Not something a phone may open. | Says so; does not retry. |
| `behind` | The phone read the stream too slowly. | Opens it again. |
| `too-large` | A response or a frame over the limit. | Says so. |
| `unavailable` | The daemon that holds the session was not reached: a call was not made. | Retries later. |
| `failed` | Anything else, and any code the reader does not know. A call may have been carried out. | Reads the state first. |

With id 0 a CLOSE ends the channel: `protocol` (the peer broke it, `detail` says
how), `version`, `contract`, or `going-away` (the daemon stops, or another took
the relay link). Its sender then closes the Noise session.

Cancelling drops the answer and undoes nothing. The daemon finishes what it took,
as it does when a loopback client hangs up, and a planner turn is stopped with
`plans.stopPlanning`. A request whose body had not all arrived is never made. A
call that was sent and got no answer may have been carried out, so the app
never repeats one that is not a GET by itself: it reads the state and lets
the person decide.

## Versions

Two things are settled in the first round trip, and the phone sends nothing
else until the WELCOME.

- **The channel.** HELLO lists the channel versions the phone speaks, and WELCOME
  names the one to use. With none in common the computer closes with `version`.
- **The daemon contract.** Each side sends its own contract number and `since`,
  the oldest of the other side's it works with. They fit when each number is at
  least the other's `since`. Otherwise both know which side is old, the app says
  which to update, and the channel closes with `contract`.

A phone cannot follow the rule other clients use, the same number or nothing
([ADR-0063](0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md)
H3), since it can neither replace the daemon nor be updated with it: each
contract raise would lock every phone out until its app was reviewed and
installed. So a raise of `DAEMON_CONTRACT` says separately whether an older
phone would misread the new daemon, and only then raises `OLDEST_PHONE_CONTRACT`
beside it.

## Sleeping, waking and gaps

One Noise session belongs to one relay socket of the phone at most. The phone
handshakes when its socket opens with the computer online, when `presence` says
the computer came online, and after a channel ends, waiting as
`ReconnectBackoff` says; after a `version` or `contract` end it waits for the
person or a new `presence`, since nothing else would change the answer. The computer drops a phone's
session and closes its daemon sockets when the relay reports that phone in any
`presence`, and on its own new `ready`. A frame that does not decrypt ends the
session, and the computer reads that same frame once as a first handshake
message, since a phone that lost its session has no other way to say so. A
pairing's session carries the confirmation and nothing else: the computer closes
it once the phone is listed, and the phone connects.

iOS suspends the app, which closes its socket first when it can. On return it
connects, handshakes, says HELLO and opens again each stream a screen still
shows. **There is no resume.** A stream opened again begins as every daemon
socket does, with `connected` and a `run_snapshot` or its position alone, and the client reads the
session, whole or as the difference, whose `position` says which numbered frames it
already holds ([ADR-0017](0017-shared-conversation-view.md)). `DaemonStream`
does this today for a dropped socket, and a native screen follows the same rule:
open the stream, hold its frames, read, then apply those past `position`.

So a gap is never silent:

- A frame lost, changed or reordered fails the Noise session.
- A stream that ends says so, by its CLOSE or with the channel.
- A frame the relay drops with nothing sent after it is found by PING: while the
  app is in the foreground it sends one every 20 seconds, and takes the channel
  as over when nothing at all comes within 10. Any message will do, since one
  that decrypts proves that none before it was lost. The handshake's reply and
  the WELCOME have the same 10 seconds.
- A number skipped inside a stream makes the client read again (`StreamOrder`).

## The session screen's web view

The app shows one session in the view of `packages/ui`, built into the app. A
session's content is whatever an agent or a repository wrote, and it is drawn
one renderer bug away from HTML of its choosing. So the web view is held as if
that bug existed:

- **The page has no script.** Its policy is `script-src 'none'`. The app's own
  script runs in a separate WebKit content world, which shares the page's
  elements and none of its globals, and the bridge is in that world alone.
- **It loads its own two files and nothing else**, by the policy and again by a
  content rule list, since a content world's script is not held to a page's
  policy. No navigation but the app's own goes through. A link goes to the app,
  which opens an `https` address outside, after a tap.
- **A file of a message is shown by the app, not by the page.** `img-src` stays
  `'none'`: a page that may load one image may be led to load another. The page names
  a file by its hash. The app reads it from the computer (`sessions.attachment`, which
  answers only a hash a message of that session holds), gives the page a picture's
  pixels, at most 360 a side, to draw on a canvas, and shows the file itself over the
  page after a tap: a picture in a scroll view, a PDF in PDFKit, whose links lead
  nowhere. Quick Look was the other choice, and takes a file on the disk; this one is
  in memory alone and gone when it is closed. It leaves the app only by the share button.
- **It names a route, not a request.** The app holds the table of routes the
  screen needs, a small part of what a phone may call, and writes the path
  itself: the session and its folder are the screen's, whatever the page says.
- **A session still to be started has a screen of its own kind.** The app makes
  its id once and gives the page the computer's projects. The page may name
  another of those until a start was sent that may stand, and says when the
  session is there; the app then holds it to that session like any other. A
  start whose answer was lost is looked for under its id and never sent again by
  itself, and the computer takes each id once (ADR-0084).
- **The page may leave for two screens of the app** (`goTo`): this computer's list
  of sessions, or a new one, which a person asks for with `/sessions` and `/new`.
  Nothing goes with it, and no session is stopped.
- **A change of a setting names the session.** The app refuses one that does not,
  since it would change the computer's default.
- **An answer that never came is told apart from a call never made.** What the
  person typed goes back to the composer in the second case. In the first the
  session is read again, and the text goes back only if the computer does not
  hold it.

## What the next tasks build on

| Task | Uses | Must |
|---|---|---|
| The daemon's relay link (`packages/web/server`) | From `@ordewell/core`: `PhoneChannel` with `party: 'computer'`, `DAEMON_CONTRACT` and `OLDEST_PHONE_CONTRACT`; `acceptConnect` and `acceptPairing` with `maxMessageBytes: CHANNEL_LIMITS.maxMessageBytes`; `decodeRelayFrame`, `encodeRelayFrame`, `E2eStore`; `machineHeaders`. From the daemon: `markPhoneOrigin`, `decidePhoneRoute`, `decidePhoneSocket`. | Judge every call and stream with `decidePhoneRoute` and `decidePhoneSocket` before it leaves the link, whichever daemon serves it: another daemon that holds the session (ADR-0063 H8) sees a local caller. Add the token and `Host`, and the phone's id and name as `machineHeaders`. Apply the daemon's body caps. Check the phone is still listed before acting on a message. |
| `ordewell pair`, and Desktop's Phones | `E2eStore.openPairing`, `encodePairingUri`, `E2eStore.phones` and `removePhone`. | Go through the files alone: write the pairing, show the code, and see the phone appear in `devices.json`. The link watches `pairing/` and `devices.json` and tells the relay. |
| The app's session client (`ios/OrdewellKit`) | `PhoneChannel(contract:since:)`, `PhoneHandshake.connect`, `NoiseSession`, `RelayConnection`. | Offer call and stream to native screens, and to the web view as `DaemonTransport` (`packages/ui/src/host/daemonTransport.ts`): `call` builds its path from `DAEMON_ROUTES`, and a CLOSE becomes `closed` with `socket`, or 1006 without one. Keep the clock for the handshake, WELCOME and PING. |

Either end is one loop: `receive` each message the Noise session yields and act
on its events; while the socket has room, `take` a message and send the frames
`NoiseSession.send` makes of it; when `ended` and `take` has no more, close the
session.

## Testing decisions

`protocol/vectors/channel.json` is the seam. `messages` are single messages,
valid and refused, and `conversations` play one end step by step: what it does,
what it reads, what it then sends. Core's tests and the app's run every entry of
both, for both ends, so either can also stand in for the other in a later test.
Two ends joined in core's tests carry a large upload, a large answer and a busy
stream at once.

## Out of scope

- Pairing's surfaces, their own task.
- Which of several daemons holds the relay link (ADR-0088).
- Push, which is sealed on its own and needs no channel (ADR-0088, "Push"). Only the
  phone's credential goes through one, by three calls the app makes and its web view
  cannot: `phones.push`, `phones.setPush` and `phones.dropPush`. The link names the phone
  in the headers it adds, so the calls name none.
- Compressing bodies. A length that follows a secret beside chosen text leaks,
  and the relay sees lengths.

## Considered options

- **Tunnel HTTP/1.1 and WebSocket bytes to the daemon's port.** Rejected: the
  link would parse a phone's raw HTTP to judge it, two parsers that disagree are
  a way past the phone marks, and the app would write HTTP by hand.
- **HTTP/2 or yamux over the Noise session.** Rejected: node's `http2` can run
  over any stream, but iOS's own APIs offer no HTTP/2 client over one, and both
  bring far more surface than the eleven messages here.
- **Route ids in place of paths.** Rejected: the daemon, its phone marks and
  every existing client meet at method and path, and an id would be a second
  name for each route that an older daemon might not know. The app's web view
  does name routes by id, to an app that was built with it.
- **Load the session view from the computer.** Rejected: the page would be
  whatever the computer serves, and a screen that must be able to say the
  computer is away would need it to be there.
- **A page whose own script holds the bridge, behind a strict policy.** Rejected:
  one injected script would then have it. A content world keeps it out of reach
  of anything the page can run.
- **JSON for every message, bodies inside it.** Rejected: a body that is JSON
  text would be escaped into a string, and a piece could cut a character.
- **Resuming a stream from the last frame seen.** Rejected: the daemon would keep
  frames for phones that may not return, while every stream already begins with a
  snapshot and every client already knows how to go on from one.
- **One Noise session per stream.** Rejected: the relay forwards one ordered
  sequence per phone, so sessions would still need telling apart, with a
  handshake each.
- **Credit for the whole channel too.** Rejected: 64 exchanges of 256 KiB bound
  it already.
- **Dropping frames for a slow phone.** Rejected: that is the silent gap.
- **Several stream frames in one message of the channel.** Not now: it would cut a
  run of several tasks further, to one frame a window, but no app that is installed
  could read it, so it needs a word in HELLO, and the gathering above for the rest.
- **Joining frames in the relay link.** Rejected: they are numbered by then, and a
  client that misses a number reads the whole session again.
- **A numbering of its own for phones.** Rejected: it would keep the computer's
  windows at one frame a piece while a phone watches, at the cost of a second
  position in every read and snapshot.
- **Messages longer than one Noise frame.** Rejected: one would hold every other
  exchange until its last piece.

## Consequences

- A route or socket frame added to the daemon reaches the phone with no change
  here, once its row is marked.
- Waking costs a handshake, a HELLO and a read per session on screen, which is of
  what changed.
- A change to the messages changes `channel.json`, and both implementations fail
  until they follow.
- Whoever raises `DAEMON_CONTRACT` has one more question to answer, for phones.

## History

- 2026-12-23: accepted; the messages, the channel and their vectors built in
  core and OrdewellKit.
- 2026-12-23: the computer's end built in `packages/web/server/phone`: a request
  is handed to the daemon's own server over a connection in memory, and not to
  the app past its listener. A phone that asks too often is answered 429.
- 2026-12-23: the app's session client and its session screen built. A restarted
  daemon greets a session it has not loaded with `connected` alone, so the phone
  reads the session as soon as a stream is opened again.
- 2026-12-24: a session is started from the phone, and its planner, runners and
  run settings, and a task's runner and model, are changed there.
- 2026-12-24: the page names each screen inside the session to the app
  (`screen`), and the app draws its title and the way back (`back`), so a task
  has one way back and it does not leave the session.
- 2026-12-24: what streams is gathered while a phone follows ("Fewer frames").
- 2026-12-25: the first real iPhone lost its connection at every answer over one
  frame: smaller pieces from the computer, a snapshot no longer counted as a phone
  that is behind, and the recent part of "A very large session".
- 2026-12-25: a subplanner and its tasks are screens inside the session at any
  depth, back leads up one level, and the app keeps where the page is (`place`)
  for the page it makes anew. A child plan's task has a diff route of its own,
  marked as the root's is.
- 2026-12-26: a session opens with its chat, reads its plan behind it, and later only
  what changed of either ("Opening a session"). Older messages, a task's long fields and
  the start of its log are read when somebody comes to them ("Reading back").
- 2026-12-26: `/` offers on the phone what the computer offers there, each of
  Ordewell's commands in one of three groups (`packages/ui/src/phone/commands.ts`).
  `/fork` and `/rewind` stay on the computer: they need two calls that the app's
  table has not got, and a page that may move to another session.
- 2026-12-26: a picture or PDF sent with a message is opened again, small in the chat
  and large over it.
- 2026-12-29: the app's list gives a folder up after a minute in which nothing of its answer
  came, where it was a minute in all: a long list over a slow connection is no longer dropped
  while it still comes.
