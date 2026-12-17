---
status: accepted
---

# 0016 — Per-workspace environment for the planner and agents

## Problem

The daemon, and the VS Code extension host, take their environment once, from
whatever started them. Every planner turn and task agent inherits it. That is
right for credentials a user exports in their login shell, and wrong for
anything a project sets for itself: a `CLAUDE_CONFIG_DIR` in a project's
`.envrc` selects which Claude Code account works on that project, and it was
silently lost whenever Ordewell started anywhere but a shell already inside the
project — a desktop launcher, a daemon running for another workspace, or a
shell where direnv had blocked an edited `.envrc`. Agents then ran on the wrong
account with nothing said. Structured connectors launch runners directly,
so the user's direnv hook never fires for them.

## Decision

**Each spawn — every task agent and every harness planner — resolves its
workspace's own variables from its working directory and runs with them on top
of the daemon's environment.** A task worktree
(`<root>/.ordewell/worktrees/<run>/<task>/<rest>`) is resolved as the directory
it stands for in the user's checkout (`<root>/<rest>`): direnv allows an
`.envrc` at its own path only, and the copy linked into a worktree is a path it
has never been told about.

Two sources, the second winning:

1. **direnv**, when installed: `direnv export json` in the spawn's directory,
   with the daemon's own `DIRENV_*` state removed so the answer is a fresh load
   rather than a diff against wherever the daemon was started. direnv's allow
   list stays the gate: a blocked `.envrc` is never loaded, and Ordewell warns
   once per run that tasks start without it and how to allow it.
   `ORDEWELL_DIRENV=false` turns this source off.
2. **`.ordewell/env`**, the nearest one up from the directory, looking no
   higher than the workspace root Ordewell opened (the home folder, where a
   caller cannot say which root that is), and never inside
   `.ordewell/worktrees/`: a task worktree's directory is searched as the
   checkout directory it stands for. Dotenv lines, for projects without direnv
   or variables that belong to Ordewell alone. `.ordewell/` is git-ignored by
   Ordewell. Before reading it, Ordewell asks git about it (`git ls-files -z`,
   in the file's directory, without the daemon's `GIT_*` variables), and the
   answer decides what the file may set:
   - **tracked**: ignored, with a warning;
   - **untracked**, inside a repository: read, within the refusals below;
   - **not a repository** (git says so, or git is not installed): read, but
     it may not set the variables refused outside a repository;
   - **unknown**, any other answer (a repository git refuses to read for its
     owner, a timeout, an error): ignored, with a warning naming git's reason.

The connector's launch environment wins over both. A runner account's own
variable, the one that moves its agent's sign-in, goes on top of both for that
account's runner, since the account was picked by name
([ADR-0082](../runners/0082-a-runner-account-is-a-named-sign-in-folder-run-as-a-runner-of-its-own.md));
the plain runner keeps the account the workspace chooses. Built-in manifests have
no `env` field or terminal invocation templates (ADR-0025). Completion summaries
come from `task_complete`; transcript discovery is not the completion path.

## Security

The harness planner runs with the exploration envelope of
[ADR-0008](../planner-envelope/0008-planner-exploration-envelope.md), before the user has approved
anything, so what reaches its environment must not be choosable by the
repository being planned:

- direnv only exports what the user explicitly allowed.
- A tracked `.ordewell/env` is ignored, so cloning a repository cannot supply
  one, and so is one whose provenance git cannot state: a file is used only
  on a plain answer.
- A task cannot supply one for the tasks after it: a file under
  `.ordewell/worktrees/` is never read, and the search stops at the
  workspace root.
- Refused from both sources, whatever the file's provenance
  (`WORKSPACE_ENV_REFUSED`): the variables refused for settings writes
  (`SETTINGS_ENV_REFUSED`: dynamic loaders, runtime options, executable
  paths, Ordewell's approval and settings paths), the web-search settings,
  shell start-up (`BASH_ENV`, `ENV`, `ZDOTDIR`), what git runs and works on
  (every `GIT_CONFIG*`, `GIT_EXEC_PATH`, `GIT_SSH`, `GIT_SSH_COMMAND`,
  `GIT_ASKPASS`, `SSH_ASKPASS`, `GIT_PROXY_COMMAND`, `GIT_EXTERNAL_DIFF`,
  `GIT_TEMPLATE_DIR`, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`,
  `GIT_INDEX_FILE`), interpreter start-up (`PYTHONPATH`, `PYTHONHOME`,
  `PYTHONSTARTUP`, `PERL5OPT`, `PERL5LIB`, `PERLLIB`, `RUBYOPT`, `RUBYLIB`,
  `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS`, `JDK_JAVA_OPTIONS`, every
  `npm_config_*`), certificate trust (`NODE_TLS_REJECT_UNAUTHORIZED`,
  `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) and
  `ORDEWELL_WORKTREE_SETUP`. `PATH` is among them; agents keep the PATH
  Ordewell resolves for them.
- Refused from an `.ordewell/env` outside a git repository: what moves where
  a runner reads its configuration (each built-in manifest's
  `accounts.homeVariable`, the ACP profiles' `configDirs`, and
  `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`,
  `OPENCODE_CONFIG_CONTENT`, the `CLINE_*` directories and settings paths,
  `GOOSE_PATH_ROOT`, `GOOSE_ADDITIONAL_CONFIG_FILES`,
  `ANTIGRAVITY_APP_DATA_DIR`, `CURSOR_CONFIG_DIR`, `GROK_HOME`, `DSH_HOME`,
  `DSH_AGENTS_HOME`), the generic homes (`HOME`, `USERPROFILE`, `APPDATA`,
  `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CONFIG_DIRS`), and
  where requests go (every `*_BASE_URL`, `OPENROUTER_HOST`, `HTTP_PROXY`,
  `HTTPS_PROXY`, `ALL_PROXY`). An agent started with its configuration home
  in the workspace reads settings, helpers and hooks the workspace wrote
  before anything is approved. Inside a repository an untracked file keeps
  them, so the per-workspace account choice above still works; a folder that
  is not a repository, such as a repository group's root, chooses an account
  with a named runner account
  ([ADR-0082](../runners/0082-a-runner-account-is-a-named-sign-in-folder-run-as-a-runner-of-its-own.md))
  or an `.envrc` the user allowed.
- Names are compared without regard to case on every platform: Windows reads
  `Node_Options` as `NODE_OPTIONS`.
- Each refused key is named in a warning once per file that set it.

## Considered options

- **A `runnerEnv` setting.** Settings are global to the machine, and this is
  exactly the configuration that differs per project.
- **Launching runners through an interactive login shell** so the user's direnv
  hook fires. It would run every shell start-up file for every task, and still
  miss the planner, which is not spawned through a shell.
- **Loading `.envrc` without direnv.** An `.envrc` is a shell script; running it
  outside direnv's allow model would execute repository code unasked.

## History

- 2026-10-09 — aligned with [ADR-0025](../runners/0025-structured-only-runners.md).
- 2026-12-03 — a runner account's variable wins over the workspace's for its runner (ADR-0082).
- 2026-12-17 — `.ordewell/env` is read by its git provenance, and only on a plain answer; runner homes, endpoints and proxies only from inside a repository; shell, git, interpreter and certificate variables never; keys compared without regard to case; no file from a task worktree or above the workspace root.
