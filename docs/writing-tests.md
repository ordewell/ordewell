# Writing tests

What a test in this repository has to do to pass on every machine CI uses.
How to run them is in [CONTRIBUTING.md](../CONTRIBUTING.md#the-checks).

## Time

- A test that depends on the time of day (a usage-limit "resets 8:10pm") fails
  for the hour after that time. Derive such a time from the clock, or fake it,
  instead of fixing it. A recorded fixture with a fixed future instant expires
  the same way.
- `vi.waitFor` waits up to ten seconds here, not vitest's one
  (`vitest.setup.ts`), and a test may run for thirty, because real git and
  file-system events can take past a second on a loaded machine. Pass a
  `timeout` only to wait longer still.
- On Windows, where git and processes take several times as long, every limit is
  three times longer: the defaults (`vitest.shared.ts`), each `vi.waitFor`'s, and
  a test's own, which it writes as `patient(ms)` from `@ordewell/core/testing`.

## Paths, homes and temp folders

- Build paths with `path`, never `/`-joined strings or a `:`-joined PATH.
- Compare a path git or the OS printed with `realpathSync.native`: on Windows it
  may differ by an 8.3 short name, the drive letter's case or its slashes.
- A test that needs a home of its own sets one with `setEnv(homeEnv(dir))` from
  `@ordewell/core/testing`, since HOME alone moves no home on Windows. Every test
  file already starts under a throwaway one.
- Each run has a temp folder of its own, removed as it ends
  (`scripts/test-temp.mjs`), so a test makes what it needs under `os.tmpdir()`.
  Product code makes a temp folder with `scratchDir`, which sweeps what a killed
  Ordewell left.

## Programs

- A fake CLI is a Node script with a `.cmd` and a `.ps1` shim beside its POSIX
  one, put on PATH with `pathWithFake`.
- The Windows suites run under Git Bash, as CI's do, so a test may use its `sh`
  as a tool.
- Skip on Windows (`it.skipIf(process.platform === 'win32')`, with the reason)
  only a test whose subject is POSIX-only: bubblewrap, Seatbelt, signals and
  process groups, file modes, `/dev`, a file name Windows cannot hold (a line
  break, a `"`), containers.
- CI, `npm run ci`, `test:changed` and the other harnesses start the mock provider
  on `--port 0` and read the port from its ready line (`bench/live/start-mock.mjs`),
  so two worktrees' runs never collide on 3799. Do the same in a new harness.
