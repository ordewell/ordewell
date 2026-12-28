# What Ordewell sends

Ordewell checks for updates daily, sending its version and a random install ID
to ordewell.ai after a one-time notice. What else leaves your computer is below. The desktop app sends
the same daily check. When the answer names a newer release, the desktop app,
the terminal UI, VS Code and terminal commands say so until you update.
`ordewell update` and `/update` run the update; they send nothing to
ordewell.ai. To turn the check off, set `ORDEWELL_NO_VERSION_CHECK=1` or
`DO_NOT_TRACK=1`, turn off **Check for new versions** in the desktop app's
Settings, or turn off VS Code's telemetry for the extension. See
[version check details](https://ordewell.ai/docs#version-check).

**Remote access**, which lets an iPhone reach this computer, is off until you turn
it on, and until then Ordewell does not contact its relay or look it up. Once it is
on, and while a phone is paired or a pairing code is open, the computer stays
connected to `relay.ordewell.ai`. What passes is end-to-end encrypted. The relay sees
which computer and phone keys connect, when, from which IP address, and how large the
messages are. A phone with notifications on is sent its notices through it too, sealed
in the same way, also when you run your own relay. To send nothing, leave it off. See
[Phone control](phone.md).

The **OpenTelemetry export** is off until you turn it on in the desktop app's
Settings, and it sends only to `127.0.0.1`, the machine the session runs on. When
on, it sends traces, metrics and logs of your sessions to the receivers you set
there: names, session, run and task ids, times, outcomes, provider and model
names, the runner account's id, token counts and reported cost. Prompts, replies,
thinking, tool arguments, tool output and file paths are each left out unless you
switch them on. What a receiver does with what it gets, forwarding it off your
machine included, is up to that receiver. The version check's off switches, `DO_NOT_TRACK` and VS Code's telemetry setting
do not govern it. See [OpenTelemetry export](telemetry.md).

Only an installed copy sends that check. A copy run from a source checkout, the
desktop app or the VS Code extension run for development, and any run with `CI`
set (to anything but `0`, `false` or `no`) send nothing and show no notice.
They can still tell you about a newer release that an installed copy on the same
machine has heard of.

The first time a run on your machine ends with its changes merged into your
branch, or with every task passed, and with nothing waiting for you, the
terminal UI, the desktop app or VS Code asks once how it went, with links to the
[feedback discussion](https://github.com/ordewell/ordewell/discussions/115) and
the repository. It sends nothing: a browser opens only if you pick a link. It is
recorded in `~/.ordewell/first-run-feedback.json`, so it never appears again on
that machine, and never in CI or a headless command. Set
`ORDEWELL_NO_FEEDBACK_NOTICE=1` to turn it off.

A signed desktop build downloads its own updates from GitHub Releases, and
contacts GitHub only when you ask: when you press **Update** or choose **Check
for updates…**. See the
desktop guide's [updates](desktop/README.md#updates).

The desktop app's Markdown preview does not load pictures a document links to
on other sites: each shows its alt text, and the line **Remote images are not
loaded.** sits above the document. Only when you press **Load remote images**
does the app fetch that document's https pictures, each from its own site. Each
request asks for the picture's address and sends no cookies, credentials or
referrer, and the site sees your IP address. The app makes it from your
computer, even when the folder is on another machine. The choice lasts for that
file until you close its window, switch the window to another folder or quit
the app. To send nothing, don't press the button.

To show each model's context size, prices and capabilities, Ordewell fetches the
public model catalog from [models.dev](https://models.dev), a plain request
that carries no data about you or your work. Set `ORDEWELL_NO_MODELS_DEV=1` to
turn it off; a snapshot bundled with Ordewell is used instead.
