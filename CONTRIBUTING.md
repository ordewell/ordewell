# Contributing to Ordewell

Thanks for considering it. Bug reports and small, focused pull requests are the
most useful things you can send.

## Before you start on something large

Open an issue first. Ordewell has opinions — about where logic lives, about what
counts as evidence that a task finished — and a PR that cuts against one of them
is a bad outcome for both of us. The [ADRs](docs/adr/README.md), grouped by area,
record most of those opinions, and [CONTEXT.md](CONTEXT.md) is the vocabulary
they're written in. If your change makes a decision they don't cover — hard to
reverse, surprising without context, a real trade-off — add an ADR in the same
pull request; the README says [what qualifies](docs/adr/README.md#should-this-be-an-adr)
and how to write one. A smaller change to a recorded decision edits that ADR.

Small fixes (a typo, a crash, an obviously-wrong branch) need no issue. Just
send them.

## Setup

Node.js **≥ 20.3** on macOS or Windows. On Linux, install with Node 22.17 or
later: there `npm install` compiles the desktop app's `node-pty` with a
`node-gyp` that does not run on Node 20. To run every check, use the Node 22
that `.nvmrc` names, 22.17 or later: the standalone binary step of `npm run ci`
and `npm run test:changed` refuses any other line.

```bash
git clone https://github.com/ordewell/ordewell.git
cd ordewell
npm install
npm run build
```

To check the setup, run one test file (here, the CLI's argument parser):

```bash
npm exec -w packages/cli -- vitest run src/utils/__tests__/args.test.ts
```

Use the same form for the file you're working on: `-w` names the package, and
the path is relative to it.

**Build order matters.** `core` must build before `cli`, `vscode` and `web`,
because the other three consume its emitted `dist/` types. `npm run build` does
them in the right order; if you build one package directly, build `core` first:

```bash
npm run build:core     # always first
npm run build:cli      # then whichever you're working on
```

Put the CLI on your PATH while you work on it:

```bash
npm link -w packages/cli
ordewell --help
```

For the VS Code extension, open the repo in VS Code and press `F5` to launch an
Extension Development Host.

## The checks

Everything CI runs, you can run in one go, in CI's order:

```bash
npm run ci
```

It runs each step once, whole. CI splits some of them to finish sooner: core's
covered suite runs as shards that a merge leg judges, and the Windows suites
are packed into twelve.

Or one check at a time:

```bash
npm run lint
npm run typecheck
npm test
```

Plus the offline end-to-end drive of the planner conversation loop, which needs
no API key and no network — it runs against a local mock model:

```bash
node bench/live/mock-provider.mjs &     # binds 127.0.0.1:3799 (--port 0: a free port, printed)
node bench/live/drive-conversation.mjs
```

If you change planner behaviour, run that. It is the fastest way to find out
that a prompt edit broke plan emission.

### While you iterate

A test run keeps its temporary files in one folder of its own and removes it as it
ends; what a killed run left, a later run removes once it is a day old. Set
`ORDEWELL_KEEP_TEST_TMP=1` to keep the folder, and put `node scripts/test-temp.mjs`
before a `node --test` or `swift test` you start by hand.

From your uncommitted changes, `npm run test:changed` selects what a pull
request owes, at CI's own tiers, and runs the checks this machine can prove. A
workspace the change runs in full uses `test:coverage`, so its per-file floors
are judged too; one it only reaches uses `test:quick`. The steps every change owes run as well (building core, the
verify scripts and the repository-wide guards), with the remaining build and,
when the change owes them, lint, typecheck, the bench harnesses, the offline
planner loop, the standalone binary on Linux or macOS, and the VSIX packaging.
A prose-only change still builds, because a suite tested against a stale
`dist/` proves nothing.

`npm run test:floors` checks the per-file coverage floors in
`packages/core/vitest.config.ts` for the files you changed, for the floored
files a test you changed or deleted covers, and for each file whose floor that
config raised or added since the base, in seconds rather than the full
suite's minutes. It runs only the tests that import each such file, its
directory or its index, are named after it, or that you touched (no e2e or
enumeration test unless named or touched), with the floors stripped from
vitest's config, and judges each floor from the coverage report itself.
PASS means every floor is met. FAIL names a test that failed, or a file the
report left out. Any other missed floor, a raised one too (it is set at what
the whole suite reads, so the run names the raise), is then
compared with the same selection run at the base, unpacked into a temp folder:
FAIL if those tests leave more of the file uncovered than they did there, as
when a change makes old code unreachable or a test is deleted, or if they met
the floor there, as when covered code is removed. Changed code lines no
selected test reaches are named, and FAIL unless those tests missed the floor
at the base by as much: other tests then decide it. They are UNVERIFIED instead
when the file is new since the base, every floor it misses was raised or added
since, and a file of its workspace that is not a test imports it or its
directory: that file's tests may run them. A file no test reaches any
more FAILs when the base's tests covered it, or when its floor was raised or
added since the base and no file of its workspace imports it or its directory:
it reads 0%. UNVERIFIED means none of these
decides it: CI judges it over the whole suite. A touched file under
`__tests__/` or `fixtures/` that is not itself a test is not checked: the run
names it on an `UNVERIFIED: test inputs that are not tests are not checked`
line. Exit 0 (PASS, UNVERIFIED, or nothing to check) never promises that CI's
floors pass: CI's whole-suite run stays the gate. An interrupted run removes its
temp folders. It reads
your uncommitted changes; after committing, pass
`npm run test:floors -- --base=<the commit you started from>`, with or without
file names (a named file needs an uncommitted change or `--base`). The `--`
matters: without it npm keeps `--base`, and the script refuses to run.

`npm run test:changed -- --list` prints the selection without running it. A run
ends with `Owed CI checks not run here (UNVERIFIED):` and one line per check it
left to CI, with the reason: a display, Windows, a container engine, a download
or an artifact upload. A failure earlier in the run does not hide that list; a
skip is never a pass. The inner loop installs no tool and changes no
user-namespace policy: on Linux it probes bubblewrap and omits the sandbox with
the reason when it cannot start, and otherwise runs CI's own
`scripts/linux-sandbox-e2e.sh` with `ORDEWELL_SANDBOX_SETUP=none`, which skips
the script's installs and policy fix; a change to that script names them as
unverified. The bench step fetches the pinned shellcheck first, as CI's does.
Where CI requires a tool for a step (see below) that this machine lacks, the
step still runs, requiring the tools it has, and the list names the tests that
skipped for the rest. Neither this nor `npm run test:quick`, which
skips the real-git e2e files, replaces `npm run ci`.

### Pinned tools

The one-line installers are linted with one shellcheck, not whichever version
`PATH` holds: Ubuntu's packaged one lags a release behind and reports codes the
newer one renamed. `scripts/shellcheck.json` pins v0.11.0 for Linux and macOS
on x64 and arm64, with the sha256 of each release archive.
`node scripts/shellcheck.mjs` downloads it, checks it against that sha256, and
keeps it in `.tools/shellcheck/<version>/<os-arch>/` (gitignored), printing the
binary's path; the tests never fall back to `PATH`. Set
`ORDEWELL_SHELLCHECK=<path>` to judge with another binary. No Windows build is
pinned: the Windows job's shellcheck tests skip, saying so, and
`build-and-test` lints on Linux.

A test without its tool skips, which is right on a laptop and wrong in CI,
where a skip reads as a pass. `ORDEWELL_REQUIRE_TOOLS` is a space- or
comma-separated list of the tools a run means to prove with; a listed tool that
is missing fails the test that needed it instead of skipping it. CI's bench
step sets `shellcheck dash pwsh shasum ruby tar pytest`, its sandbox step, which
installs ripgrep and zsh, `rg zsh`, and its desktop terminal step `zsh`. A test
that needs a tool the coverage legs lack belongs in one of these steps, or it
skips there and nothing says so. `npm run ci` and `npm run test:changed`
read those lists from ci.yml: they fetch the pin, require each listed tool the
host has, and name the ones it lacks as unverified rather than letting their
tests' skips pass. A zsh counts only in `/bin` or `/usr/bin`, where a sealed
run can start it, not elsewhere on `PATH`.

### The Windows path guard

`npm run test:bench` runs `scripts/test-path-portability.mjs` over every test
under `packages/`, `scripts/` and `bench/`. It reports an assertion whose two
sides it can evaluate — a native `path.resolve`/`join` result, or
`encodeURIComponent` of one, compared with a POSIX literal — when the
comparison passes with POSIX paths and fails with Windows paths; derive the
expectation from the resolved path instead. A test explicitly skipped on
Windows, and one that asks for `path.posix`, are left alone. It is a static
check: a path an API returns, a signal, a file mode, a scheduling order or a
dynamically built fixture stays for the Windows jobs to prove.

### How CI is laid out

`.github/workflows/ci.yml` starts with `scope`, which works out what the event
has to prove (`scripts/change-scope.mjs`). Every other job needs only that one —
except `coverage merge`, which also needs the coverage legs it merges — and runs
beside the rest. Every job but `scope` and `Required checks` sets up through
`.github/actions/setup`, which installs `node_modules` (from a cache on Linux;
on Windows `npm ci` fills it from npm's cache, quicker there than unpacking it),
restores the workspace builds the job asks for from a cache, builds only what
the cache missed, and, for a job that needs it, installs Electron's binary once
behind a cache, with retries.

| Job | What it proves |
| --- | --- |
| `build-and-test` | What needs proving once, on Linux: the bubblewrap sandbox, the verify scripts and repository-wide guards, the offline planner loop, a phone through the real relay, the standalone binary, the bench harnesses, the VS Code integration test and the desktop app's e2e |
| `desktop-tour (n/2)` | The desktop app's visual tour and layout checks, in two legs: each walks every state and shoots and judges its share of the (theme, size) pairs, and together they are one walk |
| `coverage (<workspace>)` | Each workspace's suite with coverage, one leg per workspace, under that workspace's own floors; a `<workspace>-quick` leg runs `test:quick` and judges no floor. Core's full suite is split into three shard legs, each judging no floor |
| `coverage merge (<workspace>)` | After the coverage legs: each sharded workspace's blobs merged with `vitest --merge-reports`, which fails on a shard's failed test and judges the workspace's per-file floors over the whole |
| `relay` | The relay Worker in `relay/`, which is outside the workspaces: its own `npm ci` on Node 22.19, its typecheck and its tests, which read `protocol/vectors/wire.json` |
| `ios` | The iOS app in `ios/`, on `macos-26-intel`: the Xcode project generated by a pinned XcodeGen, OrdewellKit's tests on a simulator (they read `protocol/vectors/`) and the app's simulator build |
| `typecheck`, `lint`, `package` | The type check, lint (it builds nothing), and the npm tarballs, VSIX and Linux installers, each checked as it ships |
| `real-engine` | The container suites against a real engine |
| `windows (n/12)`, `windows-harness` | The core, CLI, web and VS Code suites on Windows in twelve shards packed by each file's measured duration, and the harnesses beside them |
| `Required checks` | The one status a branch rule requires: it fails if a job failed, or skipped what the change owed it. A cancelled pull-request run, such as one a newer push superseded, leaves it cancelled rather than failed |

The bench harness tests (`node:test`) run under
`scripts/node-test-annotations.mjs` in CI, which writes each failing test as a
GitHub Actions error annotation with its file, line and name, so the failure
reaches the job summary and not only the log; the spec reporter still writes
the log.

A pull request owes what its change can reach, and a new push to it cancels
the run in progress:

- A workspace it changes runs its full suite, e2e files and coverage floors
  included, on Linux and (for core, CLI, web and VS Code) on Windows. A
  workspace that only depends on it runs its quick suite, and no floor is
  judged there. A change to what core exports (an entry in its `tsup` build,
  `daemonContract.ts` or `SessionMessage.ts`) runs its dependents in full too.
- A path outside the workspaces owes what reads it: `.eslintrc.js` owes lint,
  `vitest.setup.ts`, `vitest.shared.ts` and `scripts/test-temp.mjs` the suites
  that load them,
  `.gitattributes` the Windows jobs, a fake under `bench/` the suites and
  harnesses that start it, a doc under `bench/` nothing, and an installer, a
  Homebrew or winget template or a release script under `scripts/` or
  `packaging/` the bench step that tests it. A path no one has judged, and
  `package-lock.json`, `ci.yml`, `scripts/ci.mjs` or `change-scope.mjs` itself,
  runs everything.
- The desktop tour runs only for a change to `packages/desktop` or
  `packages/ui`, or to a harness it drives: the fake Claude Code under
  `bench/pipeline/fake-claude/` and the mock planner's
  `bench/live/mock-provider.mjs` and `scenarios.mjs`. Its two legs run side by
  side. The desktop e2e still runs for
  a change to anything it builds on, core included.

So a change to core's internals runs core in full, three shards and their
merge, and the other five quick, with no tour; one to `packages/ui` runs ui in
full, VS Code and the desktop app quick, and the tour; one to `README.md` or
`bench/README.md` runs no suite and no other job: only `scope`, `Required
checks` and the steps of `build-and-test` every change owes (building core,
the verify scripts and the repository-wide guards). The scope
job's summary names what it left out.

A merge-queue run runs everything but `ios`, so no entry needs a macOS runner,
the only kind GitHub has run out of. What that gives up is small and covered: a
pull request that can break `ios` ran it before it was queued, and the nightly
run shows what only a combination of merged pull requests breaks. `Required
checks` accepts that one skip. Any other job in the queue that never started
fails its entry, because a check that did not run proves nothing: queue it again.

A release leaves `ios` out on its pull request too. The
package manifests, `package-lock.json` and the authors lists run every other
check, since selection cannot judge them, but the `ios` job checks out
`ios/`, `protocol/` and `scripts/` alone and installs nothing, so they are
left out of it. A dependency upgrade is left out the same way. One other file
selection cannot judge beside them runs it.

A push to `main`, a release, the nightly run (03:17 UTC) and a run started by
hand from the Actions tab always run everything, and neither they nor the
queue's runs are cancelled by a later one. There are two exceptions, and anything
short of finding the run each reuses, a failed lookup included, runs everything:

- A release of a commit that `main`'s own push run of `ci.yml` already passed,
  or else that the merge queue's run of `ci.yml` passed: `release.yml` passes
  `reuse-main-proof`, and the scope job finds that run, selects nothing and
  names it in its summary. Either is the proof of that exact commit; a run of
  any other SHA proves nothing. A queue run counts though it skipped `ios`: the
  release itself ships no iOS app, and the app update after it builds the app
  first and stops if it does not build. The queue's run lets a tag cut right
  after a merge skip the full run while `main`'s push run is still queued.
- A push to `main` of the commit the merge queue's run of `ci.yml` passed. The
  queue moves `main` to the very commit it tested, so the scope job names that
  run and only `seed-caches` and `seed-caches-windows` run beside `Required
  checks`. A pull request can restore `main`'s caches but never the queue's,
  so those two jobs save every cache the other jobs would have saved on
  `main`. Such a push run passes only on the queue's proof, so a release that
  reuses it still ships only what the queue's run passed.

Beside `ci.yml`, `desktop-build.yml` and `cli-build.yml` build the desktop
installers and the standalone binary on each OS. Neither is required. A pull
request builds there only when it touches how the artifact is packaged
(`scripts/build-legs.mjs`) or carries the `build-all` label, and then on every
OS; without the label, desktop's macOS build runs on an Intel runner, which
packages both architectures from the same config and starts the Intel one's
terminal. The merge queue builds what `ci.yml` does not, desktop on Windows and
the binary on linux-arm64, and nothing on macOS: the pull request built that. A
push to `main` builds macOS only when it changes `package-lock.json`, as every
release does, and saves the npm cache for it. The nightly run, a release and a
run started by hand build every OS. So what only a combination of merged pull
requests breaks on macOS shows that night, or at the release's own commit before
its tag, and not in the queue.
Only a push to `main` saves their npm caches, which every other run restores.

### When a run is red

Open the failed job first: what it says decides what to do.

- **"The job was not acquired by Runner of type hosted"**: GitHub had no runner,
  and nothing was tested. Do nothing. `rerun-unstarted.yml` reruns the failed
  jobs of such a run, up to five times, 5 to 60 minutes apart, when nothing else
  in it failed. It covers pull requests, `main`, the nightly runs, releases and
  the app update after one, and its own run's summary says what it did. It leaves the merge queue's runs
  alone, a closed or updated pull request's, and a run with any failure of its
  own. Rerunning the failed jobs by hand sooner is safe, a release's included:
  the jobs that published are not run again, and Homebrew is never taken back to
  an older release. If `Rerun unstarted jobs` is itself red, it gave up after
  five reruns: rerun the failed jobs by hand later.
- **A test or a build that failed**: read it. If it is one of the flakes below,
  rerun the failed job once. Otherwise it is the change, or `main`: fix it.
- **"This run likely failed because of a workflow file issue", with no job**: on
  a first contribution, usually a run that was never approved. Approve or push.
- **The nightly run**: it is the only macOS proof of most changes, so a real
  failure there is a broken `main`. Fix it before the next release.

`npm run ci` runs the same steps, once each, in the workflow's order; a build
several jobs share runs once. `node scripts/ci.mjs --list` prints them without
running any.

When you change CI itself:

- A new root config, `bench/` harness, package, or test that reads past its own
  package belongs in `scripts/change-scope.mjs`'s decisions and its tests
  (`scripts/change-scope.test.mjs` fails on an unregistered one).
- Add a new `ci.yml` step to `scripts/ci.mjs` too, or `npm run ci` refuses to
  start. A step a verdict rests on needs an `id`, listed under its job in
  `STEPS_BY_JOB` (`scripts/change-scope.mjs`).
- `relay/` has its own lockfile and installs on its own: the `relay` job sets Node up with `actions/setup-node` and not the setup action, which would install the root's `node_modules` for nothing. A change under `relay/` owes that job, `build-and-test`'s phone e2e (and lint for its `.ts`), and one under `protocol/` owes them beside core's suites. The phone e2e (`packages/web/server/phone/__tests__/phoneLink.relay.test.ts`) installs `relay/` beside the root's `node_modules` and runs the Worker with `wrangler dev`; it is owed by the daemon's relay link and core's `remote/` wire code too, and skips where `relay/` is not installed unless `ORDEWELL_REQUIRE_RELAY` is set.
- `ios/` is Swift and installs nothing from npm: the `ios` job runs on macOS, sets Node up with `actions/setup-node` only for its confirm step and the script that boots its simulator, and fetches XcodeGen at the version and SHA-256 it pins. Its checkout is `ios/`, `protocol/` and `scripts/` alone: a file it comes to read from elsewhere goes in that list, and out of `IOS_NEVER_HAS` (`scripts/change-scope.mjs`). A change under `ios/` owes only that job, one under `protocol/` owes it too, `ios/store/` and `ios/screenshots/` (the App Store page) owe `bench` alone, and `ios/README.md` owes nothing. `npm run ci` skips its steps and `npm run test:changed` names them unverified; `ios/README.md` runs them by hand.
- A new job goes in `STEPS_BY_JOB` and in `Required checks`' needs, and sets up
  through `.github/actions/setup` rather than `npm ci`. `Required checks` must
  stay unskippable by a failed or skipped need: GitHub reads a skip as a pass.
- A test that spawns `node --test` and parses its output must clear
  `NODE_OPTIONS`, since CI's bench steps load a reporter there.

### Known CI flakes

Rerun the failed job once before you dig. These fail on load, not on a change:

- `firstRun.signedOutRunners` and `firstRun.defaultPlanner` journey tests, on a
  timeout.
- `heldConfigStart.rules.e2e`, F1(a).
- The desktop build's daemon smoke, on an `EBUSY` `rmdir`.
- A job cancelled at its time limit (`timeout-minutes` in `ci.yml`; 17 minutes
  for a Windows shard) with its tests passing. If one Windows shard keeps doing
  it, [refresh the shard durations](#refreshing-the-windows-shard-durations).
- `desktop-tour` with its first task stuck.
- The VS Code integration test `interactiveLoginKeepsItsTty`.
- Windows `codexAccountLimits.test.ts`, where `afterEach`'s `rmSync` fails with
  `ENOTEMPTY`.

A second failure is real. Fix it.

### Walking one desktop-tour leg

The tour launches the desktop app from its build, so build first
(`npm run build`) and run it where there is a display. To walk one CI leg's
share instead of the whole tour, set `TOUR_LEG=k/n`, with `1 ≤ k ≤ n`:

```bash
TOUR_STRICT=1 TOUR_LEG=1/2 npm run desktop:tour
```

Each leg still walks every state, because a state is reached from the ones
before it, and shoots and judges only its share of the (theme, size)
combinations; the plan-card fit check, which every leg walks, every leg
judges. With no `TOUR_LEG`, one run walks all of them. `TOUR_STRICT=1`
makes a failing layout check fail the run, as it does in CI; without it the
checks only report. On a headless Linux machine, wrap the command in
`xvfb-run -a`, as CI does.

### Refreshing the Windows shard durations

The twelve Windows shards are packed by each test file's measured duration,
recorded in `scripts/windows-durations.json`. After a Windows suite has grown,
or when a `windows` job warns that its tests ran over eleven minutes, refresh it
from one or more completed CI runs whose Windows matrix passed (the `gh` CLI
does the reading), as a pull request of its own: a refresh moves files between
shards.

```bash
node scripts/refresh-windows-durations.mjs <run-id> [<run-id> ...]
```

It keeps each file's maximum observed time across those runs. The whole record
is packed whatever a change owes, and a file the record does not name goes by a
hash of its path, so a new test file or a narrower run moves no other file. Ties
break on path and then shard index, so the packing is the same on every OS.

CI runs the suites on Linux and again on Windows. `npm run ci` works on either:
on Windows it skips only the bubblewrap sandbox suite, which is Linux's. Run it
from Git Bash there, as CI does: some tests run a script through Git's `sh`,
which a PowerShell or Command Prompt does not put on PATH. If you
work on Linux or macOS, the Windows jobs on your pull request are where a
POSIX-only assumption shows up. [docs/writing-tests.md](docs/writing-tests.md) lists the usual ones.

## Layout

```
packages/
├── core/    Pure TypeScript, zero UI dependencies. Session, PlanStore, Planner,
│            TaskOrchestrator, VerdictEngine, ModelResolver, ModeResolver.
├── cli/     The `ordewell` binary, and tui/ — a pure state reducer and
│            renderer behind a thin raw-mode terminal driver.
├── cli-alias/  Seven lines. Publishes the unscoped `ordewell` package, which
│            just requires @ordewell/cli. Not an npm workspace: the VS Code
│            extension is also named `ordewell` (its Marketplace id is
│            publisher.name = ordewell.ordewell) and npm refuses two
│            workspaces with one name. Install and publish it directly.
├── vscode/  Extension host + React webview.
└── web/     Hono HTTP + WebSocket server. This is the local daemon the CLI and
            TUI talk to over 127.0.0.1 — not a website.
bench/       Offline dev harnesses. Zero dependencies, pure Node.
docs/adr/    Architecture decisions by area, including the ones that were rejected.
```

## Adding a runner

A built-in runner is declared by its manifest and its connector, with one row in
the catalog browser code reads, and every surface — the runner and planner
pickers, `ordewell runners`, help text, model discovery, the VS Code setting
check — reads them. If a runner is missing from a surface, the fix is not an
edit to that surface.

1. **The manifest.** Add `packages/core/src/plugins/builtin/<id>.manifest.ts`
   and list it in `BUILTIN_MANIFESTS` (`plugins/builtin/index.ts`). It names
   the runner (`name` is its id, `displayName` is what every surface shows),
   its command, its modes mapped onto the mode axis, and how its models are
   discovered. List order is picker order. A parser too specific for the
   shared ones is a function in its own file beside the manifest, referenced
   from `modelDiscovery`, not a new name in a shared union.
2. **The connector.** Add the runner's entry to `CONNECTORS`
   (`services/harness/connectors.ts`): the adapter that drives it over its
   programmatic protocol, how it is handed the Ordewell MCP server (ADR-0022),
   and what it would load from a repository (ADR-0028). Having a connector is
   what lets a runner run tasks (ADR-0018), and its `plans` what lets it plan
   (ADR-0009). It also says which agents a planner explores with
   (`plannerAgents`), whether that planner may be offered its own shell
   (`nativeShell`), how its account's limits are read (`accountLimits`) and what
   a container needs to run it (`container`); the last three are `unchecked` or
   null until you have shown otherwise. `acpConnector` answers all four for an
   ACP profile. A usage-limit reader is optional: add `usageLimitReset` only if the runner prints a time.
   A new question about a runner is a new connector field, never an id check or
   a table elsewhere (ADR-0060 R1).
3. **The catalog row.** Add the runner to `RUNNER_CATALOG`
   (`services/runnerCatalog.ts`), which a renderer reads because it cannot load
   the other two: its label, its install page, and `taskOnly` if its connector
   does not plan. `installDocs.test.ts` fails if the row is missing or disagrees.
   Its badge takes a colour from `--ow-runner-<id>` and its tint, in ui's
   `tokens.css` and `design.css`, desktop's `theme.css`, vscode's
   `vscode-tokens.css` and the table in `docs/desktop/design.md`; the badge and
   contrast tests fail until it has one.
4. **The tests.**
   - Copy `plugins/__tests__/declaringABuiltinRunner.test.ts` to see the
     contract: a fake runner declared by its manifest and connector must show up
     everywhere core serves with nothing else edited. If your runner needs an edit
     elsewhere to appear, that is a bug in the seam; raise it in the issue.
   - Run the connector contract tests
     (`services/__tests__/runnerConnectors.contract.test.ts`) against your
     adapter, and give the adapter its own tests with a fake binary.
   - `npm run ci`.

A runner that is a coding-agent CLI is declared as above. A runner that is not
a command — the built-in runner, one per provider, is the one example — differs
in two places:

- **The manifest** sets `runner: { inProcess: true, provider }` (`RunnerLaunch`)
  instead of a command. No `--version` probe runs: the runner counts as
  installed exactly while that provider is configured. Its models come from
  `modelDiscovery` with the method `providers`, that provider's catalog. The
  built-in runner's manifests and connectors are generated per provider
  (`ordewellManifest`, `providerRunnerConnector`), under the provider's id.
- **The connector's adapter** is a `TaskModeAgentAdapter` that spawns nothing:
  it ignores the process deps, reports its tools attached at once and calls the
  attempt's task tools in process (`inProcessTaskTools`). `StructuredSession`
  still drives it, so the queue, approvals, usage and the token-bound
  `task_complete` are unchanged. Model calls go through `ModelClient`
  (`services/model/`), never a provider SDK directly. See ADR-0070 and
  `services/harness/ordewell/`.

The contract tests that start a fake binary (`spawnedConnectors()` in
`harnessTestKit`) skip an in-process runner on purpose; give it tests against a
scripted `ModelClient` instead (`ordewell/__tests__/loopKit.ts`). The static UI
runner catalogs do not list it; the manifest registry does.

There is no list to extend in `cli`, `vscode` or `web`, but for the badge colour
of step 3. Two runner ids appear
there on purpose and are not a place to add yours: the default runner
(`DEFAULT_RUNNERS`, a product choice), and the legacy per-runner VS Code and
environment toggles, which are migration code for three settings that were
never extended. The `web_search:<provider>` names in the allowlist grammar are
search providers, not runner ids.

### Validate against the real binary first

Before committing to a transport, run the agent's real binary and record what
you saw in the issue. Documentation drifts from the program; ADR-0009's
corrections (Codex's method names, `--verbose`, OpenCode's echo) are what this
catches.

- **Headless transport.** Which programmatic mode, its input and output
  framing, and what happens with no TTY (is stdout dropped?).
- **Empty success.** Whether a turn can report success with an empty response.
- **Multi-turn.** Whether one session takes several turns of input.
- **Interrupt.** Whether a turn can be stopped without ending the session.
- **Approvals.** Whether permission requests arrive as structured events that
  can be answered, since the approval cards depend on them.
- **Usage.** Whether usage is reported, and in what units.
- **Resume.** Whether a session id lets a later process resume it, including
  whether a resumed session starts clean or reports a stale interruption.
- **MCP.** Whether it accepts MCP server configuration on the command line or
  in a per-session file, which is how it receives the Ordewell tools.
- **Read-only.** That read-only is enforced at spawn for a planner, not
  requested in the prompt (ADR-0009).
- **Installation.** The version probe, and what a missing binary looks like.
- **Models.** Whether it lists its own models; if not, the discovery source
  and fallback list the manifest carries (ADR-0004).

If the agent is closed source or auth-bundled, say so in the issue: the
planner must fail before the goal is typed when the agent is unusable.

### An ACP runner

An agent that ships its own Agent Client Protocol server needs no adapter:
`AcpAdapter` drives every ACP runner, and what differs between agents is an
`AcpProfile` (ADR-0060). Nine are admitted: GitHub Copilot CLI
(`copilot-cli`), Qwen Code (`qwen-code`), Cline (`cline`), Gemini CLI
(`gemini-cli`), Cursor (`cursor-agent`), goose (`goose`), Antigravity CLI
(`antigravity-cli`), Grok Build (`grok-build`) and Kimi Code (`kimi-code`);
goose, Antigravity CLI, Grok Build and Kimi Code run no read-only task. Copilot CLI is the reference: read
`plugins/builtin/copilot-cli.manifest.ts` and
`services/harness/copilotProfile.ts` before writing yours. Read
`services/harness/clineProfile.ts` too if your agent takes MCP servers only
from a settings file of its own, connects to them only on its first turn,
ignores over ACP the login its own CLI stored, or has no list that takes its
own tools away. Read
`services/harness/geminiProfile.ts` if it names a tool only in its call ids,
connects MCP servers only in a folder it trusts, or is restricted by a policy
file of its own. Read
`services/harness/cursorProfile.ts` if its first report of an MCP call does not
name the tool, or it reports no version: a profile then sets no `minVersion`,
since the check refuses an agent that does not say its version. Read it too if
the only list that takes your agent's own tools away is a settings file in its
home of configuration. Read `services/harness/gooseProfile.ts` if your agent's
request names no tool and only its report of the call does, in `_meta`. Read
`services/harness/antigravityProfile.ts` if it takes an HTTP MCP server only
under a flag of its own, or if a person should be told something once before
it first runs on their account (the manifest's `firstUseNotice`). Read
`services/harness/kimiProfile.ts` if your agent signs in to a provider through
variables Ordewell can hand its key in (`keyRoute`), takes its model only at
spawn (`modelAtSpawn`), or is restricted by a config home holding an allow list.

- **Native servers only.** The agent's own maintainers must ship its ACP
  server. A third-party shim in front of an agent does not qualify
  (ADR-0060 R2).
- **The manifest** is written the same way as any runner's, as in step 1 above.
  `name` is the runner id, and it shares the planner setting's namespace with
  the API vendors' ids in `services/apiProviders.ts`, so it must not equal
  one of them: `kimi-cli`, not `kimi`.
- **The profile** goes in `services/harness/<id>Profile.ts`, and its connector
  entry is `CONNECTORS['<id>'] = acpConnector(PROFILE)`. It is data: the ACP
  arguments, the `minVersion` you checked where the agent reports one, how
  the agent names Ordewell's tools, how a model reaches it, and the routes its
  instructions and modes take. A behaviour your agent needs becomes a profile field any agent can
  use, never a branch on a runner id in the adapter. Instructions go through
  the agent's own channel outside the worktree, or else as a preamble on the
  first prompt; never as a file in the worktree. The agent must advertise
  `mcpCapabilities.http`, or load MCP servers from a settings file of its own
  that an environment variable can name. Ordewell has no stdio bridge, and an
  agent with neither is refused. For the second, set `mcpConfig`: the
  adapter writes the file per process, owner-only, outside the worktree, and
  removes it with the process. A recording must show the agent connecting from
  that file, and the attach is still judged by the server, so an agent that
  ignores the file is refused (ADR-0060 R4). Such a runner cannot run in a
  container. An agent that connects only once a prompt runs sets
  `attach: 'firstTurn'` (R5), and its first turn, a task's prompt or a
  planner's goal, is then the attach check; one that needs its provider key
  in its environment, or can take the key configured in Ordewell, sets
  `credentials`, and `signInRoute` where the agent's own refusal should name
  that route too (R9). Cline's recordings show all three. An agent that
  reads a key from variables or a settings file of its own sets `keyRoute`
  instead: the route names the variables, files and config homes that carry
  the key, and must turn the agent's telemetry off (`telemetryOff`) and pin
  the endpoint beside the key, or the start is refused (R9). Set
  `modelAtSpawn` where the agent's model option is only a placeholder for the
  model its variables named, `mode: { kind: 'env' }` where its mode is a
  variable, `version` where it says its version outside `agentInfo` or not
  truly there, `usage` where a turn's tokens are in the prompt answer's
  `_meta`, and `refusalMeta` where it ends its turn on a refusal without a
  note (R7). `acpProfileCapabilities.test.ts` shows each.
- **Recorded fixtures.** Record every line each side sent in a live run as JSONL
  under `services/__tests__/fixtures/acp/<id>/`, as `{dir, ms, line}`, with
  `dir: "note"` lines for the spawn arguments and for what the run left behind.
  Copilot's recordings show what to cover: discovery, signed out, allow-all,
  an edit and a command asked for, an Ordewell tool call, a cancel, and each
  restricted start. Replay
  them against a live adapter as `copilotCli.test.ts` does. Every claim the
  profile makes about the agent cites a recording. Add the runner to the fakes
  in `services/__tests__/fakeRunners.ts` and to the contract tests' tables.
- **Roles need evidence.** With no `roles`, the runner gets writable tasks
  only. To claim the planner role or a read-only mode (ADR-0060 R3), you need
  all three of these:
  - a `restricted` control that takes the agent's own write and shell tools
    away, as Cursor's deny list in a settings file of the start's own does,
    or, where the agent has no list to take them from, makes it ask before
    every use, as Qwen Code's `--approval-mode default` and Cline's
    `--auto-approve false` do; either shown to hold under ACP;
  - Ordewell's refusal of every edit, delete, move and execute request, which
    the adapter already does;
  - a recording of a write attempt and a shell attempt refused, with nothing
    left behind.

  A planner or a read-only task must also run nothing the repository's config
  names (ADR-0028). An agent that loads hooks or config from the directory it
  starts in, with no switch to stop it, sets `restricted.privateCwd`, as
  Copilot does: it then starts in a private directory of its own and asks for
  every path in the worktree. Record a hook planted in the worktree running on
  a writable start and not on a restricted one, as Copilot's
  `repo-hooks.jsonl`, `planner.jsonl` and `read-only.jsonl` do, Qwen Code's,
  Gemini CLI's and Cursor's `planted-hook.jsonl`, and Cline's
  `repo-hooks.jsonl`, `read-only-hooks.jsonl` and `planner.jsonl`. A variable
  that moves the agent's config home is not that switch unless a recording
  shows it: Cline's `CLINE_DIR` left the worktree's hooks running
  (`repo-hooks-cline-dir.jsonl`).

  An agent made to ask before every use of its tools leaves the adapter to
  refuse each by its kind, a request to switch modes included, and the
  recordings must show it. Never claim a role through the agent's own plan or
  read-only mode if a request to switch modes leaves it, and record that mode
  rather than trust its name: Gemini CLI's own plan mode refused Ordewell's
  tools and let the model write a `.md` file. An agent that defers MCP tools
  until the model loads them names its loading tool in
  `restricted.toolSearch`, so a restricted start's prompt says to load each
  Ordewell tool first.

  An agent with no deny flag, whose controls are a settings file or a hook,
  is handed them in `restricted.files`: each is written 0600 into that
  private directory and named to the agent by a variable, a flag, or another
  of the files. Render each from the directory's path alone, with no key or
  token in it, and name a script's interpreter in the setting that runs it,
  since nothing there is executable. List in `restricted.configDirs` the
  variables that move the agent's config home, so the user's global rules,
  hooks and skills do not load; a file named `<VARIABLE>/<file>` is written
  inside that home, as Cursor's `CURSOR_CONFIG_DIR/cli-config.json` is. Both
  are a layer under Ordewell's refusal by kind, and the role still needs the
  recording above. An agent that refuses a denied tool without asking, as
  Cursor does, sends Ordewell no request to refuse, so its recordings must show
  the refusal in its own words and nothing left behind; deny its reads too if
  its own reads reach past the directory it starts in.

  An agent whose own policy file can deny its tools, as Gemini CLI's can, is
  handed that file in `restricted.files` at every tier it reads one from the
  command line, so a rule the person saved cannot outrank it. The refusal
  must reach the transcript: a rule that hides a tool from the model leaves
  no call to record, so Gemini's rules match every call instead
  (`argsPattern = "."`) and each is refused as a failed tool call. Name
  Ordewell's tools in full, as the agent names them, where it checks an MCP
  call under more than one server name.

## Releasing

Releases are driven by a version tag. On a `release/X.Y.Z` branch, bump every
package to the same version, and pin every internal `@ordewell/*` dependency to
it exactly (no `^`: the packages release in lockstep), write each changelog's
entries for the new version ([below](#writing-the-changelog)) and commit as
`release: X.Y.Z`. Open a pull request,
and once its required checks pass, queue it with `gh pr merge <number> --merge
--auto` (or "Merge when ready" on GitHub). That command returns before the pull
request has merged, so wait until `gh pr view <number> --json state,mergeCommit`
reports `MERGED`. A pull request queued ahead of the release lands before it, so
check that the commits since the last tag are the ones the changelog describes,
and add what is missing. Then wait for `main`'s push CI to pass on the merge
commit (if the queue landed later pull requests in the same push, that commit
has only its own merge-queue run, which is the one to read), put an annotated
tag on that commit and push only the tag:

```bash
git tag -a vX.Y.Z <merge-sha> -F notes.md --cleanup=verbatim && git push origin vX.Y.Z
```

`notes.md` holds the version's changelog entries. The tag's message becomes the
GitHub Release notes, so a lightweight tag would publish the commit message
instead. `--cleanup=verbatim` keeps Markdown headings, which git otherwise drops
as comments.

### Writing the changelog

Pull requests do not edit the changelogs, so the release writes the entries,
from the pull requests merged since the last tag. List them:

```bash
git fetch origin --tags
git log --first-parent --format='%h %s' vPREVIOUS..origin/main
gh pr list --repo ordewell/ordewell --base main --state merged --limit 500 \
  --search 'merged:>=YYYY-MM-DD' --json number,title,author,body,mergeCommit
```

The first list is the one that counts: each line names the pull request it
merged. The second, from the day of the previous tag, gives each one's author and
description; leave out any whose merge commit the first list does not hold.

For each one a user would notice, write an entry in `CHANGELOG.md` under the new
version, in plain words, starting from the sentence under its "What this
changes". Name its issue or pull request, and credit a contributor from outside
the project by handle: `(#569; thanks @handle)`. Some pull requests carry an entry
under `[Unreleased]` already: move it, and do not write it twice. Leave out what
no user sees (CI, tests, refactors, a dependency bump with no effect on them),
unless a contributor from outside sent it: that gets a line under
**Contributors**. Then copy what a VS Code user sees to
`packages/vscode/CHANGELOG.md`, which ships in the extension and keeps only that.

If the iPhone app changed, write what is new in it in `ios/store/whats-new.txt`, for
people and since the version in the App Store: without that the app update is not sent
([ios/README.md](ios/README.md#update-the-app)).

### Before and after the tag

Wait for `CLI build` and `Desktop build` on the push that landed the release on
`main` too, on its last commit if the queue landed later pull requests with it:
they are its real macOS builds. Neither is required, so nothing else stops a tag
whose app does not build there.

Before tagging a release that signs the macOS CLI binaries, rehearse the
signing on `main`: `gh workflow run cli-build.yml --ref main -f
rehearse_signing=true` signs with the Developer ID and notarizes, as the
release will, and attaches nothing to any Release (ADR-0065 C4).

The tag triggers `.github/workflows/release.yml`, which first runs the full CI
workflow — every check, the real engine included — so a tag cannot publish a
commit that has not passed all of them. A tag on a commit `main`'s push CI, or
the merge queue's CI run, already passed reuses that run instead of repeating it. The publish jobs then
verify the tag matches every `package.json` and build, then:

- **npm**: publishes in dependency order — `core`, `web`, `cli`, then
  `cli-alias` (not a workspace — see Layout) — each one's `dependencies` must
  already resolve on the registry when it lands.
- **VS Code**: packages the extension, publishes it to the Marketplace, then
  publishes the same `.vsix` to Open VSX so Cursor, VSCodium and Windsurf never
  lag a release.

Once both have published, the workflow creates the GitHub Release, attaches the
CLI archives, `install.sh` and `SHA256SUMS` (and the desktop installers when the
repository variable `ORDEWELL_RELEASE_DESKTOP` is `true`), and marks it latest
if it is the highest version. From those files it publishes to
`ordewell/homebrew-tap` when `HOMEBREW_TAP_TOKEN` or
`HOMEBREW_TAP_DEPLOY_KEY` is set, and, for a release with the desktop app and
`WINGET_TOKEN`, opens a pull request on `microsoft/winget-pkgs`.

When that run has ended, `app-store-update.yml` sends the iPhone app to Apple if it
changed. It is a run of its own, so its failure is never the release's. What it
did is in its summary.

Secrets required: `NPM_TOKEN` (npm publish access), `VSCE_PAT` (Marketplace
scope) and `OVSX_PAT` (an Open VSX access token). The Open VSX step fails the
job when `OVSX_PAT` is unset, after npm and the Marketplace are already
published — set it before tagging. `prepublishOnly` rebuilds each npm package
first, so `dist/` can never be stale. Versions on npm are immutable — bump
carefully, and keep all versions in lockstep.

### Run on GitHub

`.github/workflows/run-on-github.yml` runs in other people's repositories, at the
commit they pinned, and installs the one release `scripts/run-on-github/release.json`
names, by its SHA-256. A release cannot name itself, so after one that it should use:

1. Put the version there with the hash of `run-on-github-run.tar.gz` from the
   release's `SHA256SUMS`.
2. Run a goal through it in a repository of your own.
3. Once that is on `main`, put its commit in the caller file wherever that is
   published. Repositories that use it move only when they change the commit.

`scripts/run-on-github/opencode/` holds the OpenCode it installs, by its lockfile
(`npm install --package-lock-only` there).

## House style

- **No `any`.** The codebase went through a deliberate sweep to remove it; please
  don't reintroduce it. Reach for `unknown` and narrow.
- **Comment the *why*, never the *what*.** Match the density of the file you're
  editing. A comment explaining that a loop iterates will be removed.
- **Deep modules.** One module owns one concept end to end, with a narrow
  interface. If you find yourself threading a flag through four layers, the seam
  is in the wrong place — say so in the issue.
- **Verdicts come from evidence.** A task completes when the runner calls
  `task_complete` bound to the attempt's token. Never make the model the
  tie-breaker.
- **README.md is authoritative.** The `README.*.md` translations may lag it, and
  each names the commit it was translated from. No further README languages for
  now, since each wording change has to be made in all of them.

## Pull requests

- Branch from `main`.
- Keep the diff to one concern.
- The [pull request template](.github/PULL_REQUEST_TEMPLATE.md) asks three
  short questions about who met the problem, where else it could happen and what
  the change costs to keep; "I don't know" is a fine answer.
- While iterating, `npm run test:changed` runs what a pull request owes that
  this machine can prove, at CI's tiers: full suites with their coverage
  floors, quick suites, and the steps every change owes, with the rest named
  as UNVERIFIED ([while you iterate](#while-you-iterate)). `npm run test:quick`
  skips the slow real-git e2e files. Neither replaces the full suite: make sure
  `npm run ci` passes before pushing. It runs every step of CI's workflow
  locally, the full suite with its per-file coverage floors included.
- CI on a pull request runs what the change can reach (`scripts/change-scope.mjs`):
  a package and those built on it, with a coverage leg for each, and everything
  for a path it cannot judge. A docs-only change runs the verify scripts and
  repository-wide guards. A push to `main`, a release tag, the nightly run and a
  manual run run everything, save a push or a release whose exact commit a
  full run already passed ([how CI is laid out](#how-ci-is-laid-out)).
  `Required checks` is the one status to look at: it fails if a job skipped
  anything the change owed.
- If you changed anything a container runs, `npm run test:containers` runs the real
  harnesses in a real engine. It needs Docker and builds a large image, so `npm run ci`
  leaves it out and CI's `real-engine` job runs it, on a pull request whenever core
  changed. A skipped test there is not a pass:
  [docs/containers.md](docs/containers.md#checking-it-yourself) says what it reports.
- Describe what you changed and why. If it changes behaviour a user can see, say
  what they'll notice, in one plain sentence: the release writes the changelog
  entry from it.
- Do not edit `CHANGELOG.md` or `packages/vscode/CHANGELOG.md`. Entries added at
  the same spot make every open pull request conflict with the next one to
  merge, so the release writes them all and credits you by your GitHub handle
  ([how](#writing-the-changelog)). An entry your pull request already has may stay.
- `main` merges through a merge queue: choose "Merge when ready" on GitHub, or
  run `gh pr merge --auto`. The queue runs the full CI (all but the iOS job) on
  your change merged with `main` and everything
  queued ahead of it, so your branch does not need updating against `main`;
  merge `main` in only to resolve a conflict.

By contributing, you agree that your contributions are licensed under the
Apache License 2.0, the same as the rest of the project. Contributors are
credited in [AUTHORS.md](AUTHORS.md).

## Security

Do not open a public issue for a security problem. See [SECURITY.md](SECURITY.md).
