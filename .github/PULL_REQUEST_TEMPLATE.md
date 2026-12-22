<!--
Thanks for the pull request. Keep the diff to one concern — a PR doing two
things takes more than twice as long to review.
-->

## What this changes

<!-- Start with one plain sentence a user would understand: what they will
     notice. The release writes the changelog entry from it and credits you, so
     leave CHANGELOG.md alone. If users will notice nothing, say so.
     If it fixes an issue, write "Fixes #123". -->

## Why

<!-- The problem, not the patch. If it contradicts an ADR in docs/adr/, say
     which one and why the trade-off should change. -->

## How it was verified

<!-- What you actually ran. "Tests pass" is less useful than "added a failing
     test for X, confirmed it fails before and passes after". -->

## Checklist

- [ ] `npm run lint && npm run typecheck && npm test` passes
- [ ] Comments explain *why*, not *what*, and match the density of the surrounding file
- [ ] No new `any`
- [ ] A decision that is hard to reverse, surprising and a real trade-off comes with an ADR (or an edit to the one that owns it); see docs/adr/README.md. `node scripts/verify-adr.mjs` passes
- [ ] "What this changes" says in one plain sentence what a user will notice; `CHANGELOG.md` is not edited
- [ ] No quantified performance or cost claims added to user-facing text
