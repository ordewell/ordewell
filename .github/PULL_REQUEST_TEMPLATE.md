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
     which one and why the trade-off should change. Then answer each question
     in a few words; "I don't know" is fine. -->
- Who met this? (a link, or "I did")
- Where else could it happen? (other agents, apps or systems you looked at)
- What does it cost to keep? (setting, screen text, dependency, translation, or "nothing")

## How it was verified

<!-- What you actually ran. "Tests pass" is less useful than "added a failing
     test for X, confirmed it fails before and passes after". -->

## Checklist

- [ ] A decision that is hard to reverse, surprising and a real trade-off comes with an ADR (or an edit to the one that owns it); see docs/adr/README.md. `node scripts/verify-adr.mjs` passes
- [ ] No quantified performance or cost claims added to user-facing text
