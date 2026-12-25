---
status: accepted
---

# 0075 — The first useful run asks for feedback, once per machine, and sends nothing

## Problem

Someone who has just had a run do them some good is the person most likely ever
to give feedback or star the repository, and at that moment Ordewell said
nothing: the link to the feedback discussion was in the READMEs alone. A prompt
for it must not become the thing users complain about: it must come once, never
in a script's log or a CI job, never in the way of a run or of anything the
person has to answer, and never send anything. Waiting for a run whose every
task passed asks too little of the people it should reach: a plan that holds
one skipped task, every time, never does. What counts as useful, and what
"once" means when the TUI, the desktop app and VS Code share one machine, have
to be decided once, since a notice that comes back is the failure people
remember.

## Decision

**The first time on a machine that a run has ended with nothing waiting for the
person, and either a task's changes were merged into their branch or every task
passed, the surface the person is at shows one notice asking how it went; the
notice is recorded before it shows, so no surface on that machine shows it
again, and nothing is sent.**

- **What counts.** The Session judges it, with core's `feedbackDue`, and says
  so on the message a surface already draws, so the three surfaces follow one
  rule:
  - no task of the plan is failed or blocked by a failure, and nothing waits
    for the person: no escalation (ADR-0053), no approval, no landed work left
    to merge, no planner paused on its context or usage limit; and
  - changes a task made are in the person's checkout by a merge, Ordewell's or
    their own, whatever its other tasks did; or every task of the plan passed
    (`everyTaskPassed`), which is all that a run that merges nothing by design
    can show: isolation off, a folder that is no repository, research and ops
    tasks.

  A run whose tasks changed nothing is not a merge, though Ordewell clears it
  up as merged.
- **When.** At `run_concluded` (`feedbackDue`), and not `execution_complete`:
  at Act the supervisor's closing turn follows the first end and may continue
  the run (ADR-0029), and the notice never appears during a run. An end that
  stands only because the planner cannot go on (`supervisorHeld`) is not the
  moment. A merge says so itself (`feedbackDue` on `isolation_merge`) where no
  end follows it: a Merge all after the run ended, in the same session or one
  reopened, and the merge that closes a run of tasks started one at a time. An
  older daemon says neither, and its end is judged as before, by every task
  having passed. A merge by hand after the run ended sends no message, so it
  asks nothing; the next run that counts does.
- **Once per machine.** `claimFirstRunFeedback` in core creates
  `first-run-feedback.json`, holding `shownAt`, in `globalDataDir()`
  (`~/.ordewell/`, beside the version check's file), owner only, and creates it
  exclusively: the claim is the record. Any file already there, readable or
  not, counts as shown; a record that cannot be created is not shown, since
  nothing would then stop it at every passed run. The TUI, the desktop's main
  process and the VS Code extension host claim through the same file, so the
  surface that claims first is the only one to show it, and what the person
  then does (an action, the dismiss, nothing) changes nothing.
- **Only where a person is.** The surface says whether one is: the TUI from its
  terminal (stdin and stdout both a TTY), the desktop app unless its windows
  are hidden for a test run, VS Code unless the extension host runs under test.
  `CI` set to anything but empty, `0`, `false` or `no` counts as no one there. A
  headless command (`ordewell run`, `ordewell plan`) never shows it. A run that
  ended with no surface watching is not told again, so it is not asked about;
  the next one is.
- **The off switch.** `ORDEWELL_NO_FEEDBACK_NOTICE` set to `1`, `true` or
  `yes`, read as the version check reads `ORDEWELL_NO_VERSION_CHECK`
  (ADR-0048): nothing is shown and nothing written.
- **The words.** One table in core (`FIRST_RUN_FEEDBACK`), so every surface
  says the same: "How did it go?" and "Ordewell is open source and built in the
  open, and feedback from a first run is what it needs most.", with two
  actions, "Tell us how it went", which opens
  https://github.com/ordewell/ordewell/discussions/115, and "Star on GitHub",
  which opens https://github.com/ordewell/ordewell. No exclamation, no claim.
- **Nothing is sent.** Showing and recording it make no request; a browser
  opens only when the person picks an action.

## Where it shows

Each surface shows it where it shows the version check's notice (ADR-0048), in
a form that takes no focus and holds nothing up:

- **The TUI** adds a line to the conversation, held in place so a scrolled
  transcript does not move: "How did it go? Ordewell is open source and built
  in the open, and feedback from a first run is what it needs most. Tell us how
  it went: /feedback · Star on GitHub: /star · Share this run: ordewell report". The last is core's `shareTip`, said by the TUI alone: the desktop app and VS Code have no shell to type it in. It names `ordewell report`, which prints a Markdown summary of the run from local state and sends nothing ([sharing a run](../../sharing-a-run.md)). `/feedback` and `/star` open the
  pages with the platform's own opener (`open`, the Windows URL handler,
  `xdg-open`) and say which page opened; where none can start, as on a Linux
  terminal with no display over SSH, they name the page to open by hand. The
  commands stay after the notice. A line needs no dismiss: anything that took a
  key would take it from the composer.
- **The desktop app** shows a banner, "How did it go?", with Tell us how it
  went, Star on GitHub and Dismiss; an action closes it too. Its title is said
  once by the window's polite live region. The window asks main when ui's
  `SessionView` cues `feedbackDue`, or `merged` with it; main holds the claim
  (`feedback.claim`), as it holds the version check.
- **VS Code** shows an information message with the two actions, from the same
  cues; VS Code's own close is the dismiss.

## The hint after a merge

Beside the notice, and on its own record: the first time a run's work is
merged in a workspace once the machine has been shown the notice, the terminal UI and the desktop app say one line, "Share
this run: `ordewell report` writes a summary and an optional README badge."
(`SHARE_HINT`). It asks for nothing: no star, review or follow. Core's
`claimShareHint` makes the claim, a file per workspace in `globalDataDir()`
(`share-hint-<hash of the workspace path>.json`, created exclusively, never in
the workspace), and is off wherever this notice is: no person at the surface,
`CI`, `ORDEWELL_NO_FEEDBACK_NOTICE`. A merge can be the moment for both, and only one
may show: `claimShareHint` hands out nothing until the notice's record exists,
and each surface asks for the hint before the notice, so a merge that brings the
notice brings no hint, and the hint waits for a later one. The daemon says
nothing of it, since
`ordewell run` prints the daemon's notices: each surface asks at its own
`isolation_merge` that landed, the terminal UI as a line held in place, the
desktop app as a line of the conversation (copyable, with no button, setting or
menu entry, since the app has no shell to run it in). VS Code says nothing.

## Testing decisions

The rule is proved through a Session: `run_concluded` and `isolation_merge` as
it broadcasts them, over the fake isolation. `claimFirstRunFeedback` is the seam
for "once": its tests inject the state directory, the environment and the clock,
and assert on its answer and on what the directory holds, so a test never
touches a real home. Each surface is driven from those messages as its stream
delivers them: the TUI through its inbound router,
reducer and effects with the real claim on a temporary directory (the pattern
of `executionAction.test.ts`), the desktop through the frame with every view
registered and a fake daemon pushing frames (as the update notice's tests do),
and VS Code through `handleSessionMessage` and a fake `vscode`. The desktop
e2e environment sets `ORDEWELL_NO_FEEDBACK_NOTICE=1` beside
`ORDEWELL_NO_VERSION_CHECK=1`, since its plans pass on a fresh home; CI's own
`CI` keeps it off there.

## Considered options

- **A field in `version-check.json`.** That file is already per machine and
  shared by every surface. Rejected: a release that rewrites it keeps only the
  fields it knows (ADR-0048), so an older copy beside a newer one would drop the
  record and the notice would show again; the version check's off switches
  promise no file at all, which a field written here would break; and a file
  the version check recreates, as it does one with no install ID, would lose it.
- **Only a run whose every task passed.** Rejected: one skipped or failed task
  a run, and the person it was made for never sees it.
- **Ask despite a failed task, once something was merged.** Rejected: a failure
  is what the person is busy with.
- **Each surface judges it from the run view.** The view has the tasks and what
  is left to merge. Rejected: it keeps no trace of a merge that cleared the run,
  and three surfaces would each hold the rule.
- **At `execution_complete`.** Sooner, by a closing turn. Rejected: at Act that
  turn may continue the run, and the notice would then show during it.
- **Record it when the person acts or dismisses it.** Rejected: a notice
  ignored, or a window closed under it, would come back at the next passed run.
  Recording before showing is what makes it never twice.
- **A modal, or a prompt that takes the keyboard.** Rejected: it takes focus
  from whatever the person turned to next, and in the TUI an overlay takes the
  composer's keys.
- **The version check's off switches turn it off too.** Rejected:
  `ORDEWELL_NO_VERSION_CHECK` and `DO_NOT_TRACK` are about what leaves the
  machine, and this sends nothing; a switch of its own keeps both meanings
  plain.

## Consequences

- Deleting `~/.ordewell/first-run-feedback.json` makes the next run that
  counts show it once more.
- Two surfaces ending runs together cannot both show it: an exclusive create
  has one winner, and needs no lock that a dead process could leave behind.
- A machine whose home cannot be written never shows it.
- That a merge brought changes in is read off the run record, which a merge of
  everything clears, and is not saved with the plan: a session opened anew twice
  after such a merge, whose remaining tasks then merge nothing, is judged by
  every task having passed.
- The TUI keeps `/feedback` and `/star` as commands; the CLI has no headless
  counterpart, since a headless command opens no browser.

## History

- 2026-11-21 — accepted.
- 2026-12-06 — the terminal notice names `ordewell report`.
- 2026-12-12 — a merge's work says the one-time hint to `ordewell report`, in the terminal UI and the desktop app.
- 2026-12-25 — asked once a run's changes are merged and nothing waits for the person, whatever its other tasks did, not only when every task passed; the hint to `ordewell report` waits for the notice.
