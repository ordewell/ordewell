# AGENTS.md

Context for coding agents working in this repository. Humans want
[CONTRIBUTING.md](CONTRIBUTING.md) instead.

Ordewell is an open-source terminal tool that turns one goal into an ordered
plan of coding-agent tasks, each with its own runner, model and mode, then
executes and verifies them.

## Where to look

- **[CONTEXT.md](CONTEXT.md)**: the domain glossary, with an *avoid* list per
  term. Use its vocabulary. It is very large: **search it** for the terms you need
  (`grep -n -i -A20 '^\*\*PlanStore' CONTEXT.md`) and never read it whole.
- **[docs/adr/README.md](docs/adr/README.md)**: the index of the architecture
  decisions and the options they rejected. Read those that touch what you change.
- **[CONTRIBUTING.md](CONTRIBUTING.md)**: long too. Read the section a line below
  links to, not the file.

## Commands

```bash
npm install
npm run build           # core first: every other package compiles against its dist/
npm run build:core      # enough to test another package (desktop needs build:ui too)
npm exec -w packages/core -- vitest run src/services/__tests__/SkillsService.test.ts  # one file, path relative to the package
npm run lint
npm run typecheck
npm run test:changed    # what your uncommitted changes owe, minus what this host cannot prove (`-- --list` only prints it)
npm run test:floors     # the coverage floors of the core files you changed: PASS, FAIL or UNVERIFIED
npm run ci              # every ci.yml step once: run this before pushing
```

- Run npm only inside the repo: check `pwd` and `ls package.json` at the root.
  Elsewhere `npm run` walks up to an outer one; `npm ci --prefix` misreports.
- Edit files with your editor or file tools, not `sed -i` or here-documents.
- A stale or missing `core/dist` gives type errors that describe the wrong
  problem: a fresh worktree may have none, and after a change to core build it again.
- UNVERIFIED and a skip are never a pass. Exit 0 from `test:changed` or
  `test:floors` does not promise CI passes.
- In an Ordewell read-only task's sealed shell, write only under `$TMPDIR` and split
  test runs: it kills a command after 10 minutes.
- Changed planner behaviour? Drive the planner loop offline; changed what a
  container runs? `npm run test:containers`. Both, and what each check covers:
  [CONTRIBUTING.md](CONTRIBUTING.md#the-checks).

### Alone, or in a parallel Ordewell run

**Alone**, `test:changed` is the inner loop, and `npm run ci` comes before a push.

**In a parallel run** (your worktree is under `.ordewell/worktrees/`, beside other
tasks') several full suites at once overload the machine and fail for no fault of
yours. So never run `npm run ci` there. If your brief says an integration check
follows you, leave `test:changed` and `test:coverage` to it, in a review task too;
if it names none, `test:changed` stays the inner loop. Either way:

- Run vitest on the test files covering what you changed, the typecheck, and lint
  on what you touched.
- Changed a core file with a floor in `packages/core/vitest.config.ts`? Run
  `npm run test:floors` before you commit (after, `npm run test:floors --
  --base=<the commit you started from>`). Fix a FAIL. UNVERIFIED, or a test that
  fails on `listen EPERM` in a sandbox, is the integration check's: name it in your
  handoff.
- Write test output to a file under `.scratch/` in your worktree (gitignored) and
  wait on the PID you started. Never stop processes by name (`pkill`, `killall`):
  that also kills other tasks' copies.
- The integration check runs on the merged checkout, where `test:changed` sees no
  changes. It runs `npm run build`, `npm run lint`, `npm run typecheck`,
  `npm run test:coverage` and `npm run test:bench`; a plan that needs the container
  or desktop e2e adds those on purpose.
- A run that ships pull requests leaves the gate to their CI: no full coverage or
  desktop e2e, one Electron run at a time, after `vitest run` in each package
  touched, whose tests may pin counts or lists you changed.

## Pull requests

- `main` merges through a merge queue: `gh pr merge --auto --match-head-commit
  <sha>` once the pull request is ready. Merge `main` in only to resolve a conflict.
- **A PR never edits `CHANGELOG.md`** (nor `packages/vscode/CHANGELOG.md`): the
  release writes every entry from the merged PRs. Say what a user would notice in
  the PR's "What this changes". An entry a PR already has may stay.
- A red run: read the failed job before you act. "Not acquired by Runner" means
  GitHub had no machine: leave it, `rerun-unstarted.yml` reruns it. Rerun a test
  only if [CONTRIBUTING.md](CONTRIBUTING.md#when-a-run-is-red) lists it as a flake,
  and once. Anything else is a real failure: fix it, never rerun it until it passes.
- Changing CI, `scripts/`, a root config, or adding a package or a test that reads
  outside its package? Read [CONTRIBUTING.md](CONTRIBUTING.md#how-ci-is-laid-out)
  first (register it in `scripts/change-scope.mjs`).
- Releasing: [CONTRIBUTING.md](CONTRIBUTING.md#releasing) and the `ordewell-release`
  skill. Patch by default; never publish, tag or bump minor or major unless asked.

## Layout

| Path | What lives there |
| --- | --- |
| `packages/core` | Pure TypeScript, no UI dependencies: sessions, plans, planner, runners, verdicts. |
| `packages/cli` | The `ordewell` binary. `src/tui/` is a pure reducer + renderer behind a thin raw-mode driver. |
| `packages/web` | The **local daemon** (Hono HTTP + WebSocket) the clients drive over `127.0.0.1`. Not a website, no frontend. |
| `packages/ui` | React components for any host that supplies a `HostBridge`; `vscode` and `desktop` use them. |
| `packages/vscode`, `packages/desktop` | The extension host and its webview; the Electron app, a client of the daemon. |
| `packages/cli-alias` | The unscoped `ordewell` npm package. Not an npm workspace. |
| `relay/` | The relay Worker (ADR-0088). Not an npm workspace: Node 22.19 or newer, `cd relay && npm ci && npm test`. |
| `ios/`, `packaging/`, `scripts/` | The iPhone app; Homebrew and winget templates; CI, installers and release scripts. |
| `docs/`, `bench/` | User guides and ADRs; offline dev harnesses, pure Node with no dependencies. |

## Conventions

- **No `any`.** Use `unknown` and narrow.
- **Comment *why*, never *what*.** Match the comment density of the file you're
  editing. Self-evident comments get removed in review.
- **Deep modules.** One module owns one concept end to end behind a narrow
  interface. Threading a new flag through several layers usually means the seam
  is wrong: raise it rather than widening every signature.
- **Verdicts come from evidence.** A task completes when the runner calls
  `task_complete` bound to the attempt's token. Never make the model the
  tie-breaker. One exception: a script task has no runner and no model, so its
  evidence is its script's exit status
  ([ADR-0035](docs/adr/supervision/0035-effects-are-consented-and-recorded.md)).
- **The plan is the source of truth** for what runs. Modes and models are never
  silently rewritten at spawn time
  ([ADR-0001](docs/adr/routing/0001-autonomous-mode-resolution.md)).
- **Everything runs on Windows too**
  ([ADR-0010](docs/adr/platform/0010-windows-support.md)). Build paths with `path`,
  never `/`-joined strings or a `:`-joined PATH, and compare a path git or the OS
  printed with `realpathSync.native`. Product code makes a temp folder with
  `scratchDir`. A copyable command hint must work in each platform's shell: single
  quotes from a quoting helper are literal in Windows `cmd`.
- **Tests.** `vi.waitFor` waits ten seconds here and a test may run for thirty: pass
  a `timeout` only to wait longer, a test's own as `patient(ms)`. Never fix a time
  of day or a future instant: derive it from the clock, or fake it. Temp files go
  under `os.tmpdir()`; a home of its own is `setEnv(homeEnv(dir))`, since HOME alone
  moves none on Windows (these helpers are in `@ordewell/core/testing`). A fake CLI
  is a Node script with POSIX, `.cmd` and `.ps1` shims, on PATH with `pathWithFake`.
  Skip on Windows, with the reason, only a test whose subject is POSIX-only; the
  suites run under Git Bash there, so a test may use its `sh`. The reasons, and
  writing a harness: [docs/writing-tests.md](docs/writing-tests.md).
- **Whoever adds text to a prompt takes out as much elsewhere.** That covers a
  planner's or a runner's instructions and every tool description and schema:
  each model pays for them with every request. Say a thing once, where it is acted
  on. `promptSizeBudgets.test.ts` and `toolSetSize.sent.test.ts` hold the sizes.
- **Check beyond the package you edited.** A core change runs the tests of its
  callers in cli, desktop, vscode and web, not only core's. A new runner or
  planner changes counts and id lists in tests and in
  `bench/live/acp-subagent-probe.mjs` (`ACP_PLANNERS`): grep every package.
  Derive runner counts and lists from core's roster rather than hard-coding
  them (desktop e2e `toHaveCount` too); after merging `main`, recount.
- **ADRs**: read [docs/adr/README.md](docs/adr/README.md) before writing or
  changing one; edit the owning ADR, never renumber, run
  `node scripts/verify-adr.mjs`.

## Cautions

- Some agent CLIs send whatever key they are given to their vendor's telemetry,
  even with a custom base URL. A key route must pin the base URL and turn
  telemetry off, and the integration must check where the key goes. Probe a CLI
  with a spend-capped test key, never your main one.
- Do not add quantified performance or cost claims to any user-facing text:
  no published measurement stands behind one (`bench/README.md`).
- In a surface's text show what a person needs to act, and put the rest one click
  away. Before adding a sentence, look for one to remove.
- The planner's exploration envelope is a security boundary
  ([ADR-0008](docs/adr/planner-envelope/0008-planner-exploration-envelope.md)). Do
  not widen what it permits without an ADR.
- Sessions persist to `.ordewell/`, gitignored: nothing there is a fixture, do not
  commit it. The one exception is `.ordewell/skills/` (ADR-0024).
