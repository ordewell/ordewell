# Run Ordewell on a small server

Your coding agents keep working while your computer is off. You follow and steer
them from the iPhone app, or from the desktop app.

The commands are for a fresh Ubuntu 24.04 server. Other Linux systems may need
changes. `SERVER` is the server's address and `server-name` is its Tailscale name.

## 1. Pick a server

Use a server that does nothing else. Start with 2 CPUs, 4 GB of memory and
20 GB of disk. Claude Code asks for at least 4 GB. Every running task has its
own agent and runs your project's build and tests, so take more for large
projects or many tasks at once.

## 2. Make a user that is not root

Log in from your computer with an SSH key: `ssh root@SERVER`. Then, as root:

```bash
apt update
apt install -y git curl bubblewrap apparmor-profiles
install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict
apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
adduser --disabled-password --gecos "" dev
install -d -m 700 -o dev -g dev /home/dev/.ssh
install -m 600 -o dev -g dev /root/.ssh/authorized_keys /home/dev/.ssh/authorized_keys
loginctl enable-linger dev
```

- `dev` has no password and no `sudo`. Do system work as root.
- The `bubblewrap` lines let [sandboxes start](troubleshooting.md#codex-sandbox-unavailable-on-this-host).
- `enable-linger` lets `dev`'s services run when nobody is logged in, and start
  after a restart.
- If your server logs you in as another user instead of root, run `sudo -i`
  first and copy that user's `authorized_keys`.

## 3. Close the server to the internet

Reach it over [Tailscale](remote.md#reach-a-machine-with-tailscale), a private
network of your own. Install Tailscale on your computer too. As root on the
server:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up
```

Open the link it prints and sign in. In the Tailscale
[Machines list](https://console.tailscale.com/admin/machines), find the server's
name. You can also turn off key expiry for it there, so it does not drop out
when the sign-in expires.

From your computer, check that `ssh dev@server-name` works. **Do not go on until
it does**, or you can lock yourself out. Then, as root on the server:

```bash
echo 'PasswordAuthentication no' > /etc/ssh/sshd_config.d/00-keys-only.conf
systemctl reload ssh
apt install -y ufw
ufw allow in on tailscale0
ufw enable
```

`ufw enable` asks you to confirm: answer `y`. Now SSH answers only over
Tailscale. From here on, log in with `ssh dev@server-name`.

Without Tailscale, keep the two `keys-only` lines and use an SSH key, never a
password. Then SSH stays open to whoever can reach the server, so let your
server's firewall admit only your own address.

Never open port 3742, Ordewell's port, to the internet. Ordewell listens on
`127.0.0.1` only and needs no open port.

## 4. Install Ordewell and a coding agent

Log in as `dev`: `ssh dev@server-name`. Do not use `su`, which leaves
`systemctl --user` unable to work.

```bash
curl -fsSL https://ordewell.ai/install.sh | sh
curl -fsSL https://claude.ai/install.sh | bash
```

Log out and log in again, so that both commands are found. Then sign in:

```bash
claude auth login
```

It prints a link. Open it on your own computer, sign in, and paste the code the
page shows into the server's terminal.

To use [Codex](https://learn.chatgpt.com/docs/codex/cli) instead:

```bash
curl -fsSL https://chatgpt.com/codex/install.sh | sh
codex login --device-auth
```

It prints a link and a one-time code to enter there. Device code sign-in may
have to be turned on in your
[ChatGPT security settings](https://learn.chatgpt.com/docs/auth) first.
[Other agents](planners-and-runners.md#supported-agents) work too.

## 5. Clone your project

As `dev`:

```bash
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
git clone https://github.com/you/project.git
```

For a private repository, give the server a key of its own that reaches only
that repository. Run `ssh-keygen -t ed25519` with no passphrase, add
`~/.ssh/id_ed25519.pub` to the repository as a deploy key, and clone with
`git clone git@github.com:you/project.git`. Allow write access only if the
server should push.

## 6. Keep Ordewell running

As `dev`, make a service that runs Ordewell's server:

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/ordewell.service <<'EOF'
[Unit]
Description=Ordewell server

[Service]
ExecStart=%h/.local/bin/ordewell web
Restart=on-failure

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now ordewell
systemctl --user status ordewell
```

The status says `active (running)`. It now stays up after you log out and starts
again when the server restarts. Its log: `journalctl --user -u ordewell`.

Open your project once and send it a first goal. A phone can only work in a
folder that already has a session:

```bash
cd ~/project
ordewell tui --port 3742
```

`--port 3742` joins the service. Without it, the terminal starts a server of its
own. Quit with ctrl-c.

## 7. Pair your iPhone

Install [Ordewell from the App Store](https://apps.apple.com/app/id6852482132).
As `dev`:

```bash
ordewell pair
```

The first time, it asks to turn Remote access on. Answer yes. Then, in the app,
choose **Pair a computer** and scan the code. If the code does not fit your
terminal window, or you have no camera at hand, type the twelve characters shown
under it. The phone does not need Tailscale: it and the server both connect out
to [Ordewell's relay](phone.md#what-the-relay-can-and-cannot-see), and messages
between them are end-to-end encrypted.

From the phone you can:

- start a session in your project with a new goal, and chat with the planner,
- run the plan, follow the tasks and answer what they ask,
- change run settings and merge the result,
- send photos and PDFs,
- with notifications on, hear when an agent waits for you or a run ends.

Signing in to agents, adding keys and cloning another project stay on the
server. See [Phone control](phone.md#what-a-paired-phone-can-do).

## 8. Connect from the desktop app

On your computer, choose **Connect to a machine…**, type `dev@server-name` and
open the project folder. From a terminal:

```bash
ordewell tui --ssh dev@server-name project
```

Both ends need the same Ordewell version. See [Remote control](remote.md). Use
this to read diffs in full and to push the finished work.

## 9. Keep it updated

As `dev`, when nothing is running, because the restart stops running work:

```bash
ordewell update
systemctl --user restart ordewell
claude update
```

For Codex, run `codex update`. As root, now and then:

```bash
apt update
apt upgrade
```

Restart the server when the upgrade asks for it. Ordewell starts again by itself.

## What it can reach, and how to be careful

An agent working on a task runs as `dev`. It can read and change everything
`dev` can: every project there, the agents' own logins, the deploy key, any API
keys you saved, and Ordewell itself. It can reach the network. It cannot use
`sudo`. A paired phone has full control of the sessions. So:

- Keep the server for this alone. Put nothing on it that you would not give an
  agent: no personal files, no production keys.
- Give it narrow keys: a deploy key per repository, and API keys with a spending
  limit.
- Stay on **Guarded** for code you do not trust, and read a plan before you run
  it. See [what a task's agent can reach](../SECURITY.md#what-a-tasks-agent-can-reach).
- Never open SSH or port 3742 to the internet.
- If you lose your phone, run `ordewell pair list` and
  `ordewell pair remove <id>` on the server. `ordewell pair off` turns Remote
  access off.
- To stop Ordewell, run `systemctl --user stop ordewell`.
