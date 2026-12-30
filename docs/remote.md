# Remote control

Work on one machine from another over SSH. The session stays on the machine
whose folder it works in. If the machine you connect from sleeps or
disconnects, the run goes on.

Ordewell uses your own `ssh`, with your keys and `~/.ssh/config`. It never asks
for or stores a password. There is no Ordewell server in between.

To set up a server that stays on, see [Run Ordewell on a small server](server.md).

## Before you start

- Ordewell is installed on both machines, in the same version.
  On macOS and Linux: `curl -fsSL https://ordewell.ai/install.sh | sh`.
  On Windows: `npm install -g ordewell`. The desktop app and
  `ordewell tui --ssh` can run it for you ([below](#install-or-update-from-here)).
- `ssh <host>` works from your computer without asking anything: no password, no
  passphrase prompt, no host key question. Run it once in a terminal to accept
  the host key. Use a key, and `ssh-add` it if it has a passphrase.
- Never open SSH to the internet. Use the same network, or a VPN such as
  Tailscale ([how to set it up](#reach-a-machine-with-tailscale)).

## Connect from the desktop app

1. On the Welcome window, choose **Connect to a machine…**. In a project
   window, it is also in the project menu at the top left.
2. Pick a machine from the list (machines you connected to before and the
   aliases in `~/.ssh/config`), or type `user@host` in **Host** and choose
   **Connect**.
3. Browse to the folder, or type its path in **Folder** and choose **Go**. Then
   choose **Open this folder**. A folder that is a Git repository has a Git
   folder icon. Folders whose names start with a dot are not listed: type the
   path to reach one.

The folder opens in a window of its own, marked **On \<host>**. Its sessions,
plans, files and git are that machine's. Recent projects keep the machine with
the folder.

In that window, buttons act on that machine:

- The terminal opens there.
- A runner's sign-in runs in that terminal. It does not read the folder's
  `.ordewell/env`.
- **Open in VS Code** or **Open in Cursor** uses the editor's SSH mode. Other
  editors are not offered.
- **Restart daemon** restarts Ordewell's server there. It shows only when a
  restart would help, and is refused while work is running there.
- **Reveal in Finder** and the like are hidden.

Links you click, copy and paste, and notifications stay on your computer.
**Open folder…** still opens a folder on your computer.

If the connection drops, the window says **Not connected to \<host>**. Choose
**Reconnect**. Closing the window or quitting the app stops nothing there.

## Connect from the terminal

```bash
ordewell tui --ssh <host> [path]
```

- With no path it opens your home folder there. A relative path starts from it.
- Do not write `~` unquoted: your shell turns it into your own home folder. On a
  Windows machine write `C:/path/to/project`.
- The header reads `On <host> · <folder>`.
- `/sessions` opens a session there. `/refresh` connects again after a drop.
- Quitting leaves Ordewell running there.
- `/login` and `/update` only tell you what to run.
- `--port` and `--workspace` do not go with `--ssh`.

## Install or update from here

If Ordewell is not on the other machine, or is a version this one cannot drive,
the error offers **Install Ordewell on \<host>** or **Update Ordewell on
\<host>** in the desktop app, and the same question in `ordewell tui --ssh`.
Either shows the host and the exact command first, and runs it over your ssh
only after you say yes. You see its output as it prints, and Ordewell connects
when it finishes. If it fails, the error keeps the command to run on the machine
yourself. Nothing here asks for a password or uses `sudo`, so a machine that
needs one is installed by hand. A Windows machine may need checking.

## Reach a machine with Tailscale

Use this when the two machines are not on the same network. Tailscale puts them
on a private network of your own, where each has a name. It is a separate
product with its own account. Ordewell does not install it or change its
settings.

1. **Install it on both machines.**
   - macOS: the app from
     [tailscale.com/download](https://tailscale.com/download). Open it and allow
     the VPN when macOS asks.
   - Windows: the installer from the same page.
   - Linux: `curl -fsSL https://tailscale.com/install.sh | sh`
2. **Sign in on both with the same account.** On macOS and Windows, choose
   **Log in** from the Tailscale icon in the menu bar or system tray. On Linux,
   run `sudo tailscale up` and open the link it prints.
3. **Turn SSH on** at the machine that does the work. `/remote` in its terminal
   UI shows the steps. Tailscale connects the machines, but logging in is still
   ordinary SSH with your key.
4. **Find that machine's name** in the
   [Machines list](https://console.tailscale.com/admin/machines), such as
   `studio`.
5. **Try it** from the other machine: `ssh you@studio`, where `you` is your user
   name on `studio`, not your Tailscale account. Accept the host key. If it asks
   for a password, [set up a key](#set-up-a-new-machine) with the same
   `you@studio`.

Then use `you@studio` as the host in Ordewell. It hands the name to your `ssh`,
so whatever works there works here. If `~/.ssh/config` has a `Host studio`, its
settings apply.

If it does not connect, run these on the machine you connect from:

| Check | If it fails |
| --- | --- |
| `tailscale status` lists the other machine, and not as offline | Wake it, open Tailscale there, and check that both use the same account. A sign-in expires, after 180 days by default: sign in again. |
| `tailscale ping studio` gets a `pong` | Update Tailscale on both. Check their firewalls and, on a network someone else runs, its access rules. |
| `ssh you@studio` finds the name | Turn on MagicDNS on the [DNS page](https://console.tailscale.com/admin/dns), or use the machine's `100.x.y.z` address. A machine shared from another account needs its full name, ending in `.ts.net`. |
| `ssh you@studio` is not refused and does not time out | Turn SSH on there, and let port 22 through its firewall. |

On a Mac, the `tailscale` command needs one more step: in the app, **Settings**,
**CLI integration**. With the App Store version, use
`/Applications/Tailscale.app/Contents/MacOS/Tailscale` instead.

## Set up a new machine

For a machine you cannot SSH into without a password yet, the desktop app can
set up your side. In **Connect to a machine…**, on the Welcome window or in the
project menu, choose **Set up a new machine…**. A window on another machine
does not offer it, since the setup runs on this computer.

First turn SSH on at the other machine yourself. The dialog shows the steps.
Then enter the **Machine** (`user@host`) and a **Short name**, and choose
**Continue**. Ordewell:

1. makes an SSH key if you have none,
2. copies the public key there (you type the password at `ssh`'s own prompt),
3. saves the short name in `~/.ssh/config`,
4. tests it, then offers **Connect**.

It changes nothing about the other machine's SSH service or your network.

## Control this session from another machine

On the machine doing the work, get the exact steps and commands:

- Desktop app: **More actions** (⋯) → **Control from another machine**, or the
  command palette.
- Terminal UI: `/remote`. Add `macos`, `linux` or `windows` for another
  system's steps.

Which sessions the other machine can use:

| The session runs in | Desktop app, remote window | `ordewell tui --ssh` |
| --- | --- | --- |
| The shared server: the desktop app, or `ordewell tui --port 3742` | Yes | Yes |
| A plain `ordewell tui` (its own server) | Yes | No |
| VS Code | Read-only | No |

In a remote window, such a session is listed as **Held by TUI (pid N)**. Open it
to join. Nothing has to be switched on. If the holder exits, choose
**Continue here**.

If the desktop app on the working machine started its own server, keep the app
open. That server stops when the app quits.

## Use one session from two machines

Both can chat, edit the plan and run it at the same time.

On the machine doing the work:

- The Sessions list and the top of the chat read
  **Controlled from \<machine> · N connected**.
- In the desktop app, choose that line for the list of connected machines. In the
  terminal UI, `/remote` shows it as **Connected now**.
- **Disconnect** closes that machine's connection. Anyone who can SSH in can
  connect again. To lock a machine out, remove its SSH key.

A disconnected window or terminal says **Disconnected on \<name>** and stays
disconnected until you act there.

What both machines see:

- A planner message from another machine is marked **from \<machine>**. Its plan
  edits and approval answers get a line of their own.
- Queued planner messages show everywhere. Anyone can remove one (× in the app,
  ctrl-r in the terminal UI). Stop takes back only your own.
- An edit made on an outdated plan is refused: *Not saved: the plan changed
  since you opened it. Here is the newer plan.* Edits are not merged.
- A settings change reaches every connected client.

A machine's name is its host name, as that machine reports it.

## A terminal UI run keeps going

On macOS and Linux, a run in `ordewell tui` does not need the terminal.

- Quitting during a run asks **Keep running in the background, or stop the
  run?** Keep is the default.
- A closed tab or a dropped SSH session always keeps the run.
- Run `ordewell tui` in the same folder to get back to it.
- The background server exits by itself once nothing is running and nobody is
  connected.

With no work running, quitting stops that server as before. This includes a run
that only waits for your answer.

On Windows, closing the terminal UI stops the run: quitting asks first. Open
the plan again and `/resume-run` picks up what was cut off. On a Linux system that kills
your processes at logout (`KillUserProcesses=yes`), logging out ends it too.

## Windows machines (preview)

You can connect to a Windows machine over its OpenSSH Server. It is marked
**(preview)** because it has not been verified on a real Windows machine yet.

- Install Ordewell there with `npm install -g ordewell`.
- The terminal opens in the SSH server's default shell, or `cmd`.
- A sign-in reads neither direnv nor `.ordewell/env`.
- If Ordewell cannot start its server over SSH, run `ordewell web --daemon`
  there, then connect again.

## Limits

- Ordewell is installed or updated over SSH only when you confirm it, with
  your ssh and no password or `sudo`.
- SSH must work. The relay is for phones alone: see [Phone control](phone.md).
- Ordewell connects to the server on port 3742 there, whatever that machine's
  `ORDEWELL_PORT` says.
- The VS Code extension cannot connect to another machine.
- A session cannot be moved to another machine.
- Nothing reconnects by itself after a dropped connection.

See [SECURITY.md](../SECURITY.md#remote-control-over-ssh) for what this gives
access to.
