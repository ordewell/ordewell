# Phone control

Follow and control this computer's Ordewell sessions from an iPhone. Install
[Ordewell from the App Store](https://apps.apple.com/app/id6852482132) on the
phone. The computer needs Ordewell 0.19.0 or newer. Developers can also
[build the app and run it on their own iPhone](../ios/README.md#run-it-on-your-own-iphone).

The phone and the computer do not connect to each other. Both connect out to a
small server, the relay, which passes messages between them. Your computer opens
no port.

No computer at hand? [Ordewell in a GitHub issue](run-on-github.md) runs on GitHub's
machines instead.

## Turn on remote access

It is off until you turn it on, and until then Ordewell does not contact the relay.
In the desktop app: **Settings > Phones > Remote access**. In a terminal:

```bash
ordewell pair on
```

`ordewell pair` asks too, if it is off. Nothing has to be restarted. The computer
then connects to Ordewell's relay, `wss://relay.ordewell.ai`, while a phone is paired
or a pairing code is open.

Turn it off in the same place, or with `ordewell pair off`. The computer
disconnects. Paired phones stay listed and cannot reach it until it is on again.

Only a person at the computer can turn it on or off: a phone, a task, a planner and
a desktop window on another machine are refused. VS Code has no Phones section, so use
the desktop app or a terminal. The refusal is an extra barrier, not a wall: a program
that runs as you, such as a helper a task's agent left running, may get past it
([SECURITY.md](../SECURITY.md#remote-access-through-the-relay)).

The relay is free and has a daily limit. When that is reached, Ordewell says so and
phones connect again after 00:00 UTC. You can also [run your own](#run-your-own-relay).

## What the relay can and cannot see

Messages between your phone and your computer are end-to-end encrypted. The
relay cannot read them, and it stores none. A changed message is refused.

It keeps the public keys of the phones you paired, to know which to let in, until you
remove the phone, or 30 to 60 days after your computer last connected. A pairing code
you may type it holds for five minutes: the same details as in the QR code, encrypted
with a key made from the twelve characters on your screen, which the relay does not
have. For a phone with notifications on, Ordewell's relay also keeps what it needs to
send them. It counts connections too, to hold everyone to its limits. The full list,
with how long each is kept, is in
[What is logged, and where](../relay/README.md#what-is-logged-and-where).

The relay can see which computer and phone keys connect, when, from which IP
address, and how large the messages are and when they are sent. It can also
delay or drop them. On Cloudflare, so can Cloudflare. The details are in
[ADR-0088](adr/surfaces/0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md#threat-model).

## What a paired phone can do

**A paired phone has full control of this computer's sessions.** It can start
runs, answer approvals and change run settings, and a run works as you, on your
files. Pair only your own phone, and remove one you lose.

You can send it photos (JPEG, PNG, WebP, HEIC) and PDFs with a message, a new
session's goal or a message to a running task. The app takes the location and
camera details out of a photo before it leaves the phone. **Remove attachments**
under a message deletes every file sent in that session from the computer.

Type `/` where you write a message to see what you can call: the project's
skills, and Ordewell's own commands that a phone has. In the chat these are
`/planner`, `/settings`, `/inbox`, `/sessions`, `/new`, `/compact`, `/refresh` and
`/help`. To a subplanner it lists the skills that subplanner may load, and in a
running task what the task's own agent offers. Signing in, API keys,
`/allowlist`, `/fork` and `/rewind` stay on the computer.

With notifications on, the phone is told when an agent waits for you, when a run
cannot go on without you, and when it has ended. A session then keeps quiet for 15
minutes, unless you open it on the phone or use Ordewell on the computer.

A phone works only in folders this computer already has Ordewell sessions in. It
cannot open another folder, or the files and git of your home folder itself.

A phone cannot itself add or remove API keys or runner accounts, pair or remove
phones, turn remote access on or off, or stop or update Ordewell. A run it starts can do whatever a task's
agent can do on your computer.

## Run your own relay

You do not need this to use Ordewell's. Yours runs on your own Cloudflare account. The free plan is enough to try it
with a few computers; it stops for the day at Cloudflare's daily limit. You need
Node 22.19 or newer and a copy of this repository:

```bash
git clone https://github.com/ordewell/ordewell.git
cd ordewell/relay
npm ci
npx wrangler login
npx wrangler deploy --env=""
```

The last command prints an address such as
`https://ordewell-relay.<your-subdomain>.workers.dev`. Write it with `wss://`
and no slash at the end, on a line of its own in the file `.env` in the
`.ordewell` folder of your home folder:

```
ORDEWELL_RELAY_URL=wss://ordewell-relay.<your-subdomain>.workers.dev
```

Then restart Ordewell's server, which reads it when it starts:
`ordewell stop --server`, and open Ordewell again. This also stops runs in
progress. From then on that line decides, and **Remote access** shows which relay is
in use and where it is set. Take the line out and restart to use the switch again.

More about the relay is in [relay/README.md](../relay/README.md).

## Pair a phone

In a terminal:

```bash
ordewell pair
```

Or in the desktop app: **Settings > Phones > Pair a phone**. In a window on
another machine, this pairs the phone with that machine.

On the iPhone, choose **Pair a computer** and scan the code. The phone asks
which computer it is before it pairs.

No camera at hand? Under the QR code are twelve letters and digits. Tap **Type a
code** in the app and type them: capitals, spaces and dashes do not matter. If the
computer shows your relay's address beside the code, tap **I run my own relay** and
type that too. A relay from before typed codes has to be deployed again first. The
terminal also prints the code as a link, to paste in the app instead.

The code works once, for five minutes, and only until you close it or stop the
command. Anyone who sees it in that time can pair their own phone, so do not
share it. A new code replaces the last one. When a phone has used the code,
Ordewell says which one it was, and the desktop app keeps saying it until you
answer: if it is not yours, remove it.

A phone reaches the computer only while the computer is awake and Ordewell is
running on it. One computer pairs with up to 8 phones.

## Remove a phone

```bash
ordewell pair list
ordewell pair remove <id>
```

Or in the desktop app: **Settings > Phones > Remove**. The phone is disconnected
at once and cannot come back until you pair it again. This works without the
phone, and whatever the relay does.

If the phone was lost or stolen, check the list for phones you did not pair, and
replace API keys that a run could have read.
