<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/logo-dark.png">
    <img src="assets/readme/logo-light.png" width="380" alt="Ordewell">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.id.md">Bahasa Indonesia</a> · <a href="README.bn.md">বাংলা</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.pl.md">Polski</a>
</p>

<p align="center">
  <a href="https://ordewell.ai"><strong>Website</strong></a> ·
  <a href="https://ordewell.ai/docs">Documentation</a> ·
  <a href="https://ordewell.ai/news">News</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/ordewell/ordewell/stargazers"><img src="https://img.shields.io/github/stars/ordewell/ordewell?style=flat" alt="GitHub stars"></a>
  <a href="https://glama.ai/mcp/servers/ordewell/ordewell"><img src="https://glama.ai/mcp/servers/ordewell/ordewell/badges/score.svg" alt="Ordewell MCP server on Glama"></a>
</p>

<p align="center">
  Ordewell is an open source agent orchestrator for your desktop, terminal and
  VS Code. Give it one big goal: a planner splits it into a plan, and Claude Code,
  Codex and other coding agents work on the parts in parallel, each code task in
  its own git worktree. You review and merge the result.
</p>

<p align="center">
  Edit the plan, give each task its own agent, or hand a big task to a planner of
  its own.
</p>

<p align="center">
  <a href="https://ordewell.ai/terminal#watch"><img src="assets/readme/hero-plan-to-run.webp" width="800" alt="Ordewell in the terminal: one goal becomes four tasks run by Claude Code, Codex and OpenCode at once; a failing check is fixed; the merged result is a finished web page."></a>
</p>

| Use it in | Install |
|---|---|
| Desktop app | [Download for macOS, Windows or Linux](https://ordewell.ai/download) |
| Terminal | `curl -fsSL https://ordewell.ai/install.sh \| sh` (macOS and Linux; on Windows, [use npm](#install-the-terminal-app)) |
| VS Code | `code --install-extension ordewell.ordewell` |
| Nix / NixOS | `nix profile install github:ordewell/ordewell` — [desktop app and CLI](#nix-and-nixos) |
| iPhone | [App Store](https://apps.apple.com/app/id6852482132): follow and steer the agents on your own computer |

**You need** a coding agent you already use, such as Claude Code or Codex,
installed and signed in, or a provider API key. No Ordewell account or key.

No coding agent yet? `npx ordewell demo` plays a full Ordewell run in your terminal, no agent or sign-in needed.

## What happens on your first run

1. Open your project in Ordewell. It shows the coding agents it found and
   whether each is signed in; choose a planner and runners, then type a goal.
2. The planner reads your repository without changing it, asks what is vague and
   writes a plan: tasks with dependencies, each with its own agent and model.
3. You edit the plan, then run it. Independent tasks run side by side; in a git
   repository, each on its own branch in its own worktree.
4. A task passes only on evidence: its agent's report, or a script's clean exit.
   You read the diff, then merge the run into your branch or discard it.

Use it in the [desktop app](#download-the-desktop-app), the
[terminal](#install-the-terminal-app), [VS Code](#vs-code) or the command line.
All of them drive the same plans, runners and settings. See the
[published releases](https://github.com/ordewell/ordewell/releases) for the
versions you can install and their release notes.

## Why Ordewell

1. **A plan you can edit.** Change any task's prompt, dependencies, agent,
   model, effort or mode before it runs. The desktop app shows the plan as a
   list or as a graph.
2. **Every task picks its own agent.** Claude Code, Codex, OpenCode and 11
   more mix freely in one plan, and a signed-in agent needs no extra API key.
   See the [supported agents](docs/planners-and-runners.md#supported-agents).
3. **Parallel, without the pile-up.** Dependent tasks wait for the work they
   need, and a merge conflict gets a repair attempt before you are asked.
   Without a git repository, tasks share your folder.
4. **Done means evidence.** A clean exit with no report is a failure, and no
   second model decides. Check-and-fix loops repeat a check and its fix until
   it passes or reaches its round limit.
5. **Your call on autonomy.** By default you run the plan, answer
   checkpoints and merge. Turn on autorun, automatic merging and an Act
   supervisor, and it runs and merges on its own; a merge conflict leaves your
   tree untouched and waits for you.

## Features

<table>
  <tr><td><b>More than code</b></td><td>Plan read-only research, operations and consented scripts alongside code tasks.</td></tr>
  <tr><td><b>Run controls</b></td><td>Watch tasks live, review their reports and choose whether to automate execution or merging.</td></tr>
  <tr><td><b>Worktree isolation</b></td><td>Run code tasks in separate git worktrees, then review and merge their changes. A worktree keeps changes apart, not access: see <a href="SECURITY.md#what-a-tasks-agent-can-reach">what a task's agent can reach</a> and <a href="https://ordewell.ai/docs#isolation">isolation and handoff</a>.</td></tr>
  <tr><td><b>Usage limits</b></td><td>Tasks pause when an agent hits its account limit. Resume later or move unfinished work to another agent.</td></tr>
  <tr><td><b>Planner choices</b></td><td>Plan with a supported coding agent without an extra API key, or use an API provider. The planner reads your repository; changes run through tasks in the plan.</td></tr>
  <tr><td><b>Interfaces</b></td><td>Use the desktop app, terminal UI, VS Code extension, CLI or local API.</td></tr>
  <tr><td><b>Skills</b></td><td>Share your team's instructions in repository skills that the planner attaches to tasks across runners.</td></tr>
</table>

## Download the desktop app

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-own-plan-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-own-plan-light.webp">
    <img src="assets/readme/desktop-own-plan-light.webp" width="900" alt="The Ordewell desktop app with a plan of seven tasks, four of them running. The first task, Build the trail map, is opened and shows a plan of its own: four tasks on Claude Code, Codex and OpenCode, which pass one after another. It closes back into its card, and the whole plan has passed.">
  </picture>
  <br>
  <sub>A big task can have a planner of its own. Open it to see its plan.</sub>
</p>

Get the installer for your computer from [ordewell.ai/download](https://ordewell.ai/download),
or straight from the latest release:

| OS | Download |
|---|---|
| macOS, Apple silicon | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS, Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) or [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| Checksums | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

One-command install, Homebrew, winget, signing and updates are in the
[desktop guide](docs/desktop/README.md#install).

## Install the terminal app

```bash
# macOS and Linux: a standalone binary, no Node.js needed
curl -fsSL https://ordewell.ai/install.sh | sh

# Homebrew
brew install ordewell/tap/ordewell

# npm: Windows, Alpine Linux, or if you prefer it (Node.js 20.3 or newer)
npm install -g ordewell
```

`ordewell update` upgrades Ordewell however you installed it. To see the
installer's options, such as another folder or uninstalling, run
`curl -fsSL https://ordewell.ai/install.sh | sh -s -- --help`.

**On Windows**, install with npm. [Git for Windows](https://gitforwindows.org/)
is required. The terminal UI runs natively; its mouse and paste need Node.js
22.17 or newer. See the [platform notes](https://ordewell.ai/docs#platforms).

### Nix and NixOS

This repository includes a `flake.nix` that builds the desktop app (Electron)
and the terminal app (CLI and TUI) from source for `x86_64-linux` and
`aarch64-linux`.

```bash
# Install the desktop app (the default package)
nix profile install github:ordewell/ordewell
# or from a local checkout:
nix profile install .#ordewell-desktop

# Install the CLI/TUI instead:
nix profile install github:ordewell/ordewell#ordewell

# Launch the desktop app or run the CLI without installing:
nix run github:ordewell/ordewell
nix run github:ordewell/ordewell#ordewell -- demo
```

To add Ordewell to a NixOS configuration, add this repository as a flake input
and put the package in `environment.systemPackages`:

```nix
{
  inputs.ordewell.url = "github:ordewell/ordewell";

  outputs = { self, nixpkgs, ordewell, ... }:
    let system = "x86_64-linux"; # or aarch64-linux
    in {
      nixosConfigurations.your-host = nixpkgs.lib.nixosSystem {
        inherit system;
        modules = [
          ({ pkgs, ... }: {
            environment.systemPackages = [
              ordewell.packages.${system}.default # desktop app
              # or ordewell.packages.${system}.ordewell for the CLI/TUI
            ];
          })
        ];
      };
    };
}
```

The desktop package uses Electron from nixpkgs and includes the local daemon;
the CLI package bundles Node.js 22. Both put `bubblewrap` (`bwrap`) on `PATH`
for read-only task sandboxes. `ordewell update` cannot replace a Nix-managed
copy in the read-only store: update with `nix profile upgrade` or by updating
the flake input and rebuilding. On Wayland, launching the desktop app with
`NIXOS_OZONE_WL=1` enables the native Wayland backend.

### VS Code

Install Ordewell from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell).
In Cursor, Windsurf or VSCodium, get it from [Open VSX](https://open-vsx.org/extension/ordewell/ordewell).

### Requirements

A [supported coding agent](https://ordewell.ai/docs#runners), installed and
signed in, or a provider API key for the built-in runner. git is optional; 2.38
or newer is recommended: tasks then run in their own worktrees. Without it, they
run directly in your folder. Each commit Ordewell writes ends with a
`Planned-with: Ordewell` trailer, on by default: `ordewell trailer off` turns it
off and `ordewell trailer on` back on. The first merge that would write it says
so once, in its confirmation. A commit an agent made itself gets none.

## Quick start

**Desktop app:** open Ordewell, choose **Open folder…** (or drop your project
folder on the window), then type a goal in the planner. The welcome window shows
which agents it found and whether each is signed in. See the
[desktop guide](docs/desktop/README.md).

**Terminal:** run `ordewell` in your project to open the terminal UI, then type a
goal. It finds your installed coding agents and plans with the first one signed
in, so there is nothing to set up; `/planner` and `/runners` change the choice.

**VS Code:** open your project folder and the Ordewell panel, then type a goal.
See the [extension guide](packages/vscode/README.md) for setup.

Ordewell also supports [command-line workflows](https://ordewell.ai/docs#first-plan)
for scripting.
From an MCP client such as Cursor or Zed, see [Ordewell over MCP](docs/mcp.md).
To start or follow runs on another machine over SSH, see [remote control](docs/remote.md).

Tried it? [Tell us how your first run went](https://github.com/ordewell/ordewell/discussions/115).

## How it works

A run follows the steps of [your first run](#what-happens-on-your-first-run).
Autorun and automatic merging are off by default. During planning, research tasks
can start before you run the plan, and script tasks can run with consent under
your run settings. See [run settings](https://ordewell.ai/docs#run-settings).

The planner only reads; tasks run as you, in the mode the plan assigns. In Full
and Guarded a task's agent can reach what you can, Ordewell's own daemon
included; read-only tasks run sealed. See
[SECURITY.md](SECURITY.md#what-each-part-can-touch) for what each part can touch
and [what a task's agent can reach](SECURITY.md#what-a-tasks-agent-can-reach).
Without a git repository or with isolation disabled, tasks share the workspace;
some files can also be shared between worktrees. See
[isolation and handoff](https://ordewell.ai/docs#isolation) for details.

## Documentation

The [documentation](https://ordewell.ai/docs) covers the planner options, skills,
commands, configuration and platform notes. The [desktop guide](docs/desktop/README.md)
covers installing the app, its window and its settings. Design decisions,
including the options that were rejected, are recorded as
[architecture decision records](docs/adr/), and [CONTEXT.md](CONTEXT.md) defines
the project's vocabulary. For how the planner and the runners each get their
models and credentials, see [planners and runners](docs/planners-and-runners.md).
To write your own planner or task skills, see the [skills guide](docs/skills.md).
If Codex's sandbox cannot start on your machine, see
[troubleshooting](docs/troubleshooting.md). For the experimental container mode,
off in published versions, see [running tasks in containers](docs/containers.md).
Use `ordewell traces on` to send run traces to a local receiver. See [local trace export](docs/telemetry.md).

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) for the
build order and project layout, and report security issues through
[SECURITY.md](SECURITY.md) rather than the public tracker.

Good places to start are the issues labelled
[good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22)
and the [runner integrations](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22)
that are open for help.

## Acknowledgements

The grilling, spec, architecture and TDD skills are
adapted from [Matt Pocock's skills](https://github.com/mattpocock/skills) (MIT).

## What Ordewell sends

Every network request Ordewell makes, and how to turn each off:
[what Ordewell sends](docs/what-ordewell-sends.md).

Ordewell is pre-1.0, so minor releases can include breaking changes. Read the
[changelog](CHANGELOG.md) before you upgrade.

## License

Ordewell is licensed under the [Apache License 2.0](LICENSE). The Ordewell name and
logos are not covered by this license; see [NOTICE](NOTICE).
