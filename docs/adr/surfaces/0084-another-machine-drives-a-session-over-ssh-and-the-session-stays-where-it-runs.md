---
status: accepted
implemented: partial
amends: ["0017", "0029", "0049", "0063"]
note: "Built on the branch feature/remote-control, to be merged into main and released as 0.16.0. What is not built is listed under Not yet built."
---

# 0084 — Another machine drives a session over SSH, and the session stays on the machine that does the work

*Pending:* [ADR-0088](0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md)
adds a second route to the daemon, from a paired phone through the relay.

## Problem

Ordewell runs on one machine. The local daemon binds `127.0.0.1`
(`packages/web/server/daemon.ts`), and its admission (`decideAdmission`)
refuses a request whose `Host` does not name loopback at the daemon's own port,
or that lacks the token in `~/.ordewell/server-<port>.token`. SECURITY.md
promises that anything making the daemon reachable off-host is in scope as a
vulnerability. A person whose work runs on a desktop, a server or a second
laptop cannot start or follow a run there from the machine in front of them,
except by opening a terminal over SSH and running the TUI inside it.

That last route breaks on the first dropped connection. By default each TUI
starts a private daemon on a free port with `ensureDaemonOwned` and
`detached: false`, which passes `--watch-parent` and keeps the daemon in the
TUI's process group, so a terminal hangup reaches the daemon too. Its
`shutdown` stops the owned daemon, and the comment above it says the tasks
mid-flight are abandoned, not reconciled. A closed laptop lid or a dropped
connection ends the run on the other machine. With `--port` or `ORDEWELL_PORT`
a TUI uses the daemon on that port, and stops it only if it started it.

Several surfaces can already drive one session in one daemon:
[ADR-0063](0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md)
H8 lets the desktop app join a session a TUI's private daemon holds. Two clients
on one session today miss each other's state in five places (see [Two clients on
one session](#two-clients-on-one-session)), which is harmless on one screen and
confusing across two machines.

The desktop app also assumes every window is on this machine. A window is keyed
by a local folder path (`WindowManager` in
`packages/desktop/src/main/windows.ts`), Recent projects check each path with a
local `existsSync` (`RecentsStore`), and the terminal, Open in editor, Reveal
and Restart daemon act on the local machine (`TerminalHost`,
`Shell.openInEditor`, `Shell.reveal`, `DaemonManager.restart`).

## Decision

**A session always runs on the machine whose folder it works in, and keeps
running there if a connected machine turns off or disconnects. Another machine
drives it over the system's `ssh` as one more client of that machine's daemon,
whose API stays the one contract every client uses.**

- **Scope.** The desktop app and the TUI; VS Code later. Everything starts
  local, as it is today. There are two directions, both simple to set up:
  connect this app or TUI to another machine and start or control runs there,
  and let another machine control a run here. A session controlled from
  another machine can be used from both machines at the same time.
- **Stages.** SSH first. Then the relay and the iOS app
  ([ADR-0088](0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md)):
  opt-in, end-to-end encrypted, paired by QR code with no accounts, and
  self-hostable, for phones SSH cannot reach. VS Code as a remote surface comes
  after them. Ordewell runs no server in the SSH stage. The daemon's API keeps
  nothing SSH-specific, so the relay and the iOS app plug in as clients of the
  same contract.
- **A remote folder is a window of its own.** In the desktop app a remote
  machine and folder open in their own window, badged *On <host>* in the window
  title and on its sessions. The TUI drives one machine and folder at a time.
  Recent projects list it as that folder on that machine.
- **Joining needs nothing switched on over SSH.** Once connected to a folder,
  a live session in it that a daemon with the client's contract holds can be
  joined, including one a TUI there runs, through
  [ADR-0063](0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md)
  H8's join carried over SSH. A session a VS Code window holds shows read-only,
  with its reason, until VS Code is covered. Through the relay, nothing is
  reachable until a phone is paired (ADR-0088).
- **The TUI's run outlives the TUI.** Quitting a TUI during a run asks whether
  to keep the run going, and a lost terminal always keeps it. The TUI's daemon
  outlives the TUI, and a later `ordewell tui` in that folder rejoins it.
- **No button in a remote window acts on the local machine.** What acts on
  "this computer" runs on the remote, and what only makes sense locally is
  hidden. M10 names the few effects that stay local.

## Key properties

- **The work stays where it runs (M1).** The session lease
  ([ADR-0049](../isolation/0049-a-session-has-one-live-host.md)) is held by a
  host on the machine whose folder the session works in (a daemon, or a VS Code
  window there), and nothing moves it.
  A connected machine is a client. Its turning off, sleeping, losing the network
  or disconnecting closes its connection and nothing else: the run, its
  runners and the daemon go on. Closing a remote window or quitting the app
  never stops a remote run. Sending a local session to another machine is a
  later step.

- **SSH is the user's own (M2).** Ordewell runs the system's `ssh` with the
  user's config, keys and known hosts, and never asks for, sees or stores a
  password. The hosts offered are the aliases in `~/.ssh/config`, the machines
  connected before, and a free `user@host` field. If `ssh` would prompt (a
  password, a passphrase, an unknown host key), Ordewell says so and does not
  answer the prompt itself.

- **One contract, nothing SSH-specific in it (M3).** A remote daemon is reached
  through a port forward that `ssh` opens to its loopback port. The daemon still
  binds `127.0.0.1` alone, and admission is unchanged: no `Origin`, loopback in
  `Host` at the daemon's own port, and the daemon's token. A client over SSH
  speaks the same routes and frames as a local one, behind the same version
  handshake
  ([ADR-0063](0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md)
  H3). The relay carries the same contract inside its end-to-end session
  (ADR-0088).

- **Connecting needs Ordewell on the remote (M4).** Connecting finds the
  remote's `ordewell`, starts its shared daemon if none runs, and leaves that
  daemon running after the connection ends. A daemon whose contract differs from
  the client's is not driven: the client shows the exact command that updates
  Ordewell on the remote, as it shows the one that installs it where there is
  none. Only after the person confirms in the surface, Ordewell runs exactly
  that command there over `ssh` in BatchMode, with a time limit, shows its
  output as it comes, then connects again. It never asks for or stores a
  password and never uses `sudo` itself; if anything fails it stops and shows
  the command to run by hand. The command is one of Ordewell's own, chosen by
  the machine's shell, never text a caller passes (#374). The desktop app's
  connect dialog offers it as a button beside the error, and `ordewell tui
  --ssh` as a yes or no question; each names the host and the command first.
  The desktop's main process runs only the offer its own last failed connect
  made, so a page names a machine and never a command.

- **A remote folder is its own window (M5).** A desktop window shows one
  workspace on one machine (ADR-0063 H6, with the machine added to its key).
  Its title and its sessions carry *On <host>*. Sessions of different machines
  never share a list. Recent projects keep the machine with the folder. The TUI
  is connected to one machine and folder at a time.

- **Over SSH, nothing has to be switched on to join (M6).** SSH access to the
  machine already grants everything the user there can do, so no share switch
  guards a session from it. A session a TUI there holds is joined as ADR-0063
  H8 joins one: the lease names the holder, its token file is read on the
  remote, and the client reaches the holder's loopback port through a forward.
  The holder keeps the lease. H8's limits stay: a daemon with the client's
  contract is joined. A session held by a VS Code window, by a holder that does
  not say how to reach it, or by a daemon with another contract shows read-only
  with its reason. VS Code is covered later. Through the relay, a session is
  reachable only from a phone paired with that computer (ADR-0088).

- **A TUI keeps its run (M7).** Quitting a TUI while a run is live asks *Keep
  running in the background, or stop the run?*, with keep as the default. A
  terminal that goes away (a closed tab, a dropped SSH connection, a hangup)
  always keeps the run going. The TUI's daemon outlives the TUI, and a later
  `ordewell tui` in that folder rejoins that daemon and its session.

- **Two clients see one session (M8).** With two machines on one session, five
  gaps that exist today close in the first release: (a) presence, who is
  connected; (b) a queued prompt for the planner shows on every client; (c)
  Stop on one client no longer drops another client's queued prompts; (d) a
  plan edit made against an outdated plan is refused and the newer plan shown,
  with no merging of edits; (e) a settings change reaches every client.

- **The machine doing the work shows who controls it (M9).** Its Sessions
  sidebar and chat header show *Controlled from <machine> · N connected*. A list
  of connected machines offers Disconnect, and its text says that removing that
  machine's SSH key is what locks it out. Each planner message, approval and
  plan edit is labelled with the machine it came from, in the chat and in the
  run's record. Access levels per machine or phone (#381) are not in the
  relay's first version.

- **No button in a remote window acts on this machine (M10).** Actions that act
  on "this computer" run on the remote over SSH: the terminal, a runner's
  sign-in in that terminal, Restart (which restarts the remote's daemon), and
  Open in editor, through VS Code's or Cursor's remote mode. Actions that only
  make sense locally, such as Reveal in Finder, are hidden. Three effects stay
  on this machine, as they are today: a web link the person clicks opens in
  this machine's browser, copy and paste use this machine's clipboard, and
  notifications show here. Today the terminal, Open in editor and Restart daemon
  would act on the local machine from any window.

- **Every platform both ways (M11).** macOS, Linux and Windows can each be a
  remote, connected to from any of the three. A Windows remote is labelled
  preview until the owner verifies it.

- **Names (M12).** *Connect to a machine…*, beside Open folder. *Control from
  another machine*, which shows how to turn SSH on for this computer and how to
  join from the other one. *On <host>*. *Controlled from <machine> · N
  connected*. `ordewell tui --ssh <host> <path>` and `/remote` in the TUI.

- **A setup helper does the user's side only (M13).** As its own step, a helper
  creates an SSH key if there is none, copies it to the other machine with the
  password typed into `ssh`'s own prompt in a terminal, saves the host alias and
  tests the connection. For turning SSH on at the other machine and for
  networking it shows steps and takes no action. *Set up a new machine…* is
  offered in *Connect to a machine…* from the Welcome window and from the
  project menu of a window on this computer; a remote window's Connect dialog
  leaves it out, since the helper runs programs here (M10).

## Two clients on one session

What the code does today, and where each gap closes. All five already show
when a TUI and the desktop app share a session on one machine.

| Gap | Today | Where it changes |
|---|---|---|
| (a) Presence | `OrchestratorPool` keeps an anonymous set of sockets per session, and `ws/stream.ts` reads only `workspace` from the upgrade; the subprotocol carries the token and no identity. The `surface` a planner message names (`'tui'`, `'desktop'`) reaches only `UserSurface`, in memory, for the planner's prompt. | The socket upgrade names the client and its machine, the pool keeps it per socket, and a presence frame in `daemonContract.ts` goes to every socket of the session. |
| (b) Queued prompts | A *queued prompt* is held by each surface (`promptHold.ts`, kept by `ConversationViewHost` and by the TUI's `queuedPrompts`) and posted only to its own view. A message that reaches the daemon mid-turn waits in `PlanTurns` as a `pendingTurn`, saved but not announced. | The queue every client sees is announced in a frame, so a prompt held on one client is drawn on all. |
| (c) Stop | Stop gives the stopping client's held prompts back to its input. Another client's held prompts survive, and that client sends them as a new turn once it sees the turn end (`DaemonHost`'s release, the TUI's `drainQueue`). In the daemon, `PlanTurns.stopQueued` drops every user message still waiting, whichever client sent it. The waiting supervisor wake-ups go too only when the turn is still waiting at the planner gate or for a slot. A paused planner's Stop (`dropPause`) drops the waiting user messages too. | A Stop on one client stops the turn and leaves another client's queued prompts and waiting messages queued. |
| (d) Plan edits | The task and card-edit routes in `routes/plans.ts` carry no plan revision; `PlanEditor` applies the last write per field. It has guards, such as `requireUnstarted`, the refusal to retarget a live task and some refused removals, but none checks whether the client's plan is stale. | The plan carries a revision, a client sends the one it edited, and a stale edit is refused with the newer plan, through the `mutate` seam. |
| (e) Settings | `PATCH /api/settings` and `updateRunSettings` emit no frame; only `accounts_changed` exists. Some clients write the settings file themselves (the TUI's and the CLI's `setAutonomousMode`), and one machine can run several daemons. The TUI watches the file (`SettingsService.watch`), which works on one machine only. The desktop re-reads on window focus. Some settings are not in that file. A `PATCH` puts an env change (the parallel limit, a provider key, the default planner choice a new session starts from) in that daemon's `process.env`; a planner change named with a session the daemon holds is that session's, saved with its plan ([ADR-0085](../planner/0085-each-session-plans-with-its-own-planner-choice.md)). Of the env changes the daemon saves provider keys, endpoints and web-search settings, the default planner choice and Parallel tasks, to `~/.ordewell/.env`; a pick made over a remote link is saved on the machine the daemon runs on. A switch sent with `persist: false` (the shell's one-off `AI_PROVIDER` from `ordewell plan`) is not saved. | Each daemon sends its clients a settings frame after every settings write it takes, env changes included. It also sends one when the settings file changes under it (`SettingsService.watch`). An env-held setting lives in one daemon's process, so the watch does not carry it to another daemon on that machine (question 19). |

No planner message, approval or plan edit records which client or machine it
came from today: a `ConversationMessage` has a `role`, a `PendingPlanTurn` a
`source` of user or supervisor, and an `ExecutionRecord` an `ExecutionActor`
kind. M9's labels add the machine to each, carried from the route as `surface`
is carried now.

## Where it changes, in order

The work lands in slices on `feature/remote-control`, each one usable on its
own, in this order.

1. **Connect from the desktop app.** *Connect to a machine…* on the Welcome
   window beside Open folder. An SSH layer in main runs `ssh`, finds the remote
   `ordewell`, starts its shared daemon if needed, reads its token and opens the
   forward. The daemon manager (`packages/desktop/src/main/daemon/`) gains a
   remote daemon per window beside its local one, with H3's handshake and M4's
   update command on a mismatch. `WindowManager` keys a window by machine and
   folder, the title carries *On <host>*, and `RecentsStore` keeps the machine.
   In a remote window, `DaemonProxy` sends every route to the remote daemon,
   files and git included, since the folder is there.
2. **Two clients on one session.** Gaps (b) to (e) of the table above, in
   `PlanTurns`, the queue in `packages/ui` and the TUI reducer, `PlanEditor`
   and the plan routes, and the pool's settings frame, sent after each settings
   write and on a change to the settings file.
3. **Presence and labels.** Gap (a), *Controlled from <machine> · N connected*
   in the Sessions sidebar and the chat header, the connected machines list with
   Disconnect, and the machine on each planner message, approval and plan edit
   in the chat and the run's record.
4. **The TUI keeps running.** In `packages/cli/src/tui/index.ts`, the TUI's
   daemon starts so that it outlives the TUI, the quit asks M7's question, and
   `shutdown` no longer stops the daemon on a hangup or on keep. A later
   `ordewell tui` in the folder finds and rejoins it.
   [ADR-0049](../isolation/0049-a-session-has-one-live-host.md) is rewritten
   where it says the private daemon per TUI stays as it is.
   [ADR-0063](0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md)
   keeps moving that daemon onto the shared one out of scope.
5. **Join live remote sessions.** ADR-0063 H8's join (`HolderConnections` in
   `packages/desktop/src/main/daemon/holders.ts`) reads the lease and the
   holder's token on the remote and reaches the holder through a forward.
6. **Remote buttons.** `TerminalHost` and `TerminalChannel` start the terminal
   on the remote over SSH, sign-ins included; Restart restarts the remote's
   daemon; `Shell.openInEditor` opens VS Code's or Cursor's remote mode; Reveal
   and other local-only actions are hidden in a remote window.
7. **`ordewell tui --ssh <host> <path>` and `/remote`.**
8. **The setup helper**, and *Control from another machine*.
9. **Windows remotes**, labelled preview.
10. **Docs and SECURITY.md** (see [What SECURITY.md will
    say](#what-securitymd-will-say)), and the glossary terms in CONTEXT.md.

Then a review of the whole branch, the merge into `main`, and 0.16.0.

## What it does not change

- The daemon binds loopback only, and admission is unchanged. Ordewell opens no
  port to the network and runs no server.
- The session lease: one live host per session, on the machine doing the work.
  No lock spans machines.
- The token boundary of
  [ADR-0063](0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md)
  H4: the desktop renderer never holds a token, local or remote. Main holds the
  remote daemon's token as it holds the local one.
- The local desktop app's own daemon still stops with the app when the app owns
  it (ADR-0063's rejected detached daemon). A remote's shared daemon and a
  TUI's daemon outlive the client that started them, as a daemon a CLI command
  starts does today.
- Which daemon a local window uses, and which one a TUI uses when no earlier TUI
  left one in the folder. M7 and M8 do change local use, with no remote
  configured: a TUI's quit and hangup, and Stop, queued prompts, stale
  plan edits and settings on one machine.
- The VS Code extension.

## What SECURITY.md will say

Slice 10 rewrites the item on the local API server for 0.16.0. Its substance:

- The daemon still binds `127.0.0.1` and admits only a request with the token,
  loopback in `Host` and no `Origin`. Anything that makes it reachable off-host
  by another route stays in scope.
- Another machine reaches it only through SSH, set up by the user with their
  own keys. Whoever can log in as you over SSH can drive Ordewell as you, as
  they can already run anything as you; Ordewell adds no access of its own and
  never handles a password.
- Disconnect in the connected machines list ends a connection, but does not
  lock a machine out. Removing its SSH key does.
- A way for a remote window, or what a remote session shows in it, to make the
  local machine run or open something is in scope (M10). A web link the person
  clicks, copy and paste, and notifications are not.
- The relay has its own section (ADR-0088).

## Not yet built

- **Joining from `ordewell tui --ssh` (M6).** The TUI drives the remote's shared
  daemon only, so it cannot open a session that another host there holds, a plain
  TUI's included. Only the desktop app joins one. To use a TUI's session from
  both machines, the TUI there runs on the shared daemon (`ordewell web
  --daemon`, then `ordewell tui --port 3742`).
- **Keeping a run on Windows (M7).** There the TUI's daemon stays in the TUI's
  console and stops with the TUI, with no rejoin. Quitting during a run asks
  whether to stop it, with staying as the default, and says `/resume-run`
  picks up what was cut off once the plan is open again.
- **Env-held settings across daemons** (question 19 below).

## The questions the code answered

The decisions above left these open.

1. **`Host` through a forward.** The client writes the remote daemon's port into
   `Host`. Admission and the daemon are unchanged.
2. **How the client learns the remote's port, contract and token.** One script
   over SSH runs `ordewell web --daemon --port 3742`, which starts the shared
   daemon only if none answers, and reads that port's token file; a Windows
   remote is asked the same in PowerShell. The contract comes from
   `GET /api/server` through the forward. The remote's `ORDEWELL_PORT` is not
   read.
3. **Reading a held session's lease and holder token on the remote.** Both are
   read over `ssh`, in one command. There is no new daemon route, and no daemon
   reads another's token.
4. **How a later `ordewell tui` finds the daemon an earlier one left.** It scans
   the folder's live leases for a TUI's daemon whose TUI is gone and that
   answers as the lease's process with the same contract; one with a live run
   wins, then the newest. A second TUI started while the first still runs starts
   its own daemon. A TUI that rejoins claims the daemon in
   `~/.ordewell/server-<port>.tui` before using it, and the claim is exclusive:
   a TUI that finds it held by a live process starts its own daemon.
5. **When a kept TUI daemon stops.** By itself, once nothing uses it: no run or
   planner turn under way, no TUI at it and no socket following it. The lease
   keeps naming the first TUI's pid. Only a TUI that started or rejoined the
   daemon asks M7's question.
6. **What `ordewell tui --ssh` runs.** The local TUI drives the remote daemon.
   The folder, skills, settings, keys and autonomy level are the remote's; the
   mouse choice, clipboard and browser links stay local. `/login` names the
   command to run there over `ssh -t`, and `/update` updates neither machine.
7. **What `/remote` does.** It connects to nothing. It shows how to turn SSH on
   and connect from the other machine, and the connected machines while there are
   any.
8. **Detecting a prompt.** `ssh` runs with `BatchMode=yes`, and its stderr says
   why it failed. An unknown host key or *Permission denied* is reported as
   something to answer by connecting once from a terminal; a changed host key is
   reported apart.
9. **What names a machine.** The computer's host name without `.local`, with
   control and direction characters stripped and cut at 64, shown as the client
   sends it. A random id in `~/.ordewell/machine-id` tells two machines of one
   name apart.
10. **What Disconnect closes.** That machine's sockets, not its SSH session. The
    client does not reconnect by itself: Reconnect in the desktop app, opening
    the session in a TUI, sending a message or starting a run does.
11. **Which settings a remote window shows.** Whatever its daemon holds is the
    remote's, since the window's calls go there. This app's own preferences stay
    this app's. The Settings view adds nothing to the window's *On <host>* badge
    to tell them apart.
12. **Choosing a remote folder.** From a listing over SSH, or a typed path with
    `~` read as the remote home. The folder opens by the real path the remote
    gives.
13. **Open in editor with a custom editor.** A configured `code`,
    `code-insiders` or `cursor` is used; with none configured, VS Code or else
    Cursor, whichever is installed. Any other command hides the action. A
    program chosen in Settings' *Open files with* is used when it is VS Code or
    Cursor and is still installed; any other leaves it to whichever of the two
    is, which the action and Settings name.
14. **The terminal on the remote.** `ssh -t` into a login shell in the window's
    folder, or in a stopped task's worktree as the remote's daemon names it; on a
    Windows remote, sshd's `DefaultShell`, else `cmd`. A sign-in runs under the
    folder's direnv variables where direnv allows them and does not read
    `.ordewell/env`; on Windows it reads neither.
15. **Testing the SSH seam.** Tests stand in for `ssh` and run the remote scripts
    in real local shells, PowerShell included. A real `sshd` is run by hand only.
16. **A runner sign-in from a remote window.** No forward: the agent's login runs
    in its form for a browser elsewhere (a manifest's `remoteLoginArgs`, such as
    a device code for Codex and Grok Build), and `tui --ssh` names that same
    command.
17. **What a TUI shows.** The line, the connected machines list, Disconnect and
    the machine labels.
18. **A remote newer than the client.** The message names both versions and says
    which side to update: the client when the remote's contract is newer,
    Ordewell there when it is older, and `ordewell stop --server` when only the
    running daemon there is behind its installed Ordewell.
19. **Env-held settings across daemons.** They do not reach another daemon. The
    parallel limit, provider keys and the default planner choice change in the
    daemon that took the write, and its clients hear of it; another daemon on
    that machine and that daemon's clients do not. A session's own planner
    choice is saved with its plan (ADR-0085), so whichever daemon opens the
    session next plans with it. The `settings_changed` frame carries an optional
    list of changed setting and environment key names, without values, so clients
    can distinguish planner/default saves from credential or endpoint changes;
    older daemons omit it and clients retain their full-refresh behaviour.

## Out of scope

Later steps, each to get its own GitHub issue:

- The relay and the iOS app, which
  [ADR-0088](0088-phones-reach-a-computer-through-an-end-to-end-encrypted-relay.md)
  decides and which come before VS Code.
- Sending a session to another machine.
- VS Code as a surface for remote control, after the relay and the iOS app.
- Turning SSH on for this computer from Ordewell.
- Tailscale setup.
- Access levels per machine or phone (#381).
- Verifying Windows remotes, which lifts the preview label.

## Considered options

- **One session list mixing local and remote sessions.** Rejected: it is
  unclear which machine a change acts on. A remote folder is a window of its
  own (M5).
- **A share switch required over SSH.** Rejected: SSH access already grants
  everything the user can do on that machine, so a switch would guard nothing.
  Through the relay, nothing is reachable until a phone is paired (ADR-0088).
- **Ordewell handling passwords or SSH prompts itself.** Rejected: a password
  field and a prompt parser are security surface Ordewell does not need. The
  system's `ssh` and its own prompt in a terminal do this (M2, M13).
- **Moving every TUI onto the shared daemon.** Rejected: it reverses
  [ADR-0049](../isolation/0049-a-session-has-one-live-host.md) and
  [ADR-0063](0063-the-desktop-app-is-an-electron-client-of-the-shared-daemon.md),
  which keep the private daemon per TUI, and changes which daemon every TUI
  uses, remote or not.
  The TUI's own daemon outlives it instead (M7).
- **A relay first.** Rejected: it is a server to run and secure before anything
  works. SSH needs no server from Ordewell.

## History

- 2026-12-07 — accepted.
- 2026-12-07 — built in part on `feature/remote-control`; its open questions
  answered and what is not built listed.
- 2026-12-11 — the project menu's *Connect to a machine…* offers the setup
  helper too, in every window on this computer (M13), where 0.16.2 kept it to
  the Welcome window.
- 2026-12-14 — the planner choice a settings write changes is the default a new
  session starts from, or the session's own when the write names a session the
  daemon holds (ADR-0085).
- 2026-12-18 — groundwork for the relay and the iOS app: every row of
  `DAEMON_ROUTES` marks whether a phone may call it (`phone`), and the daemon
  refuses a phone-origin request to a computer-only or unmarked route with a
  403. Computer-only: runner accounts (add, rename, remove, login), container
  settings, stopping the daemon, and later pairing and updates; the settings
  update is judged by its keys, a credential key refusing it whole. The phone
  flag is set in process by the relay link alone (`markPhoneOrigin`), never by a
  header, query or body.
- 2026-12-18 — the relay and the iOS app are decided (ADR-0088) and come before
  VS Code as a remote surface; access levels are #381.
- 2026-12-21 — installing or updating Ordewell over SSH (M4, #374): only after
  the person confirms in the surface, Ordewell runs exactly the command it
  shows (the install, or `ordewell update` on a mismatch) over `ssh` in
  BatchMode, shows its output, then connects again. It never asks for or
  stores a password, never uses `sudo` itself, and stops with the shown
  command if anything fails. Windows remotes take the npm install and
  `ordewell update` through PowerShell, unverified like the rest of them (#382).
- 2026-12-21 — the desktop connect dialog and `ordewell tui --ssh` offer that
  install or update after the person confirms (#374, second part); a Windows
  host's confirm says it may need checking.
- 2026-12-23 — *Open files with* in the desktop's Settings, and what it means in
  a window on another machine (answer 13 of the questions the code answered).
- 2026-12-24: what a phone may start and set. A route that starts a session is
  marked `in-project`: a phone may call it only for a folder this computer has
  a saved session in, named exactly as `workspaces.projects` lists it, so not a
  link to one, a folder inside one or another spelling. Only the daemon that
  holds the relay link judges it, and it never hands such a request to another
  daemon, which would take the phone for a local client. A saved session is what
  counts, since only the daemon writes one: a phone cannot make a folder a
  project, nor name a project's own `.ordewell` or `.git` as a workspace, which
  would let the file routes write one. A phone starts each session id once; a second start is refused with
  `session_exists`. Accounts and container settings are computer-only to read
  too, and of the run settings a phone may not turn on the claude.ai connectors
  of the user's account. `DAEMON_CONTRACT` is 13.
