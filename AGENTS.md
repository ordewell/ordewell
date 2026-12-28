# AGENTS.md

Context for coding agents working in this repository. Humans want
[CONTRIBUTING.md](CONTRIBUTING.md) instead.

Ordewell is an open-source terminal tool that turns one goal into an ordered
plan of coding-agent tasks, each with its own runner, model and mode, then
executes and verifies them. Claude Code, Codex, OpenCode, Pi and GitHub Copilot CLI
(over ACP) can all be running targets, and so can the built-in runner, one per
API provider, which runs inside Ordewell on that provider's key alone.

## Read these before exploring

- **[CONTEXT.md](CONTEXT.md)** — the domain glossary. Every term this codebase
  cares about is defined there, with an *avoid* list of synonyms that blur a
  distinction the project maintains. Use the vocabulary in that file. It is large
  (tens of thousands of words), so **search it** for the terms you need
  (`grep -n -i -A20 '^\*\*PlanStore' CONTEXT.md`, or grep for the bare word) and
  never read it whole.
- **[docs/adr/](docs/adr/README.md)** — the architecture decisions, grouped into
  folders by area, including the options that were rejected and why. The
  README's index lists every one with its status; read the ones that touch what
  you're changing.

## Commands

```bash
npm install
npm run build          # core first — cli, vscode and web depend on its dist/
npm run lint
npm run typecheck
npm test
npm run test:coverage   # same tests, plus the per-file coverage floors CI enforces; writes coverage/ reports
npm run ci              # every ci.yml step once, in its order, unsharded: run this before pushing
npm run test:changed    # what a pull request owes, at CI's tiers, minus what this host cannot prove
npm run test:floors     # the coverage floors of the core files you changed, judged from their own tests: PASS, FAIL or UNVERIFIED
npm run test:quick      # every test except the real-git e2e files (*.e2e.test.ts, GitWorktreeIsolation)
npm run test:containers # every harness's real binary in a real Docker engine; a skip is UNVERIFIED, not a pass
node scripts/shellcheck.mjs # fetch the pinned shellcheck the installer tests lint with
```

Run npm only inside the repo: check `pwd` and `ls package.json` at the root.
Elsewhere `npm run` walks up to an outer one; `npm ci --prefix` misreports.

Edit files with your editor or file tools, not `sed -i` or here-documents.

`test:changed` is the inner loop. From your uncommitted changes it selects what
a pull request owes, at the same tiers, and runs the checks this host can
prove: a full-tier workspace runs `test:coverage`, its per-file floors
included, and a quick one `test:quick`, which skips the real-git e2e files.
Whatever it cannot judge runs every suite.

**Inside a parallel Ordewell run** (you are one of several tasks in worktrees
under `.ordewell/worktrees/`, and your brief says an integration check follows
you) test narrowly: `test:changed` and `test:coverage` are that check's job.
Several full suites at once overload the machine, and the load-induced failures
they cause (timeouts, container and sandbox tests) are unrelated to your change
and send tasks back to re-run everything. Run only what proves your own change:
vitest on the test files covering the files you changed, the typecheck, and lint
on what you touched. Before you commit a change to a core file with a floor in
`packages/core/vitest.config.ts`, run `npm run test:floors` (after committing,
`npm run test:floors -- --base=<the commit you started from>`). Fix a FAIL: it
names the changed lines its tests miss where they decide the floor (they met
it at the base, or now leave more uncovered), the coverage its tests lost since
the base, or the test that failed. UNVERIFIED, or
a test that fails on `listen EPERM` in a sandbox, leaves that floor to the
integration check: name it in your handoff. Exit 0, PASS included, never
promises CI's floors pass: CI's whole-suite run stays the gate.
A review task does the same. If you changed core, build it
first, since the other packages compile against its `dist/`. Write test output to a file under `.scratch/` in your
worktree (gitignored) and wait on the PID you started. Never stop processes by
name (`pkill`, `killall`): that also kills other tasks' copies. Outside such a run, or when your
brief names no integration check, `test:changed` stays the inner loop. A parallel
run shipping pull requests leaves the gate to their CI (no local `npm run ci`,
full coverage or desktop e2e, one Electron run at a time), after `vitest run` in
each package touched, whose tests may pin counts or lists you changed.

The integration check runs on the merged checkout, where there are no
uncommitted changes, and `test:changed` selects only from those: it has no base
ref. So the check runs `npm run build`, `npm run lint`, `npm run typecheck`,
`npm run test:coverage` (the per-file floors) and `npm run test:bench`. A plan
that needs the container or desktop e2e adds those on purpose.

`test:changed` always runs what every change owes — building core, the verify scripts and
the repository-wide guards — and the remaining build, and a prose-only change
still builds, since a suite tested against a stale `dist/` proves nothing. It
ends by naming every owed check it could not run, with the reason (a display,
Windows, a container engine, a download or an upload), as UNVERIFIED, and an
earlier failure does not hide that list. `npm run test:changed -- --list`
prints the selection and runs none of it. It installs no tool and changes no
user-namespace policy: on Linux it probes bubblewrap and leaves the sandbox out
with the reason when it cannot start, and otherwise runs CI's
`scripts/linux-sandbox-e2e.sh` with `ORDEWELL_SANDBOX_SETUP=none`, naming the
script's own setup UNVERIFIED when that script changed. Run the full suite
before pushing.

`main` merges through a merge queue: `gh pr merge --auto` (or "Merge when ready"
on GitHub) once the pull request is ready. Pull requests no longer need updating
against `main`, since the queue proves each one merged with what is ahead of it;
merge `main` in only to resolve a conflict. Pass `--match-head-commit <sha>`.

A red run: read the failed job before you act. "Not acquired by Runner" means
GitHub had no machine: leave it, `rerun-unstarted.yml` reruns it. Rerun a test
only if [CONTRIBUTING.md](CONTRIBUTING.md#when-a-run-is-red) lists it as a flake,
and once. Anything else is a real failure: fix it, never rerun it until it passes.

Before a lone push run `npm run ci` (never in a parallel run). Changing CI,
`scripts/`, a root config, or adding a package or a test that reads outside its
package? Read [CONTRIBUTING.md](CONTRIBUTING.md#the-checks) first (register it in
`scripts/change-scope.mjs`).

A test that depends on the time of day (a usage-limit "resets 8:10pm") fails
for the hour after that time; derive such a time from the clock, or fake it,
instead of fixing it. A recorded fixture with a fixed future instant expires
the same way. `vi.waitFor` waits up to ten seconds here, not vitest's one
(`vitest.setup.ts`), and a test may run for thirty, because real git and
file-system events can take past a second on a loaded machine: pass a
`timeout` only to wait longer still. On Windows, where git and processes take
several times as long, every limit is three times longer: the defaults
(`vitest.shared.ts`), each `vi.waitFor`'s, and a test's own, which it writes as
`patient(ms)` from `@ordewell/core/testing`.

Build order is not optional: `core` emits the types the other packages compile
against. Building a leaf package against a stale `core/dist` produces type errors
that describe the wrong problem. A fresh worktree may have no `dist/` at all, so
run `npm run build:core` before testing another package there (`desktop` needs
`build:ui` too). The narrowest inner-loop test is one file, its path relative to
the package: `npm exec -w packages/core -- vitest run src/services/__tests__/SkillsService.test.ts`.
In an Ordewell read-only task's sealed shell, write only under `$TMPDIR` and split
test runs: it kills a command after 10 minutes.

Offline end-to-end drive of the planner loop — no API key, no network:

```bash
node bench/live/mock-provider.mjs &     # 127.0.0.1:3799 by hand; `--port 0` picks a free one and prints it
node bench/live/drive-conversation.mjs
```

CI, `npm run ci`, `test:changed` and the other harnesses start the mock on
`--port 0` and read the port from its ready line (`bench/live/start-mock.mjs`),
so two worktrees' runs never collide on 3799.

## Layout

| Path | What lives there |
| --- | --- |
| `packages/core` | Pure TypeScript, no UI dependencies. Session, PlanStore, Planner, TaskOrchestrator, VerdictEngine, TaskOutputSource, ModelResolver, ModeResolver, RunnerRegistry. |
| `packages/cli` | The `ordewell` binary. `src/tui/` is a pure reducer + renderer behind a thin raw-mode driver. |
| `packages/vscode` | Extension host and React webview. |
| `packages/web` | Hono HTTP + WebSocket server. This is the **local daemon** the CLI and TUI drive over `127.0.0.1` — it is not a website and has no frontend. |
| `packages/ui` | The chat and task-log React components, drawn by any host that supplies a `HostBridge`; `vscode` and `desktop` use them. |
| `packages/desktop` | The Electron app, a client of the local daemon. |
| `packages/cli-alias` | Publishes the unscoped `ordewell` npm package, which only requires `@ordewell/cli`. Not an npm workspace. |
| `relay/` | The relay Worker (Cloudflare, ADR-0088): authenticated rooms that forward end-to-end encrypted frames. Not an npm workspace: its own lockfile, Node 22.19 or newer, `cd relay && npm ci && npm test`. |
| `packaging/` | Homebrew and winget manifest templates, and the standalone binary's macOS entitlements. |
| `scripts/` | CI, test selection, verify checks, installers and release scripts. |
| `docs/` | User guides and, in `docs/adr/`, the architecture decisions. |
| `bench/` | Offline dev harnesses. Zero dependencies, pure Node. |

## Releasing

[CONTRIBUTING.md](CONTRIBUTING.md#releasing) and the `ordewell-release` skill.
Patch by default; never publish, tag or bump minor or major unless asked.

## Conventions

- **A PR never edits `CHANGELOG.md`** (nor `packages/vscode/CHANGELOG.md`): the
  release writes every entry from the merged PRs. Say what a user would notice in
  the PR's "What this changes". An entry a PR already has may stay.
- **No `any`.** The codebase was deliberately swept clean of it. Use `unknown`
  and narrow.
- **Comment *why*, never *what*.** Match the comment density of the file you're
  editing. Self-evident comments get removed in review.
- **Deep modules.** One module owns one concept end to end behind a narrow
  interface. Threading a new flag through several layers usually means the seam
  is wrong — raise it rather than widening every signature.
- **Verdicts come from evidence.** A task completes when the runner calls
  `task_complete` bound to the attempt's token. Never make the model the
  tie-breaker.
  One exception: a script task has no runner and no model, so its evidence is
  the exit status of the literal script the plan holds, handed to
  `VerdictEngine` ([ADR-0035](docs/adr/supervision/0035-effects-are-consented-and-recorded.md)).
- **The plan is the source of truth** for what runs. Modes and models are never
  silently rewritten at spawn time
  ([ADR-0001](docs/adr/routing/0001-autonomous-mode-resolution.md)).
- **Every suite runs on Windows too** (CI's `windows` jobs,
  [ADR-0010](docs/adr/platform/0010-windows-support.md)). Build paths with
  `path`, never `/`-joined strings or a `:`-joined PATH, and compare a path git
  or the OS printed with `realpathSync.native`: on Windows it may differ by an
  8.3 short name, the drive letter's case or its slashes. A test that needs a
  home of its own sets one with `setEnv(homeEnv(dir))` from
  `@ordewell/core/testing`, since HOME alone moves no home on Windows, and every
  test file already starts under a throwaway one. Each run also has a temp
  folder of its own, removed as it ends (`scripts/test-temp.mjs`), so a test
  makes what it needs under `os.tmpdir()`; product code makes a temp folder
  with `scratchDir`, which sweeps what a killed Ordewell left. A fake CLI is a Node script
  with a `.cmd` and a `.ps1` shim beside its POSIX one, put on PATH with
  `pathWithFake`. Skip on Windows (`it.skipIf(process.platform === 'win32')`,
  with the reason) only a test whose subject is POSIX-only: bubblewrap,
  Seatbelt, signals and process groups, file modes, `/dev`, a file name
  Windows cannot hold (a line break, a `"`), containers. The Windows suites run
  under Git Bash, as CI's do, so a test may use its `sh` as a tool.
- **Whoever adds text to a prompt takes out as much elsewhere.** That covers a
  planner's or a runner's instructions and every tool description and schema:
  each model pays for them with every request. Say a thing once, where it is acted
  on. `promptSizeBudgets.test.ts` and `toolSetSize.sent.test.ts` hold the sizes.
- **A copyable command hint must work in each platform's shell.** Single
  quotes from a quoting helper are literal in Windows `cmd`.
- **Check beyond the package you edited.** A core change runs the tests of its
  callers in cli, desktop, vscode and web, not only core's. A new runner or
  planner changes counts and id lists in tests and in
  `bench/live/acp-subagent-probe.mjs` (`ACP_PLANNERS`): grep every package.
  Derive runner counts and lists from core's roster rather than hard-coding
  them (desktop e2e `toHaveCount` too); after merging `main`, recount.

## Architecture decisions

Read [docs/adr/README.md](docs/adr/README.md) before writing or changing an ADR;
edit the owning ADR, never renumber, run `node scripts/verify-adr.mjs`.

## Cautions

- Some agent CLIs send whatever key they are given to their vendor's telemetry,
  even with a custom base URL. A key route must pin the base URL and turn
  telemetry off, and the integration must check where the key goes. Probe a CLI
  with a spend-capped test key, never your main one.
- Do not add quantified performance or cost claims to any user-facing text.
  There is no published measurement behind one, and an earlier projection did
  not survive end-to-end testing. See `bench/README.md`.
- In a surface's text show what a person needs to act, and put the rest one click
  away. Before adding a sentence, look for one to remove.
- The planner's exploration envelope is a security boundary
  ([ADR-0008](docs/adr/planner-envelope/0008-planner-exploration-envelope.md)). Do not widen what
  it permits without an ADR.
- Sessions persist to `.ordewell/` and are gitignored. Nothing there is a
  fixture; do not commit it. The exceptions are `.ordewell/skills/`, which is
  committed by design (ADR-0024). The generated `.ordewell/.gitignore` ignores
  itself and is not committed: each machine's Ordewell writes its own.
