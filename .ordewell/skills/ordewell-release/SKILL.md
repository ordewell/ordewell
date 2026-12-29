---
name: ordewell-release
description: Attach to tasks that prepare, tag, publish or verify an Ordewell release; not to feature, fix or docs tasks.
applies-to: task
---

# Releasing Ordewell

Read [CONTRIBUTING.md](../../../CONTRIBUTING.md#releasing) first: it is the
source of truth, and it wins over this checklist. `.github/workflows/release.yml`
says what each publish job does. Do only the stages your brief asks for.

## Safety rules

- Never publish, push a tag, merge, or bump minor or major unless your brief asks.
  The default bump is a patch.
- npm versions are immutable. A bad version is never overwritten or reused.
- Never delete, move, force-push or re-push a pushed tag.
- On any failure, stop and report the step, the run URL and what is already
  published. Do not improvise a recovery.

## Prepare

1. `git fetch origin --tags`, then work on a `release/X.Y.Z` branch in a separate
   worktree from `origin/main`. Never use the user's checkout.
2. Confirm with the maintainer which version they want. Releases stay on the
   current minor line unless they say otherwise. Confirm that tag `vX.Y.Z` and
   that version on npm do not exist yet, and that no newer tag or GitHub Release
   exists. Check when each publish token was last updated (`NPM_TOKEN`,
   `VSCE_PAT`, `OVSX_PAT`: the `updated` date in `gh secret list`), since an
   expired one fails its publish job, possibly with another channel already
   published.
3. Set every `package.json` to X.Y.Z, `packages/cli-alias` included. Every internal
   `@ordewell/*` dependency pins `X.Y.Z` exactly, with no `^`.
   Update `package-lock.json` and the old version's mention in `SECURITY.md`.
   No README names the current version, so a release edits none; the previous
   `release:` commit shows which other files changed.
4. Write the changelog entries. PRs do not edit `CHANGELOG.md`, so
   `[Unreleased]` is not the list of what changed: list every PR merged since the
   previous tag from GitHub, as CONTRIBUTING.md's
   [Writing the changelog](../../../CONTRIBUTING.md#writing-the-changelog) says,
   and write each missing entry a user would notice, crediting each outside
   contributor by handle. Put them, with any entry already under `[Unreleased]`,
   under the new version and its date in `CHANGELOG.md` and, for what a VS Code
   user sees, in `packages/vscode/CHANGELOG.md`. Report the PRs you left out.
5. If the iPhone app changed since the version in the App Store, write what is new in it, for people, in `ios/store/whats-new.txt`, and run `node scripts/app-store.mjs --check`.
6. Run `node .github/workflows/verify-release-tag.mjs vX.Y.Z` and the checks in
   AGENTS.md, then commit as `release: X.Y.Z`.
7. If this release signs the macOS CLI binaries, rehearse the signing as
   CONTRIBUTING.md describes.

## Merge and tag

1. Open the PR. Required checks must pass on its exact head SHA.
2. Merge it, then wait for main's push CI to pass on the merge SHA. The CLI
   build and the Desktop build must be green too, on the push that landed it,
   with their macOS jobs run and not skipped: the version bump changes the
   lockfile, which makes main's push build macOS. The queue builds none. If the
   queue landed later PRs in the same push, that run is on the push's last SHA.
   If PRs landed since you listed them, add their entries first. Before tagging a
   release that signs the macOS CLI binaries, run the CLI build's signing
   rehearsal on main and wait for it (`gh workflow run cli-build.yml --ref main
   -f rehearse_signing=true`). A job "not acquired by Runner" never started: `rerun-unstarted.yml` reruns it, up to
   five times, so wait. If that workflow gives up, rerun the failed jobs by hand.
   Other known flakes are in CONTRIBUTING.md.
3. Keep waiting on CI in your own turn: sleep, then poll. Do not pause to ask
   whether to keep waiting.
4. Check that the secrets CONTRIBUTING.md lists exist, by name only
   (`gh secret list`). A missing `OVSX_PAT` fails the run after npm and the
   Marketplace have published.
5. Create an annotated tag `vX.Y.Z` on that merge SHA, as prior releases did
   (`git cat-file -p <previous tag>`). Its message is the version's changelog
   notes, which become the GitHub Release notes. Pass `--cleanup=verbatim` so
   Markdown headings survive. Push only that tag.
6. Watch the `release.yml` run to its end. Read the job notices too: a skipped
   publish can leave the run green.

## Verify each channel

- **npm**: `npm view <name>@X.Y.Z version` for `@ordewell/core`,
  `@ordewell/web`, `@ordewell/cli` and `ordewell`. npm can take about 30 minutes
  to show all four. Keep polling; a slow listing is not a failure.
- **GitHub Release** (`gh release view vX.Y.Z`): CLI archives, `install.sh` and
  `SHA256SUMS` are attached; desktop installers too when the repository variable
  `ORDEWELL_RELEASE_DESKTOP` is `true`. The highest version is marked latest.
- **VS Code Marketplace** and **Open VSX**: both list X.Y.Z for
  `ordewell.ordewell`. Listings can lag the job; say so if one does.
- **Homebrew**: `ordewell/homebrew-tap` carries X.Y.Z and the `homebrew-verify`
  jobs passed. Without a tap credential nothing is published. If only the tap
  publish failed, report it and name the `homebrew-publish.yml` workflow.
- **winget**: only with the desktop app and `WINGET_TOKEN`. Report the pull
  request on `microsoft/winget-pkgs` and its state. Submitted is not approved.
  While upstream has no Ordewell package yet, the job skips if the token
  account's open `New package` pull request is still there: report that and do
  not retry.
- **App Store**: the `App Store update` run that starts as the release run ends.
  Report its notice: sent to App Review, nothing changed, or one is with Apple
  already. Red because What's New was not written: write it and merge it to
  `main`, and the daily run sends the app. Its failure is not the release's.

Report every channel as verified, pending, skipped (with the job's reason) or
failed. Never report one as published from a green job alone.

## Security advisories fixed in the release

- Post any comment on the advisory before you publish it. Comments close once
  it is published.
- Publish it with this release as the patched version, once the release is
  verified.
- Request CVEs for it. They are assigned later, so report them as requested.
