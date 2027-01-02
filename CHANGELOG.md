# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
While Ordewell is pre-1.0, minor versions may contain breaking changes.

## [Unreleased]

## [0.20.6] - 2027-01-02

**Ordewell's built-in agent finds your files again when ripgrep is installed.**

The built-in agent is the one that runs on your own API key. If your tasks run with
Claude Code, Codex or another agent, this fault did not touch you.

### Fixed

- With ripgrep installed, the built-in agent's searches did not work in a task that has
  its own copy of your project, which is the usual way. Text search found nothing. File
  search found nothing inside folders, unless it asked for every file. The agent was told
  that nothing matched, so it could miss code or need more steps. This was so since
  0.13.4, in November. Both searches now find your files (#1042).
- The built-in agent's searches leave out files that git ignores. Before, a list of all
  files could name them, and on a computer without ripgrep a text search could show what
  is in them, such as the keys in an `.env` file (#1042).
- When the built-in agent uses a file pattern that cannot be read, it is told so. Before,
  it was told that no file matched (#1042).

## [0.20.5] - 2027-01-02

**A task that was cut short now reads "interrupted", not failed, in the desktop app, in
VS Code and in the terminal. The planner finds files in folders with brackets in their
name, as Next.js uses for routes.**

### Changed

- A command that gets an option without its value now stops and names the option. Before,
  `ordewell stop --session-id` with nothing after it acted on your last session
  (#1005; thanks @Beehtrix).

### Fixed

- A task that was cut short because Ordewell stopped reads "interrupted", not failed, in
  the plan, on its card and under **Needs you**. `ordewell status`, `ordewell run` and
  `ordewell report` count it apart from the tasks that failed. You can still resume or
  retry it (#1032).
- The planner finds files in folders such as `app/[id]/`. Before, it was told that no file
  matched (#1033; thanks @FayazNoor).
- In the terminal app, lists and code indented with tabs keep their depth, in replies and
  in text you paste (#1034; thanks @FayazNoor).
- A comment after a value in `.ordewell/env` is no longer read as part of the value
  (#1035; thanks @FayazNoor).
- Ordewell tells you to run `direnv allow` also when the path of your project has a space
  in it (#1036; thanks @FayazNoor).
- When the planner looks up a name, it also finds C macros, generic Kotlin functions, Lua
  methods and Java annotations (#1039; thanks @FayazNoor).
- In the desktop app, a CSV file with semicolons opens in its columns when a title or a
  blank line stands above the table (#1038; thanks @FayazNoor).
- In the desktop app's Markdown preview, a picture with a comma in its address shows as
  the README asks (#1037; thanks @FayazNoor).

**In the next version of the iPhone app**

- A task that was cut short reads "interrupted" in the plan, under Needs you and in
  notifications (#1032).

## [0.20.4] - 2026-12-31

**Every notice in the desktop app can be closed or goes away by itself, and
`ordewell status` and a task's log say when a task was cut short.**

### Fixed

- In the desktop app, the notices about **Merge all** have a **Dismiss** button (#1028).
- In the desktop app, the notice that the graph cannot draw a plan goes away once it can
  (#1028).
- When your files cannot be staged before a merge, the desktop app's notice no longer
  starts with "the workspace:" (#1028).
- A task that was cut short because Ordewell stopped now reads "interrupted", not failed, in
  `ordewell status` and at the top of its log (#1028).

## [0.20.3] - 2026-12-31

**Two sessions started at the same moment in one project no longer get in each other's
way, and files saved on Windows are read and searched like all others.**

### Fixed

- Two sessions started at the same moment in one project no longer get in each other's
  way. Before, one of them could stop before its tasks were done (#1022).
- When Ordewell is killed while a run starts, the next start clears what that one left
  behind (#1022).
- Settings files that a Windows editor saved with a byte-order mark are now read: the
  project's MCP servers, Codex's `config.toml`, Claude Code's and Cline's settings,
  `package.json` and `pnpm-workspace.yaml` (#1020; thanks @FayazNoor).
- In files with Windows line ends, the built-in agent's search shows short project paths,
  as in any other file (#1021; thanks @FayazNoor), and a search pattern that ends in `$`
  finds its lines (#1024).
- In the terminal app, a task that was cut short because Ordewell stopped reads
  "interrupted", not failed (#1024).
- In the desktop app, the notice that some of your changes could not be restored has a
  **Dismiss** button (#1024).
- In a very narrow VS Code sidebar, a closed subagent shows what it is about, not only a
  few letters of it. Open it to see its model (#1023).

**In the next version of the iPhone app**

- A closed subagent shows what it is about (#1023).

## [0.20.2] - 2026-12-31

**When a task asks you a question, you can now answer it in your own words. Merging,
discarding and resuming say less and say it once, and a long answer from a subagent
no longer fills the chat.**

### Added

- **Answer a task in words.** When a task asks something open, such as a name or a
  choice, type your answer in the desktop app, in VS Code or on your phone, and the
  agent goes on with it. **Approve** is still one click. An answer counts only for
  the question you were looking at (#1010).
- Code blocks in the chat and in the Markdown preview have a button to copy them,
  and one to wrap long lines (#1006; thanks @SUNsung).
- **Install the terminal app with Nix** on Linux:
  `nix profile install github:ordewell/ordewell` (#980; thanks @npyramid).
  `ordewell update` then tells you how to update it with Nix (#1015).

### Changed

- A closed subagent takes at most three rows, not its whole answer. Open it to read
  the brief, the steps and the answer (#1012).
- After you merge or discard a run, the planner knows it. It no longer says that the
  work still waits, or offers to undo work that is gone (#1007).
- Merging, a merge that is refused, and running a plan with nothing left are one line
  each, with what to do next (#1011).
- Resuming a run no longer tells you to rescue work that the task is already going on
  with (#1011).
- In the desktop app, discarding a new file says that it will be deleted for good,
  and the button says **Delete** (#1008).
- In the desktop app, a run that was cut short says how far it came, for example
  "1 of 2 passed, interrupted", instead of looking finished (#1008).

### Fixed

- In the desktop app, **Restore my changes** is offered again after a restart, as long
  as Ordewell still keeps your edits in git's stash. That includes edits stashed by
  0.20.0 or earlier (#1008).
- In the desktop app, when a task cannot take your message, the reason stands in that
  task's message box (#1008).
- In the desktop app, the "Run resumed" notice goes away when that run ends, unless
  tasks are left for you (#1008).
- A plan is read also when the text before it has a quote that is never closed, such
  as `5" wide`. It was shown as chat text, and there was no plan (#1013; thanks
  @FayazNoor).
- When a command the planner runs fails, the planner sees all it printed, not only
  the errors (#1014; thanks @FayazNoor).

**In the next version of the iPhone app**

- Answer a task in your own words (#1010), subagents in a few rows (#1012), and
  buttons to copy and wrap code (#1006; thanks @SUNsung).

## [0.20.1] - 2026-12-30

**Merging a run and coming back to it the next day is now clear, your uncommitted
changes stay where they are, and the first minutes say less and help more.**

**Two things to know when you update:**

- **Did you choose "Stash and continue" in 0.20.0 or earlier?** Your edits may
  still be in git's stash. `git stash list` shows them as "ordewell: stashed before
  an isolated run", and `git stash pop` brings them back (`git stash pop stash@{1}`
  if that entry is number 1 in the list, not 0).
- **Do you run `ordewell plan` in a script?** When the planner asks a question and
  no input is left, it now ends with exit status 3 instead of 1 (#977).

### Changed

**Merging and coming back**

- In the desktop app, every **Merge all** asks before it merges, and the question
  lets you see the changes first. Work you left unmerged still waits for you under
  **Needs you** after a restart, and a session that is finished and merged no
  longer offers to be resumed (#979).
- Resuming a run picks up a task that was cut short where it was, before tasks
  that never started. If its agent cannot continue that session, the task starts
  afresh by itself, says so and keeps the files it had written (#992).
- The merge question tells you once about the `Planned-with: Ordewell` line, in the
  desktop app, in VS Code and on the phone too (#979).

**Your uncommitted changes**

- Starting a run no longer takes your uncommitted changes out of the folder.
  "Stash and continue" is gone. The first choice is now "Start from my last
  commit": your edits stay as they are, and the agents do not see them. Every
  choice says what it does to your edits. `ordewell run --stash` still works and
  now means `--from-last-commit` (#983).
- In the desktop app, discarding files, stashing and popping a stash now work
  whole, or change nothing and say why. A pop that fails names the stash that still
  holds your edits (#993).
- The question before a discard says when a file also loses its staged version, or
  is deleted because it was staged as new (#998).
- The first screen names your commit and your uncommitted changes as they are now,
  also after you commit, switch branch or stash somewhere else (#1001).

**First minutes**

- With no coding agent and no API key, the desktop app and VS Code say so in one
  sentence with two buttons: **Choose a coding agent** or **Add an API key**. Each
  agent shows its install command and the account it needs (#966).
- The first page of a session says less: which agent plans, a few goals that fit
  your folder, and only the warnings you need. The example goals stay while you
  type. The desktop app opens on your sessions (#984, #1003).
- The terminal app and the installer say in a few lines what to do next when there
  is no agent (#984).
- After a merge the message box asks "What next?", and while a plan has not run yet
  it says "Change the plan?" (#984, #992).

### Added

- **Work without a terminal**, in a script or on a server. `ordewell plan --full`
  or `--json` prints the whole plan, `ordewell plan --reply` answers the planner,
  and `ordewell run --stop-on-limit` ends at a usage limit instead of waiting for
  it, with exit status 4 (#977).
- **Plan on one computer and run on another.** `ordewell sessions take-over` opens
  a session file only if it is the plan you approved. The fingerprint that says so
  stands in the printed plan (#976, #981).
- **Cursor and Grok Build.** If you have the vendor's new Grok Build CLI, Ordewell
  runs tasks that may write on it, through either agent. Planning and read-only
  tasks with Cursor still need the earlier Cursor CLI, and Ordewell says so (#975).
- A folded line of steps shows the model's latest thought while it works, so you
  can see what it is doing (#978; thanks @SUNsung).
- New guides: [Ordewell on a small server](https://github.com/ordewell/ordewell/blob/main/docs/server.md),
  steered from your phone (#990), and
  [Cline on your own key](https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md),
  before Cline's credits end on January 15, 2027 (#974).

### Fixed

**Windows**

- `ordewell plan` and `ordewell run` no longer open a black console window for each
  agent (#991).
- Ctrl+C in the terminal app during a run asks first: stay, or stop the run (#992).
- **Restart to update** shows the installer's progress and opens Ordewell again
  when it is done. You will see this from the update after this one (#992).
- The one-line uninstall of the desktop app now removes it (#991).
- The desktop app's message boxes are titled Ordewell (#998).

**What you type**

- When a message, a prompt or a new task could not be sent, your words come back to
  the box you typed them in (#994).

**Runs and tasks**

- A run no longer starts without a git name and address, and tells you how to set
  them. A name an agent writes into your repository's git settings is taken out
  again (#983).
- Tasks find the dependencies of every package when a monorepo lists its packages
  with `**` (#1004; thanks @FayazNoor).
- A task starts even when `node_modules`, `.venv` or another shared folder in your
  project is a link that points nowhere (#995).
- The last agent that is on can no longer be switched off by mistake (#995).
- A lock file dated in the future no longer blocks every save (#995).

**Reading and showing text**

- Web pages are read without the comments hidden in them, and commands and version
  numbers no longer get spaces in the middle (#989, #996; thanks @FayazNoor).
- A `<br>` in a reply is shown as a line break, also in tables (#997; thanks
  @FayazNoor).

**Other**

- **Check for Updates…** no longer says "You're up to date" when it could not ask
  (#992).
- With `--json`, commands print only JSON, also when they start the background
  service first (#988).

**In the next version of the iPhone app**

- A message to a task, an answer in the plan or a new goal that was still on its
  way when you left or lost the connection is back where you wrote it, unless it
  arrived (#994, #1000).
- Unmerged work is counted under **Needs you** after your computer restarts (#979).

## [0.20.0] - 2026-12-29

**A big part of a goal can now get a planner of its own.** Say what you want, as
before. Where a part is large and stands apart from the rest, your planner may
hand it to a subplanner, which writes its own plan, runs its tasks on a branch of
its own and reports back. You can open it, watch it work and write to it. Most
goals need none, and then nothing changes for you.

### Added

- **Sessions side by side stay up to date with your branch.** While a run is
  going, new commits on your branch, yours or another session's, flow into it, so
  its next tasks build on them. If Merge all meets a conflict with your branch, an
  agent repairs it in the run; you look at the result and press Merge all again.
  Your checkout and running tasks are not touched, and commits you removed stay
  out. `ORDEWELL_NO_TAKE_IN=1` turns this off (#938).
- **A GitHub Copilot CLI or Qwen Code planner can use your own MCP servers.** It
  asks you first, except for tools with a read-like name and servers you marked as
  trusted in Qwen Code. Some server names are still refused, on Copilot CLI those
  with a `-` among them
  ([which ones](https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md))
  (#951).

### Changed

- **Subplanners are on by default** and no longer called experimental (#968).
  - **What limits them:** each one stops and asks you when it and everything it
    started have used 200 million tokens. You can change that limit or take it
    away. It cannot give itself more rights than it was handed, and it starts
    other subplanners at most one level further down unless you allow more.
  - **What to know:** a subplanner starts its own plan without anyone reading it
    first, and it can use many tokens. If an agent you use may be billed per token,
    Ordewell tells you once that subplanners are on.
  - **Turn them off** in Settings, with `/settings subplanners` in the terminal
    app, or with `ordewell delegation off`. If you turned them off before, they
    stay off.
- **Planners hand on less and search more narrowly.** Only a part with at least a
  dozen or so tasks gets a subplanner, searches start with one narrow question,
  and one check can judge several parts together. Reports from below name the
  serious problems still open and count the rest (#958).

### Fixed

**Usage limits**

- A task or planner now pauses when Gemini CLI, Copilot CLI, Qwen Code, Cline,
  Grok Build, Kimi Code, Cursor or Antigravity CLI reaches its usage limit, and
  goes on by itself when the agent said when the limit ends. Before, many of these
  looked like a failure or a missing sign-in (#962).
- When OpenCode's free limit is reached, the task says when it goes on, and does.
  `ordewell status` says why a task waits (#967).

**Merging and git**

- Merge all says so when there was nothing to merge, instead of "Merged" (#967).
- Your own git settings no longer stop a task's work from landing or drop part of
  it. When a setting on your branch stands against Merge all, such as
  `merge.ff=only`, Ordewell names it and changes nothing (#965).
- A conflict you or git settled once before is reported and repaired as a
  conflict, with `rerere.autoUpdate` on (#960; thanks @FayazNoor).

**In the next version of the iPhone app**

- A folder whose long list is still arriving is no longer given up, and an upload
  always shows that it has finished (#968).

## [0.19.3] - 2026-12-29

### Added

- **The plan graph has its own tab in the desktop app**, beside Planner. It shows
  the work at hand as rows: what needs you, what runs, what comes next. Finished
  work is a number you can open, and nothing moves while you look (#935).
- **Cmd/Ctrl+1 to 9 go to the tabs in the desktop app**, as in a browser: 1 is
  Planner, 2 is Graph. **Sessions, Explorer, Changes and Git moved** to
  Cmd+Option+1 to 4 on a Mac and Alt+1 to 4 on Windows and Linux (#935).
- **Send traces of your runs to an OpenTelemetry receiver on your own computer**
  to see which tasks ran, on which agent and model, how long they took and how
  many tokens they used. It is off until you turn it on, goes only to
  `127.0.0.1`, and holds no titles, prompts or paths (#929; thanks @SUNsung).
- **The desktop app and `ordewell pair` show where to get the iPhone app**, which
  is now on the [App Store](https://apps.apple.com/app/id6852482132) (#889).

### Changed

- **The limit for subplanners is now one for each**, not one for all of them
  together. When a subplanner reaches it, its work is saved and Ordewell asks
  you: **Continue** gives it the same amount again, **Stop here** lets it report
  what is done. You can also choose **No limit**. Subplanners are still off until
  you turn them on in Settings (#916, #922, #932, #942).
- **Costs are counted for every agent whose cost is stated or can be worked out
  from list prices**, also for tasks that were stopped. What you are charged and
  what your subscription covers are shown apart, and a cost nobody knows is
  called unknown (#923).
- **Your planner is woken, and writes to you, less often for nothing.** News that
  a task is getting on well waits for the next update; signs of trouble do not
  (#927, #939).
- **Planners, subplanners and tasks get shorter instructions and updates**, which
  leaves more room for the work (#933, #934, #936, #948).
- **A planner hears when another session has changed the same files** (#931).
- **VS Code asks before opening another session stops the run you are in**, or
  loses the answer its planner is writing (#926).
- **`ordewell sessions delete` and `/delete` ask first when you give only part of
  a session's id.** In a script, `sessions delete` then needs the full id
  (#898, #952).
- **The next version of the iPhone app** keeps running sessions looking alive
  while it reconnects, keeps its paired computers when it starts before the
  first unlock, gives back a message that could not be sent and stays locked
  more reliably (#908, #915, #917, #920, #921).

### Fixed

- **GitHub Copilot plans with only the automatic model choice**, such as Student
  and Free, are no longer shown as signed out. For every plan, only the models
  your account may use are offered (#943, #954, closes #940; thanks @darka06 for
  the report).

**What you type is kept, and goes where you meant it**

- Words typed in the desktop app's editor while a file is saving are no longer
  lost, and a file open in both halves of the split shows the same text in both
  (#925, #950).
- Switching sessions no longer sends your answer, Merge all or message to the
  wrong session (#900).
- A message, task edit, answer or note that is refused comes back to you, in the
  desktop app, VS Code and the terminal, and half-written ones are kept (#899,
  #903, #906, #907, #913).
- A dropped connection to Ordewell's own service no longer shows
  `read ECONNRESET`. Ordewell looks up whether a message, a start or a merge
  arrived, and never sends it twice (#941).

**Merging and git**

- Two sessions that merge into one repository at once no longer undo each other's
  merge, or one you began yourself (#930).
- Your planner is told the real reason when Merge all would conflict, or when
  Ordewell stopped before it could land a task's work (#910, #912).
- Discard refuses, and says why, when it would remove a file it did not name
  (#905).
- A stopped task continues from its kept work when your git is set to
  `merge.ff=only` (#953; thanks @FayazNoor).
- A rename marked with `git add -N` is shown and staged correctly in the desktop
  app (#959; thanks @FayazNoor).
- Your own ripgrep and `git grep` settings no longer change what searches find
  (#961; thanks @FayazNoor).

**Sessions, tasks and questions**

- A question to a planner is no longer left lying while the planner is paused: it
  is answered, or shown to you (#918, #957).
- A task waiting to retry after a failed turn can move to another runner and
  starts at once, and work it depends on cannot be reverted (#902).
- Deleting a session by an id in the wrong letter case leaves the other session
  alone (#919).
- The "Run resumed" notice no longer follows you into another session (#896;
  thanks @shi1720).
- The arrow keys keep the choice in view in the desktop app's command menu and
  file search (#928; thanks @aaas72).
- In the terminal, a command that takes no argument, such as `/stop`, no longer
  acts when words follow it (#946; thanks @mintstorms80).
- `ordewell task-ops` and `task-skills` answer correctly for script and
  subplanner tasks (#911).
- With several Ordewells on one computer, phone notices no longer get mixed up,
  and a broken connection to the relay comes back sooner (#909).

### Security

- **A task you approved asks again when a later edit would let it do more** than
  what you approved (#944).
- **The terminal shows the whole of everything it asks you about**, control
  characters included (#897, #944).
- **A typed pairing code that is already in use counts only for the address that
  sent it**, no longer toward the limit everyone shares (#945).

## [0.19.2] - 2026-12-28

### Added

- **Your last goal is there when you open Ordewell.** The empty screen in the
  desktop app and in VS Code names it and says where it stands, such as
  "Running", "Not merged" or "Merged", and one click takes you back to it (#880).
- **Start a run from your last commit** when you have uncommitted edits: they
  stay exactly as they are, and the agents do not see them. The choice is there
  in the desktop app, VS Code, the terminal and on the iPhone, and
  `ordewell run` takes `--from-last-commit` (#886).
- **After you merge a run, the message box offers the one thing it left open.**
  One click, or `→` in the terminal, puts it there for you to edit and send.
  Nothing starts by itself, and when nothing is open nothing is offered (#881).
- **An Antigravity CLI planner can use your own MCP servers**, under the same
  approval rules as a Claude Code or Codex planner (#878; thanks @SUNsung).
- **The README in Russian, Ukrainian and Polish** (#877; thanks @SUNsung).

### Changed

- **In VS Code, Ordewell's panel appears right away**, and your agents' models
  fill in as they are found (#887).
- **The next version of the iPhone app asks once whether to notify you** on every
  iPhone with a computer connected that was never asked, not only when its first
  computer is paired (#879).
- **With git's `merge.autoStash` on, Merge all now stops on some edits it used to
  carry over**, and names the files: an uncommitted edit to a file the run also
  changed, and staged files when a merge commit is needed. Autostash can drop
  the staged version of a file (#894).

### Fixed

- **Merge all no longer overwrites, deletes or brings back a file of yours** that
  you deleted, that git ignores, or that you staged and edited again. It stops
  and names the file, however the run was started (#894).
- **Restore my changes and Pop bring staged changes back staged** in the desktop
  app. Where that is not possible, the stash is kept and named (#894).
- **When Merge all stops halfway, it says which repositories were already
  merged** (#873; thanks @Etherandir).
- **With OpenCode 2.4 or later, your own provider's models are no longer missing**
  when Ordewell asks while OpenCode is still starting (#888).
- **`ordewell run <id>` and `ordewell stop <id>` no longer act on another
  session.** They do nothing and say how to name the one you want (#874, closes
  #872; thanks @TuanDanhng).
- **`--raise` without a number is refused** by `ordewell continue` and
  `ordewell checkpoint`, instead of ignored (#875; thanks @utkarsh623).
- **Unstage and Discard act on both names of a renamed file** in the desktop app,
  so the file is no longer lost under both (#883; thanks @FayazNoor).
- **Stash, and Stash and merge, work when a deletion or a rename is staged**
  (#882; thanks @FayazNoor).
- **`find_symbol` finds C and C# functions** whose `{` is on the next line, and
  methods whose parameters go over several lines (#884; thanks @FayazNoor).
- **The built-in runner reads an empty file** without reporting an error (#885;
  thanks @FayazNoor).

### Security

- **An approval for a planner's MCP tool covers only that server's tool**, and a
  tool you exclude stays excluded when its whole server is allowed. A saved entry
  whose name can be read in two ways may ask again (#891).
- **On a Mac, Ordewell checks more carefully that a person, not a task, is turning
  Remote access on or off** (#893).

## [0.19.1] - 2026-12-27

### Changed

- **An iPhone rings only when it should:** when an agent waits for you, when a
  run cannot go on without you, and when a run has ended. A session has one
  notice on the phone, and after it rings it keeps quiet about that session for
  15 minutes, unless you open the session on the phone or use Ordewell on the
  computer. What still waits then is told once, together (#860).

### Added

- **Open a picture or PDF you sent with a message again**, on the iPhone, in the
  desktop app and in VS Code. A picture shows small in the chat and a PDF by its
  name; a tap or click opens it (#861, closes #576; thanks @AmmarJamil23, whose
  #646 was the start).

### Fixed

- **Diffs, Review diff, reverting and staging a single hunk work with your own
  git diff settings on**, among them `diff.noprefix`, `color.ui=always`, an
  external diff tool, a textconv driver, `diff.context=0` and
  `diff.suppressBlankEmpty` (#863, #866; thanks @FayazNoor).
- **The built-in runner's shell returns when a command leaves a process running
  in the background**, instead of waiting for the time limit. What it leaves
  there is stopped when the task's attempt ends; on Windows, or if it started a
  session of its own, it may keep running (#862; thanks @FayazNoor).
- **File patterns that begin with `./` match** in searches with ripgrep (#864;
  thanks @FayazNoor).
- **A `settings.json` saved with a byte-order mark**, as some Windows editors do,
  is read instead of being set aside and replaced with the defaults (#868;
  thanks @FayazNoor).

## [0.19.0] - 2026-12-26

### Added

- **Connect an iPhone with one switch.** Turn on **Remote access** in the desktop
  app (**Settings > Phones**) or with `ordewell pair on`, then scan the code.
  There is no relay to run and no file to edit: Ordewell's relay is free,
  end-to-end encrypted and has a daily limit, and nothing connects to it until
  you turn the switch on. **The iPhone app is not in the App Store yet:** for now
  you [build it with Xcode](https://github.com/ordewell/ordewell/blob/main/ios/README.md#run-it-on-your-own-iphone),
  and a free Apple ID is enough (#842).
- **In the iPhone app** you follow a session from its newest messages back, send
  photos and PDFs, type `/` for commands and skills, and find unsent text where
  you left it. **Try the demo** shows it all with no computer
  (#829, #832, #833, #839, #844, #846).
- **Mermaid diagrams** are drawn in Desktop and VS Code chats and task logs, and
  in the desktop app's Markdown preview, with zoom and pan (#814; thanks
  @SUNsung).
- **The task list has four groups:** **Needs you**, **Running**, **Next** and
  **Done**. A plan under way reads the same in Desktop, VS Code, the terminal and
  on the iPhone (#837).

### Upgrade notes

- Finished tasks are folded under **Done**, at the end. **Running** also counts
  a task whose family needs you, so its heading can say "1 under Needs you".
- In the terminal each task is one line and `→` opens the rest. `v` filters the
  list (`f` still starts a task).
- In a terminal under 100 columns the plan is below the chat. When a filter
  leaves your task out, no row is chosen: press Up or Down.
- In the desktop app, **+ Add task** is hidden while a filter is on.

### Changed

- **Needs you shows the question.** A task waiting for your reply shows what its
  agent asked, and a task of your own shows its first step (#836).
- **Parallel counts only the tasks at work.** A subplanner no longer takes a
  task's place (#825).
- **A planner can lift a rule it set for the plans below it**, and each rule says
  whose it is (#834).
- **The desktop app is smaller** (#851).

### Fixed

- **A Needs you answer that could not be sent says so on its card** and keeps
  your note (#829, #843, #849).
- **Sending a message takes you to it** in Desktop and VS Code when you had
  scrolled up (#829).
- **A message refused for one of its files comes back with them**, and **Try
  Again** sends them too (#832).
- **A supervisor at Act keeps starting work** when one task is past its retry
  limit. Subplanners have the same limit, and resuming after a usage limit no
  longer counts as a retry (#835, #840).
- **A planner cannot record part of your sentence as your exact words** (#838).
- **A search that hits its time limit says so** instead of reporting no matches
  (#817; thanks @FayazNoor).
- **Desktop diffs no longer show a removed last line** in a file with no newline
  at its end (#823; thanks @FayazNoor).
- **Two different tools called at once both run in more cases** (#824; thanks
  @FayazNoor).
- **Approve** in a plan row is readable in the desktop app (#854).
- **Tasks that had already landed keep their Waiting for merge mark and Revert
  button** when you run the plan again after a Stop (#855; thanks @Yuki638).
- **`ordewell leftovers` now says a value is missing** when `--workspace` or
  `--port` is followed by another `--` option (#857; thanks @utkarsh623).

### Security

- **A command you exclude with `!` now holds for the planner's own scripts too.**
  Ordewell asks before such a script runs, naming the rule and showing the
  command. Once you have written any `!` rule, it also asks for a script whose
  words do not say what it runs (#841, #854).

### Documentation

- A blocked **Merge all** can already have merged some repositories, and the
  glossary now says so (#847; thanks @Etherandir).

## [0.18.10] - 2026-12-25

### Changed

- **A task keeps its number for the whole session**, through edits, reorders,
  restarts and forks. A number is never given twice, so a list can have gaps
  (#800).
- **Needs you cards are shorter:** one line and buttons with their whole names,
  with the rest under **Details**. While the planner is on a failure, the card
  says so and asks nothing of you. A plain retry is no longer advised (#809).
- **Delegated work has no overall limit**, neither on the tasks a plan hands over
  nor on those a child plan holds. A long session was refused its ninth for
  good. Depth, budget, time and Parallel still apply. Subplanners, which take
  this work, are experimental and off by default (#812).
- **The one-time note asking for feedback or a star now comes after your first
  merged work**, not only after a run where every task passed (#813).
- **Fewer words on screen.** `ordewell --help` is now a short overview, with
  each command's options on `ordewell <command> --help` (#816).
- **A subplanner's agent that reports no tokens now counts against its budget**,
  as an estimate marked `≈`. A delegated task whose work is in a pull request
  can end done, and each planner sees what was spent below it (#820).
- **Update the command line too if you pair phones.** With only the desktop app
  updated, an older `ordewell pair` cannot pair your first phone (#810).

### Fixed

- **A rewritten plan no longer loses a new task without a word** when it reuses
  a finished task's ID. The planner is told what was not taken (#802).
- **A planner on a local model (Ollama, LM Studio) notices when the server
  silently cuts its prompt**, stays under what the server reads and says which
  setting to raise (#801).
- **Parallel tool calls from Ollama and Gemini's OpenAI-compatible endpoint all
  run**, instead of being joined into one that cannot be read (#818; thanks
  @FayazNoor).
- **In a workspace of several repositories, subplanners and reviewers can read
  the folders it shares**, such as `docs` (#819).
- **Temporary folders that a killed Ordewell left behind are removed** later on
  (#830).

## [0.18.9] - 2026-12-25

### Added

- **The terminal app's start screen names your last goal in the folder**, how far
  it came and whether its work is merged. Press Enter to open it (#781).
- **An empty conversation offers three example goals.** Click one, or press Tab in
  the terminal app. It only fills the message box, and nothing starts until you
  send it (#781).

### Changed

- **Subplanners: you can open any of them, see how it is doing and steer it, and
  they keep you and the planner above better informed.** Subplanners are
  experimental and off by default.
  - **Go in and steer.** Open a subplanner's plan to see what it has spent, what
    it has left and what it waits for. From there you can write to it, answer it,
    open a task's log and message its agent, or stop one task or that plan. A
    stop that would end more than that asks first. The planner above is told what
    you said or stopped there (#794).
  - **See every plan at once.** Open **Subplanners** over the task list in the
    desktop app and VS Code, type `/plans` in the terminal app, or run
    `ordewell plans` (#794).
  - **A question from any depth reaches Needs you once**, with the plan it comes
    from, when its planner has left it or may not get to it in time (#794).
  - **What you tell the main planner reaches every plan below it**, in your own
    words, whether that plan is running or starts later. So do the decisions a
    planner pins (#782).
  - **They follow the approval settings of the plan above.** Before, every web
    read by a subplanner's tasks was refused. A setting you change now also
    reaches a plan that is already running. With autonomy on Full and autorun on,
    a subplanner's scripts can now push a branch or open a pull request without
    asking, as the main planner's can; what you excluded still holds. What the
    main planner would ask you about is refused there, or runs without the
    network (#795).
  - **They always report.** A subplanner whose tasks used up its budget could end
    without saying what they had found. It now keeps enough for a last report,
    and you or the planner above can give it more tokens and let it go on with
    its finished work (#783).
  - **The planner above gets the whole story:** long questions are no longer cut
    short, and a report names each task that failed or was skipped, and why
    (#785).
  - **What you stop stays stopped.** A subplanner is told that a person stopped
    the task, and cannot start it again until you or the plan above write to it
    or continue it (#796).
  - **Their read-only tasks can read the git history and run the project's
    tests** (#786).
- **Large runs stay more responsive.** Ordewell does less repeated work when tasks
  finish and while many of them run at once (#791).
- **`ordewell checkpoint <task> approve` shows the question and asks you to
  confirm** when you run it in a terminal. `--yes` skips that. Scripts work as
  before (#798).

### Fixed

- **A task whose coding agent compacts its own context is told again what binds
  it**: the job it is on, its limits, what you or the planner told it since, and
  why you or the planner denied a request of its. A review in a loop is told again
  that open problems mean it failed. Cline and Cursor do not say when they
  compact, so there the agent has to look these up itself (#780, #793).
- **A planner's answer now counts only for a question it was shown in full.**
  When a task asked something new while the planner was still answering its last
  question, the approval could land on the new one, unread. Your own answer to a
  question in the apps is now checked in the same way (#798).
- **A task keeps its number when a dependency is added to the plan**, so "#12" in
  the chat or in a task's brief goes on meaning the same task. Numbers can still
  change when tasks are removed, merged, split or reordered (#797).
- **On a Mac with Xcode selected, read-only tasks can use git again.** Every git
  command in one failed there (#786).

## [0.18.8] - 2026-12-25

### Fixed

- **A planner is told the plan again as soon as its context is compacted.** When
  that happened in the middle of a turn, it worked on without the current plan,
  the decisions you had made and its settings until your next message. A coding
  agent as planner now reads them again before it changes the plan or starts
  work (#779).
- **With a planner on an API key, a compaction that failed is no longer tried and
  paid for again before every later step of the turn.** **Retry compaction** and
  `/compact` now also work with a model whose context window is not known (#779).
- **A task that runs on an API key keeps every message you or the planner sent
  it**, word for word, however often its context is compacted. It also no longer
  fails when the summary of its earlier work cannot be written (#778).
- **Web pages that are not in UTF-8 can be read**, such as a Japanese page in
  Shift_JIS or a Russian one in windows-1251. Before, their letters arrived as
  `�` (#766; thanks @FayazNoor).

### Changed

- **With subplanners, the main planner can now see how every plan below it is
  doing, and stop a single task or plan at any depth.** Ask it in the chat.
  Before, it could list the tasks of only one child plan at a time and stop only
  what stood directly below it. Subplanners are experimental and off by default
  (#777).

## [0.18.7] - 2026-12-25

### Fixed

- **Desktop: what you open while Ordewell is still starting now loads by
  itself.** Before, it could keep saying "The daemon is not running." until you
  clicked Try again, often right after an update. This covers the Explorer, file
  tabs, Changes, the Git history, Settings and task logs. They also recover by
  themselves when Ordewell's background service restarts (#764).
- **Desktop: the window keeps its layout while it waits for Ordewell to start.**
  The title bar and the status row no longer shrink into a column on the left
  (#768).
- **Code examples on a web page that Ordewell fetches keep their line breaks and
  indentation**, so a YAML or Python example reads as the page shows it (#767;
  thanks @FayazNoor).
- **Quotes, dashes and symbols on a fetched web page read as the page shows
  them**, instead of as codes such as `&#34;`. A page that explains HTML keeps
  its `&lt;` (#770; thanks @FayazNoor).
- **Building the container task image now fails when npm left out the Claude Code
  or Codex program**, instead of making an image in which every task for that
  runner fails (#769).

## [0.18.6] - 2026-12-24

### Fixed

- **A pnpm command that a task runs no longer changes your own `node_modules`.**
  This hit projects installed with pnpm, in every version since 0.5.0. With pnpm
  12, `pnpm run`, `pnpm test` or `pnpm exec` in a task was enough. With pnpm 10
  or 11 it took `pnpm install` or `pnpm add` there. pnpm 12 could leave broken
  links, so that a package in your own copy failed with "Cannot find module",
  and `pnpm install` does not repair them, not even with `--force`.

  **To repair a harmed install**, wait until no task is running, delete the
  `node_modules` folder at the root of the project and run `pnpm install`.
  Ordewell now warns you when it finds links broken this way.

  The same is fixed for the package stores of Yarn's pnpm linker, npm's linked
  install strategy and Bun's isolated installs (#756; thanks @FayazNoor).

### Added

- **The desktop app can delete sessions you no longer use.** Turn it on under
  Settings, Advanced. It is off by default, asks before it turns on, and
  suggests 90 days. It deletes the whole session, with its conversation, reports
  and saved patches, and this cannot be undone. A pinned session is never
  deleted, and neither is one with unmerged work, a task at work or waiting for
  you, or an unanswered message. The days count from the day you turn it on.
  Once on, it also covers projects you open in the terminal app (#749;
  thanks @tncraft2011-webdeveloper).

### Changed

- **Tasks in a pnpm monorepo now find each package's dependencies.** Before,
  only the root `node_modules` reached a task's worktree, so a package's code
  could fail with "Cannot find module". This also works when
  `pnpm-workspace.yaml` has comments or a bracketed list (#754, #759; thanks
  @FayazNoor).
- **More skill files are read correctly.** A description written over several
  lines is now shown whole, so the planner can choose the skill by it.
  `disable-model-invocation: true` applies even when the line is indented by
  mistake (#755, #757; thanks @FayazNoor).

## [0.18.5] - 2026-12-24

### Changed

- **Turning Subplanners on or off now reaches the session you have open.** It
  applies with your next message, and until then Ordewell says so. Before, an
  open session could show delegation as on while its planner could not delegate.
  A change made in another session, or with `ordewell delegation`, still does not
  reach an open session (#747).
- **Subplanner budgets are in millions of tokens.** Type `200` for 200 million.
  Decimals work, and a full count such as 200000000 is still read as tokens. The
  suggested first budget is now 200 million. Below 30 million you get a warning
  with a one-click suggestion (a key in the terminal app). A budget you already
  saved is not changed. `ordewell delegation` now takes `200M` too, and a plain
  number there still counts tokens (#747).

### Fixed

- **`ordewell run` names each task by its number and title.** The number is the
  one `ordewell status` shows, so you can tell the tasks apart and type it into
  other commands. The approval hint is now a command that works as typed (#739;
  thanks @MhDTam).

## [0.18.4] - 2026-12-24

### Changed

- **Quitting or updating no longer starts your work over.** After you quit or
  update the desktop app, stop the daemon or close a VS Code window, a session is
  left as it is after a crash: what was running reads as interrupted, and
  **Resume run** picks it up, in its saved session where it has one. A script or
  ops task that was cut off is never run a second time by itself. A task that was
  waiting for your answer, and one you had stopped, stay as they were and are
  listed with why. A nested plan goes on with what had already landed in it
  (#740).
  A run that an older version stopped as it quit, including to install this
  update, still reads as stopped.
- **A first run that says what to do next.** With no coding agent installed, the
  desktop welcome window and the VS Code chat give the command that installs
  Claude Code or Codex, with a **Copy** button, and a link to a film if you are
  just looking. A signed-out agent has **Log in** right under the question. You no
  longer need **Detect again**: the screen moves on by itself once an agent is
  installed and signed in. The command is for the system the agents run on, also
  when you sit at another one, as with VS Code connected to WSL, SSH or a
  container (#731, #744).
- The daily version check is now sent only by an installed copy. A copy run from
  source, or anywhere `CI` is set, sends nothing (#738).

### Added

- **Resume run in VS Code.** When a window reload cuts off a run, the window
  offers **Resume run** as it reopens, and **Ordewell: Resume Run** is in the
  Command Palette while there is something to resume. Nothing resumes without
  your click (#728).

### Fixed

- **Windows: an agent installed while Ordewell is open is now found**, including
  Codex from its own installer, and the Claude Code install command also works in
  Command Prompt (#729).
- `ordewell run` no longer erases its own messages, such as **Waiting for
  input**, when it redraws the task lines (#726).
- `ordewell checkpoint <task> reject` and `ordewell continue` now send your whole
  text, including words that start with `--` (#741; thanks @FayazNoor).
- A goal with several lines now stays on one line in `ordewell status
  --session-id`, `ordewell sessions load` and `restore`, and in the list of
  sessions that Ordewell's MCP tools give. The first two also use the same status
  words as the session lists (#725, #726, #737; thanks @Devup1818 and
  @lschiaffino).
- Ordewell's MCP tools now show script and manual tasks as what they are, with a
  script's commands, not as tasks for an agent (#725; thanks @Devup1818).
- Reverting a task just after another one ends is no longer refused by mistake,
  and on macOS a session pinned or opened just as a window opens is no longer
  missed (#733).

### Documentation

- The remote control guide now shows how to reach a machine with Tailscale
  (#735).

## [0.18.3] - 2026-12-23

### Added

- **Choose the program that Open in editor uses.** In the desktop app, Settings
  has **Open files with**: the system default, an editor found on your computer
  (VS Code, Cursor, Windsurf, VSCodium, Zed, Sublime Text or a JetBrains IDE),
  or **Other program…**. The action takes that program's name, such as **Open in
  Cursor**, and from a file's tab it opens at your cursor's line where the
  program allows it. In a window on another machine only VS Code and Cursor can
  open a file (#718, #720).
- The README is now also in Bangla ([README.bn.md](README.bn.md)) and Hindi
  ([README.hi.md](README.hi.md)). The English README stays the one to trust when
  they differ (#711, #714; thanks @SujailXD and @utkarsh623).

### Fixed

- **Links now open in the desktop app's Explorer.** Clicking a link, as
  `CLAUDE.md` and `AGENTS.md` often are, did nothing. It now opens the file it
  points to, and a line under its name says that edits change that file. A link
  to a folder selects that folder in the tree, and a link that cannot be followed
  says why (#719).
- **Discarding a new link in the changes list no longer deletes the file it
  points to.** Only the link is removed (#719).
- On macOS and Windows, a path or link spelled `.GIT/…` or `.ORDEWELL/…` no
  longer opens or saves git's config or Ordewell's own files (#720).

## [0.18.2] - 2026-12-23

### Changed

- **Long runs cost fewer tokens.**
  - The planner is woken less often for a task that is only waiting. A script
    that waits by design (one that works outside the checkout, or has a time limit
    over ten minutes) is reported as quiet after two hours without output, not ten
    minutes, and a long tool call, such as a `--watch` on CI or a merge queue,
    stops counting towards a "running long" report for up to an hour. When a task
    really hangs in one call, the planner is told which call and for how long
    (#705, #710).
  - Fixed text is no longer repeated into the same context. The header of a sealed
    command and the planner's standing instructions about a plan are said whole
    once and referred to after, and whole again after a compaction or `/clear`
    (#698, #703, #710, #715).
- **A script that only waits no longer takes one of your parallel tasks.** A
  script task that works outside the checkout, such as one watching CI, used to
  hold a place for as long as it ran, so ready tasks could wait hours behind it.
  Now it doesn't count, up to 16 of them at once. Every place you set **Parallel
  tasks** also says what counts: the tasks of subplanners and their planning turns
  do, and each open run has its own limit (#709).
- **Every surface shows the same progress and the same words.** A plan's n/m
  counts subtasks, and skipped tasks as done, in the session list, the terminal
  app and the chat alike; "needs you" counts failures, approvals and merges as
  well as questions; and a task reads **Passed**, **Needs you** or **Not
  started** where some places said Done, Awaiting or To do (#697).
- **VS Code answers the planner chat by the same rules as the desktop app**, so a
  refused edit, setting or answer behaves the same in both. In VS Code, declining
  a risk question now keeps the whole Run settings change, and an approval that
  nothing waits for any more says so. In the desktop app, a task message refused
  from its card is said in the chat, and a task you add without a prompt gets its
  title as one (#692, #699).
- goose, Antigravity CLI, DeepSeek Harness, Grok Build and Kimi Code have a runner
  badge in a colour of their own in the desktop app and VS Code, where they were
  grey. The cost hover and the native-shell notice call every agent by its name
  (#706).

### Fixed

- **A constraint the planner recorded in your words is closed only by a later
  message of yours.** The message it came from, sent again after a usage limit or
  a context pause, could close it. A correction that repeats the constraint's
  words is now accepted, also after a turn that failed or was stopped (#696, #702,
  #704).
- A question from a subplanner no longer runs out of time before the planner above
  it has had a turn to read it (#695).
- **Deleting a session that another Ordewell window or process has open**, but is
  not running, now closes it there too. Before, its task logs were lost and the
  session came back in the list. A delete is also refused in the moment a single
  task is starting or being retried (#693).
- A session deleted from the terminal while its VS Code window was closed no
  longer comes back when that window opens again (#700).
- In the terminal app, `/delete <short id>` now deletes that session, the
  confirmation warns when the planner is answering, and choosing a session that
  another Ordewell process is running says where to stop it (#684, #700; thanks
  @MikeiasYuri).
- A failed manual task no longer offers **Retry**, in the terminal app or in the
  Needs you list: it has no agent to run again. Mark it complete or skip it (#691,
  #707).
- In a subplanner's child plan, merge results and merge gates name its delegated
  task's branch and worktree, not your branch and checkout (#694, #700, #707).
- A comment after a value in `~/.ordewell/.env`, as in
  `OPENROUTER_API_KEY=sk-or # work`, is no longer read as part of it (#701; thanks
  @FayazNoor).

## [0.18.1] - 2026-12-23

### Added

- **Choose when the logs of unused sessions are removed**, or turn that off: in
  the desktop app, Settings, Advanced, **Clean up logs of unused sessions** and
  **Clean up after** (60 days by default, from 7 to 3650). It is one setting for
  every session, `logCleanupDays` in the settings file. The terminal app, the
  CLI and VS Code have no control for it yet (#671; thanks @soubhagya-behera).

### Changed

- **Claude Code tasks start without your claude.ai connectors** (mail, documents
  and the like) unless you turn on **Let tasks use my claude.ai connectors**: in
  the desktop app's Settings, under Advanced; in `/settings` in the terminal
  app; in the Run block of Settings in VS Code; or with `ordewell connectors on`.
  It applies from the next task that starts. Your planner keeps the connectors as
  before, and subplanners follow the rule for tasks (#689).
- **Opening a subplanner looks like the rest of the app**, in the desktop app and
  VS Code. You see which plan it belongs to, how far it is and what each of its
  tasks is doing, with the same status marks, runner, model and stages as the
  main plan. Back stays in view and names the plan it returns to, the goal is
  shown once, and the message box works like the planner's: Enter sends and
  Shift+Enter starts a new line (#669).
- In a long planning conversation, compacting it, with `/compact` or by itself
  with an API planner, now also tidies the planner's decision record: finished
  work, answered questions and status notes are closed and related decisions are
  merged, while your constraints keep your own words. `/decisions all`, `ordewell
  decisions all` and the chat's record panel mark which entries are closed
  (#679, #690).
- In the terminal app, each row of the `/delete` list ends with the session's
  short id, the confirmation names it, and it warns when deleting will stop a run
  (#667; thanks @MalcolmChen97).
- Unpinning a session starts its log cleanup days again, so its logs are not
  removed the next time you open the project (#671; thanks @soubhagya-behera).

### Fixed

- **A finished run no longer says "1 Needs you" when nothing is asked.** With the
  supervisor Off, the planner's closing words after the last run update were
  listed as a question waiting for your reply. Once every task has passed or was
  skipped and nothing is left to decide, they wait on nobody. A reply after a
  failure, a reported blocker or a research-only plan is still listed (#672).
- **The Tasks total is shown only when there is one.** When no agent reported a
  cost, the plan panel, the terminal app and `ordewell status` no longer show a
  line such as "Tasks total: claude-code reports no cost". When only some did,
  the total still says it is partial and names the others as you know them:
  "Tasks total: $3.20 · Codex reports no cost" (#672).
- **The built-in runner no longer destroys the characters of a file that is not
  UTF-8**, such as Windows-1252 or Shift-JIS. Changing one line with its `edit`
  tool replaced every accented character in the file with `�`; now only the edit
  changes. In such a file, `edit` refuses text that is not ASCII and a match that
  could start in the middle of a two-byte character, and `write` refuses content
  holding `�` and leaves the file as it is (#673, #685; thanks @FayazNoor and
  @nabeelbaghoor).
- Saving a file in the desktop app no longer removes its UTF-8 byte-order mark,
  so CSV files made for Excel keep showing accented letters correctly and
  `git diff` shows only your edit (#683; thanks @nabeelbaghoor).
- Deleting a session that another Ordewell process on this computer is running is
  now refused, and the message names that process. Where the run used a shared
  folder, the delete removed its logs while it carried on (#688).
- In Kitty, Ghostty, WezTerm, foot and other terminals with the Kitty keyboard
  protocol, the terminal app's arrow keys work with Caps Lock or Num Lock on, the
  keypad's Enter and arrows work, Ctrl shortcuts work on a Cyrillic or Greek
  layout, and Alt+B, Alt+F and Alt+D work on words again (#686; thanks
  @FayazNoor).
- When the planner looks up where a method is defined, it now finds Go methods,
  TypeScript methods with a return type, Java methods with `throws`, C++ members
  defined outside their class and Ruby names such as `valid?`, instead of being
  told that nothing matched (#674; thanks @FayazNoor).
- A short attachment name on a queued message, such as `a.png`, stays whole
  beside a long one in a narrow panel (#678; thanks @ADAMAMZAR).
- A session you pin or open while the log cleanup is still running keeps its logs
  (#671).

## [0.18.0] - 2026-12-22

- **Nested plans under one token budget:** hand a big task to a planner of its
  own, a subplanner, then open its plan and answer its questions. Off by default.
- **"Needs you" in plain words:** why a run stopped, what Ordewell recommends and
  what each choice does.
- **Resume run:** carry on a run after Ordewell stopped in the middle of it.

### Added

- **Subplanners:** a task in a plan can be delegated to a subplanner, which
  plans that part of the goal as a child plan on its own branch and runs it. The
  work lands in the parent plan once every child task has passed (#33).
  - **Off by default.** You turn them on by giving a tree of plans a token
    budget: `/settings` in the terminal app; Settings, Advanced, Experimental,
    Subplanners in the desktop app; the Run block of the chat in VS Code; or
    `ordewell delegation <tokens>` from a shell. Ordewell asks you to confirm,
    and the change applies the next time a planner conversation opens. A budget
    saved by an earlier version stays off until you confirm it.
  - **One budget for the tree.** It is counted approximately from what runners
    report, so a tree can pass it a little. A delegated task needs at least
    3,000,000 tokens, and the first time you turn subplanners on Ordewell
    suggests 100,000,000.
  - **Limits.** Subplanners nest up to 2 levels below your plan by default (at
    most 4), with up to 8 delegated tasks in a plan (at most 30) and 30 tasks
    in a child plan (at most 100).
  - **Nobody reviews a child plan first.** A subplanner approves and runs its
    own plan. Its change tasks keep the network they have in a normal run.
  - **Questions.** A question that is passed up to a person waits for that
    person, however many levels down it was asked. Otherwise it closes after 10
    minutes and the subplanner is told that nobody answered.
  - They need a run with worktree isolation, so a git repository with a commit.
  - The desktop app, the terminal app and VS Code open a child plan, where you
    can message the subplanner and answer its questions. `ordewell plan` and
    `ordewell status` show each delegated task's goal, budget, progress and
    what waits on you.
  - Deleting a session is refused while one of its child plans holds work your
    branch does not have, unless you pass `--discard-unmerged`.
  - `ORDEWELL_DELEGATION=0` turns subplanners off entirely.
- **Needs you in plain words:** each item that waits on you, and each
  checkpoint card, says why the run stopped, what Ordewell recommends and why,
  what each choice does and whether the run carries on by itself. In the
  terminal app, press `?` in `/inbox` (#505; suggested by @calvinl345).
- **Resume run:** after Ordewell stopped in the middle of a run, reopen the
  session and use Resume run on the desktop app's "Restored from disk" banner,
  `/resume-run` in the terminal app, or `ordewell resume-run [session]`. It
  lands the work that was owed without a model turn, continues the tasks that
  were cut off in their saved sessions and starts the rest. A script or ops
  task that was cut off is not run again: it is listed with its reason for you
  to decide (#31).
- **Install or update on an SSH remote:** when a connection fails because
  Ordewell is missing or older there, the desktop app and `ordewell tui --ssh`
  offer to install or update it. They show the exact command and run it only
  after you confirm. A Windows remote may need checking (#374).
- `ordewell status` shows what a task waiting at a checkpoint asks and the
  command that answers it, and says where to answer a task that waits for input
  or an approval.
- `ordewell add-task --json` prints the id and order of the task it created,
  and the daemon's answer to adding a task carries them (#557; thanks
  @AlabaAclydiem).
- The README is now also in Indonesian ([README.id.md](README.id.md)), linked
  from the language switcher of the other READMEs. The English README stays the
  one to trust when they differ (#555; thanks @AbiPasundan).
- **Contributors:** unit tests for the runner account id helpers in
  `runnerAccountIds.ts`, which name, split and label runner accounts (#568;
  thanks @ADAMAMZAR).

### Changed

- `ordewell --help` now says that toggling a runner with `--session-id <id>`
  changes that session's list and moves the default for new sessions with it,
  as the command's own output and ADR-0086 already say (#556; thanks
  @AlabaAclydiem).
- The VS Code extension's messages say what to do next: a session that cannot
  be read names its id and points to `/sessions`, `/rewind` with a bad argument
  asks for a message number, and the empty-model-list warning no longer tells an
  installed extension to run `npm run build:core` (that advice goes to the log)
  (#571; thanks @jay23606).
- **Contributors:** installing from a clone on Linux now needs Node 22.17 or
  later, for the desktop app's native module.

### Fixed

- The commands of every script task are shown before you approve a plan,
  including a script nested under another task, in `ordewell run`, `ordewell
  plan`, the terminal app, the desktop app and VS Code. A nested script's card
  said "Manual" and showed no commands (#656).
- A damaged or unreadable `pins.json` no longer makes the background cleanup
  remove the logs of sessions you pinned (#660).
- At Act, a retried task's checkpoint gets its own ten minutes instead of what
  was left of the last attempt's (#649).
- A setting saved, or an account renamed, on another surface in the moment a
  VS Code window or the TUI opens is shown there. On macOS the window kept the
  old value until the next save (#648).
- The desktop app no longer says "The daemon did not answer in time" while a
  run it started is still starting, for example while worktree setup commands
  install dependencies. A request other than a read now waits as long as the
  CLI's does, and quitting still stops runs without that wait (#504; thanks
  @FayazNoor).
- Text that Ordewell cuts to length before sending it to a model, or keeping it
  in a transcript, no longer splits an emoji or another character past U+FFFF in
  two. Half a character could make the model API refuse the request, and every
  turn after it (#639, #665; thanks @FayazNoor).
- A web page the planner or a read-only task fetches is turned into text in
  one pass. A page with many `<script>`, `<style>` or other tags that never
  close made each one rescan the rest of the page, holding the daemon for
  minutes on a page at the 2 MB cap; the text read is the same as before
  (#635; thanks @FayazNoor).
- A fetched web page whose server sets `s-maxage` is kept in the shared cache no
  longer than that. It was read as a different directive, so the page stayed for
  the full five minutes (#637; thanks @FayazNoor).
- A plan, task edit or detail request the planner writes as text keeps the
  code fences and the commas before `]` or `}` inside its strings, so a task's
  prompt with a fenced command no longer loses its backticks (#544; thanks
  @FayazNoor).
- On a machine without ripgrep, a search limited to `src/**/*.tsx` now finds
  `src/App.tsx`, `**/*.tsx` finds files at the top of the workspace, and
  `src/*.{ts,tsx}` reads as a choice, as they do with ripgrep (#545; thanks
  @FayazNoor).
- A comment at the end of a `Host` or `Include` line in `~/.ssh/config` is
  ignored, as ssh ignores it. The desktop app offered its words as machines, and
  a remote named like one of them was refused (#636; thanks @FayazNoor).
- A queued message in the planner chat lists the files it was sent with, as
  the composer and the delivered message do, in the Desktop app and the VS Code
  extension. A message with files and no text shows its files (#575; thanks
  @ADAMAMZAR).
- A long file name on a sent or queued message ends in an ellipsis instead of
  being cut mid-letter (#647; thanks @ADAMAMZAR).
- The `/help` list in the Desktop and VS Code chat stays until you close it or
  send something else, instead of disappearing after 6 seconds. It has a Close
  button, and scrolls in a narrow or short panel (#655; thanks @Advitiyyaaa).
- The chat model picker works from the keyboard: Tab reaches it, Enter or Space
  opens it and picks a model, and Escape closes it (#569; thanks
  @himanshujain112).
- Desktop and VS Code: a task card's guide steps, description, review summary
  and check details wrap a long word such as a file path inside the card,
  instead of running past its edge and being cut off (#574; thanks
  @nabeelbaghoor).
- Desktop: the Theme hint in Settings names the command palette's shortcut
  for the computer it is on, Ctrl+K on Windows and Linux and ⌘K on a Mac,
  instead of ⌘K everywhere (#570; thanks @nabeelbaghoor).
- Typing `/delete` in the terminal UI now opens the list of saved sessions and
  asks before deleting the one you choose, so you no longer need its id. Thanks
  @SujailXD. (#663, #651)
- In the terminal UI, `/compact` with anything other than `retry` (a typo such as
  `/compact retyr`) now says `Usage: /compact [retry]` and starts nothing,
  instead of spending a planner turn on a compaction. Tab now offers `retry`
  after `/compact ` and `cancel` after `/resend ` (#566; thanks
  @teeps-heisenberg).
- `ordewell status` and `ordewell sessions list` keep a goal with line breaks on
  one row, and name a session's state as the terminal UI does: `running` while
  its run is live, `started` instead of `approved` and `settled` instead of
  `completed`. `--json` is unchanged (#654; thanks @himanshujain112).
- `--session-id=<id>` and `ordewell resume-run <id>` accept the short session id
  that `ordewell status` prints, as `--session-id <id>` does (#652; thanks
  @utkarsh623).
- `ordewell allowlist set` refuses a runner that does not exist, names the known
  ones and saves nothing; it reported success and left the runner unrestricted.
  `allowlist` also reads `--port` and `--workspace` wherever they stand (#653;
  thanks @lschiaffino).
- `ordewell setup --model=<id>` writes the model, and `ordewell models
  --set=<id>` sets it, as the `--model <id>` and `--set <id>` spellings do.
  Before, setup left the model out of the `.env` it wrote, and models listed
  the catalogs instead (#562; thanks @FayazNoor).
- `ordewell task-model`, `task-runner` and the other task commands now follow
  `Task not found` with how to see the task numbers: `ordewell status
  --session-id <id>`, with the id of the session the command used (#565; thanks
  @ADAMAMZAR).
- Sizes and token counts just under the next unit are said in that unit: a
  session of 1,048,575 bytes is `1.0 MB` in the session lists, a saved patch's
  size and the desktop file viewer, not `1024.0 KB`, and the built-in runner
  tells the model `1M` of context, not `1000k` (#563; thanks @FayazNoor).
- A sanitized name made from a title, for a PRD folder, a task branch or a
  worktree, no longer keeps runs of hyphens: `Fix bug - part 2` becomes
  `fix-bug-part-2`, not `fix-bug---part-2` (#567; thanks @BalderSKY).
- Grok Build and DeepSeek Harness planners are no longer told to use agents of
  their own, which they do not have while planning.
- The container guide's autonomy setting, the skill size guidance and the
  runner refresh row in the settings table now match the code (#572; thanks
  @GodBoii).

### Security

- Dependencies are upgraded to versions with security fixes, among them zod
  4.6, ws 8.23, Hono 4.13, DOMPurify 3.5 in the desktop app and js-yaml 4.3 in
  its updater. Build and test tools are upgraded too.

## [0.17.11] - 2026-12-21

### Changed

- `ordewell mcp`: each tool's description now says what only that tool
  returns, which neighbouring tool to use instead, and that it never runs,
  approves or merges anything, so a client's model picks the right one.
  When the planner answers a goal with a question instead of a plan,
  `plan_status` now says that no MCP tool can answer it or stop the planning:
  the person answers in the Ordewell terminal app (`ordewell` in the project
  folder, then `/sessions`), the desktop app or VS Code, and `plan_status`
  follows the planning from there. [docs/mcp.md](https://github.com/ordewell/ordewell/blob/main/docs/mcp.md) lists every tool
  and what it is for.

## [0.17.10] - 2026-12-20

### Added

- `ordewell sessions restore` shows how each session file will open and puts
  back a session that opened stripped, from the copy kept beside it. Nothing is
  overwritten: the file it replaces is kept too. Close the session in every
  Ordewell window first.

### Fixed

- Past sessions open with their conversation and approval again on a machine
  whose session seal key was made without its start time. Before, 0.17.8 and
  0.17.9 opened every such session stripped of its conversation, approval,
  decisions and run settings. Ordewell now takes that time from the key file
  and writes the missing record.

## [0.17.9] - 2026-12-19

### Added

- `ordewell leftovers` lists earlier runs holding unmerged work (session id,
  goal, landed tasks your branch lacks, tasks that did not land, and checks
  blocking a merge) and folders git can no longer read, without changing
  anything; `--json` prints the daemon's response, and the terminal UI's sweep
  notice now points to `ordewell leftovers` alongside the desktop's Left over
  list (#520, #550; thanks @webinstudio-plugins).
- Where a provider has no model list (Zhipu, Qwen, Doubao, Hunyuan, Baichuan,
  Yi and Perplexity), Ordewell no longer asks it for one. You get suggestions
  from models.dev instead, and you can type any model id in every planner
  picker, in Settings and in the allowlist, in the desktop app, the terminal,
  VS Code and the CLI. A typed id is saved and shown again the next time
  (#481, #483, #535, #548).
- Groundwork for the iOS app and for remote access landed in this release, but
  nothing is switched on yet and nothing about how Ordewell behaves has
  changed.

### Changed

- A planner is now offered only its own vendor's models, so a planner can no
  longer be given a model from another vendor. `AI_PROVIDER=... ordewell plan`
  now changes only the session it creates and no longer leaks into your saved
  default or later runs (#527).
- Model lists now survive network failures. A listing times out instead of
  hanging, and asks again when the failure is brief. The last good list is kept
  and shown, with its age, while the provider cannot be reached, and a saved
  key that fails to load its list never makes the provider disappear from the
  planner and runner pickers. The message now says what went wrong (a timeout,
  a refused key, a rate limit) and has a Retry button (#549).
- Model listings are now read the same way for every provider, so error
  messages show the real cause. Kimi and MiniMax model details follow your
  endpoint's region, and a second key no longer reads the first key's cached
  list (#525).
- Picking a planner or a model in VS Code and the terminal no longer probes
  your agents again, so the pick is instant and lists you already loaded stay
  filled. Changing a key now refreshes only that provider (#537).
- Every agent Ordewell starts now gets its environment built the same way. A
  key you export in your own shell reaches your agents again, even when the
  same key is saved in Ordewell, and a stale or malformed runner session id is
  dropped instead of being passed on (#528).
- A key saved in Ordewell now reaches Cline, Gemini and Qwen only along a route
  each one declares for the vendors it speaks to. An agent's own sign-in wins
  over a key handed to it, telemetry is off wherever a key is handed over, and
  a workspace setting can no longer redirect the key (#542).
- `AGENTS.md` now says the `CHANGELOG.md` entry rule is for community PRs, and
  that maintainers' changes are written at release (#536).

### Fixed

- Claude Code tasks no longer stall waiting for a wake-up nobody delivers.
  Ordewell now turns off Claude Code's own scheduling tools, so it checks in
  the foreground instead of going quiet (#552).
- Desktop's Needs you count, OS Dock/taskbar badge, and desktop notifications
  now cover background sessions in the workspace instead of only the open
  session, without double-counting the open session or repeating notifications
  on later polls (#521, #540; thanks @webinstudio-plugins).
- `ordewell status` now shows tasks at every depth with their full dotted
  references, including script bodies, time limits, and loop details (#522,
  #531; thanks @himanshujain112).
- `ordewell key set <provider>` asks for the key at a prompt that does not echo
  it, or reads it piped in (`printenv OPENROUTER_API_KEY | ordewell key set
  openrouter`), so the key no longer has to be typed as an argument, where it
  stays in your shell history and shows in the process list. A key given as an
  argument still works. Hints now show the form without the key. Custom's key
  stays optional, so `ordewell key set openai_compatible <base-url>` reads a
  piped one only when you end it with `-` (fixes #519, #529; thanks Supreet
  Kaur, @supreeetkaur).
- With Antigravity CLI 1.5.30 as planner, Ordewell's tools are no longer refused
  when `agy` calls them through `call_mcp_tool`, and a refused tool call now
  says why (#517, #526; thanks @Friessein).
- `ordewell --help` now lists options the commands already accepted:
  `skip --reason`, `setup --force` and `--model`, `accounts add --id`, and
  `models --set` (#523, #524; thanks @kanalia7355).
- A runner's prerelease version is now ordered as semver orders it, so
  `0.2.2-rc.10` counts as newer than the `0.2.2-rc.5` DeepSeek Harness needs,
  not too old (#547; thanks @FayazNoor).
- When the built-in runner's shell tool cuts a long last line of output to fit,
  the part it shows no longer starts with a stray `�` where the cut split a
  character such as `世` or an emoji (#546; thanks @FayazNoor).

## [0.17.8] - 2026-12-18

### Changed

- Choosing a planner or runner is now instant: the choice applies right away
  instead of waiting for a model catalog refresh, and the providers you had
  stay in the picker while it loads (#509).

### Fixed

- A provider key saved in `~/.ordewell/.env` (from `/key-set` or the settings
  screen) no longer reaches Claude Code, Codex and other CLI harnesses, so a
  harness that signs in with its own subscription keeps using that sign-in
  (#513, fixes #511). A key you exported in your own shell still passes
  through.
- After a runner switch, a task's model picker now shows only the new runner's
  models and reads them quickly. You can type any model id, including one the
  runner does not list, and your own runner or model choice is accepted
  (#515).

### Security

Thanks to [@mappygrid](https://github.com/mappygrid) for reporting these four
issues. They are fixed in this release by the hardening in #514 and #516, and
the advisories are published with 0.17.8 as the patched version.

- **GHSA-8f54-p4wm-4j5x**: A saved session file supplied inside a repository
  could make Ordewell's cleanup remove folders outside the workspace. Session
  files saved on this machine are now sealed, and a file not saved on this
  machine opens with its approval and planner inputs cleared. Saved sessions
  and run records are checked against the open workspace before any cleanup
  (#514, #516).
- **GHSA-j33r-95qr-3rq4**: A workspace's `.ordewell/env` file could redirect a
  runner's configuration or home folder to files in the repository, which then
  ran as your own user configuration. Workspace env files are now trusted only
  when git shows they are yours, and config, home and shell redirects are
  refused (#514).
- **GHSA-6cgq-f44m-5mgm**: A repository's `.vscode/settings.json` could set
  the worktree setup command and have it run on your machine when you started
  a task. The VS Code extension now reads the worktree setup command, worktree
  isolation, provider endpoints and API keys from your user settings only
  (#514).
- **GHSA-3gmw-rwp9-rcxh**: A task that could write repository files could make
  the runner-config check stop early, so a later configuration change skipped
  its consent prompt. The check now reads the runner config files directly and
  reports a scan it could not finish as a change (#516).

## [0.17.7] - 2026-12-18

### Added

- A task that redoes a failed one now closes it once it passes. While the new
  task is running or ready to start, the old one leaves Needs you and its row
  reads "Being redone by #X"; once the new task passes, the old one ends
  skipped as "Replaced by #X" (#507, #510). A replacement cannot wait on the
  task it redoes, and starting or retrying the old task drops the link so the
  two never run together.

### Fixed

- On Windows, removing a worktree no longer follows a junction into your own
  folders, so it can no longer empty your own `node_modules` (thanks
  @calvinl345 for the report in discussion #115; #506). When a link cannot be
  unlinked or a path leaves the worktree, Ordewell stops and keeps the
  worktree instead of going on.
- On Windows, a worktree another program still holds is left for a later
  cleanup instead of failing the task (Advitiya Arya, #508). Discarding a run
  whose worktree Windows refuses keeps the run recorded so you can try again.

## [0.17.6] - 2026-12-17

### Fixed

- Saving a setting no longer drops settings that only a newer Ordewell build
  knows, or values this build cannot read: they stay in
  `~/.ordewell/settings.json` as they were. The retired `tdd`, `verification`
  and `runnerTransport` settings are still removed (#454).
- In the terminal app, a web address with a username or password in it
  (`https://user:pass@host`) is shown as plain text instead of a clickable
  link, so a terminal no longer previews, copies or opens the credential (#497).

## [0.17.5] - 2026-12-17

### Fixed

- In the desktop app, a task tab's Details view now offers **Open patch** for
  a handoff with a saved patch, as the task's chat and card do (#455).
- In the desktop app, `http://` links in the planner chat, a task chat and
  file previews now open in your browser, as `https://` links do (#465).
- In the desktop app, clicking a notification from another session now opens
  that session before showing its task or planner (#460).
- In VS Code 1.143 and later, selecting text in a task log or a child plan and
  pressing Cmd/Ctrl+C copies the selection instead of returning focus to the
  composer (#456).
- In the terminal app, a link whose text shows a different web address than
  the one it opens is no longer clickable on its text, in any letter case and
  however long the address; the real address after it still is. A web address
  with non-English letters is now clickable where it is shown (#464).
- The terminal session picker now shows when a run is live and how many
  tasks have finished when the daemon reports progress.
- In VS Code, the session pickers (**Ordewell: Load Session** and `/sessions`)
  now show the same session status words as the terminal app and the desktop
  app: `started` instead of `approved`, `settled` for completed sessions, and
  `Running` when a session's run is live (#458).
- In the desktop Sessions sidebar, a session that is not open now reads
  *Failed* when its run ended on a failed task or a loop that ran out of
  rounds, and *Needs you* when an approval, question, checkpoint or usage-limit
  hold waits in it, instead of Started or Running. A waiting row updates while
  it waits.

## [0.17.4] - 2026-12-16

### Fixed

- Anthropic API keys now load their model list from Anthropic's API.
- Model lists now load correctly from Cohere, DeepInfra, SiliconFlow, Kimi,
  MiniMax and Novita. Invalid responses now show an error instead of an empty
  list. Kimi, MiniMax and Novita use their current default servers:
  `api.moonshot.ai`, `api.minimax.io` and `api.novita.ai/openai/v1`. Other
  regions still work with a custom base URL. Model lists cached in 0.17.3 are
  fetched again once.
- The model allowlist now limits only what the planner may list and pick. You can set any model on a task yourself, and adding a task keeps the model you chose.
- Switching a runner off and back on no longer asks the planner to change a task's model when that model is outside the allowlist.

## [0.17.3] - 2026-12-15

### Added

- Documented how sessions in one folder share a checkout and when to use
  separate folders.

### Fixed

- In a workspace with several repositories, Ordewell no longer deletes a run's
  branch in repositories that run did not change. Another session can start a
  run without preventing the earlier run from merging, and **Merge all** no
  longer stops with "Git could not check."
- When uncommitted changes overlap a merge, the Desktop app offers **Stash and
  merge**, then **Restore my changes**, both at the merge gate and in the
  **Merge all** notice.
- Desktop notifications now follow the selected session. Switching sessions
  no longer sends a false **Run ended** notification or repeats waits already
  on screen, and a held read-only session still notifies you about waits added
  after it opens.
- In the Git view, **Pop** and **Drop** now work by the stash's commit rather
  than its changing position in the stash list.
- A stopped merge in a workspace with one repository now names it as **your
  checkout**, not `.`.

## [0.17.2] - 2026-12-15

This release gives each session its own planner and runners, and makes the
desktop app honour your `~/.ordewell/.env`.

### Added

- In the terminal app, `http` and `https` links in chat messages are wrapped in
  OSC 8 terminal hyperlinks so supported terminals open them on click without
  changing wrapping or column alignment (#453; thanks @Advitiyyaaa).

### Changed

- Each session now keeps its own planner and its own enabled runners, and a new
  session starts from the session you used last. A session you reopen keeps its
  own, also after a restart. VS Code still keeps one planner per window (#462,
  #463).
  - Picking a planner, model or effort, or switching a runner on or off, no
    longer changes your other sessions. If a session's planner can no longer
    plan, the session says so and uses the one a new session would start with
    until it can.
  - `ordewell planner`, `ordewell model` and `ordewell planner-effort` now set
    only what new sessions start with. So does `ordewell runners`, and its
    `--session-id <id>` shows and changes one session's own list.
- The daemon contract is now 9, so update every surface together. `ordewell`
  restarts an idle daemon from a release with another contract, an older
  `ordewell` meeting the new daemon included, and leaves one with work under way
  running. The desktop app offers **Restart daemon**.

### Fixed

- The desktop app now honours every setting in `~/.ordewell/.env`, approval,
  notify and web-read settings included, as the CLI and the terminal app
  already did. Before, a daemon the app started ignored settings such as
  `ORDEWELL_APPROVAL_ALLOW`, `ORDEWELL_NOTIFY_COMMAND`,
  `ORDEWELL_WEB_READ_BUDGET` or `ORDEWELL_NO_MODELS_DEV`. A variable set in the
  environment at launch still wins, and loading the file writes nothing new to
  it. The app's version check reads `ORDEWELL_NO_VERSION_CHECK` and
  `DO_NOT_TRACK` from the file, and its first-run feedback notice
  `ORDEWELL_NO_FEEDBACK_NOTICE`; the file's API keys stay out of the app's own
  process.
- The desktop app now keeps the planner a new session starts with (runner,
  model and effort) and Parallel tasks across a restart or an update. They are
  saved to `~/.ordewell/.env`, as the CLI and the TUI already did, and a pick
  made in the app replaces an older one saved from there (#448, #451; thanks
  @mehmetalikaner).
- Clicking a link in the desktop app's chat, in a child plan's chat or in a
  task's log now opens it in your browser (#444, #446; thanks @sdeep-kaur).
- Switching back to a session while its planner is replying now shows the turn's
  tool calls, commands and reply so far, in the desktop app and the terminal app
  (#467).
- The desktop sidebar keeps the pulsing Planning circle on a session whose
  planner is still working after you switch to another session, instead of
  showing it as idle (#449, #450; thanks @xsalaices).
- The desktop app's Settings no longer moves its rows when it reads the model
  list again on its own, as it does when the window gets focus.

## [0.17.1] - 2026-12-12

This release makes the desktop app's Markdown preview show a README the way
GitHub does, and adds a one-time pointer to `ordewell report`.

### Added

- The desktop app's Markdown preview now draws a README as GitHub does. HTML in
  the file shows through a safe allowlist, and scripts stay out. Pictures
  written in Markdown or HTML are drawn, and a `<picture>` chooses its source
  by the app's theme. Links between files and to headings work, and so do task
  lists, tables with aligned columns, footnotes, alerts, front matter and
  plain web addresses.
- A remote picture in a Markdown file, such as a README badge, stays unloaded
  and shows its alt text. A Load remote images button above the document
  fetches them when you click it. It is off until then, it fetches only https
  addresses that are public, and the choice lasts for that file until you quit
  the app.
- The first time a run's work is merged in a workspace, the terminal app and
  the desktop app say one quiet line: `ordewell report` writes a summary of the
  run and an optional README badge. It shows once per workspace, and
  `ORDEWELL_NO_FEEDBACK_NOTICE` turns it off.

## [0.17.0] - 2026-12-12

This release brings files to the chat, cleans up after old sessions and runs,
and lets a task in a workspace of several repositories say which ones it
writes.

### Added

- Attach images and PDFs to a chat message. In the desktop app and VS Code,
  paste or drop them on the composer, and an image is shrunk to fit 2000 px
  and 5 MB. In the terminal app, paste a clipboard image or drag a file onto
  the composer. The terminal cannot shrink an image, so it refuses one over
  2000 px or 5 MB and asks you to resize it first. A message takes up to 10
  files of 20 MB each.
- The planner sees a message's files and can hand them to the tasks that need
  them. Agents and models that read images or PDFs get the file itself; the
  others are told where it is. Remove attachments deletes a session's files
  after asking.
- Pin sessions in the terminal app and VS Code as well as the desktop app.
  Pins belong to the workspace, and a pin made in one app shows in the others
  straight away.
- Session lists in the desktop app, the terminal app and VS Code show how much
  disk each session uses.
- When a workspace opens, Ordewell clears out earlier runs whose work is
  already in your branch. Runs that still hold unmerged work are listed under
  Left over in the desktop app, with Merge and Discard, and the terminal app
  shows how many there are.
- Sessions that are not pinned and have not been opened for 60 days lose their
  logs, script output and attachments. The session itself, its reports and its
  patches stay, and opening it says the logs were removed.
- In a workspace of several repositories, a change task may list the repos it
  writes. With no list, it may write every repo, as before. With a list, the
  other repos are read-only, and work in a repo the task did not list is
  refused when it lands: the task waits on you with its work kept, until you
  add that repo to its list or retry it.

### Changed

- A script task's output file keeps its first and last 1 MB, so a runaway
  command can no longer fill the disk. Output up to 2 MB is kept whole.
- Deleting a session also discards its run, and asks first if the run holds
  unmerged work. The CLI and the terminal app can now discard unmerged work
  too.

### Known limits

- A change task's list of repos is not yet a sandbox. Its runner can still
  write to the workspace's other repos while it runs. Those writes are refused
  when the work lands.

## [0.16.4] - 2026-12-11

### Fixed

- With automatic merging on, Ordewell now merges at every gate. That includes
  gates reached while a run waits out a usage limit, when you start a single
  task, and after `run_script`. Needs you lists the gates and approvals that
  need you. A refused merge tries again by itself, and a conflict waits for you
  until your branch moves. A script that only waits no longer holds back
  merges (#429).

## [0.16.3] - 2026-12-11

This release finishes the work on Windows remotes. We checked remote control
of a Windows machine end to end, and each fix below came out of that check
(#382).

### Changed

- In the desktop app's project menu, **Connect to a machine…** now offers
  **Set up a new machine…** too, as the Welcome window does. A window on a
  remote machine does not offer it, since the setup runs on this computer
  (#424).

### Fixed

- The desktop app's remote folder picker marks the folders that are Git
  repositories, a worktree included. On a Windows machine it also lists hidden
  folders such as AppData; folders Windows keeps as system folders stay
  hidden (#422).
- On a Windows remote whose ssh server uses Git Bash as its default shell, the
  desktop terminal and a runner's sign-in open in the remote folder. Before,
  they opened a bare PowerShell in the home folder. This also holds when the
  desktop app runs Git's own `ssh` (#425, #427).
- `ordewell stop --server` stops a daemon that an administrator's ssh session
  started on Windows. When it still cannot, it says where to stop it from
  (#423).
- After a stop, the daemon's token file is removed. On Windows it used to stay
  behind (#423).
- The npm packages depend on each other at their exact version, so installing
  an older `ordewell` no longer pulls a newer core and daemon (#426).

## [0.16.2] - 2026-12-10

### Added

- In the desktop app's project menu, **Connect to a machine…** connects to
  another machine without going back to the Welcome window. The folder opens in
  a window of its own. Setting up a new machine stays on the Welcome window
  (#420).

### Fixed

- In the desktop app, the "Repositories and branches" card no longer stays on
  "The daemon is not running" after the daemon comes up. It reads the
  repositories again once the daemon answers (#420).
- When Ordewell cannot read the Git repositories, the note no longer ends in a
  doubled stop (#420).

## [0.16.1] - 2026-12-10

### Added

- The desktop app's file tab previews Markdown, images, video, PDF, Word
  documents, and Excel, OpenDocument and CSV spreadsheets, the last three in a
  read-only grid. On Markdown, CSV and SVG files, Shift+Cmd+V (Shift+Ctrl+V on
  Windows and Linux) switches between the source and the preview (#409, #411 to
  #418).
- Pin a session in the desktop app to keep it at the top of the Sessions list
  (#406).
- During a run, the desktop app and VS Code can skip a task that has not
  started yet, as the terminal app already could. The question before Skip
  names every task that was waiting on it (#408, #410).

### Changed

- After a task lands, its diff in the desktop app shows whole files, and
  the banner shown when only the changed lines are available is calmer (#401).
- The README opens with a new terminal animation (#398, #403).

### Fixed

- On macOS, the desktop app downloads an update once, and its progress no longer
  jumps back to 0%. A retried download now says so, and the last step says
  "Preparing the update…". The update from 0.16.0 to 0.16.1 still runs
  0.16.0's updater, so you see this from the next update on (#405).
- On macOS, you can drag the desktop app's window from the empty title-bar space
  after the folder path (#407).
- When the daemon the desktop app was attached to stops, the app says it is
  reconnecting and keeps trying. Before, a daemon that stopped at the moment
  the app checked on it could show "Port taken" until you clicked Retry (#404).
- Adding, renaming or removing an account in the desktop app's Settings no
  longer makes the runner list jump down and back while models are read again
  (#404).

## [0.16.0] - 2026-12-08

### Added

- **Remote control over SSH.** Work on one machine from another, with your own
  `ssh`, keys and `~/.ssh/config`. The session stays on the machine whose
  folder it works in, and there is no Ordewell server in between. Install the
  same version on both machines.
  [Remote control](https://github.com/ordewell/ordewell/blob/main/docs/remote.md)
  has the details. Thanks @Friessein for the idea (#335, #397).
  - **Connect to a machine…** in the desktop app opens a folder there in its own
    window. Plans, runs, diffs, git, the terminal and agent sign-ins in that
    window happen on that machine.
  - `ordewell tui --ssh <host> [path]` does it from the terminal.
  - **Control from another machine** (`/remote` in the terminal app) shows the
    steps and commands for the machine doing the work.
  - One session can be used from two machines at once. The machine doing the
    work shows who is connected and can disconnect them.
  - **Set up a new machine…** is the desktop app's SSH setup helper: it makes a
    key if you have none, copies it there, saves a short name and tests it.
  - Connecting to a Windows machine is a preview. It has not been verified on a
    real Windows machine yet (#382).
- **A terminal app run keeps going after you quit** (macOS and Linux). Quitting
  during a run asks whether to keep it running, the default, or stop it. A
  closed tab or a dropped SSH session keeps it. Run `ordewell tui` in the same
  folder to get back to it.

### Changed

- In the desktop app and the terminal app, a message typed while the planner is
  working shows in every window and terminal on that session, and Stop takes
  back only your own.
- A plan edit made on an outdated plan is now refused and shows you the newer
  plan, instead of overwriting the other change.
- A settings change reaches every connected window and terminal.

### Fixed

- A task's diff stays readable after its run merges. Before, the planner could
  get an error saying there was no isolated run, which the terminal app showed
  in red. Where there is no diff to show, Ordewell now says why (#396).

## [0.15.11] - 2026-12-07

### Added

- **Contributors:** more unit tests, for quoted lists in messages (#357; thanks
  @yashh1323), for stop signals and the account sign-in wording (#358, #359;
  thanks @lb1192176991-lab) and for session folders (#362; thanks
  @victorvlr).

### Fixed

- Since Cursor was renamed to Grok Build, the vendor's current pages install a
  new unified CLI that Ordewell has not been tested with. Ordewell's install
  links now give the earlier installers (#369).
  - Cursor users should install the Cursor CLI with
    `curl https://cursor.com/install -fsS | bash`, or on Windows in PowerShell
    `irm 'https://cursor.com/install?win32=true' | iex`, then sign in with
    `cursor-agent login`.
  - Grok Build users who are on a `2.x` version can go back with
    `curl -fsSL https://x.ai/cli/install.sh | bash && grok update --legacy-stable`,
    or on Windows `irm https://x.ai/cli/install.ps1 | iex` and then
    `grok update --legacy-stable`.
  - A Cursor planner, a read-only Cursor task and a Grok Build planner now
    refuse to start where Ordewell recognizes the unified CLI, and say what to
    install instead. Writable tasks are not checked, and neither is Cursor on
    Windows.
- A held automatic merge is now explained. When it waits for an ops or script
  task running in your checkout, Ordewell says so and names the task, and
  lists the merge gate under what needs you, so you can use Merge all without
  waiting. The planner is also told that a long wait or poll script
  delays merge gates (#370).

### Documentation

- [Planners and runners](docs/planners-and-runners.md) has sections for GitHub
  Copilot CLI and Cursor (#360, #361; thanks @lb1192176991-lab).
- [Skills](docs/skills.md) walks through writing a planner skill from start to
  finish (#364; thanks @victorvlr).

## [0.15.10] - 2026-12-06

### Added

- In the terminal app's chat, Tab completes a command's argument, and the grey
  hint shows it: runner ids for `/runners`, `/login` and `/allowlist`, planner
  backends for `/planner`, provider names for `/key-set`, the fixed choices of
  commands such as `/merge`, and a task, by its plan-pane number, for commands
  that take one (#366). `/key-set` completes only the provider, never the key
  after it.

### Changed

- The terminal app lists fewer slash commands, so `/help` and the menu show what
  you need (#365). These are gone, and each has a replacement:
  - `/task-runner`, `/task-model`, `/task-effort`, `/task-mode`, `/task-deps`,
    `/task-skills` and `/task-ops`: use the plan pane keys `R`, `o`, `e`, `M`,
    `D`, `K` and `O`. `?` lists them.
  - `/load`: `/sessions` now opens a picker, and Enter loads the session.
  - `/save`: a session saves itself as the plan changes.
  - `/remove-task`: select the task in the plan pane and press `d`.
- `/delete` and `/add-task` stay, because the `/sessions` picker cannot delete
  and the `a` key cannot add the first task to an empty plan.
- `/handoff` and `/key` still work, but they are no longer listed. Use `/merge`
  and `/key-set`.
- `/resend` is listed only while the planner is waiting on its usage limit. It
  still runs whenever you type it.
- `ordewell task-runner`, `task-model`, `task-effort`, `task-mode`,
  `task-deps`, `task-skills`, `task-ops` and `remove-task` are unchanged.

## [0.15.9] - 2026-12-06

### Added

- `ordewell report` prints a Markdown summary of a finished run to paste into a
  pull request or a chat: the goal, each task's agent and model, the checks
  behind each pass, the counts and the elapsed time. It reads your local
  session only, sends nothing, and leaves out credentials and your home paths.
  The first-passed-run notice and `ordewell --help` mention it, and
  [Sharing a run](docs/sharing-a-run.md) has a README badge and a pull request
  snippet (#356).

### Changed

- `ordewell demo` now ends with a next step: install a coding agent, then
  `npm i -g ordewell` (and the install script, except on Windows), with a link
  to the source. Its terminal and git failures are one line saying what to do
  (#354).
- The welcome screen, when no planner is installed, offers `npx ordewell demo`
  so you can see a run before setting anything up (#354).
- The Node-version error on Windows points at `winget` and nodejs.org instead
  of `curl | sh` (#354).
- The README opens with the demo GIF, a one-line summary and the badges. The
  agent list, desktop install details and the network disclosure moved to
  `docs/`, with a link each, in all four languages (#347).

## [0.15.8] - 2026-12-06

**On macOS, with 0.14.18 to 0.15.5: Update inside the app cannot install this
release**, because the bug is in the version you have. Quit Ordewell and
download 0.15.8 from [ordewell.ai/download](https://ordewell.ai/download)
instead. From 0.15.6 on, in-app updates install. You need to do this only once.

### Added

- goose can run on the OpenRouter key saved in Ordewell when it has no provider
  of its own set up (#345).

### Changed

- Kimi Code, Grok Build and DeepSeek Harness list the models of the route their
  tasks run on. With both the agent's own sign-in and a provider key saved in
  Ordewell, you see both lists, and sign-in models have ids that start with
  `sign-in:` (#345).
- A planner is offered only models it can start. Ordewell says which planners
  need a key, and a saved planner model the agent refuses stays marked instead
  of being swapped for another (#345).
- `/refresh` and `ordewell refresh` ask every agent for its models again (#345).
- On a busy machine, the list of coding agents shows the ones that have
  answered and fills in the rest, in the desktop app and in VS Code (#345).

### Fixed

- An empty model list now says why (#345).
- A task whose agent refuses to start now shows the agent's reason, instead of
  staying pending or saying only "It failed." (#345).
- Copilot lists its models only once one of them starts, so a GitHub account
  without Copilot access no longer offers models that all fail (#345).
- Qwen Code on a provider key lists the key's models. A model your own Qwen
  settings also list is left to that entry, so it no longer fails at start
  (#345).
- A provider key with a large model catalog no longer makes the planner's
  prompt too long for models with a small context window (#345).
- A coding agent that is slow to report its version is no longer shown as
  missing (#345).
- Checking Grok Build and DeepSeek Harness for models no longer leaves sessions
  in your home folder (#345).

## [0.15.7] - 2026-12-05

**On macOS, with 0.14.18 to 0.15.5: Update inside the app cannot install this
release**, because the bug is in the version you have. Quit Ordewell and
download 0.15.7 from [ordewell.ai/download](https://ordewell.ai/download)
instead. From 0.15.6 on, in-app updates install. You need to do this only once.

### Changed

- On Claude Code, a message you send to a running task stays cancellable until
  the agent's next tool call (#342).

### Fixed

- A session no longer shows up twice in the session list after Ordewell restarts
  mid-conversation, and your first message is no longer lost when that happens
  (#343).

## [0.15.6] - 2026-12-05

**On macOS, with 0.14.18 to 0.15.5: Update inside the app cannot install this
release**, because the bug is in the version you have. Quit Ordewell and
download 0.15.6 from [ordewell.ai/download](https://ordewell.ai/download)
instead. From 0.15.6 on, in-app updates work. You need to do this only once.

### Added

- **Ordewell warns you when your installed dependencies are incomplete.** Tasks
  share the install in your checkout. A run checks each repository's
  `node_modules` when it starts and after each task attempt, names the packages
  that are missing and gives the command to run. Ordewell installs nothing
  (#334).

### Changed

- A task is told that the dependencies it can reach are yours and every other
  task's, and how to install without touching them (#334).
- **Contributors:** `npm run test:floors` checks the coverage floors of the
  files you changed, using only their own tests (#333).

### Fixed

- **In-app updates on macOS now install.** Before, Restart to update did nothing
  and stopped Ordewell's background daemon, so agents could not be detected
  until you quit and reopened. If an update fails now, Ordewell says why, offers
  Download and keeps working (#339).
- On Windows, quitting after an update has downloaded now installs it (#339).
- An install run inside a task's worktree no longer rewrites your package
  manager's record of your own install, which could leave your next install
  saying "up to date" with the old version still on disk (#334).
- Settings in the desktop app opens without waiting for the list of coding
  agents, and turning an agent on or off shows at once. The terminal UI's
  `/runners` no longer checks every agent again after a switch (#338).
- The desktop app now uses the planner you saved with `ordewell planner` or
  `/planner`. Opened from the Dock, it planned with the detected default
  instead (#338).
- Send now reaches a message the agent already holds. A message could sit on
  "waiting for the current step" with no way to hurry it: Send all now in the
  task log, Cmd/Ctrl+Enter on an empty box, or ctrl-s in the terminal UI now
  sends it (#340).

## [0.15.5] - 2026-12-04

### Added

- **`ordewell mcp`: plan and read from any MCP client.** A local stdio MCP
  server, added under the key `ordewell-plans`, starts planning a goal and
  reads sessions, plans, a run's status and what finished tasks handed over.
  It never runs, approves or merges anything: you run the plan yourself. Setup
  for Claude Code, Claude Desktop, Codex, Cursor, VS Code, Zed, Cline and
  Windsurf is in
  [docs/mcp.md](https://github.com/ordewell/ordewell/blob/main/docs/mcp.md).
  It is listed in the MCP Registry as `io.github.ordewell/ordewell-plans`
  (#323, #324, #327, #328, #332).
- A built-in `land-pr` task skill, which the planner attaches to the task that
  lands a GitHub pull request: it waits for the checks, merges the tested head
  and confirms the merge, and never uses `--admin` (#330).

### Changed

- A task's or planner's agent cannot reach `ordewell-plans`: every launch turns
  it off and marks the runner, so a run never plans inside itself (#325, #332).
- **Contributors:** CI's build-and-test job has more time before it times out
  (#321).

## [0.15.4] - 2026-12-04

### Added

- **Runner accounts: several sign-ins for one coding agent.** `ordewell
  accounts` adds a named sign-in, which runs as a runner, and a planner, of
  its own beside the default one (#303; thanks @Fegendet for the idea, #150).
  Claude Code, Codex, Pi, Qwen Code and Kimi Code take accounts (#316).
- Manage runner accounts in desktop Settings, under each agent (#307), in
  VS Code with **Ordewell: Manage accounts…** (#309), and in the terminal UI
  with `/accounts` (#311). Account planners show up in each planner picker,
  labelled like "Claude Code · Work".
- **New ACP runners:** DeepSeek Harness (`dsh`, #308), Kimi Code (#310) and
  Grok Build (#312) run change and ops tasks, and plan on a provider key
  Ordewell holds (#304).
- **New planners:** goose (#302) and Antigravity CLI (#305) can plan, in a
  start that cannot write.

### Fixed

- Settings shows the supervisor level the run really uses. A run reopened
  after a restart keeps its own level; before, a run left at Watch could read
  Act (#315).
- Settings shows the wake-up rate pause, with a Resume now button, in desktop,
  VS Code and web, and a reopened run keeps its own automatic merging,
  supervisor retries and wake-up reads (#317).
- Runner accounts: two writers no longer lose an account, a file Ordewell
  cannot read is never written over, agent probes no longer get the raw host
  environment, two accounts of one agent cannot share a name, and messages
  name agents rather than raw runner ids (#319).
- Signing in a runner account from VS Code or the terminal UI signs in that
  account's folder, not the agent's default one (#309, #311).

## [0.15.3] - 2026-12-03

### Changed

- **Settings says when the supervisor has stopped.** If the supervisor stops
  for a run, the desktop Settings tab and the VS Code Run block show why, with
  a Turn back on button, and the planner is told the level you chose and that
  it stopped for this run. Before, Settings still showed your level and picking
  it again did nothing.
- Signing in to an agent now waits the same way in the desktop app, VS Code
  and the terminal UI. In VS Code a status check that fails no longer ends the
  wait, every host checks once more after a login that failed, and the
  messages read the same everywhere.

### Fixed

- Retrying a task that was still starting now removes the worktree its start
  made, as a retry should, instead of keeping it. Retrying a running task now
  counts that attempt as stopped, like Cancel, so the next one is flagged at
  its usual running time.

## [0.15.2] - 2026-12-02

### Added

- **goose can run your change and ops tasks.** Ordewell starts it over ACP
  (`goose acp`), like the other ACP runners. It is not offered for read-only
  tasks or as a planner yet.
- A mistyped CLI command now suggests the closest one when the match is
  clear, such as `Did you mean status?` for `ordewell stauts`, without running
  it or changing the exit status. Thanks @Harmit3.
- **Antigravity CLI can run your change and ops tasks.** Ordewell starts it
  over ACP (`agy acp`), like the other ACP runners, and says once per machine
  what Google's terms allow. It is not offered for read-only tasks or as a
  planner.

### Changed

- **A task's verdict survives a crash.** Ordewell records a task's verdict
  before acting on it, so a session reopened after a crash settles that task
  from what it recorded instead of running it again. A pass that still had to
  land waits for you to retry the landing.
- **Ordewell respects reduced motion.** With reduced motion on in your system,
  spinners and pulsing dots hold still and transitions land at once.
- Clearer task states: a task waiting at a checkpoint is badged Checkpoint and
  points to its card, a run where nothing landed reads "Run ended: N failed"
  and offers only Clean up and Discard, and long messages fold behind Show
  more.
- In the desktop app, the setup panel closes on your first message without a
  blank flash, and a short window starts with it closed. An opened task card
  slides open, and the cards below move with it instead of jumping.
- In the desktop app, what opens over the window eases in (and stands still
  under reduced motion), and a theme switch no longer animates from the old
  colours.
- **Contributors:** the wall-clock time helpers have tests of their own (#269;
  thanks @Harmit3).

### Fixed

- **The chat box no longer flickers when a line is exactly full.** At some
  zoom levels it jumped between one and two rows as you typed. It now keeps
  its height and shows a scrollbar only once the text passes its cap, and the
  slash-command highlight stays on the right row when it scrolls.
- On macOS and Linux, an agent check whose helper leaves processes behind now
  answers instead of waiting for its timeout, and those processes are ended
  with it, even if Ordewell itself is killed.
- In VS Code, a task's log tab opened as its attempt starts now follows that
  attempt instead of staying empty, and a log that fails to load shows the
  error instead of a blank tab.
- Choosing a planner provider Ordewell does not know no longer saves it to the
  daemon's settings, where every runner would have inherited it.
- In the desktop app, the open session's row in the Sessions sidebar reads
  Planning, with a pulsing ring, whenever the planner is working on it (a
  reply, a compaction, plan generation), not only before the first task is
  drafted. A live run still shows Running. Thanks @nabeelbaghoor.
- In the desktop app, widening the window past the dock no longer flashes
  "Loading sessions…" or "No plan yet" over a plan you already have, and the
  active editor tab is never hidden under the tab strip's edge fade.
- In the desktop app, a button's slash command for a skill is sent to the
  planner instead of being refused.
- In VS Code, a signed-out ACP planner added by a plugin is asked again whether
  it has signed in.

## [0.15.1] - 2026-12-02

### Added

- **API planners can search the web through their own provider, Brave or
  SearXNG.** Set `ORDEWELL_WEB_SEARCH` to `native`, `brave` or `searxng`
  (with `/key-set brave <key>` or `/key-set searxng <url>`). DuckDuckGo stays
  the default. A failed search is reported to the planner and never sent to
  another backend. See
  [Where web searches go](docs/planners-and-runners.md#where-web-searches-go).
- The README is now also in Simplified Chinese, Japanese and Korean. The
  English README stays the one to trust when they differ.

### Changed

- **Gemini CLI is described as needing a paid key.** Google stopped serving
  free, AI Pro and AI Ultra accounts in it on 2026-06-18, and the sign-in hint
  and docs now say so.
- The READMEs say what `ordewell demo` shows and what it needs.

### Fixed

- **A slow first start on Windows no longer hides your installed agents.** The
  timeout for each agent check now starts once its helper is ready, so a cold
  PowerShell start no longer makes every check time out.
- The VS Code extension's Marketplace and Open VSX pages no longer show
  "retired badge".

## [0.15.0] - 2026-12-02

### Changed

- **A run at supervisor level Act no longer stops to wait for you.** Requests
  and checkpoints get a safe answer or a no, failed turns and usage limits retry
  by themselves, a dirty checkout starts from the last commit, and config or
  ops changes nobody asked for are put back where Ordewell can tell a task made
  them. Switching between Full and Guarded now reaches tasks that have not
  started. What still needs you is in
  [A run waits for me](docs/troubleshooting.md#a-run-waits-for-me).

## [0.14.19] - 2026-12-02

### Added

- **`ordewell demo` (and `npx ordewell demo`) shows a whole run in about a
  minute, with only Node and git.** Scripted stand-in runners, not agents, work
  through a six-task plan on Ordewell's real engine in a throwaway repository:
  parallel worktrees, a check that fails once and passes after its fix, and a
  merge. It says so at the start and the end, and uses no agent, sign-in, key
  or network.
- The `ordewell` CLI, the `ordewell` alias package and the VS Code extension
  list six more keywords for discovery: multi-agent, parallel, git-worktree,
  agentic, orchestrator and gemini-cli (spelled with spaces in the extension).
- **The Ordewell view in VS Code explains an empty window.** With no folder
  open, it says Ordewell works on a folder and offers an Open Folder button,
  before the extension activates. The untrusted-workspace (Restricted Mode)
  state is not covered: the extension is disabled there, so it cannot
  contribute welcome content.

### Changed

- **The VS Code extension's listing opens with what Ordewell does.** On the
  Marketplace and Open VSX it starts with a one-sentence summary, an animation
  of the panel and version, install and license badges. Its description names
  what it orchestrates, and it is listed under Chat too.

### Fixed

- **Headless `ordewell plan` with no coding agent installed says what to do
  next.** Besides the error, it now prints each agent's install command and
  docs, the sign-in note, and `ordewell key set <provider> <key>` followed by
  `ordewell planner`, as the terminal UI does. It still exits 1 and prints
  nothing to stdout.
- **Older Node versions get one clear message from npm and npx.** npm only
  warns about `engines`, so Node below 20.3 failed with arbitrary errors. The
  `ordewell` alias and `@ordewell/cli` now print the required version to stderr
  and exit 1 before loading anything else.
- **`install.sh` puts the PATH instruction before "Next".** When the install
  directory is not on `PATH`, as after a stock macOS install, Next shows the
  command with its full path, so following it no longer ends in "command not
  found". When it is on `PATH`, Next is unchanged.
- A symlinked skill folder is now listed and found. A link that is broken or
  loops, a `skills/` folder or `SKILL.md` link included, is skipped, and
  `ordewell skills` reports it. A committed link to a committed folder in the
  repository draws no "not committed" warning.
- A `SKILL.md` or skills folder that cannot be read no longer fails the skill
  list. It is skipped, and `ordewell skills` reports it.
- The planner can run `gh release list` and `gh release view`, which are on the default planner allowlist. Every other `gh release` action stays refused.
- A `gh` flag written before the subcommand, as in `gh -R owner/repo release create`, no longer hides it: such a `gh release`, `gh secret` or `gh auth` command is refused. `gh alias` is refused too, apart from `gh alias list`.
- A `gh` read with a flag before the subcommand, as in `gh -R owner/repo release view`, now matches the allowlist, and approving it no longer approves every `gh` command.
- The planner can run `git remote`, `git remote -v`, `git remote get-url` and `git remote show -n` without asking. Actions that change a remote, and `git remote show` without `-n`, stay refused.
- A command that runs sealed instead of being refused says why when it fails: the rule it met, or in Full that the planner allowlist does not cover it, so it ran without the network. It suggests no allowlist entry: what to allow is the user's choice, and the planner is pointed to the `fetch` tool for web reads, or to a task. A single command is no longer told to split itself up.
- The `run_command` description says what Full does with a command the allowlist does not cover.
- The Claude Code planner no longer offers its question tool, which was always refused. The planner prompt says to ask in the reply.
- The `record` tool states its length limits and that a constraint must be the user's exact words.
- The planner prompt says what a read-only task cannot do: save a patch across several repositories, or on macOS listen on a port or open a PTY.
- `task_complete` gives a summary target of about 1,100 characters beside the 1,500 limit, and a refused summary is told to move the detail into `report` or `findings`.
- The planner prompt says how a loop's AI check runs later rounds: it re-verifies the last round's problems and the fix diff, and ends a loop that is not converging so the plan can change. The check's own instructions allow it to report `blocked` then.
- The supervisor is told to retry a task that gave up fast on a cheaper model on a stronger model, or split it, rather than retry it unchanged.
- The planner prompt says a read-only task's sealed command is stopped after 10 minutes, so full test suites go in a script task.
- On Claude Code, Pi, GitHub Copilot CLI, Qwen Code and Cline, a read-only task's own reads can open files in its attempt's sealed scratch directory, where its commands write. Writes there, and other attempts' scratch, stay refused. Other runners read it through `run_command`.
- A release no longer opens a new winget submission while the package's first
  one is still waiting for review. Each new one superseded the last and sent it
  back to the end of the moderators' queue.

## [0.14.18] - 2026-11-28

### Fixed

- Updating from inside the desktop app works again: Update no longer fails with
  "Cannot set properties of undefined (setting 'autoDownload')".

## [0.14.17] - 2026-11-27

### Fixed

- The Windows desktop app's taskbar button and Start search result show the Ordewell logo instead of a blank icon. Windows may keep showing a cached blank icon until reinstall or `ie4uinit.exe -show`.
- On Windows, a discovery or install probe that times out, is cancelled or outlives its host now ends every process it started, even an agent behind a `.cmd` shim (#243).
- The desktop app's `/` menu lists the workspace's skills when the daemon was still starting as the window opened, as it often is on Windows; before, they were missing until a settings change.
- The desktop app's session list says how long ago a session was updated in English, like the rest of the window, instead of in the system's language.
- **Contributors:** on Windows, `npm run ci` and `npm run test:changed` started from PowerShell or cmd now put Git Bash's `usr\bin` first on PATH, as CI's Windows jobs run under Git Bash, instead of failing the bench tests on a missing `sh` or WSL's `bash`. The bench tests also pass on Node 22 before 22.20, which has no `t.mock.property`.

## [0.14.16] - 2026-11-27

### Fixed

- The terminal welcome screen reports blocked runner readiness consistently with the runner picker.
- Withdrawn approval requests settle promptly without recording a denial, and timed-out approvals are labelled separately.
- Model discovery probes are cancelled when their owner is disposed, including when VS Code deactivates.

## [0.14.15] - 2026-11-26

### Fixed

- **OpenCode models keep their thinking-effort choices after a cold start.**
  A model list that failed or was killed could fall back to the plain listing,
  which carries no variants, and that answer was cached for the daemon's life.
  It is now retried once and never cached, so the efforts reappear on the next
  lookup.
- Failed VS Code agent logins keep the terminal open so their diagnostic
  output remains visible, and report the exit code and retry command.
- Desktop status filters show matching nested tasks, including deep
  descendants, and reflect the live status of retried tasks.

## [0.14.14] - 2026-11-26

### Fixed

- **Signing in to Cursor or Cline from VS Code no longer spins until the
  terminal closes.** The login runs as the terminal's own process, the same
  binary the agent check found, and its exit is checked at once: a login that
  exits 0 rechecks the agent, and one that fails says its exit code (ADR-0052).
- **VS Code hands Cline a provider key saved in `~/.ordewell/.env`.** The
  desktop app and the terminal already did; VS Code keeps that file out of its
  environment, so Cline read as needing a key there. Each key goes only to
  Cline's default endpoint for it, and no key from VS Code's secret storage or
  settings is lent (ADR-0060).
- **Cline's "API key needed" offers Set up Cline, and no longer blames Cline.**
  When Ordewell has no provider key it can hand Cline, every picker, the send
  refusal, the error banner, and the desktop launcher's card and Settings row
  say "API key needed" and offer Set up Cline, which runs `cline auth`; each
  says to choose an API provider and enter its key. Add key now opens only the
  key entry. In VS Code it used to run Cline's login under that name. A setup
  that still leaves no key now says Ordewell lacks one, not "Cline still
  reports not logged in." A Cline account sign-in alone is not enough, and the
  words say so (ADR-0052, ADR-0060).

## [0.14.13] - 2026-11-25

### Added

- **The desktop app labels agent settings in its lists of changed files.** In
  Changes, a task's files, the whole run's and the files Merge all names as your
  uncommitted changes the run also changed mark a file agents load when they
  start (`.mcp.json`, `.claude/settings.json` and Claude's hooks and plugins,
  `opencode.json`, `.codex/`, and Pi's settings, MCP config and extensions) in
  the workspace's folder with an *agent settings* label, whose tooltip asks you
  to review it before you merge.

### Changed

- **In Full, a task in its runner's Full mode starts though agent settings
  changed during the run, and you are told.** A change or ops task's start was
  held when the agent settings its runner loads at launch (`.mcp.json`,
  `.claude/settings.json` and its hooks and plugins, `opencode.json`, `.codex/`,
  `.pi/`) differed from where the run started. In Full, where Claude Code runs
  with `bypassPermissions` and Codex with `danger-full-access` and neither asks
  before a command, that hold stopped the run without keeping a question in
  place, so a task whose mode is one its runner offers for Full now
  starts, with a warning naming the task and each file, once per file in the
  run. In Guarded, and in Full for a task in another mode or a delegated task's
  own start, the start is held as before. At either level, a task whose landing
  adds, changes or removes such a file now says so as it lands, and a change to
  one in your checkout is said as a later task ends, whoever wrote it.

- **`ordewell run` names `ordewell continue` where it answers a wait without
  the TUI.** The line for a task whose landing git refused now says that
  `ordewell continue <id> "<message>"` lands its kept work and runs nothing
  again, and the line for a usage limit with no reset time, when the paused
  task has a saved session of its own runner, that it resumes the task in that
  session with the message, so a run in CI or a script can be answered from
  the shell; without such a session the line names the retry that releases the
  task, and no continue. A landing conflict and an ops task that changed
  tracked files name none: `ordewell continue` refuses both, and only the
  TUI's `/inbox` adds a resolver task. Below Act, the line `ordewell run`
  starts with no longer lists only checkpoints, inputs and approvals among the
  waits that last until someone answers them.

### Fixed

- **A task held for configuration an earlier task landed, which its run's base
  lacks, starts again once your branch holds everything the run landed and you
  start it yourself.** After the run's work was merged (by Merge all or by
  hand) and the run stopped, starting the held task again kept the old run and
  held it again every time, until the session was reloaded. Your own Run, Start
  now, Retry or Continue of a task that works in a worktree now begins a new
  run from your branch, provided git finds everything the old run landed in
  it, its reverts included (a squash or a rebase leaves it out), and nothing
  else is left in the run: no task running, no worktree holding work that
  never landed, the held task's own included, no kept attempt and no delegated
  task's child plan. A Continue of the held task keeps its own such work, and
  is held again; a fresh start of it discards that work and is held once
  more, and your next start begins the new run. That run starts from your
  branch, which holds the configuration. The planner's, the supervisor's and
  autorun's starts, a dependent's that Ordewell drains from its queue, and
  your own start of an ops, read-only or script task continue the old run,
  where the task is held again. The hold now says so, and in a child plan it
  says what its subplanner can do instead. A hold for configuration in your
  checkout, which an ops task works
  in and a worktree links its `.claude` and `.opencode` from, is as it was:
  the next run anyone starts after a Stop looks at the checkout afresh, and
  the hold says, as before, to remove the configuration or start a new run.
- **A run is kept when a held start replaced the only record of what it
  landed.** Once the start of a task that had landed was held (a Continue, or
  a start after Mark not done), the next start by anyone began a new run from
  your branch. Where your branch held the run's work, a start by the
  supervisor or the planner then ran the task with configuration no person had
  let in; where it did not, the task started without its own earlier work, and
  the old run's integration branch was left with nothing naming it. Such a run
  now goes on, and the start is held again there; the entry above says what
  begins a new one.
- **The supervisor is no longer told to skip a task on hold,** which its
  `skip_task` refuses. It is told to retry the task, or to tell you, who can
  skip it; of a task held for configuration, it is told to leave the hold to
  you.
- **A start made while Merge all was clearing up a finished run is no longer
  lost.** The clear-up forgot the plan's run once git had finished, even when a
  start had opened a new one meanwhile, which left that run's branches with no
  record naming them.
- **The desktop app no longer looks frozen while its daemon starts.** Before
  its script has run, a window shows the Ordewell mark and "Starting
  Ordewell…" on its own background instead of an empty page. A project window
  waiting for the daemon is dimmed and busy as before, and after a moment a
  card over it names the wait ("Starting Ordewell's daemon on port 3742…");
  five seconds in, it adds where the daemon's log is, in the line `ordewell
  tui` prints. The Sessions sidebar says the daemon is starting, not that it
  is "back". Nothing becomes usable any sooner or later: what waited for the
  daemon still does.
- **The desktop app waits for the daemon it started on its PID file.** While
  that daemon comes up, the app reads the PID file the daemon writes once it
  listens, every 50 ms, then asks it once over HTTP. Before, it asked over
  HTTP every 250 ms, so it can now learn the daemon is up up to about one
  such interval sooner. Giving up after 15 seconds, a port another program
  holds, a daemon someone else started and a refused token end as they did.
- **Checking whether coding agents are installed and signed in, listing
  models through an agent's command line, and reading a workspace's direnv no
  longer flash a console window on Windows** when the daemon runs without
  one, as the desktop app's does. Codex's and ACP agents' model lists, read
  from a long-running agent process, still spawn as before.
- **A coding agent's recorded sign-out stays until there is newer evidence.**
  For an agent with no status command (Cursor, Copilot CLI, Cline, Gemini CLI,
  Qwen Code), a probe that could not tell no longer erased a sign-out that a
  turn, a refused start or model discovery had recorded. Now only newer
  evidence replaces it: a sign-in check you ask for, a finished login or a
  saved key. The runner list, the planner gate and the catalog read the same
  record. Before a send, the agent's own handshake is asked once again, so a
  sign-in done outside Ordewell lets the send through. `/login` and `/refresh`
  in the TUI, and Log in in the desktop app and VS Code, check again.
- **The desktop app and VS Code offer Sign in for the agent a planner refusal
  names.** The error now carries that agent's sign-in as data. It no longer
  reads the message text or uses the planner picked since. A planner turn that
  ends signed out, such as Claude Code's "Not logged in" mid-turn, now shows
  as the chat's error with the same Sign in, live and when the session is
  reopened, instead of as a planner reply. The terminal UI shows it as an
  error line. Nothing is sent again after you sign in. A refused start now
  answers daemon clients with a 409 `runner_signed_out`, not a 500.
- **Planner and runner pickers in all three apps list ready runners first and
  keep blocked ones visible with one status and a way back.** The statuses
  are Signed out (Sign in), API key needed (Add key), No usable model (Refresh
  models), Couldn't load models (Retry), Checking models…, Sign-in not checked
  and Uses agent default. The daemon checks each new planner pick, each runner
  switched on and each task moved to another runner again when it writes it,
  and refuses only a runner that is signed out, has no key or has no usable
  model. A choice already made is kept. The desktop app's Settings checks a
  runner switch against the window's own workspace.
- **The terminal UI shows a failed first planner turn's error once.** It used
  to show twice: once from the daemon's saved error and once from the failed
  call. A later turn that fails with the same words still shows its own.
- **VS Code reads the provider keys the desktop app and the TUI save in
  `~/.ordewell/.env`.** A key saved there, such as OpenRouter's, was missing
  from VS Code's planner and runner pickers. The file is the last source,
  after SecretStorage, the setting and the environment, and it is read again
  on each model refresh. A saved key goes only to its saved endpoint (or the
  vendor's default), so a workspace setting or workspace environment cannot
  send it somewhere else.
- **VS Code asks for a folder before it starts a planner turn in a window with
  no folder open.** It used the extension host's working directory instead,
  `/` when VS Code was started from the Dock, and the first message failed
  creating `/.ordewell`. Sending, Execute, loading or saving a session and the
  other actions that need a project now show one warning with Open Folder, and
  your draft is kept.

## [0.14.12] - 2026-11-25

### Added

- **Finished tasks show what they changed.** Each task that lands now shows
  how many files and lines it changed, counted from git, in the task row, the
  handoff, the list of landings before a merge and VS Code's handoff card. A
  task landed by a later repair or resolver shows the count on the plan but
  not yet in its log's handoff block. The runner's task contract gains a
  sentence: leave content the brief does not name as it is, and say so in the
  handoff if you remove any (ADR-0047).
- **The Codex planner's tool calls are logged, and the status line shows the
  one in flight.** Each call the planner makes to Ordewell writes a start and
  an end line, with its outcome, to the log of the process that runs the
  session (the daemon's, or VS Code's extension host), never its content. The
  terminal UI's status line reads, for example, `Planning… 1m 12s ·
  run_command running 58s`, or says how long nothing has arrived. A turn
  whose Ordewell calls all failed, while the session holds no plan, now ends
  with a notice naming the log and the planner picker on every surface; a
  command that ran and exited non-zero is not counted as a failed call
  (ADR-0022). The status line detail is terminal-only for now; the desktop and
  VS Code show the plain planning state.
- **Typing `/` in the desktop app lists the workspace's skills**, as VS Code
  does, and its task cards show them. A skill that shares a built-in command's
  name is listed once, as the built-in.
- **The first merge that writes the `Planned-with: Ordewell` line says so
  once.** Its confirmation gains a sentence naming the line and
  `ordewell trailer off`; with automatic merging the sentence appears once as
  a notice. It is shown once per machine (ADR-0030).

### Changed

- **The default planner skips a coding agent that is signed out.** When
  Claude Code is installed but signed out and Codex is signed in, Codex plans.
  If every installed agent is signed out the first is still chosen. A refusal
  to plan now names an agent that is signed in and `/planner` (or
  `ordewell planner <id>`) to switch (ADR-0076).
- **A signed-out agent is not offered to the planner.** It stays enabled and
  is flagged to you, but the planner no longer lists, models or assigns it,
  and is told why; it is offered again once it reads as signed in. A goal is
  refused, with the reasons, when every enabled agent is signed out
  (ADR-0052).
- **The first screen and the pickers say what they mean.** A signed-out agent
  reads `signed out · /login <id>` without relying on colour and never wears
  the check mark; an installed agent that cannot be used gets a grey line
  saying why; the planner picker's row reads `signed in · no API key needed`
  or `sign-in not checked · no API key needed`; effort counts read `N effort
  levels + default`.
- **One gate, one verb: run.** With autorun off, the planner now submits the
  plan in the same reply as its outline instead of asking you to confirm the
  outline first, and tells you the draft waits for you to run it, naming your
  surface's run control. No surface names a separate approve step, and
  running a plan no longer prints "Plan approved.": the desktop's button reads **Run plan** and
  its card **Plan ready to run**, and the VS Code walkthrough step is **Run
  the plan**. `/approve` and `ordewell approve` still work and say they are
  now `/run` and `ordewell run`, but are listed nowhere; VS Code's **Approve
  Plan** command is removed. A plan that was run reads *started* in the
  terminal UI's `/sessions` and the desktop's session lists, not *approved*,
  and *settled* once every task in it is done or skipped.
  A run on a plan that is already running no longer
  records a second "You started the plan." (ADR-0030).
- **A session is saved when its first message is admitted.** It appears in the
  list while the planner works and keeps your goal if the first turn fails or
  you stop it, with an error entry saying it went unanswered. On the desktop
  it reads *Planning* while the planner works on it, and is listed as *No
  plan yet* if no plan came of it. Stop now reaches the daemon during the
  first turn on the desktop (ADR-0029).
- **A message the planner refuses because it is not ready comes back.** The
  text returns to the composer, with anything queued behind it, instead of
  staying drawn as sent. A Send during a running turn that is refused this way
  still leaves its bubble drawn.
- **The planner's end-of-run wrap-up no longer counts as waiting on you.** A
  reply to the "run finished" wake-up alone creates no planner entry in
  Needs you; a reply after a failure still does, and your merge, run, retry
  or skip clears it (ADR-0053).
- **A merge says `Merged` once.** The terminal UI drew the daemon's notice
  and its own reply's line for the same merge; now only the notice shows, and
  the reply speaks only on a failure. Your own merge's "You merged the run's
  work into your branch." line is no longer drawn beside it.
- **A planner's catalog reads no longer wait on one runner's hung model
  list.** `list_runners` discovers nothing, `list_models` only its own runner,
  and other reads wait at most 10 seconds, so one CLI that hangs while
  listing its models no longer stalls planning past Codex's tool deadline.
  The planning agent's own model list is still waited on in full, and a hung
  CLI is still spawned again in the background (ADR-0022).
- **A Codex planner's tool calls may last an hour.** The planner thread sets
  `tool_timeout_sec` to 3600, since Codex otherwise ends any call at a fixed
  300 seconds that progress does not extend. A Codex task's checkpoint, which
  waits on a person, still ends at 300 seconds.

### Fixed

- **A Codex planner's failed tool calls read as failed.** codex-cli 0.171's
  shape for a reply Ordewell marked as an error showed it as answered, and a
  call Codex ended at its tool deadline failed the whole turn with
  a `TypeError`; both now show as a failed call, and the
  planner's reply is kept.
- **The desktop app's first turn.** A failed turn's error shows once, after
  its message, and Try Again sends the message again without drawing or
  saving it a second time; a message queued behind the failed one closes
  the error once it goes, Try Again with it.
- **The terminal UI's welcome names the current base commit after a merge**
  and on `/new`, not the one it read at launch.
- **`.ordewell/.gitignore` no longer shows up in `git status`.** Its rules
  un-ignored their own file, so a fresh project listed `.ordewell/`. The file
  now ignores itself: do not commit it, each machine writes its own. The
  previous text is upgraded in place unless git tracks the file or you edited
  it (ADR-0013).
- **`ordewell run --unattended` returns when a manual task holds the run.** A
  pending manual task that every task left needs used to leave it following
  for good, with no exit status, and so did a second one on the same session.
  Once nothing else can run, it now returns with exit status 3, naming the
  manual task and the `ordewell complete` or `ordewell skip` that releases it.
  A merge gate, a task waiting to be started and one with nothing to run count
  the same way. While a task runs or another can start, it keeps following.
  Without `--unattended`, `ordewell run` names the manual task and waits.
- **`ordewell run --unattended` returns when a landing or a usage limit holds
  the run.** A task whose work conflicted as it landed, one git refused to land
  (no author identity in CI, say), an ops task that changed tracked files in
  your checkout and a task paused on a usage limit with no reset time used to
  leave it following for good at every supervisor level, and so did a failed
  task beside one of them. It now returns with exit status 3 on each, as on a
  checkpoint: below Act once the wait stands, at Act once the supervisor's turn
  on it has left it standing, though other tasks of the run may still be
  running. `ordewell run` prints a line for each, naming the task and what
  answers it. A usage limit with a reset time still resumes by itself, and is
  followed.

## [0.14.11] - 2026-11-24

### Added

- **A task can depend on `"*"` to run after everything else in the plan.** A
  task whose dependency is `"*"` runs after every other task that does not
  itself come after it, so a final check, a summary or a merge-up step no
  longer needs a hand-kept list of every task id. Tasks added later are picked
  up on their own. A finished task that is retried keeps its landed work, and
  a retried or running `"*"` task is read from the plan, so reverting work it
  now stands on is refused as a live dependent, as when it names that task.
  The CLI, the task view, the desktop graph and task tab, the planner's tool
  and prompt text and the handoff all read `"*"` (ADR-0077).
- **The effort actually sent is recorded beside the planned one.** Each
  attempt's usage keeps the thinking effort sent to the model next to the one
  the plan asked for, and notes when the two differ. It is recorded once the
  model's reply begins, so a request that fails or stalls before any data
  claims no effort.

### Changed

- **Planned tasks default to medium reasoning effort.** The planner is told to
  set `thinkingEffort` to medium unless a task needs more or less. A model
  that does not offer medium gets the nearest level it offers, the higher one
  on a tie.
- **The plan review also catches walls of setup tasks.** Besides a long chain,
  the one-shot review of a plan now triggers when most parallel tasks wait on
  more than 5 setup tasks before them (ADR-0072).
- **The opening task's note is clearer about what it checks.** It names its two
  checks, building or importing the project, and leaves the full suite out of
  them. It mentions a closing check only when the plan has one.
- The Commit0 and planner-eval bench harnesses (development only) read the
  wall-of-setup review and the `"*"` dependency.

## [0.14.10] - 2026-11-23

### Changed

- **A refused plan edit names the task that is really stuck.** When no order
  of the plan can satisfy a pinned task's dependencies, the refusal now names
  that pinned task and what it waits on, instead of a task it merely sits
  beside (ADR-0074).
- **`ordewell status` reads the held model catalog and starts no discovery.**
  An empty discovery counts as no proof in status only: a runner whose
  discovery came back empty no longer has another runner's model written onto
  a task, and a legacy allowlist made of another runner's model names does not
  restrict it.
- The Commit0 bench harness (development only) records each run's id and the
  container ids of its boxes in `result.json`, so a kernel out-of-memory kill
  can be tied to its run, and `openingCut` in `bench/commit0/fanout.mjs` counts
  only the slices cut off the opening task.

### Fixed

- **A task that pauses itself to wait for others (`wait_for`) no longer makes
  every later plan edit refused.** Parking a task adds dependency edges, and
  they could leave the plan's listed order invalid, so every edit afterwards,
  a plain added task included, was refused. The order is now repaired whenever
  a park adds edges, for every order that can be solved (ADR-0074).
- **`ordewell status` answers promptly right after a session is reloaded.**
  It used to run a model discovery first, which could take most of a minute.
- **The supervisor is told "run finished" once.** A run end that repeats is
  told once, not again for each repeat.
- **A stopped task with no saved session is refused as that.** Continuing it
  says its stopped attempt left no saved session to resume and points to Retry,
  instead of a message about which states can continue.
- **A reloaded session keeps its supervision and continuation state.**

## [0.14.9] - 2026-11-23

### Added

- **The first run that passes asks how it went, once.** The first time on a
  machine that a run ends with every task passed, the terminal UI, the desktop
  app or VS Code, whichever ran it, shows one notice: Ordewell is open source
  and built in the open, and feedback from a first run is what it needs most.
  Tell us how it went opens the feedback discussion and Star on GitHub the
  repository, in the browser; the desktop's banner also has Dismiss, the TUI
  names `/feedback` and `/star`, which stay as commands, and VS Code's message
  closes as any does. It is recorded in `~/.ordewell/first-run-feedback.json`
  before it shows, so no surface on the machine shows it again, whatever you
  pick. It sends nothing, never shows during a run, in a headless command,
  without a terminal or in CI, and `ORDEWELL_NO_FEEDBACK_NOTICE=1` turns it
  off (ADR-0075).
- **VS Code opens Ordewell once, with a walkthrough.** The first activation
  after install or this upgrade reveals the Ordewell view, and *Get started
  with Ordewell* (**Welcome: Open Walkthrough...**) has three steps: open the
  view, give it a goal, approve the plan. Each step ticks itself off when you do it. The
  extension now declares that it does not run in Restricted Mode, and says why
  there: it runs coding agents in the folder and reads its `.envrc`,
  `.ordewell/env` and worktree setup command, so trust the folder to use it.

### Changed

- **The desktop app's status row shows the daemon and a new version, on one
  line.** It reads "Daemon v0.14.9 · :3742", or what needs you about the daemon
  (reconnecting, a version mismatch, failed), and **↑ X available** while a
  newer Ordewell is known, now with **↑ X · update failed** when its download
  failed. The runners' sign-in marks and the account usage figures are gone
  from it: the planner's Settings and usage line show them, and each task's
  chat shows its own runner's limits. Whether the app started the daemon, and
  who holds the session's lease, moved to the daemon's detail, which opens on
  hover or focus. The row no longer overlaps at narrow widths or at 150% and
  200% zoom: the daemon item ends in an ellipsis and the update item is never
  cut, and the activity bar scrolls in a short window instead of drawing over
  the row.
- **The desktop welcome shows the agents that work first.** Signed-in agents
  come first, then installed ones with something to fix, then those off or too
  old. Agents this machine does not have fold under *More agents (N)*, in a
  neutral tone, not red. With none installed, the fold starts open, since the
  install pages are the next step. A signed-out agent's hint names the card's
  own *Log in* and *Set API key…* buttons, not `/login` and `/key-set`, which
  that window has no composer for.
- **Each surface names what it is waiting for at startup.** The desktop
  welcome's runner row says, from the first frame, "Starting Ordewell's daemon
  on port N…" while the app starts its own daemon, "Connecting to…" while it
  looks for one, and then "Looking for coding agents on your PATH, then asking
  each one whether it is signed in." Before, it showed blank skeletons, with
  "Loading runners …" only after two seconds. The footer and the status bar
  say *starting* rather than *connecting* while the app starts its daemon. The
  chat in the desktop app and VS Code shows "Detecting coding agents…" and the
  same line in place of a bare "Loading…". The terminal UI's welcome adds that
  line under Setup while it detects. If the daemon has not answered after
  about five seconds, `ordewell` says it is still waiting and where the
  daemon's log is. No timeout changed.
- **Docs and messages that misdirected a first run are corrected.** The README's
  terminal quick start no longer suggests `/planner` and `/runners` are setup
  steps. Troubleshooting says releases from 0.14.1 are signed and notarized,
  and names the card as the app shows it, *Could not authenticate with the
  daemon*. The desktop guide says *Approve plan* starts the run in one click.
  The VS Code guide names the *Execute Plan* button, and says a saved key plans
  only when no agent can, or when you choose its provider. VS Code's "No runner
  is enabled" now points to Runners in the chat's Settings panel, not a header.

- **An installed coding agent plans ahead of an API key Ordewell finds.** A
  Claude Code or Codex user with `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or
  another provider's key in their shell, or one saved in Ordewell (VS Code's
  secret storage, the desktop app's *Set API key…*, `/key-set`), had their
  first goal refused with "No planner model selected": the key took planning
  from the agent, and an API planner has no default model. Now the agent plans,
  unless it is signed out or you chose that provider: picked it with `/planner`
  or `ordewell planner <id>`, or saved a planner model for it
  (`ORCHESTRATOR_MODEL`, VS Code's `orchestratorModel`, or `GEMINI_MODEL`,
  `geminiModel` and the older `planningModel` for Gemini). A model you pick
  while the agent plans (desktop Settings or chat, `ordewell model set`,
  VS Code's `/model`) stays the agent's, even one the key's provider also
  names, such as `gpt-5.5`. If you already plan with a provider, nothing
  changes. With no agent installed, a key's provider plans as before. When a
  key is passed over, the terminal UI's welcome, the desktop app and VS Code
  say once which planner is active and why: "Planning with Claude Code. An
  OpenAI key was found and is not used for planning; /planner changes that."
  ([ADR-0076](docs/adr/planner/0076-an-installed-coding-agent-outranks-a-found-api-key.md)).
- **A coding agent with no model picked reads as working.** The terminal UI's
  Planner row says `agent default`, no longer `no model` in yellow; the chat's
  and the desktop app's planner model pickers say *Agent default* instead of
  *Select model...* or a blank; VS Code's `orchestratorModel` setting no longer
  calls the model required; and VS Code's `/planner` offers *Agent default*
  first for an agent and no longer gives up when the agent's catalog is empty.
- **A planner refused for having no model names the exact step.** "Run
  /planner and pick a model for OpenAI" in the terminal UI, the desktop app and
  VS Code; from the command line, list the models with `ordewell models`, then
  `ordewell model set <id>`.

- **With nothing that can plan, every first screen says exactly how to get a
  planner.** The desktop app and VS Code show the install command and install
  guide for Claude Code and for Codex, say that signing in happens in the agent
  itself, and offer *Detect again*, with *Add API key* as the second route. The
  terminal UI shows the same, with `/refresh` to look again, and its Planner
  row says `none yet` instead of `OpenRouter (unavailable)`, a provider nobody
  chose. The installer names both routes, an agent or an API key, with the two
  agents' install commands, and ends with the next step: change to your
  project and run `ordewell`.
- **Adding a key goes on to the planner model.** When the key's provider now
  plans and has no model picked, `/key-set` in the terminal UI opens
  `/planner`'s model step for it, VS Code's key entry (`/key-set`, *Add API
  key* and the *Configure API Key* command) opens the planner picker on that
  provider's models, and the desktop app's chat opens Settings at the planner
  (its welcome window's *Set API key…* says to pick the model there). The
  first goal is no longer refused for a missing model right after a key was
  added. While a coding agent plans, nothing more is asked.
- **"None of the requested runners are enabled" says what to do:** send the
  goal again to plan for the runners that are on, or turn one on under Runners
  (`/runners` in the terminal UI), or, with none enabled, install a coding agent
  and run `/refresh`.

### Fixed

- **Ordewell started from inside a coding agent's session no longer makes
  its runners part of that session.** A daemon started from a Claude Code
  shell (the Claude Code plugin, or `ordewell run` in a Bash call) kept that
  session's variables, and every planner and task session it started was
  linked to it: its transcript recorded the parent, the parent's notes
  directory got an entry, and the parent's messaging socket and token reached
  every runner. The parent was the session that first started the daemon, not
  the one asking. The daemon and every runner now leave behind what names a
  parent agent session: Claude Code's `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`,
  `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_CHILD_NOTES_DIR`,
  `CLAUDE_CODE_SESSION_ATTENDED`, `CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS`,
  `CLAUDE_CODE_BRIDGE_SESSION_ID`, `CLAUDE_CODE_STARTER_MAY_HOLD_CONNECTOR_FILE`,
  `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN`,
  `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_EXECPATH`, `CLAUDE_PID` and
  `CLAUDE_EFFORT`; Codex's `CODEX_THREAD_ID` and `CODEX_TOOL_CALL_ID`; and
  OpenCode's `OPENCODE_SESSION_ID`. What you set to configure an agent (base
  URLs, models, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, proxies) still reaches it,
  and a workspace's `.envrc` or `.ordewell/env` may still set any of these on
  purpose.
- **`ordewell run` on a plan whose manual tasks are all that is left says
  so.** It said "Every task has already completed: there is nothing left to
  run." Now it says "Nothing is left for a run to start: every AI and script
  task has completed", names each manual task still to do, and says that a
  person does it and marks it complete. A plan with a skipped task says
  "completed or was skipped".

- **A Claude Code task that cannot start in Auto mode says so and offers the
  next step.** Claude Code offers Auto only on some models (on Anthropic's API:
  Opus and Sonnet 4.6 or later, Haiku 5.5, the Fable models), and an
  administrator can turn it off. Elsewhere it starts in *Ask before edits* without saying why, and the
  task failed with "the runner exited cleanly but never called task_complete".
  Now the task fails with "Claude Code started in Ask before edits mode, not
  Auto, the mode this task asked for…", and its entry in the inbox (the desktop
  app's *Needs you*, VS Code's and the terminal UI's inbox) offers *Use Ask
  before edits and retry*. Nothing changes the mode until you pick that. The
  run's other Claude Code tasks in Auto on the same model are held before they
  start and named once in the notice. The same option switches them too
  ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md) B2).
- **A failed task says why on its row.** The desktop app's plan card and VS
  Code's task card and row show the first sentence of the reason while
  collapsed, the whole reason on hover. The failure notice no longer says
  "failed verification: Failed verification:", and a runner that stops without
  reporting now reads "The runner stopped before reporting the task done, so
  nothing it did counts yet. Open its chat to see where it stopped, then retry
  it."
- **An agent installed while Ordewell runs is found on the next detection.**
  *Detect again*, `/refresh`, the runner list and a no-planner error's *Try
  Again* now ask the login shell for its PATH again, so an installer that adds
  a directory to your shell profile no longer needs Ordewell restarted. The
  chat's *Try Again* on that error detects again instead of only closing it.
- **The terminal UI's Planner row is current after `/key-set`,** which now
  applies the daemon's answer at once instead of showing the old planner until
  a goal was refused, and **`/planner` probes the installed coding agents
  again**, so one installed while the TUI runs is offered without `/refresh`.

## [0.14.8] - 2026-11-23

### Changed

- **The plan review can no longer make tasks wait on work they did not wait on
  as the planner wrote the plan.** When the planner reviews a plan's dependency
  chain, its reply may still flatten a chain, but a task may not now wait on a
  task it never ran after, and the parallel tasks may not be left without the
  opening task: a reply that does either is held to the plan's own ancestry and
  opening. When the guard drops a wait the reply added, the task gets back the
  ancestors it shared with the dropped task, so it does not end up waiting for
  neither the old task nor the new one, and a reply for an ops, user or
  loop-check task is no longer refused whole because of it. The review's log
  names only the tasks whose waits really changed.
- **The supervisor is told which actions its previous turn really carried
  out.** Each wake-up opens with Ordewell's one-line account of the acts the
  last turn executed. Wake-ups that merely ride ahead of a user's message are
  not mistaken for that turn.

### Fixed

- **A stopped task can be continued, with the work it had committed.** Stop used
  to leave the task not started, which Continue refused, so the only way on was
  a fresh attempt from the integration tip, with the stopped attempt's commits
  on a preserved branch nobody named. A stopped task that has a saved session is
  now continued in its restored worktree, in the same session. A fresh retry's
  answer now says plainly where it starts: the integration tip, and the
  preserved branch that holds the stopped attempt's commits.
- **A tool call written as text beside real tool calls is caught.** A supervisor
  reply that made real tool calls and also wrote another call out as text (as
  one model's own markup) was taken as fully done, so the written call never ran
  while the user was told it was sent. The round's results now say that the
  written call was not executed.

## [0.14.7] - 2026-11-22

### Changed

- **A planner or supervisor reply that writes a tool call out as text is asked
  again, not taken as done.** When the API planner (a conversation turn, a
  supervisor wake-up or the one-shot plan answer) writes a tool call as text
  instead of making it, Ordewell asks once more for the call, then records that
  the call was not executed. Before, such a reply was taken as finished, and a
  wake-up could end as done with the supervisor's note never sent. A sample
  inside a code fence is not a call, and a call written after the turn's tool
  budget is spent is not asked again, since an answer to it could not run. The
  check the built-in runner already used is now shared with the planner, and it
  also recognises `<invoke>` blocks, DSML and a whole reply that is a JSON call;
  a built-in-runner task whose replies keep writing such a call now fails its
  attempt instead of waiting for you.
- **The supervisor is told a task's role when it is woken about that task.** A
  wake about a task that is running long, near its context limit or failed names
  the role the plan gave it (opening task, slice or closing check), taken from
  the note on the task's own brief. A plan with no such note gives no role and no
  licence.
- **A wide one-shot plan's tasks get their role notes even when the plan has no
  closing check.** The notes for the opening task, the slices and the closing
  check are each written on their own. Before, a wide plan with no closing check
  gave its opening task no note, so that task did not know it may fix imports
  anywhere, and the supervisor could have it revert those edits. A last task that
  waits for only some of the slices is not given the closing-check note, and its
  slices are still counted.
- **Test directories that no task names are handed to the closing check.** In a
  one-shot plan, a directory of tests that no task's brief names used to go
  unchecked. The closing check's note now lists such directories by name, with
  the number of test files in each (a long list ends "and 1 more directory"). A
  listing that takes too long is dropped and the plan goes ahead without it. A
  bare word such as "tests" in a brief no longer hides a test directory.

### Fixed

- **One-shot planning no longer fails when the model mistypes a dependency
  id.** A dependency that names no task used to fail planning and lose the run's
  spend. An id spelled a little off (another letter case, spaces, a leading `#`
  or `task `, padding zeros, or the task's title) is now read as the one task it
  means, and only when exactly one task fits; the planner's research log says
  which id was read as which task. Any other unknown id goes back to the model
  once, with the task, the id, the nearest valid ids and the ids the plan has.
  When the task is the plan's only one, the message says there is no other task
  to depend on. A plan submitted or edited by the model's own tool call is not
  rewritten: the model gets the error and fixes it.
- **The plan review can no longer remove a plan's closing check.** When the
  planner reviews a plan's dependency chain, its reply could cut a sweep down to
  its opening task, which left the first plan's closing check with nothing to
  wait for. The closing check now waits directly for the fewest tasks it lost,
  and the rest of the reply stands.

## [0.14.6] - 2026-11-22

### Added

- **A task can wait for a sibling's unlanded work without holding a slot
  (`wait_for`).** A task that needs work a sibling has not landed yet names that
  sibling, with the reason, instead of polling with `sleep` or building a
  stand-in. Its attempt ends with no verdict, the plan gains the dependency (the
  run's notices say so, and the supervisor or you may remove it), its slot is
  free for other work, and once the sibling has landed the task continues in the
  same session, on its own branch. The call is refused, with what to do instead,
  for work that has already landed, work that may never land, a wait that would
  close a cycle (two tasks waiting for each other, or through a parent and its
  subtask), and a task that has already parked twice. The built-in shell now
  refuses a long `sleep`, including one behind a wrapper or an interpreter flag,
  and points at `wait_for`. Every runner that runs a change task can park, the
  built-in runner and Pi included.
- **The supervisor is woken when a task finds a defect in work that has
  landed.** A task that reports a blocker in landed work now reaches the
  supervisor at once, while the run can still land a fix, with one wake for
  many citations. A task that is only waiting on work that has not landed yet
  does not wake it: the task-completion contract tells a runner to list such a
  wait as an `info` finding that cites the task, and to give the input that
  shows a real defect.
- **An optional setting sends less old reasoning back to the model.** A
  reasoning model's turns go back to it with the reasoning each produced, so
  every call re-sends all of it. `taskReasoningKept` in the settings file (or
  `ORDEWELL_TASK_REASONING_KEPT`) can be a whole number N to keep the reasoning
  of at least the latest N calls, moving the cut forward in steps so a call
  still starts with the previous call's prompt. It is off by default (`"all"`),
  applies to the built-in runner only, and takes effect only where the provider
  is known to accept it (docs/planners-and-runners.md has the table); anywhere
  else the call sends everything. A value that is not a whole number above zero
  stops a task from starting, with a message saying what is accepted. Whether a
  model works as well without its older reasoning is for you to try on a task
  you can compare.

### Changed

- **The built-in runner shows its model how full its context is, and no longer
  lets it stop over a context or budget it has not used.** The model's status
  line carries the real context fill beside the call count. When it stops and
  says its context is exhausted while room is left, or that its call budget is
  spent while calls remain, the runner answers it with the real figures and the
  turn goes on; a later, separate give-up is answered too, not only the first.
  A phrase that only mentions another model's context limit is no longer taken
  for the runner's own.
- **A one-shot plan's largest slices start first, sized from the test files
  they name.** A slice's size counts every test path its brief names: a file, a
  directory (the files in it), a bare test-file name found from the working
  directory, and a path spelled with a leading `./`, which counts once. Small
  sibling slices are no longer merged, so a wide plan keeps the shape its
  planner gave it. Every task before the slices is started ahead of them and
  asked to leave a tree that imports and collects, and the opening task ends as
  failed only for a cause in the repository's code.
- **A running-long flag is scheduled from the last flag and dropped once it is
  stale.** A handoff may cite any task of its plan, and a read-only task warns
  where no sandbox is running.

### Fixed

- **A failure that blocks other tasks always reaches the supervisor.** At Act,
  such a failure could sit unseen until the run went idle when it happened
  during an outage of the model or the planner, or while the supervision level
  was lowered and later raised again. It is now caught up, in one wake naming
  every such failure, after an outage and when the level is set back to Act. A
  hold the supervisor's own Stop created is not reported back to it as one it
  was not told of, and a hold a failed restart leaves (the supervisor stops a
  task, then the spawn of its retry fails) is caught up while other work runs.
- **DeepSeek's reasoning is sent back on every turn.** The built-in runner
  sent it only on a turn that called tools, and DeepSeek's own API answers a
  request with tools that leaves any turn's reasoning out with an error.

## [0.14.5] - 2026-11-21

### Added

- **Pi runs tasks and plans.** A plan can assign a task to `pi`, which
  Ordewell drives over Pi's RPC mode with the Ordewell tools attached and its
  models listed from `pi --list-models`; Pi 1.5.2 or later. There is nothing to
  switch on: Pi is offered as a runner and a planner once `pi` is installed on
  your PATH, like the other coding agents Ordewell finds. A writable Pi task,
  Pi's one writable mode, runs Pi's own tools, its shell commands and file
  edits included, without asking, under Guarded as well as Full: Pi has no
  per-tool approval, so there is no request for Ordewell to put to you. Pick a
  read-only mode, or another runner, for a task that should not change anything
  on its own. A planner or read-only task starts with Pi's read tools and
  Ordewell's alone, without the repository's `.pi/` extensions, settings and
  MCP servers, the user's own extensions, or Pi's context files (a read-only
  task gets the repository's instructions from Ordewell), and asks Ordewell
  before each read: a read-only task's read outside its worktree and the
  workspace is refused, and a planner's read outside the workspace follows the
  approval policy for outside reads. Ordewell loads a small extension of its
  own into each Pi process for this and changes nothing in the user's Pi
  setup. On Windows every Pi process starts with the current directory out of
  its program search, so a repository's own `rg.exe` or `fd.exe` is not run by
  Pi's search. Pi does not run in a container: a session that runs its tasks in
  containers refuses a Pi task and names the runners that do. Pi has its own
  badge name and colour, the installer lists it among the coding agents it
  finds, and a Pi planner delegates exploration through research tasks, having
  no agents of its own (#78, #192, #204; thanks @hskl18).
- **A task's first message shows its brief first.** The VS Code, Desktop and
  terminal task views show the brief as the message and fold the handoffs and
  Ordewell's instructions into counted groups (ctrl+o opens each section in the
  terminal UI). The text the runner receives is unchanged, and an older client
  shows the whole message.

### Changed

- **The built-in runner counts its model calls for the model.** The prompt
  says the runner keeps the count and the model must not estimate it; the exact
  count goes out every 50 calls and in each budget notice, and a `failed` or
  `blocked` report that blames the budget before the first notice is due is
  answered once with the real count, and the turn goes on.
- **A remainder shown to be undoable is recorded as a known gap, not given a
  task.** The supervisor puts it in the closing check's brief and in the message
  to the user, and adds no task once the run's last task has ended without new
  evidence. A continued attempt's first context flag is the next doubling above
  the context it carried over, not at once.
- **A task far slower than the run's passed tasks is flagged running long
  sooner.** Once five AI tasks have passed, a first attempt is also flagged at
  the larger of 19 minutes and three times their median running time, where
  that comes before the old threshold; the wake line names the median, and the
  supervisor's advice covers a task stuck on what its done criterion does not
  need.
- **A wide one-shot plan starts its largest slices first.** The slices of one
  level are ordered by the lines of the test files their briefs name (or, with
  none to read, of every file they name), largest first; nothing else in the
  plan changes, and the research log says how many moved.

### Fixed

- **An API planner sends a model call again when its stream stalls part way.**
  An unattended `ordewell plan --no-chat` could die in its research with "The
  model stream sent nothing", leaving no plan and no session, while the
  built-in runner sent such a call again. The planner now drops the broken
  reply whole, which has done nothing, and re-sends the same request, up to
  six sends in all, as the runner does; a conversation's streamed text from the
  broken reply is taken back, each re-send leaves a line in the research log,
  and the error that ends a call that kept stalling says how many times it was
  sent. A usage limit or other failure is thrown as before. `ordewell plan` now
  also prints what the planner spent when planning fails.

## [0.14.4] - 2026-11-19

### Added

- **A running change is told where a sibling's work lands, and how to take it
  in.** A task's first message names the branch sibling work lands on and the
  merge that brings it into the task's worktree; its diff, which a verdict
  checks, is read from its fork point, so work taken in from a sibling, or a
  revert's deletions, are not read as its own.
- **A wide one-shot plan's roles are read and noted.** Ordewell reads which
  tasks open, which fan out and which close a plan whose dependencies fan out
  wide, and appends a short note to each role's brief. The plan review is
  unchanged.
- **OpenRouter calls prefer the upstream that served the last one**, and each
  call's upstream is recorded in the task's usage.

### Changed

- **The supervisor narrows a task that failed part-way before retrying it.** A
  retry's running-long threshold counts from its last attempt, a running-long
  wake names the tasks blocked on a long one, and a message to a task that has
  just been retried is refused with the retry's note named instead.

### Fixed

- **The built-in runner continues the turn when a reply writes its tool call
  as text** instead of ending it.

## [0.14.3] - 2026-11-18

### Changed

- **A plan whose dependencies run in one long chain is reviewed once by its
  planner.** A one-shot plan (`ordewell plan --no-chat`, unattended runs) may
  cost one more planner call, which asks of each dependency whether the task
  needs something that does not exist until the other one writes it; a revision
  is kept only when it shortens the chain, and an API planner's research log
  says what changed. A conversation planner is asked the same in `submit_plan`'s answer,
  and only its own next submission changes the plan. The one-shot prompt also
  says that filling in an interface that already exists is no reason to wait.

### Fixed

- **A plan saved by an earlier version no longer lets a copy remove its
  worktrees.** An isolation run saved by 0.14.1 or earlier records no session.
  Such a run is now adopted only by the session whose own file holds it, and
  only when no other session's file holds the same run, since a copy, such as
  the plan a VS Code window reload restores under a fresh id, may carry a stale
  record of it. When several files hold the run, nothing is removed: the
  session says so, drops the record and starts clean.
- **Reading a saved session no longer opens every other session.** Fetching a
  session the daemon does not hold, reading its git state or a task's diff, the
  landing check and branch listings, and the VS Code `/sessions` pick read the
  session as it was saved, without working out whose a pre-upgrade run is. Only
  a load that adopts a session still does, and it now reads its own file once.

## [0.14.2] - 2026-11-18

### Added

- **A supervisor or planner retry can carry a note for the new attempt.** A
  fresh retry of a failed or held task may say what to do differently: the note
  is given to the runner with its brief, under a heading that names whose note
  it is, and the task's prompt stays as the plan holds it. The note belongs to
  that one attempt, so a later retry starts without it. The guard that refuses
  an identical retry counts a note as a change, and its refusal says so; an
  edit to a failed or held task's prompt answers that the task still needs a
  retry.

### Changed

- **Long sessions stay responsive.** The terminal UI stays quick in sessions
  with hundreds of tasks and a long conversation: it paints only when the
  screen changed, lays out only the plan rows and the part of the chat in view,
  and reuses what did not move. Status updates are built from the tasks that
  moved rather than from every task, saves no longer rewrite an unchanged
  research log, the daemon answers a live session from memory and sends a
  task's output in fewer, merged messages, and the desktop app and VS Code
  reload the whole plan only when the plan itself changed.

### Fixed

- **A failure the supervisor leaves standing wakes it again.** When a
  supervisor turn at Act ends with a task it was woken for still failed, or
  held with work waiting on it, the supervisor is woken once more for that task
  as the turn ends, without waiting for the run to go idle. This holds for the
  turn at the end of a run too, and `ordewell run` waits for that turn before
  it reports the run concluded. It happens once per failure, and not after you
  stop that closing turn yourself.
- **A session no longer removes another session's worktrees.** A plan copied
  from a live session and opened under another session id used to adopt the
  original's isolation run and prune its worktrees. A session now adopts only
  an isolation run it made itself.
- **The terminal UI's chat no longer comes back empty after a stream gap.**
  When the stream to the daemon skipped messages, the chat was redrawn from
  the plan, which holds no conversation; it is now redrawn from the session's
  conversation.
- **`brew install ordewell/tap/ordewell` works on Homebrew 7 again.** The tap
  no longer maps `ordewell` to the desktop cask in `cask_renames.json`: Homebrew
  loaded that cask while it resolved the formula and refused it from a tap
  nobody had trusted, so the install failed. The cask also drops the
  `verified:` URL parameter Homebrew 7 warns about. The tap itself was fixed
  for 0.14.1 already; this keeps a later release from bringing it back, and the
  release now installs the desktop cask on macOS to prove it.

## [0.14.1] - 2026-11-18

### Added

- **Ordewell Desktop ships for macOS, Windows and Linux.** This is the first
  release with the desktop installers: Apple silicon and Intel Macs, Windows
  x64 and Linux x64, with checksums, a Homebrew cask and a winget submission.
  macOS builds are signed with a Developer ID and notarized; Windows builds are
  signed with SSL.com eSigner. Signed macOS and Windows builds support in-app
  updates.
- **`ordewell run --unattended`** returns with exit status 3 when the run waits
  on a person nobody unattended will answer (a checkpoint, an input, an
  approval or a task on hold): at Act once the supervisor's turn on it left it
  standing, below Act at once. It prints what waits; the run stays as it is.

### Fixed

- **The built-in runner continues a reply cut off at the output limit.** A
  model that spent its whole output budget, on thinking for one, used to end
  its turn as if it had finished, and its task then waited for input with its
  dependents stuck behind it. The step is now continued. A continued step
  counts against the step limit and is compacted like any other, and a cut-off
  on the last allowed call ends the attempt at the step limit. Nothing is
  continued once `task_complete` has reported.
- **A provider error an aggregator wraps keeps the upstream's reason.** When
  OpenRouter, for one, wraps a provider's error, the error is classed by the
  upstream's own type and code: a rate limit or server error gets the bounded
  retry, and Google's wrapped "input token count exceeds" takes the
  context-overflow path instead of failing as a plain 400. A key inside the
  upstream's raw text is redacted from the message.
- **A run idle behind a task on hold no longer waits unseen.** When nothing is
  running and nothing can start, and what holds the rest is a task on hold or
  one waiting on a person, the supervisor at Act is woken once for that set of
  holds, told which task holds how many others and who put it on hold.
  `ordewell run` prints a line for a task on hold with the commands that
  release it, and the supervisor is told that a task it stops blocks what
  depends on it until it is retried or skipped.
- **The release builds the desktop installers.** The macOS desktop build now
  has a larger Node heap, and the Windows signature check runs Windows
  PowerShell with its own modules instead of PowerShell 7's. Every Windows
  build loads the signature cmdlet, so this failure is caught before a
  release.

## [0.14.0] - 2026-11-17

The 0.14.0 desktop installers were not published: the release workflow's macOS
and Windows desktop builds failed. The npm packages, the VS Code extension and
the CLI binaries for 0.14.0 were published. Ordewell Desktop's first installers
are in 0.14.1.

### Added

- **The desktop app says when a newer version is out.** It runs the same daily
  version check as the CLI and VS Code, from the same `~/.ordewell/` file, so
  it sends nothing the machine did not already send: on its first launch it
  shows the check's notice, with OK and Turn off, and sends nothing. When a
  newer version is known, a banner says "Ordewell X is available. You have Y."
  with What's new, which opens that version's GitHub Release, and Later; the
  status bar keeps `↑ X available` after Later, and clicking it brings the
  banner back. A signed build offers Update, shows its progress, then Restart
  to update, which asks first while a run or a terminal is live. Any other
  build, an unsigned Windows build or any Linux build, offers Download, which
  opens ordewell.ai/download. **Check for new versions** in Settings, under
  This app, turns the check off, and `ORDEWELL_NO_VERSION_CHECK=1` and
  `DO_NOT_TRACK=1` turn it off too. **Check for updates…**, in the app menu on
  macOS, the Help menu on Windows and Linux, and the `⋯` menu, asks on
  demand. A signed build asks its GitHub release feed. Any other build runs
  the version check again, which asks ordewell.ai only once the machine's day
  is up.
- **The terminal UI keeps a newer version in view.** While one is known, the
  status row reads `↑ X available · /update`, shortened on a narrow terminal,
  during a run too, and the welcome names it, so the transcript line no longer
  scrolls away unseen.
- **VS Code's update message has Update and What's new buttons,** and a status
  bar item, `Ordewell X`, stays while a newer version is known. Update and the
  item open the extension's page in the Extensions view, and What's new opens
  that version's GitHub Release. The message still comes at most once a day
  across windows, now on the extension's own clock, so a line the terminal
  showed today no longer hides it.
- **The desktop app's install docs are back for releases that carry it.** The
  desktop guide covers the downloads, Homebrew (`ordewell-desktop`), winget,
  signed installers, and a new Updates section.
  `install.sh --help` lists `--desktop` again, and the CLI and VS Code READMEs
  point to the app.
- **The README leads with the desktop app,** with screenshots of a run and a
  plan, a Download section, and the desktop app in the interfaces, the quick
  start and "What Ordewell sends".

### Changed

- **The desktop app no longer checks GitHub for an update at launch.** Its
  updater asks the release feed only when you press Update or choose Check for
  updates…, so the daily version check is the one request it makes unasked.
- **`ordewell update` says to restart Ordewell** after an update succeeds, and
  `/update`'s help says it exits for you to restart.

### Fixed

- **A newer version is named on every surface that is behind it.** A copy
  that is already running reads the shared state every hour, so a version
  another copy on the machine learned shows within the hour, in the process
  that showed the first-run notice too. A copy already on the latest version no
  longer erases it for older copies on the machine. An answer that names no
  version, a timeout or an older version no longer clears the one remembered.


## [0.13.4] - 2026-11-17

### Added

- **A built-in runner on every provider you have a key for.** It runs a task
  inside Ordewell on a provider key alone (OpenRouter, Anthropic, OpenAI,
  Gemini and the other providers Ordewell supports whose models can be
  listed, so not Perplexity, whose key still plans), with no coding-agent CLI
  to install. Each provider with a key is a runner of its own, under the
  provider's name ("OpenRouter"), listed with the other runners in
  `ordewell runners` and `/runners`; the same name in the planner picker plans
  on that key. Until you choose your runners, one is enabled when its key is in
  Ordewell's own environment (your shell or `~/.ordewell/.env`); a key only in
  a project's `.ordewell/env` or `.envrc` lists the runner for you to turn
  on. A provider with no key is not listed, so there is nothing to sign in
  to. It has
  three modes: Full; Guarded, which asks before each shell command, where
  "Allow for this task" grants a command prefix; and read-only. It resumes
  with continue, takes messages between steps, can be interrupted, pauses on a
  usage limit, ends a run past its step limit with a forced `task_complete`,
  and stops a model that repeats itself. It compacts its context when it
  fills, marks the prompt for caching, and cuts a stream that goes quiet;
  `ordewellStreamTimeouts` in the settings file sets how long.
- **Model details from models.dev.** Each provider's `/models` list is matched
  against models.dev, with a bundled snapshot to fall back on, so the context
  size, prices and capabilities of a model show for every provider, in the
  runner's model list and in the planner's model picker.
- **Contributors:** `bench/live/runner-smoke.mjs` drives the built-in runner
  against a live provider, and says why a run failed.
- **An empty planner composer suggests `/key-set`** while no provider key is
  set, on surfaces that tell it so.
- **`ordewell run` says how the run ended and exits 2 when tasks failed or are
  blocked.** At Act it returns only after the supervisor's closing turn, which
  may continue the run, and it prints the level, the supervisor's actions and
  who can answer each wait. A run a Stop parked, or whose closing-turn retry
  was refused or rode with your message, now ends instead of hanging, and the
  wait is bounded without counting a turn of yours it waits behind.
- **One setting, `taskCompactAt`, says where a task's context starts
  compacting,** for every runner: `"auto"` (the default), a number of tokens, or
  `"off"`. Set it in `~/.ordewell/settings.json` or with
  `ORDEWELL_TASK_COMPACT_AT`. Each runner maps it onto its own control: Claude
  Code, Codex, OpenCode, ACP and the built-in runner. The context meter reads
  against where compaction starts.
- **`/model` is an alias of `/planner`** in the terminal and the chat.
- **A running task's footer names `ctrl-s` Send now** whenever its turn is in
  flight, as the planner chat does.
- **The supervisor is woken when a task's context grows large,** before it
  compacts, so it can hand the work off instead of letting a summary carry it.
- **Any folder is a workspace.** The desktop app, the terminal and VS Code open
  an existing folder with no git repository or project file straight away, with
  nothing to confirm; the terminal no longer asks to initialize it. Without git
  its tasks run in the folder itself, and the isolation notice says so.

### Changed

- **`/key set` is now `/key-set`,** one word like `/task-model`. `/key` still
  opens the key entry, which offers every provider Ordewell supports, and in
  the terminal says to use the new name. `/key-set <provider>` asks for that
  provider's key. The headless `ordewell key set <provider> <key>` is
  unchanged for every provider but Custom.
- **`/key-set` asks Custom (`openai_compatible`) for its endpoint,** which is
  what sets it up, and then for a key it may go without, in the terminal, the
  extension, and the desktop app's sessions and Welcome window. The endpoint
  you had is offered again in the terminal and the extension. Saving it with
  no key removes the key saved for Custom before, so that key is not sent to
  the new endpoint. `/key-set openai_compatible <base-url> [<key>]` and
  `ordewell key set openai_compatible <base-url> [<key>]` set both at once;
  the extension saves the endpoint to its new `ordewell.openaiCompatibleBaseUrl`
  user setting. `/login` with a provider's id or name says its built-in runner
  has no login and names what it runs on, its key or Custom's endpoint
  variable, on every surface, and in the terminal and the desktop app before
  any key is set too. A provider whose key serves only the planner
  (Perplexity) is marked planner only in the provider list.
- **An empty provider key or endpoint sent to the daemon's settings route
  removes it,** from the daemon and from `~/.ordewell/.env`, where it used to
  be saved as an empty value.
- **The API planner's provider calls moved onto a new provider layer.**
  Anthropic uses the native Messages API, with prompt caching, and thinking
  when an effort is set. OpenAI uses the Responses API, with reasoning
  effort. The planner effort setting now applies to API planners. Retries
  follow a provider's Retry-After, and a usage limit waits until its reset
  time. Gemini moved to `@google/genai` and no longer sends a fixed
  temperature or topP.
- **Claude Code tasks no longer compact early.** They used to compact at a
  fixed 150k tokens, every few minutes on an ordinary task, and read the same
  files again. By default they now compact near the model's own window (Haiku
  just under the prompt size where its prices rise); `taskCompactAt` moves it.
- **Plan validation refuses a task skill nothing provides.** A skill name that
  is not an installed task skill stands only when a task it depends on writes
  `.ordewell/skills/<name>`; a start that fails on a missing skill says how to
  fix it. A one-shot plan lands with an invented name dropped and a warning,
  and a merged or split task keeps the skill it already had.
- **Subtasks wait for their parent's dependencies.** A subtask no longer starts,
  or passes, while a prerequisite of its parent failed; it is blocked as the
  parent is.
- **The planner is taught to verify each slice as it runs,** not to leave user
  tasks nobody is there to do in a plan that runs unattended, and not to invent
  skill names.
- **Unattended tasks are told when to checkpoint,** on every runner: only before
  an effect that cannot be undone or reaches outside the workspace, or for what
  only a person has. The reply says whether you or the supervisor answered.
- **The built-in runner keeps working through a large brief** to a committed
  report: it is told its step budget and warned at 80% and 95% of it. A model
  Ordewell has no details for no longer compacts at 16k; its window is taken
  from `ordewellContextWindows`, the catalog or the provider's listing, or an
  assumed 128,000 that its log names as assumed.
- **Contributors:** `bench/commit0` drives the built-in runner on Commit0, and a
  script test accepts EACCES as the reason a command cannot start.

### Fixed

- **Claude Code plans on Windows again.** Its planner was handed the whole
  system prompt on its command line, which is past the 32767 characters
  Windows allows, so every start failed with "its arguments are … over the
  32767-character limit". Claude Code now reads its system prompt, a task's
  completion contract and its settings from files Ordewell writes for that
  process and removes with it, so no prompt is on any runner's command line,
  and a `claude.cmd` that npm did not write starts too. Should a
  runner's command line ever pass that limit, the message says it is a bug to
  report, no longer to shorten the task prompt. A script task's script too long
  for a command line fails saying so, and to run it from a file in the
  repository.
- **A provider key set in the desktop app survives a restart.** The daemon
  now saves a key or endpoint set through it to `~/.ordewell/.env`, as the
  terminal already did, and a daemon the app starts loads the keys saved
  there. A key your shell exports is never written. Should the daemon fail to
  save one, the app says the key lasts only until Ordewell restarts.
- **The extension's key entry checks a key where it will be used:** at the
  base URL the provider is configured with, so a gateway's key is no longer
  refused. A Perplexity key, which has no model list to check it against, is
  saved without checking instead of being asked for again.
- **A task's worktree no longer commits the links Ordewell put there.** A rule
  like `.venv/` matches a directory, not the symlink a task worktree holds in
  its place, so a task's own `git add -A` committed the link and it merged back.
- **A checkpoint answered by you in a child plan says so.** The reply to the
  task named the supervisor, not you.
- **The planner's chat-completions requests honour `HTTPS_PROXY` and
  `NODE_USE_ENV_PROXY`,** as the built-in runner's did.
- **The Git view and text search work on git older than 2.36 and 2.38,** which
  used to fail the whole Git sidebar and every text search.
- **`desktop:dev` and `desktop:package` say to run `npm install`** when
  `node_modules` is behind the lockfile, instead of failing on a missing module.
- **Contributors:** the desktop end-to-end test runs on a Wayland desktop
  through X11 where XWayland is available.

## [0.13.3] - 2026-11-15

### Added

- **The desktop app confirms a macOS installation** and offers to eject and
  trash its matching DMG. Keeping the installer remains the default.
- **Local desktop startup diagnostics** record bounded timings for the main
  process, interface and daemon reads, without recording goals or credentials.
- **`ordewell merge` is the command-line Merge all,** matching `/merge` in the
  terminal. `ordewell handoff` still works for a release or two and says it was
  renamed.
- **`ordewell decisions [all]` prints the run's decision record,** grouped as
  the terminal groups it.
- **The desktop app shows the decision record** in the planner conversation.
- **The planner is taught to fan a plan out from shared contracts** instead of
  chaining slices that only add to one, and to check a brief's facts against the
  code before freezing them.

### Fixed

- **Merge all on a run with nothing left to merge now says so** in the
  terminal, VS Code and the desktop app, instead of failing.
- **The planner is told only the controls of the client you typed in,** so the
  terminal, command line, VS Code and the desktop app no longer get advice that
  names another surface's buttons.
- **A coding-agent subagent's own reads no longer count against the planner's
  read limit,** for Claude Code's native reads and for `run_command` calls from
  a Claude Code or Codex planner's subagents.
- **A routine compaction no longer flags a task as running long** where
  Ordewell sets the compaction window (Claude Code); the flag comes from the
  third compaction on.
- **Contributors:** two Windows-only test failures on main's CI are fixed.
- **Desktop startup no longer waits for the login shell before drawing its
  window,** and the shell's PATH is read correctly when locating coding agents.
- **Daemon startup recovers when its token changes during the handshake.**
  Overlapping connection attempts share one startup instead of starting duplicate
  daemons, and a temporary rejection keeps the starting child under the app's
  ownership.
- **Model discovery shows progress while it is pending.** Empty results and
  failures appear only after the read settles, refreshes retain existing
  choices, and Settings stays usable while models load. Other desktop views
  also show named loading states or skeletons.
- **Apple silicon installers omit unused Intel terminal helpers.**
- **Homebrew publishing works with macOS's bundled Bash** when a release
  carries the CLI formula without the desktop cask.

## [0.13.2] - 2026-11-14

### Added

- **Contributors:** the installers are linted with one pinned shellcheck
  (v0.11.0), fetched by `node scripts/shellcheck.mjs` and checked against the
  sha256 in `scripts/shellcheck.json`, so CI and a laptop report the same
  codes. `ORDEWELL_REQUIRE_TOOLS` names the tools a run means to prove with,
  and a missing one now fails the test that needed it instead of skipping.
- **Contributors:** a failing bench harness test is written into the CI job
  summary as an annotation, and `npm run test:bench` now fails an assertion
  that compares a native path with a POSIX spelling it would differ from on
  Windows.
- **A task that runs long is flagged.** An AI task's attempt that runs well
  past what the plan's finished AI tasks took (never under 30 minutes), or
  whose runner compacts its context on its own, is flagged running long in the
  terminal, VS Code and the desktop app. It is advice, not a verdict: the supervisor wakes on it as it does on an idle
  task, and after a compaction Ordewell sends the runner its brief again.

### Changed

- **Daemon:** the daemon contract is now 3. The desktop app's card edits use a
  new `card-edit` route, and its Explorer reads the workspace folder itself
  rather than its first repository, neither of which an earlier daemon serves,
  so the app and the CLI no longer drive a daemon of an earlier contract: they
  offer to restart it with their own version (an idle one is replaced, as
  before). A daemon with a live run is left running; restart it once the run
  ends, or stop it with `ordewell stop --server`.
- **Planner:** a task's first message no longer carries a plan map (the
  sibling titles, statuses and runners, and the "do ONLY the task marked" line),
  and `ORDEWELL_PLAN_MAP_ENABLED` is gone. The planner is told that each brief
  names its own boundary, what is out of scope and which parallel tasks own the
  neighbouring files or areas, and names a shared decision in each brief that
  touches it, with the task that owns it.
- **Terminal:** `/handoff` is now `/merge`, the word the other surfaces use for
  Merge all. `/merge` opens the review overlay on Merge; `/merge review`,
  `discard` and `cleanup` take those steps directly. `/handoff` still works for
  a release or two and says it was renamed.
- **Contributors:** `npm run test:changed` now runs what a pull request owes,
  at CI's tiers — full suites with their coverage floors, quick suites, and the
  steps every change owes — and ends by naming each owed check it left to CI,
  and why. `npm run test:changed -- --list` prints the selection without
  running it.
- **VS Code and the desktop app now word a run's notices as the terminal
  does,** from one place in core: a plan awaiting review says "Plan needs your
  sign-off.", an approved one "Plan approved.", and a run's end "Execution
  finished: 2/3 tasks complete · 1 failed." (or "stopped"). A task that starts
  twice without a retry between no longer says so twice, in any of them. A
  stopped run's tally counts subtasks too, as the daemon's own tally does.
- **Planner:** the planner's own reads in one turn are now limited, on by
  default at 10 calls or 60 KB; past either it is told to delegate the rest to
  a research agent or task. `plannerReadLimit` in the settings file (`false`,
  or `{ calls, kb }`) or `ORDEWELL_PLANNER_READ_LIMIT` (`off`, or
  `<calls>,<kb>`) changes it. Claude Code, Codex and ACP planners' native reads
  count toward it.
- **Runners are told to stop once their brief's done criterion holds:** commit,
  call `task_complete`, and name further work in the handoff instead of doing it.
- **A script task runs with the shell its `#!` line names** (bash, zsh, `env`
  forms), and one without a `#!` runs with the shell the planner's own commands
  use, rather than POSIX `sh`.
- **A turn that fails on a transient provider error is retried:** a 5xx, a 429
  or a dropped connection. A 4xx, quota or content-filter error is not, and the
  wait for your input names the error.
- **Merge all no longer waits for an ops task working outside the checkout,**
  once you confirm. Automatic, supervisor and planner merges still wait for it.
- **Queued messages now behave the same in the planner chat, a task chat and
  the terminal.** A turn's end and Send now (`Ctrl+Enter`, `Cmd+Enter` on
  macOS, or "Send all now") send everything queued as one message, in the order
  typed, even with an empty input; Esc takes back only the newest, and in a task
  chat empties the queue before going back to the planner.
- **VS Code and the desktop app:** the model picker no longer colours a model
  by its family, and text that was smaller than 11px is now 11px.
- **Desktop app:** the Git sidebar browses a branch's history in place, with
  Branches and History views, branches in folders by their `/`-names, coloured
  graph lanes and file statuses, and one commit card on hover. Fetch, Pull and
  Push show they are busy and refuse a second start. The Sessions list shows
  every session's live run. The integrated terminal is reachable from the
  activity bar, the command palette and Settings. Folders named on the command
  line open at launch, the last session's windows reopen, and New Window is on
  the app icon's menu as well as in the app.

### Fixed

- **The installer reads the whole script before running any of it.** A download
  cut off midway now runs nothing, instead of running whatever arrived, and
  `curl … | sh -s -- --help` no longer makes curl report a write error (23).
- **`--uninstall` keeps `~/.ordewell/runtime` while another copy of ordewell is
  on PATH,** since that copy uses the folder too. It says so, and removes the
  folder once no other copy is left.
- **`ordewell <command> --help` now prints that command's help instead of
  running it, and `ordewell update` refuses options it doesn't know.**
- **A session id holding `#`, `/` or `?` now opens its own session,** and a
  session from another workspace is no longer read, adopted or heard by this
  one.
- **Stopping a run no longer leaves a half-opened workspace behind.** A task
  stopped or cancelled while its workspace was still opening lets go of what
  that open made, once, and a Stop still keeps the worktree of finished work.
- **A planner edit that changes a task's type no longer leaves fields the new
  type cannot hold,** and a plan saved with an unknown task type or with empty
  fields a type forbids now loads instead of failing.
- **A tool permission a coding-agent planner withdraws, or whose turn ends, now
  leaves the screen at once** instead of waiting to be answered.
- **A disk that refuses a save is now told once** while it keeps refusing,
  instead of the plan stopping on an error or failing silently.
- **Option+Left/Right moves by words at the prompt of macOS's own zsh in the
  desktop terminal, and does nothing anywhere else.** It sends no input: the
  shell moves through a private link only when idle at its prompt, so vim, SSH,
  tmux, nested shells and custom key bindings never see it. A zsh with a
  zshenv, and other shells, keep the shortcut off, and the terminal says so.
  Previous translations could delete text or trigger application keybindings.
- **`ordewell plan --yes` reports a plan as committed only once the planner
  submitted one,** not when a turn ended without one.
- **Mark complete goes on with a run that had ended,** and a loop whose body
  did not run no longer offers a check retry that would fail again at once.
- **A run whose planner has nothing left to start no longer ends in silence:**
  the planner's reply is listed as a wait in Needs you.
- **The planner model picker holds while a planner switch is pending,** so the
  previous runner's models and efforts can no longer be picked.
- **OpenCode 2.x:** usage is recorded for failed steps, subagents' steps and
  steps that end late, each call once; a step in flight when a task completes
  gets a short grace to end; a subagent Ordewell interrupted is reported as
  stopped, not failed; and an interrupted research step keeps the digest it had
  gathered.

## [0.13.1] - 2026-11-07

### Added

- **Switch project from any desktop window.** The File menu has Open Folder…,
  Open Recent and New Window on every platform, and the title bar's project name
  is a switcher with the recent folders. A window with nothing live switches in
  place, an open folder is focused, and a window with live work is never
  switched away: the app offers a new window instead.

### Changed

- **The installer's `--help` no longer lists `--desktop` while no desktop app
  is released.** Using it anyway installs the CLI and says plainly that the
  desktop app isn't released yet, then exits with an error, instead of leaving
  you to wonder why nothing more was installed.

### Fixed

- **A loop's AI check is now told by Ordewell itself that its status is the
  verdict:** `failed` when it confirms a problem, `done` only when it confirms
  none. Before, a review that found problems but reported `done` passed the
  loop and skipped the fix, unless its own prompt said otherwise.
- **The remove buttons on tasks and subtasks have accessible names.** Both
  now read "Remove task <title>" / "Remove subtask <title>" to a screen
  reader, in the VS Code extension and the desktop app (#130).
- **An unusable containers setting is refused at once.** A setting that can
  never be used, or one on a host where containers do not run, now refuses the
  task right away, instead of after the Docker engine answers, which could take
  minutes when Docker was slow or stuck.
- **The installer names every other `ordewell` on your PATH.** It used to warn
  only about a copy that came before the one it installed. Now it also names a
  copy later on PATH, such as an earlier `npm install -g ordewell`, with how to
  remove it, and says that a terminal that already ran `ordewell` may keep
  running that copy until `hash -r` or a new terminal
  ([troubleshooting](docs/troubleshooting.md#ordewell---version-still-shows-the-old-version-after-installing)).
- **A long dash in place of `--` gets a hint.** `ordewell —version`, `—help`
  and the other top-level options typed with a long dash (some keyboards and
  apps turn `--` into one) now say which option was meant, instead of only
  Unknown command.
- **The Homebrew formula passes `brew audit` without style warnings.** It no
  longer repeats the version on a line of its own, since Homebrew reads it from
  the download URLs, and its `livecheck` comes before the per-platform blocks.

## [0.13.0] - 2026-11-06

### Added

- **A desktop app.** An orchestration-first window for macOS, Windows and Linux:
  the planner, the plan and its tasks, your checkout's files, diffs and git, and
  a terminal, with one session at a time and one window per workspace. It is a
  client of the local daemon, so a run started there is the one the CLI and
  `ordewell status` see. Closing a window during a run keeps the app in the tray,
  and quitting asks first, saying whether the run stops with it (#129, #136).
  It is not in this release: releases leave the desktop app out until it is
  ready, so there is no installer to download yet. The
  [desktop guide](docs/desktop/README.md) covers running it from source, the
  views and the shortcuts.
- **A chat in the centre and the plan on the right.** The planner conversation
  takes the window's centre, the plan panel sits beside it on the right, and
  your repository is a click away on the left. A narrow window opens the plan
  as a drawer, and the panel folds so a chat can use the whole tab.
- **The plan graph in stage columns.** Each task is a card in the column for
  its stage, with its runner, model and effort on its face and the edges routed
  between columns. The stage chips scroll to a column, and a card's chat button
  opens the task while clicking the card reveals it in the plan panel.
- **A welcome screen for the projects you return to.** The folders you opened
  before are cards with their branch, their last session's goal and status, and
  what needs you there; a folder that has gone missing says so. Open a folder,
  drop one on the window, or take a recent card.
- **A session another Ordewell daemon holds is joined, not taken.** When the
  terminal UI or another daemon already holds a session, the app drives it
  live and says who holds it, and carries it on when that holder exits. A
  session a VS Code window holds is offered to watch read-only or to start
  fresh here.
- **Dark and light themes, with colour that carries meaning.** Dark is the
  default and Light is its equal; **System** follows your OS. Every text colour
  reaches WCAG AA on every background it is drawn on, and the area and status
  colours keep one meaning everywhere.
- **Installers built for every change, and one line to install one.** A pull
  request that can change the app builds and checks its installers on macOS,
  Windows and Linux before any release does. One command installs the right
  file for your OS and architecture, checks it against the release's checksums,
  and stops if they do not match; fixed-name links work for the latest release
  and for a named version.
- **Signing, notarization, Homebrew and winget when configured.** A release
  signs its installers and has Apple notarize the macOS ones once the project's
  credentials exist, and publishes the Homebrew cask and winget manifests once
  their tokens exist; without them it still builds and publishes unsigned
  installers. A signed macOS build is the only kind that updates itself.
- **Your repository's files, diffs and git actions in the app.** The daemon
  reads your checkout, a run's integration branch and a task's worktree, and
  performs the git actions you ask for on your own checkout with your own git:
  stage and unstage by file or hunk, commit and amend, discard, branches, stash,
  fetch, pull and push. A destructive or remote action confirms what it is about
  to do, a live run refuses only a switch away from or a delete of its landing
  branch, and Merge all asks about your overlapping uncommitted work before it
  merges.
- **Settings that read at a glance.** Every dropdown shares one chevron, counts
  are whole-number fields that take digits and group thousands, and Run's
  **Restore defaults** puts autonomy, supervisor, retries, merge at gates,
  autorun and parallel tasks back to core's own defaults in one write. Advanced
  folds away the commit trailer line, the wake-up reads and the experimental
  settings, and remembers whether it was open.
- **A model allowlist you can search and tick.** Settings summarises a runner's
  allowlist as "All models" or "3 of 14 models", and Edit opens a searchable
  list where you tick the models it may use, untick one it no longer lists, or
  take **Allow all models**. The ticking order is the allowlist's priority, and
  a refused write says so and falls back to what the host holds.
- **Subplanners as an experimental setting with tree limits.** Advanced's
  Experimental group holds the Subplanners switch, asks before turning it on,
  and while it is on offers the tree budget, maximum depth, delegated tasks per
  plan and tasks per child plan, each within core's caps. `ordewell delegation`
  prints the shape read-only.
- **Sign in, set an API key, and see every runner in the desktop app.** Where
  an agent is signed out, Welcome, Settings, a failed task and the plan graph
  say so and offer Log in, which runs the agent's own login command in a
  terminal in the app and then asks again, and Set API key… for the vendors
  Ordewell keeps a key for. Settings lists every runner with its sign-in state
  and a Refresh, and discovery asks each one, so a runner Ordewell knows is
  listed with an install link even when it is not installed.
- **An agent too old for Ordewell, or one it cannot start, says so before you
  pick it.** Discovery compares an ACP agent's version with the one its profile
  was checked against, and keeps a runner that answers `--version` through a
  shell but has no file Ordewell can start, so the terminal UI, VS Code and the
  desktop list it as unavailable with the reason instead of failing on its first
  task. A refresh asks again, so an agent upgraded or removed meanwhile is
  offered, or refused, without a restart.
- **The desktop planner lists the chosen agent's models.** When a coding agent
  is the planner, picking it fills the model dropdown from that agent's own
  catalog, instead of leaving the list empty or offering another runner's
  models. Changing who plans, its model or its allowlist in Settings reads the
  catalog again, so the chat's pickers follow it.
- **The desktop chat behaves as the VS Code chat does.** It lists every model a
  vendor planner can use, shows the model allowlist in its own Settings, draws
  the workspace's isolation preview, restores the plan dock's height, opens
  Settings from `/settings`, and sends a fresh session's first plan with the
  runners its pills have on, including one still being saved.
- **An older Ordewell is explained when the desktop app cannot join it.** A
  terminal UI from a release without desktop join support says so rather than
  failing to connect, and its session's saved state stays on screen read-only
  until that holder exits, when **Continue here** carries the session on.

- **A standalone `ordewell` binary for Linux and macOS.** The CLI and terminal
  UI install as one file with no Node.js:
  `curl -fsSL https://ordewell.ai/install.sh | sh` puts it in
  `~/.local/bin` (`ORDEWELL_INSTALL_DIR` changes that; `--version`,
  `--uninstall` and `--dry-run` are options), checking the
  download against the release's checksums. When an older `ordewell` from npm,
  Homebrew or another folder comes first on PATH, a relative PATH entry
  included, it names that copy and says how to use the new one. `npm install -g ordewell` and
  `npx ordewell` work as before, and remain the way to install on Windows and
  on musl Linux such as Alpine, where the installer stops and says so instead of
  leaving a binary that cannot start.
  Node.js is no longer a requirement of the binary, and git is optional: without
  it tasks run in the folder directly, and git 2.38 or newer adds worktrees,
  delegated tasks and Merge all.
- **A Homebrew formula for the CLI.** `brew install ordewell/tap/ordewell`.
- **`ordewell update`, and `/update` in the terminal UI.** It updates Ordewell
  the way it was installed: the installer into the binary's own folder,
  `brew upgrade ordewell`, or `npm install -g ordewell@latest`. A folder it
  cannot write to gets the command to run with `sudo` instead, and an `npx` run
  or a source checkout is told what to do. `--dry-run` prints the command
  without running it, and it sends nothing to ordewell.ai. `/update` is refused
  while a run is live.

### Changed

- **`ordewell` in the Homebrew tap is now the CLI formula.** The desktop app's
  cask is to be `ordewell-desktop`, and that rename takes effect with the first
  release that carries the desktop app: until then the tap's cask is left as it
  is. When it ships, an installed `ordewell` cask is renamed on `brew update`.
- **The update line names both versions and stays until you update.** It reads
  "Ordewell X is out (you have Y)" and says how to update for the way you
  installed: `ordewell update`, `/update` in the terminal UI, the Extensions
  view in VS Code, `npx ordewell@latest`, or pull and rebuild a source
  checkout. The terminal UI shows it on every start while a newer release
  exists; a terminal command prints it once a day on stderr, and VS Code shows
  it once a day. Turning the version check off still means no file, no request
  and no line.
- **A newer CLI replaces an idle server it cannot drive.** After an update, the
  CLI stops a server left over from the old version when no run is going on it,
  and starts a new one. A server with a run going is left alone, and the CLI
  says to `ordewell stop --server` once the run is done. Coming from 0.12.6,
  whose server cannot say whether a run is going, stop it once with
  `ordewell stop --server`.
- **The version check finds the latest complete release by itself.** The
  version ordewell.ai advertises is now the latest GitHub release that has its
  checksums attached, discovered automatically and kept when GitHub is
  unavailable.
- **A release becomes the latest only once it is complete.** A new GitHub
  Release is marked latest after its CLI archives, `install.sh` and
  `SHA256SUMS` are attached, and only when it is the highest version, so
  `curl -fsSL https://ordewell.ai/install.sh | sh` never lands on a release that
  is still being built.

### Fixed

- **VS Code says when it cannot detect the installed agents, and offers
  Retry.** A failed read behind the planner and model lists no longer leaves the
  chat on "Detecting coding agents…" with no way forward: it says what failed,
  Retry asks again, and the error clears when a list arrives.

## [0.12.6] - 2026-11-05

### Added

- **Cursor runs tasks.** A plan can assign a task to `cursor-agent`, which
  Ordewell drives over the Agent Client Protocol with the Ordewell tools
  attached and its models discovered. It can also be the planner and run
  read-only tasks: those start it in a private directory instead of the
  worktree, so it never loads a repository's `.cursor/` rules, hooks or MCP
  servers, and with a settings file of that start's own that denies Cursor's
  file reads, writes and shell, so the user's own Cursor settings do not load
  either. It reads the workspace through Ordewell's commands, and Ordewell
  refuses every web fetch or search it asks for in a read-only task. In its
  default mode a writable task's Cursor asks before a command outside its own
  allowlist and before each MCP tool call, but writes file edits without
  asking. A model the plan sets for a writable task becomes Cursor's own
  default model for later sessions too. Cursor reports no version, so none is
  checked; it was tested on Cursor CLI 2026.10.22. Signing in is done with
  `cursor-agent login`; a planner or read-only start keeps that sign-in on
  macOS, where it was tested.

- **Gemini CLI runs tasks.** A plan can assign a task to `gemini-cli`, which
  Ordewell drives over the Agent Client Protocol with the Ordewell tools
  attached and its models discovered. Gemini starts each task trusting the
  task's worktree for that run only, since an untrusted folder gets no MCP
  servers; with that trust it also loads the worktree's own `.gemini/`
  settings. It can also be the planner and run read-only tasks: those start it
  in a private directory instead of the worktree, so it never runs a
  repository's `.gemini/settings.json` hooks, and under a policy Ordewell hands
  it its own write, shell and web tools are refused, as is every other MCP
  server's. It reaches the workspace only through requests Ordewell answers.
  Gemini CLI 0.66.0 or newer is required. Sign in by running `gemini`, or
  save a Google Gemini key with `/key` for Ordewell to hand to Gemini CLI.
  An explicitly configured Gemini credential route takes precedence.

- **Cline runs tasks.** A plan can assign a task to `cline`, which Ordewell
  drives over the Agent Client Protocol with its models discovered. The
  Ordewell tools reach it through a settings file of its own, written for each
  task outside the worktree and removed after, and the provider key `cline auth`
  stored is handed to it for that task, or for listing its models, only. It
  can also be the planner and run read-only tasks: those start it in a
  private directory instead of the worktree, so it never runs a repository's
  `.clinerules/hooks/`, and every edit and command of its own is refused. It
  reads one workspace file at a time, each read decided by the path it names,
  and searches through Ordewell's commands.
  Cline 3.0.74 or newer is required.

- **Qwen Code runs tasks.** A plan can assign a task to `qwen-code`, which
  Ordewell drives over the Agent Client Protocol with the Ordewell tools
  attached and its models discovered. It can also be the planner and run
  read-only tasks: those start it in a private directory instead of the
  worktree, so it never runs a repository's `.qwen/settings.json` hooks, and
  Ordewell refuses every write, command and mode switch it asks for. It
  reaches the workspace only through requests Ordewell answers. Qwen Code
  0.26.6 or newer is required, and signing in is done by running `qwen` itself.

- **GitHub Copilot CLI runs tasks.** A plan can assign a task to `copilot-cli`,
  which Ordewell drives over the Agent Client Protocol with the Ordewell tools
  attached, its models discovered and a signed-out Copilot flagged with its
  `copilot login`. It can also be the planner and run read-only tasks: those
  start it in a private directory instead of the worktree, so it never runs a
  repository's `.github/hooks/` shell hooks, its own write and shell tools are
  off, and it reaches the workspace only through requests Ordewell answers.
  Copilot CLI 1.0.105 or newer is required.

### Fixed

- **An ACP agent's private directory is removed on Windows.** Windows refuses to
  remove a folder a running process starts in, so the empty folder an ACP
  agent's models were read in was left behind, and stopping an agent started in
  its private directory could fail before the agent was ended. Both are now
  removed once the agent has let go of them.
- **The planner sees a repository's instruction files by their own names on
  Windows**, as `../AGENTS.md` and `.github/instructions/app.instructions.md`
  rather than with Windows separators.

## [0.12.5] - 2026-11-04

### Changed

- **The terminal UI is supported on native Windows.** It was run there from a
  goal to a merged plan, with the wheel and bracketed paste, which need Node
  22.17 or newer there; WSL is no longer needed for it.

### Security

- **A Codex planner on Windows plans with its own shell off.** Codex's sandbox
  there cannot keep a command off the network, so a Codex planner reads through
  Ordewell's `run_command`, under the same command rules as every other planner
  on Windows. Before, only Codex's own checks, and Ordewell refusing what they
  asked to approve, kept its shell from writing or reaching the network. A
  one-shot plan (`ordewell plan --no-chat`) runs no command, so there Codex
  keeps its shell, with those approvals still refused.

### Fixed

- **An agent installed by npm starts whole on Windows.** Ordewell now starts the
  Node script or program an npm shim names, rather than the shim through cmd.exe
  or PowerShell. Claude Code installed that way was started through PowerShell,
  since its system prompt spans lines, and PowerShell dropped every quote on the
  way: its JSON settings arrived as `{disableAllHooks:true}`, and the quotes in
  its prompt were gone. A prompt past cmd.exe's 8191 characters, a line break, a
  `"` and a `%VAR%` now reach any npm-installed agent as written.
- **The planner's commands are confined to the folders Git Bash reaches.** On
  Windows a command's paths were judged as if on the current drive, so approving
  `/etc` or `/tmp` named a different folder than the one the command read, and
  `/dev/null` asked for approval. They are now read through Git Bash's own mount
  table, as the shell reads them: `/c/Users` is `C:\Users`, `/tmp` is your temp
  folder. A path whose folder Git Bash's rules leave uncertain, such as one with
  a `..` past a mount or one in its own `/proc`, is refused with the reason,
  rather than asked about under a folder it may not reach.
- **Search without ripgrep reads a character class as written.** A `]` first in
  a class, as in `[]\s]`, cut the class off there, and an escaped `^` first, as
  in `[\^a]`, turned it into its opposite, every character but `a`.
- **A planner on Windows is told which shell its commands run in.** A coding
  agent there expects PowerShell, and its `Get-Content` asked for an approval
  that would have run it in Git Bash, which has no such command. It is told to
  read with `cat`, `ls` and `grep` (or cmd.exe's own, without Git for Windows).
- **A one-shot plan no longer offers its planner a `run_command` it cannot
  run.** `ordewell plan --no-chat` and the plan endpoint answered every call
  "not available", so a planner lost turns on it before reading with its own
  tools.
- **A Codex task on Windows says what Codex grants it.** Until Codex's own
  Windows sandbox is set up, Codex opens a Guarded task read-only: each edit,
  and each command it does not judge safe, goes to its reviewer, and what the
  reviewer approves runs unconfined. A model that read "read-only" could end
  the task as impossible. It is now told how to write through review, and you
  are told once, with how to set the sandbox up.
- **A Codex task on Windows runs npm.** Its shell is PowerShell, whose default
  execution policy refuses `npm.ps1`, so `npm test` failed before it started,
  and a model once reported the tests passing anyway. It is now told to call
  `npm.cmd`.
- **The terminal UI hands the mouse back when it quits on Windows.** It turned
  mouse reporting off after leaving raw mode, which Windows' console ignores,
  so the terminal went on sending mouse reports to the shell. Back from a
  login, it turned the mouse on before raw mode, and the wheel stopped working.
  On a Node older than 22.17, which cannot pass the mouse or a paste to it on
  Windows, it now says so at start: there the wheel does nothing and a line
  break in a paste sends the line.

## [0.12.4] - 2026-11-04

### Fixed

- **An npm-installed agent's login is read on Windows.** The login check now
  starts the agent the way the planner does, so a Codex, OpenCode or Claude Code
  installed as a `.cmd` shim no longer reads as an unknown login: when it is
  signed out, it is flagged and offered its login.
- **Logging in from VS Code works on a stock Windows PowerShell.** On Windows the
  login terminal is cmd.exe, so PowerShell's default Restricted execution policy
  no longer refuses an npm-installed agent's `.ps1` shim and leaves the sign-in
  waiting until it times out.
- **Removing a task's worktree no longer empties your folders on Windows.** Git
  for Windows removes a junction by walking into it. With the workspace in a
  folder below its repository's top, the links a worktree makes into your
  checkout, `.claude` among them, were left in place, and their folders were
  emptied in your own checkout; so was any folder a task linked to itself. Every
  link in a worktree is now taken down first. A junction a task left is kept out
  of its commits too, where git would have copied in the folder it leads to; a
  symbolic link is still committed as the link it is. A worktree Ordewell leaves
  in place is now removed, as its notice says, with `rmdir /s`, which leaves a
  junction's folder alone.
- **Stop stops a task's runner at once on Windows.** The polite kill Windows
  offers only asks a window to close, which no console agent has, so a stopped
  runner went on for five more seconds, writing to its worktree and holding it
  from a Continue.
- **A task is held for runner settings as it is on Linux.** On Windows a task was
  held for your own ignored `.claude/settings.local.json`, which git read through
  the worktree's link, and was not held for a shared `.mcp.json` an earlier task
  rewrote.
- **A task's diff reads on Windows.** git names a worktree in its long form, and
  Ordewell could hold a short `8.3` name or a lower-case drive letter for the same
  folder, so the planner's `task_diff` called the worktree "no longer a
  repository". Untracked files are in the diff too: Git for Windows could not open
  the empty side it was handed.
- **A `!` path exclusion holds on Windows in any case and with either slash.** An
  exclusion such as `!C:/Users/me/.ssh/*` now applies to `C:\Users\me\.ssh\*` and
  to any casing of it, as Windows itself would read the path.
- **Search works on Windows and macOS without ripgrep.** The fallback search
  matched an anchored glob such as `src/*.ts` against backslashed paths and found
  nothing; `find_symbol` found nothing at all, since neither GNU nor BSD grep reads
  the non-capturing groups its pattern holds; and on Windows every result came
  back as an absolute path.
- **A runner set by its full path is found on Windows.** A command such as
  `C:\Tools\claude.exe` read as not installed.
- **The daemon finds your workspaces on Windows.** Its scan read `HOME`, which
  Windows does not set, and searched no folder of yours.

## [0.12.3] - 2026-11-03

### Fixed

- **A checkpoint answer in VS Code is told by its own result.** An answer that was
  delivered is no longer called refused when the same question comes back, words
  retyped to match it stay readable when the question goes, and a refused or
  unsent budget raise is listed with the answer and the refusal.
- **A message to a child plan is no longer lost in silence.** A message held for a
  usage limit or a pause says so on that child's stream when a Stop ends the child
  before its subplanner read it.
- **A message to a subplanner cannot carry a raise or a force.** The daemon refuses
  one that asks for either, rather than ignoring the request and reading the words.
- **A child plan's list survives a restart.** A child no task names any more, after
  a fresh retry or a discard, is still listed from the tree's own log, and its
  refusal no longer sends you to a Continue that would not reach it.
- **A Continue reaches every level of a tree.** Nothing below it is discarded, and a
  reopened subplanner takes up its saved session where its harness keeps one.
- **A subplanner's report counts the tree as it stands.** A child a fresh retry
  or a removal discarded no longer adds to the counts and findings of a report,
  and what hung from it goes with it. A read of the old child's own report still
  lists what stood on it.
- **A reference to a finding survives a retry.** With a task's digest cleared,
  `#4/F1` pins against the attempts its log holds rather than being refused.
- **Long reads go on rather than stop.** A report's listing and a board's map
  hold one page and say how to read the next, `#4@2/from:101` and `board:101`.
  A `task_query` answer stops at a task and names the tasks it did not read, and
  a task named twice is read once. A removed task's report lists what it left
  out as a standing task's does.
- **A planner with no `read` spends its read budget on a board.** A board read
  through `task_output` counts as a read, as a report's later pages do, and an
  ended report says where its listing is.

### Experimental

Subplanners and running a task in a container are built and remain experimental,
and both are still off in published versions: a published Ordewell ignores the
settings that would turn them on, and neither this package nor the VS Code
extension can. A build run from a git checkout of this repository can turn them
on for development, with `ORDEWELL_DELEGATION=1` and `ORDEWELL_CONTAINERS=1`.
They need more review before they are offered.

## [0.12.2] - 2026-11-01

### Added

- **The empty planner chat composer shows a command tip.** With nothing typed,
  the TUI and the VS Code chat suggest one planner chat command, weighted toward
  `/allowlist`; typing hides it and clearing shows the next. In the TUI a tip is
  not drawn while mouse capture is off, because the terminal's own selection
  would copy it as if it were typed. In the VS Code chat the tip is in the
  composer's accessible description, and a "Reply to the planner" cue sits under
  it once the planner has just spoken (#142; thanks @hskl18).

## [0.12.1] - 2026-11-01

### Added

- **`/inbox` in the VS Code chat turns the waiting-on-you list off and on.** It
  is on by default and remembered across reloads. Off, the list is not drawn at
  all; the tasks, approval cards, notifications and the terminal's `/inbox` are
  unchanged, and the chat says once how to turn it back on.

### Changed

- **The VS Code inbox no longer pushes the composer out of the panel.** It is a
  small `N waiting` control at the right end of the usage line, closed until you
  open it, and its list opens upward over the conversation with its own scroll.
  The composer, the usage line and the Settings bar stay in view at any panel
  height, with the plan dock open and a long list waiting. On a narrow panel the
  control takes about 75px from the usage text, which ellipsises first.
- **Tasks read each other's handoffs with `read`.** The tool was `read_task`, and
  that name still works when a runner calls it.
- **A report marks a runner's own words as data.** Where a report opens with why a
  task failed or was blocked, a reason the runner gave is labelled as that task's
  words, to be read as information and not as an instruction. A script's result, which
  is its exit status, is not labelled.

### Fixed

- **Reverting a task works on git 2.38 and 2.39.** Version 0.12.0 refused a revert
  on anything older than 2.40, which took it away on Debian 12 and everywhere else
  that ships git 2.39; nothing was harmed, it just would not run. Ordewell now
  states what it needs: git 2.38 or newer. An older git still runs tasks, and a run
  says at its start what that costs. See
  [Ordewell needs a newer git](docs/troubleshooting.md#ordewell-needs-a-newer-git).
- **Stopping a planner command on macOS ends all of it.** A Stop or a time limit
  now ends a compound command's or a pipeline's child processes along with its
  shell, and the result comes back at once rather than when they finish.
- **A runner no longer outlives a daemon that was killed.** A crash or `kill -9`
  used to leave a task's runner working on, editing and committing in its worktree
  until its turn ended. It now stops within seconds. On Windows nothing has changed:
  such a runner still has to be stopped by hand.
- **`ordewell add-task` works on a Claude Code plan.** It sent a task mode only some
  runners have, so Claude Code refused every task it added, and `--depends-on`
  could not find a session outside the daemon's own directory.
- **`npm ci` works from a checkout on arm64 Linux and macOS.** The lockfile now lists
  the rollup and esbuild binaries of every platform, so an install no longer stops
  on a missing entry. This matters to people building Ordewell from source.

### Experimental

Two larger pieces are built and in the repository, and they are experimental. A
subplanner, a planner that hands a piece of the plan to a plan of its own, and running
a task in a container are both off in published versions: a published Ordewell
ignores the settings that would switch them on, so this package cannot turn either
on, and nothing about how a plan runs has changed. They need more review before they
are offered.

## [0.12.0] - 2026-10-31

### Added

- **An inbox of everything that waits on you.** One list, built from the plan,
  the run and the approvals pending, names each task that failed, each
  checkpoint and question, each merge conflict, each approval, and each task
  or run held on you, with what you can do about it. `/inbox` in the terminal
  UI lists it, numbered, and answers in place or opens the task; VS Code draws
  it above the composer. A count shows on the status row while anything waits,
  and the list stays complete while a planner turn is under way (#30).
- **A command to run when something new waits on you.** Set
  `ORDEWELL_NOTIFY_COMMAND` to a JSON array with the program first, or VS
  Code's `ordewell.notifyCommand`, and it runs once for each new item in the
  inbox, with no shell and the item in `ORDEWELL_ESCALATION_ID`, `_KIND`,
  `_TASK` and `_REASON`. A workspace cannot set it, it never affects a run,
  and a plain string is refused with a warning. With neither set, nothing runs
  (#30).
- **Revert one task's landed work.** `/revert <task>` in the terminal UI, a
  Revert button on a task's card in VS Code, and `ordewell revert <task>` show
  what would be taken off the branch, the task and every landed task that
  built on it, newest first, ask, and then revert those merges together, in
  every repository or none. Each task is left pending and held. A task whose
  work cannot be taken off cleanly is refused, and the refusal says why (#86).
- **An activity line above the composer.** In a task's log and in the planner
  chat, a spinner says what the runner or planner is doing and for how long
  the turn has been open. It becomes a still marker once the task is quiet,
  and shows nothing while a request or checkpoint waits on you (#80, #81,
  #133).
- **`taskRunnerConfig` for Claude Code tasks.** In `settings.json`, `minimal`
  loads only what a task needs: Ordewell's server and what the repository
  ships, leaving out your own connectors, servers, skills, commands and
  instructions. `user`, the default, loads everything as before. It is in no
  settings panel; a change reaches the next attempt that starts.

### Changed

- **A failed task stays failed after a reload.** Loading a saved session no
  longer gives failed or interrupted tasks a fresh chance, so a restart keeps
  what you came back for in the inbox. Only retrying the task or executing the
  plan starts it again.
- **In Full with autorun, script tasks and a first plan run with nobody
  asked.** The planner can start any task, a script task and the plan's first
  run included, and the start approves the plan. Before, a first plan could
  stay unapproved and a script task had to be started by you. Guarded still
  leaves an unapproved script waiting.
- **Merge all on a run with no base branch always makes a merge commit.** It
  no longer fast-forwards, so the merge can be told from a checkout of the
  integration branch, and be reverted.
- **The terminal UI no longer offers ctrl-x between turns.** The hint and the
  key are for stopping a runner's open turn; with none open, there is nothing
  to stop.
- **A Stop keeps the supervisor down until the run is started again.** Events
  that arrive meanwhile are kept, not lost, and reach it when you start work
  again, at every supervisor level.
- **The supervisor wakes in batches, so some wakes come later.** What needs
  you still wakes it at once, after a five-second window to gather what
  arrives with it: a question, an approval, a conflict left waiting, a usage
  limit, a stopped auto-merge, a report the planner asked for, and the run's
  end. A task failing or going quiet no longer wakes it by itself. It waits
  until nothing else can start, until every task that became ready alongside
  it has ended, or until a failure holds back work that would be ready, and
  at the longest until four minutes after the event, which is 80% of a
  planner's five-minute prompt cache, so a wake finds the cache warm. A failure can therefore reach the supervisor up to about
  four minutes later than the five seconds it took before; the inbox and the
  notify command still show it at once. A task that passes wakes nobody and is
  reported with the next wake, as before. A wake is capped in size: when more
  than fits happened, the newest update stays whole, older ones become a line
  each with a count, and `task_query` reads the rest.
- **References to a task's output name the attempt they came from.** A
  planner's reference to a finding holds even after the task is retried, and
  what a task wrote is shown to every reader as data to weigh, not as
  instructions.
- **The planner's plan block is bounded.** It lists a bounded set of tasks,
  failed and waiting ones first, with counts for the rest, and a run wider
  than that no longer hides what needs a decision.
- **Tool-call errors name the kind and the place.** A rejected call says
  whether a parameter is missing, unrecognised, mis-shaped or invalid, gives
  the path of the argument, and lists the tool's parameters. A call for a tool
  the task does not have lists the tools it does (#124; thanks @haltingstate).

### Fixed

- **Each sandbox profile has its own scratch directory**, so nothing a sealed
  run writes takes effect under a wider profile.
- **VS Code prompts are keyboard accessible.** Editable task and subtask prompts
  are focusable controls with accessible names; read-only prompts remain
  unchanged (#141; thanks @torialfaro and @aavykyy).
- **A branch of yours that holds a task's landing refuses that task's
  revert.** The refusal names the branch; delete it, or revert by hand, and
  the revert goes ahead. A review branch counts. Only your own branch reads as
  merged, and a failed git read refuses the revert rather than reading as
  nothing landed.
- **A run started on an earlier version refuses revert, and says why.** It
  has no record of what its merges carried, so a revert could remove work it
  still says landed; nothing is reverted, and the task row offers no Revert.
  Runs started from this version on keep the record.
- **Reverting a task that is not there names it.** It no longer says it
  "landed nothing". A workspace opened through a symlink, such as macOS's
  `/var`, is no longer called a repository above itself.
- **A merge conflict has one worker.** Stop did nothing on a stuck conflict,
  and two resolvers could be added with the task's own repair starting beside
  them. A repair that waits, for a usage limit say, now says so and can be
  stopped, a Stop or a load leaves the conflict waiting with its options, and
  a resolver left behind is skipped.
- **A loop carries on after you start a task by hand.** The rounds of a loop
  keep running, and a check started by hand is not stranded after a Stop. A
  loop ends with whatever ends its run: a discard, a clean-up, a Merge all
  that clears the run, or a lost lease.
- **Sealed runs can run Node, tests and builds.** The memory limit counted
  what a program reserves, which V8 does in gigabytes, so ordinary programs
  died. It now counts what is in use, and a run over it is ended with a note.
  On Linux a sealed run also reads `/etc/hosts`, since vitest stops at startup
  when `localhost` does not resolve; `localhost` is the run's own loopback.
- **A command stopped as it starts no longer outlives the stop.** A kill in
  the first moments of a sealed run could leave it going with nothing watching
  it, so with no time or memory limit: on Linux under bubblewrap, and on macOS
  with nothing left to end it at all. It now ends with its launcher on both, and
  so on Linux does an ordinary planner command, which had the same gap.
- **The sealed launcher reads no shell startup files.**
- **A planner turn waiting on agent detection says so.** It read as planning
  while it waited for the agents to be listed, which can take a while on a
  first launch; it now reads "Detecting coding agents…" in the terminal UI and
  VS Code, including in a VS Code chat opened during the wait.
- **A busy daemon with many sessions stays responsive.** Status updates are
  merged to about one a second and sent at once only when something waits on
  you, usage is saved on a timer, and task starts run eight at a time.
- **Saving that fails no longer leaves a half-finished control.** A load the
  disk refuses leaves the plan, its run and its lease as they were, and a Stop
  or close finishes and says so when its save is refused.
- **Failed tasks are listed before running ones** in the planner's view of
  the plan, and a wave of failures or checkpoints no longer sends the whole
  plan once for each task.
- **Tasks made manual, paused or retried while limits hold no longer strand a
  run.** An edit that makes a paused task manual ends its pause, a dead runner
  no longer leaves a Retry the run refuses, and autorun does not restart a run
  a usage limit held.

## [0.11.3] - 2026-10-29

### Fixed

- **Repository configuration introduced during a run waits for your consent.**
  A task landing that adds or edits configuration its runner loads at launch,
  such as `.mcp.json`, `.claude/settings.json`, `.claude/settings.local.json`,
  Claude Code's hooks, plugins and plugin manifests, OpenCode's project config,
  agent definitions, plugins and tools, and `.codex/`, no longer reaches a
  later task's launch on its own. The start that would read it is held and
  names each path; commit the configuration and start a new run whose base
  holds it, or remove it. Configuration already present when the run started,
  instruction files such as `CLAUDE.md` and `AGENTS.md`, and a worktree's own
  setup are not held.
- **A repository MCP server cannot take Ordewell's name.** A Claude Code change
  or ops task does not start when the directory it runs in declares a server
  named `ordewell` in `.mcp.json`, `.claude/settings.json` or
  `.claude/settings.local.json`. Claude Code does not document which of those
  wins against the server Ordewell passes, so the task could lose the route it
  reports completion through. Rename or remove that server to start the task.

## [0.11.2] - 2026-10-29

### Added

- **`/resume` opens the session browser in the planner chat.** It answers as
  an alias of `/sessions` in the terminal UI and VS Code, and is listed beside
  it in `/help` and the command suggestions. It loads a saved session; it does
  not restart a task (#139; thanks @Logic769).
- **A guide to how planners and runners get their models and credentials.**
  [docs/planners-and-runners.md](docs/planners-and-runners.md) explains where
  each one's models and keys come from, and where to see and change them, and
  the README links to it (#140; thanks @hskl18).

### Fixed

- **Claude Code offers the models you added to its own picker.** Entries in
  `modelPicker.options` of Claude Code's settings, such as a gateway's
  `gproxy/default`, now appear beside the discovered Claude models and can be
  picked for the planner and for tasks. As in Claude Code, a managed settings
  file's list replaces your own, and your own is read where the workspace's
  runners find it: under `CLAUDE_CONFIG_DIR`, else in `.claude` under the
  `HOME` (`USERPROFILE` on Windows) the workspace's environment sets. Each
  workspace one daemon serves reads its settings, and switches the planner,
  against its own account's models, even before any of them were listed; a
  model picked in one workspace is not handed to another whose account does
  not serve it. The planner's own local MCP servers and saved tool output come
  from that account too, and Codex and OpenCode list their models under the
  workspace's environment as well. A model Claude Code already lists keeps its own
  label and effort levels, and a missing or malformed file changes nothing.
  The files are read when Ordewell discovers Claude's models, so an edit made
  while Ordewell runs shows after a restart. Only a planner switch, or a
  settings read whose model only the catalog can place, waits for a runner to
  list its models; picking a model, saving a key or changing any other setting
  does not (#117).
- **Stopping a task whose runner is still connecting Ordewell's tools stops
  the runner at once.** It no longer finishes its wait, or respawns, after the
  task was stopped.
- **A task whose runner is still starting says so.** Until the runner reports
  Ordewell's tools connected, its row, its VS Code card and its task chat read
  "Connecting Ordewell's tools" instead of plain Running or Working, and
  "Connecting Ordewell's tools, retry" once the one respawn takes over. No
  prompt has been sent at that point, and nothing waits on an answer from you.
  The wait, the respawn and the hold after a second miss are unchanged (#117).
- **VS Code: a failed task has a Retry button.** It shows on the task's and
  the subtask's card once the run has ended as well as during it, beside
  Skip, in place of a Run Task that Ordewell refused on a failed task.
- **VS Code: the palette's Force Start, Skip, Retry and Cancel Task commands
  work.** Run from the Command Palette, they did nothing; they now ask which
  task, listing only the tasks the action applies to.
- **VS Code warns before a new plan stops a run.** `/new` now says that a run
  in progress is stopped, and Regenerate Plan asks first while a run is live.
- **VS Code: smaller fixes.** Clear All Tasks shows, and starts the next plan
  with, the run settings from your settings file instead of the cleared
  plan's. The palette's Toggle Runner keeps the last enabled runner on, as the
  chat's runner switches do. Save Session says when nothing was saved, and
  why. An error from a command typed after `/new`, such as `/fork`, now shows
  in the chat.
- **Claude Code's named usage limits resume tasks at reset.** Messages such
  as the five-hour limit are recognized as usage limits; when a reset time is
  available, the paused task resumes with its existing session and any kept worktree.
- **Task execution and landing are more reliable.** A runner silent from the
  start is now flagged as quiet, exited runners no longer leave the host waiting
  on pipes held by descendants, and overlapping starts, landings and conflict
  repairs keep their worktrees and holds until they are safe to release.
- **TUI session changes keep their own state.** Late replies and settings reads
  no longer leak into another session or overwrite newer settings. If a revived
  opening is refused, typed prompts return to the editor and the welcome screen
  restores its run settings.
- **Planner shell protections cover more Git and text commands.** Git reads use
  an allowlist; remote listings with URLs or expanded destinations are refused,
  and approval for a remote listing stays scoped to its command line. Unsafe
  file and environment reads through sed and awk, and writes through Git and
  sort, are also refused.
- **VS Code's Skip picker includes blocked tasks.** Regenerate Plan also asks
  before replacing an existing plan with tasks, including when no run is active.

### Changed

- **Windows onboarding is clearer.** The README distinguishes the extension's
  native support from the terminal UI, which has not been verified on native
  Windows, and documents the limits of Windows testing.
- **Refresh help describes what happens.** The CLI and TUI re-check runners and
  reread settings and cached models; refresh does not rediscover provider catalogs.

## [0.11.1] - 2026-10-27

### Changed

- **The VS Code Marketplace and Open VSX overview no longer opens with a
  session recording.** The listing leads with the written introduction.
- **No runtime code changed.** This release carries the version bump and the
  listing text.

## [0.11.0] - 2026-10-27

This release lets a plan do more than run coding agents in order.
A plan can now hold script tasks, check-and-fix loops and research tasks;
every task hands over a structured handoff; read-only tasks work the same on
every runner and can save a prototype as a patch. Ordewell shows your coding agents' account
limits, and an API planner compacts its own context.

### Upgrade notes

Before upgrading from 0.10.12:

- **New installations start in Guarded.** A settings file with no autonomy
  level used to mean Full. A level you saved, or set with
  `ORDEWELL_AUTONOMOUS_MODE`, is kept.
- **Run settings apply per open session.** Supervisor level, auto-merge at
  gates, autorun, retry limit and wake-up read budget start from
  `~/.ordewell/settings.json`. A change in `/settings` updates that session,
  including its active run, and saves the default for new or reopened sessions.
  Other open sessions keep their values, including for their next run. Autonomy
  (Full/Guarded), parallelism and the Planned-with trailer remain shared.
- **A read-only task is defined by Ordewell.** It can change files in its own
  throwaway worktree through sealed commands and lands nothing.
- **The planner's `submit_plan` and `edit_plan` apply as the call answers**,
  not when its reply ends, and the "Proposed" preview is gone.
- **The local daemon's per-control routes are replaced by one
  `POST /api/plans/:id/execute-command` route**, and the Merge and Split
  routes are gone. Hand-written daemon clients have to move.
- **A session is open in one host at a time**; a second VS Code window, CLI
  command or TUI that opens it is refused.
- **The VS Code setting `ordewell.researchEnabled` is gone.**

### Added

- **Sign in to a coding agent from the chat.** A signed-out Claude Code or
  Codex stays selectable and is flagged in the TUI welcome and planner picker,
  and on VS Code's Planner and Runners pills and first screen. The welcome
  lists each signed-out agent, with the active planner first. The TUI marks
  signed-out names in red; VS Code uses a red dot and a **Log in** segment on
  each pill. Each agent's login remains available after the chat starts. In
  the TUI, `/login` signs in the active planner and `/login <runner>` signs in another
  agent; VS Code's **Log in** opens that agent's integrated terminal. Both run
  the agent's own login with the workspace's environment and confirm its status
  afterwards, without changing the planner choice. A confirmed signed-out
  planner is refused before a turn is sent, with its login command in the
  message; task runners are not blocked by this preflight. Unknown status never
  blocks, including Codex setups using an API key or a custom provider whose
  login its status command cannot judge. OpenCode declares no status or login
  command and stays unflagged
  ([ADR-0052](docs/adr/routing/0052-a-signed-out-coding-agent-is-flagged-and-signs-in-from-the-chat.md)).
- **Account limits for your coding agents.** Ordewell reads what your Codex,
  Claude Code and OpenCode Go accounts have used of their plan's windows (five
  hours, a week, a month) from each runner's own account protocol, never from
  usage records. A Codex or Claude Code read starts a short-lived process
  that opens no session and sends no message. OpenCode Go is read from the
  login OpenCode would pay with, sent only to OpenCode's own quota addresses.
  Each read uses the workspace's environment, so a workspace that picks its own
  account shows that account. The planner footer shows a coding-agent
  planner's limits, and a task's footer shows only its runner's, in the order
  context, limits, cost, in the TUI and VS Code alike. Limits are read about once
  a minute while the window has focus, never saved, and never pause or resume
  work
  ([ADR-0051](docs/adr/platform/0051-opencode-go-limits-from-the-selected-login-read-in-place.md)).
- **An API planner compacts its own context.** An OpenAI, OpenRouter,
  OpenAI-compatible or Gemini planner targets a prompt budget of 90% of the
  model's known window, trimming older file reads first, then asking the same
  model to condense the conversation. The chat shows one "Context compacted
  automatically" block whose summary opens on demand. The original history is
  kept, including after a manual `/compact`. Automatic compaction needs a known
  model window; the context meter says when it is unavailable or turned off.
  With a known window, a call the provider still refuses as too long is
  compacted once more and sent again. If it still cannot fit, only the planner
  pauses, with your message kept and running tasks carrying on, until you
  choose Retry compaction (`/compact retry`, `ordewell compact retry`, or the button in
  VS Code) or Stop. `"plannerAutoCompaction": false` turns it off. A harness
  planner compacts its own context as before
  ([ADR-0002](docs/adr/planner/0002-planner-as-conversation-loop.md)).
- **The startup screen shows the repositories and branches tasks will use.**
  The TUI welcome and VS Code's first screen list each detected repository
  with its branch and commit, whether it has uncommitted changes, and whether
  code tasks will get isolated worktrees. The preview only reads, starts
  nothing, and is refreshed on focus and on a settings or workspace change.
- **"Completion received" as soon as a task reports.** A valid
  `task_complete` call marks the task at once in the TUI and VS Code while
  its attempt winds down. It is not a verdict: verdict, landing and dependents
  are unchanged
  ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md)).
- **Read-only tasks can read the web through Ordewell.** A read-only or
  research task gets Ordewell's `fetch` and `web_search`, decided by the
  planner's web-read policy without asking anyone, with a budget per attempt.
  A read that would need your approval is refused, and the task reports the
  gap. Each decision goes to the task's own log, not the planner chat
  ([ADR-0046](docs/adr/planner-envelope/0046-a-read-only-task-reads-natively-runs-sealed-and-lands-nothing.md)).
- **The TUI keeps the plan on screen below 70 columns.** It moves under the
  transcript, at the full width and above the composer, instead of
  disappearing; the transcript and the plan share the body by what each has to
  show. Scrolling, the page keys, the wheel and a mouse selection follow the
  pane they are over, and a copy never picks up the other pane's text.
- **A read-only task can hand off its prototype as a patch.** It calls
  `save_patch` and Ordewell saves its worktree changes as a patch beside the
  attempt log, named in its handoff. The result lists exclusions and size limits;
  saving requires an isolated worktree in a single repository and a working
  sandbox. A change task that depends on it applies the patch with `apply_patch`,
  a three-way merge that names any conflict for the task to resolve. The
  planner's `task_diff` and the TUI, VS Code and CLI show a saved patch, and the
  `explore` skill has explorers
  save theirs and the build task apply the chosen one
  ([ADR-0050](docs/adr/planner-envelope/0050-a-read-only-task-can-hand-off-its-prototype-as-a-patch.md)).
- **Task handoffs.** Every task leaves a short summary, with optional numbered
  findings, evidence and artifacts. Dependents receive whole findings within
  the prompt limit and can pull the rest with `read_task`, including earlier
  dependencies and previous attempts. A loop's check sees its own last handoff
  and its body's latest handoffs. Full reports stay in attempt logs; the TUI,
  VS Code, headless commands and planner run updates show the digest. Script
  and user tasks hand over too
  ([ADR-0047](docs/adr/supervision/0047-structured-task-handoffs.md)).
- **Script tasks.** A plan can hold a task with no runner and no model: a list
  of commands, run in order with no shell and stopping at the first that
  fails, or one script. Ordewell runs it where and when it runs an ops task: at
  the workspace root, behind a merge gate when it depends on change tasks, and
  never during Merge all. Its exit status is its verdict, and its log is each
  command, what it printed and how it exited. Every surface shows its body,
  read-only, in place of a prompt; only the planner writes it, and a retry
  runs it as written
  ([ADR-0035](docs/adr/supervision/0035-effects-are-consented-and-recorded.md)).
- **`run_script`: the planner can carry out a small effect in your turn.** A
  push, a tag or one setting on a cloud resource no longer takes a runner
  session. The planner adds a script task and starts it in one step, and hears
  its verdict and the tail of its output; a script still running after a
  minute reports back when it ends. In a user turn it asks for approval on a
  card showing the commands or script verbatim, unless the effect allowlist
  covers it or Full with autorun permits it on an approved plan. An unanswered
  or denied card leaves the task unapproved. A supervisor at Act may run one
  without asking; at Watch it can only suggest one.
- **The effect allowlist names script tasks that run without asking**
  (`ordewell.effectAllowlist`, elsewhere `ORDEWELL_EFFECT_ALLOW`). A rule is
  matched against the whole command, every word in order and flags included:
  `git push origin feature/*` covers `git push origin feature/login`, not the
  same push with `--force`. A script task runs unasked only when every one of
  its commands is covered; a shell script, or a program named by its path,
  never is. The planner allowlist's `!` exclusions still win. It is read from
  your user settings only, and has no built-in rules.
- **Check-and-fix loops.** A task can declare `loop: { body, maxRounds }`: it
  is the check, and the tasks of its body fix what it finds. Ordewell runs the
  rounds itself, with no planner turn in between: while the check fails with
  rounds left (3 unless the plan says otherwise, at most 10), the body runs
  again on the latest integrated work, given the check's latest report, then
  the check runs again. A pass ends the loop and skips what of the body it no
  longer needs. A check that fails its last round blocks its dependents, and
  the supervisor hears once how many rounds it ran. A loop picks up mid-round
  after a reload. Every surface draws a loop's rounds, and the planner plans
  one for work that repeats until it passes, such as a review and its fix
  ([ADR-0045](docs/adr/supervision/0045-a-check-repeats-with-its-fix-until-it-passes.md)).
- **Research tasks.** When the planner must decide something on what a
  read-only task finds, it marks that task as research, and its report comes
  back to the planner. Its end, passed, failed or blocked, opens a planner turn with the
  report at every supervisor level, Off included, and you can talk to the
  planner while it runs. Research tasks start without asking, the planner
  decides how many a message starts, and they run within the run's Parallel
  limit like any other task. Surfaces mark a research row and show its report in
  the run update that delivered it
  ([ADR-0037](docs/adr/supervision/0037-research-tasks-wake-the-planner.md)).
- **The planner chooses a strategy before it outlines a plan.** It first
  decides what kind of goal it has: a question it answers in its reply, with no
  plan; a small effect, as one script task; a build, planned as vertical
  slices; a failure to explain, reproduced first and investigated as competing
  hypotheses in parallel; or an open problem, explored one round at a time.
  Its instructions also say how to spend its own context: go deep on small
  sequential work, delegate independent or large pieces with a self-contained
  brief, and prefer evidence a test or an exit code can check.
- **Every planner turn tells the planner how full its context is and what
  remains of its budgets**: its task reads and its web reads. API and
  coding-agent planners get the same line, wake-up turns included.
- **Planner skills for a failure to explain and an open problem.** `diagnose`
  reproduces a failure first, tests competing hypotheses as parallel research
  tasks, decides from the evidence, then plans the fix inside a loop checked by
  the reproduction. `explore` plans one round of deliberately different research
  tasks, tries to break each promising claim, and extends the plan as reports
  come back. The planner loads either itself when the goal fits, and you can
  type `/diagnose` or `/explore`.
- **Sealed runs.** Where the planner's sandbox runs, a command its command
  rules would refuse without asking (a loop over files, a here-document, a few
  lines of Python over a command's output) runs sealed instead: the workspace
  read-only, no home directory, no network, none of your credentials, and
  limits on processes, memory and time. A planner can also ask for one with
  `sealed: true` on `bash` or `run_command`, and research subagents run sealed
  what they would have had to ask about. An allowlist exclusion and a command
  you denied are still refused, and the research timeline marks a sealed step.
  Without a sandbox, refusals stay as they were, and the planner's one notice
  says why. A sealed run that reaches its time limit says so
  ([ADR-0036](docs/adr/planner-envelope/0036-the-planners-shell-sealed-runs-and-native-opt-in.md)).
- **A coding-agent planner can use its own shell, if you opt in.** With
  `ordewell.plannerNativeShell` (elsewhere `ORDEWELL_PLANNER_NATIVE_SHELL`),
  off by default, a Claude Code or OpenCode 2.x planner on macOS keeps its own
  shell beside `run_command`. Every command it runs goes through Ordewell's
  launcher in the sealed profile with the network: the workspace read-only,
  writes confined to a scratch folder, your keychain and credential files out
  of reach, and this machine's own services refused. It is offered only on the
  versions checked live, Claude Code 2.1.304–2.1.x and OpenCode 2.0.32–2.0.x;
  other versions, OpenCode 1.x and Linux keep `run_command` alone, and a
  notice says why. Codex already has its own shell. A workspace cannot set it.
- **A daily version check, off with one variable.** Once a day Ordewell asks
  `https://ordewell.ai/api/v1/ping` whether a newer version is out, and shows
  one line when it is. The request carries two things: the version you run and
  a random install ID, kept in `~/.ordewell/version-check.json` and shared by
  the CLI and the VS Code extension. The ID is replaced every 30 days. Nothing
  else is sent: no code, prompts, paths, file names or account details, though
  ordewell.ai sees the IP address of any request, which the notice says too.
  The first start on a machine shows a notice and sends nothing. To turn it
  off, set `ORDEWELL_NO_VERSION_CHECK=1` or `DO_NOT_TRACK=1`; off, Ordewell
  shows no notice, creates no ID and sends no request. The VS Code extension
  also follows VS Code's telemetry setting
  ([ADR-0048](docs/adr/platform/0048-a-daily-version-check-with-a-notice-first-and-one-install-per-machine.md)).
- **Real commit messages.** A change task can state a `commit` (a subject and
  a short body) in its `task_complete` call, and the commits Ordewell writes to
  land it use that message in place of git's default `Merge branch 'ordewell/…'`.
  Without one, the task title stands in. The handoff summary then stops
  repeating what changed, and handoffs on every surface show the commit
  ([ADR-0013](docs/adr/isolation/0013-worktree-isolation.md),
  [ADR-0047](docs/adr/supervision/0047-structured-task-handoffs.md)).
- **A `Planned-with: Ordewell` trailer on the commits Ordewell writes.** It is
  on by default and is a git trailer `git interpret-trailers` reads. Commits a
  coding agent made itself are not changed. Turn it off with
  `ordewell trailer off` or `"plannedWithTrailer": false` in `settings.json`; it
  is not a row in the settings panels
  ([ADR-0030](docs/adr/supervision/0030-global-run-settings.md)).
- **Installed coding agents that are switched off show in the VS Code Runners
  block.** Clicking one saves it in the shared enabled-runner list, so the
  planner can use it on the next turn, including in an existing conversation.

### Changed

- **Run settings follow the session on screen.** The TUI's `/settings` and
  VS Code's Run block show and change that session's values. Changes apply at
  once and become the saved defaults, without changing other open sessions.
  Headless settings commands and file edits change the defaults for sessions
  opened afterwards. Reopening a session reads those defaults again. Autonomy and Parallel tasks
  still apply across sessions, and the Planned-with setting is read at each
  commit ([ADR-0030](docs/adr/supervision/0030-global-run-settings.md)).
- **The first screen explains plan approval and autorun.** VS Code groups the
  repository preview in its own card and shows whether a submitted plan will
  wait for approval or start automatically. Settings has a clearer open state,
  and the startup view and login controls support light themes.
- **New installations start in Guarded autonomy.** A settings file with no
  level fell back to Full; the default is now Guarded in core, the TUI and the
  planner's mode choices, so a planned task gets its runner's safe mode and a
  planner request the allowlist does not cover asks you. A saved or
  environment-selected level is kept
  ([ADR-0001](docs/adr/routing/0001-autonomous-mode-resolution.md),
  [ADR-0030](docs/adr/supervision/0030-global-run-settings.md)).
- **A planner's `submit_plan` and `edit_plan` apply as the call answers.**
  The plan, the saved session and every surface show the change while the
  planner is still replying, and the answer names the tasks it added, with
  their ids and the handles the planner gave them, so it can read or start
  them in the same reply. Each `edit_plan` call applies whole or not at all,
  on its own; a later refused call leaves earlier ones in place. A change
  stays if the reply is then stopped, fails or hits a usage limit, and the
  message that asked for it is not sent again. The "Proposed: lands when this
  reply ends" preview in the TUI and VS Code is gone, and a start asked for
  after an edit runs the task as edited without waiting for the reply to end
  ([ADR-0022](docs/adr/runners/0022-ordewell-mcp-server.md)).
- **Merge and Split are planner requests, not task-card buttons.** VS Code's
  task cards no longer carry the Merge/Split controls, `Session` and the daemon
  no longer expose the matching request methods and routes, and the planner
  applies the edit when you ask for it in chat.
- **A read-only task is defined by Ordewell, the same on every runner.** It
  keeps its runner's own read and search tools, and its shell is Ordewell's
  `run_command`: what the planner would have to ask about runs sealed, with the
  task's own worktree writable and nobody asked, so a review can run the test
  suite or try a fix, and a sealed command may run for ten minutes. It lands
  nothing: its worktree is thrown away when it ends, and its `task_complete`
  report is its result. A Claude Code read-only task runs its assigned model,
  not the one plan mode pinned
  ([ADR-0046](docs/adr/planner-envelope/0046-a-read-only-task-reads-natively-runs-sealed-and-lands-nothing.md)).
- **A runner that cannot connect to Ordewell's tools holds its task instead
  of failing it.** A runner is given longer to connect on a busy machine, and
  if it still cannot, the task is put on hold to start again and its
  dependents are not blocked. Every hold now says why: the TUI's plan row and
  `ordewell status` read "on hold: …", and VS Code shows the reason on the
  task's status badge.
- **The TUI repaints only the rows that changed, and paints at a capped
  rate.** A long command output streaming into a task's pane no longer stalls
  it; very large outputs, diffs and messages show their head and say how much
  is not shown.
- **The planner chooses between its own agents and a research task by what the
  result is, not by how long it will take.** A conclusion it needs this turn
  stays in the turn. Evidence that needs a worktree, another runner's
  judgement, your eye or that a later task acts on is a task of its own, which
  the later task depends on, and its findings reach that task in its handoff.
  It is marked as research only when the planner must decide something on its
  report. A search that takes rounds is the `explore` skill
  ([ADR-0037](docs/adr/supervision/0037-research-tasks-wake-the-planner.md)).
- **The planner tells evidence from orientation by the brief.** If the finding
  a later task acts on would end up in its brief, it is evidence: a task of its
  own that the later task depends on and reads, instead of being re-typed. A
  first plan may be research tasks alone when the plan cannot be outlined
  without them. The `explore` skill can have several read-only explorers try
  different approaches against one check fixed beforehand, and one judge task
  recommend one when several pass
  ([ADR-0037](docs/adr/supervision/0037-research-tasks-wake-the-planner.md)).
- **The planner is sent its plan whole once, then only what changed.** A later
  turn carries the tasks added or changed, the tasks removed and what runs now.
  The whole plan goes again after a reorder, a reset or compaction, or a turn
  that did not land
  ([ADR-0012](docs/adr/planner/0012-the-task-query-read-channel.md)).
- **A session is open in one host at a time.** A second host, whether another
  VS Code window, a CLI command or a TUI, that opens a session another host
  holds is refused with the holder named, instead of both continuing its run
  and removing each other's live worktrees. The session is taken over once the
  holder and the runners it started are gone
  ([ADR-0049](docs/adr/isolation/0049-a-session-has-one-live-host.md)).
- **The supervisor at Act answers a task's checkpoint** with
  `answer_checkpoint`, approving or rejecting with a reason. A checkpoint that
  asks about an irreversible or outward effect still goes to you, and a refusal
  now says who has to answer it: the supervisor, or you in your own turn
  ([ADR-0029](docs/adr/supervision/0029-the-supervisor.md)).
- **The planner's `run_plan` joins a run under way.** A plan whose tasks the
  planner started one by one can be made the plan's run, so their dependents
  start; the join approves nothing, Guarded still asks you first, and an
  unapproved plan is refused with that reason
  ([ADR-0035](docs/adr/supervision/0035-effects-are-consented-and-recorded.md)).
- **A start a Stop withdrew no longer answers success.** A Run, Force start,
  `run_plan`, `approve_review`, a retry or a continue that began a start a Stop
  then withdrew is refused, instead of answering done while the task stayed
  pending.
- **The chat's approval cards, the plan markers and the handoff preview use the
  same words on both surfaces.** The plan marker reads
  `Plan generated · 3 tasks`, and a handoff preview names its findings count,
  severity, commit and the first line of the summary.
- **The local daemon's per-control routes are replaced by one execution
  route.** The TUI and CLI send task controls, run verbs and task messages
  through `POST /api/plans/:id/execute-command`; VS Code calls the same core
  command interface directly. Hand-written clients of the old per-control
  routes have to move to the new route
  ([ADR-0006](docs/adr/surfaces/0006-tui-pure-core-thin-driver.md)).
- **Marking a task complete or not done is deliberate.** Mark complete and
  Mark not done on an AI or script task are refused while a run could still
  advance it, and once it is stopped they ask you to confirm, on every
  surface. In VS Code a task's status circle only shows its status, and the
  mark is at the bottom of the task's details.
- **A queued task can be edited in VS Code while others run.** A task that
  has not started keeps its runner, model, effort, mode, prompt, dependency,
  skill and ops editors during a run, and an edit that races the task's start
  is refused.
- **A task's chat exists once an attempt has started.** A task that never ran
  or was marked by hand offers no empty chat, a started chat survives
  failure, cancel and reload, and VS Code's Open log is now Open chat.
- **Starting the plan shows at once.** VS Code's Execute Plan reads
  Starting… before the host answers and becomes Stop when a task starts, a
  second start is folded into the first, and the TUI's `E` and `/run` follow
  the run's state the same way.
- **VS Code keeps the planner's activity visible for the whole turn**,
  including while it streams its thinking.
- **Planner edits can no longer put new work on a runner you switched off.**
  A task an edit leaves on a switched-off runner stays as it is.
- **The planner plans a loop only for an explicit iterate-until goal or a
  named acceptance gate**, and says why in its outline; routine validation is
  an ordinary task
  ([ADR-0045](docs/adr/supervision/0045-a-check-repeats-with-its-fix-until-it-passes.md)).
- **Supervisor reads left the settings panels.** The supervisor's wake-up
  read budget is no longer a row in the TUI's `/settings` or VS Code's Run
  block; set it with `ordewell supervisor reads <n>` or in `settings.json`. A
  value you saved is kept
  ([ADR-0030](docs/adr/supervision/0030-global-run-settings.md)).
- **The VS Code `ordewell.researchEnabled` setting is gone.** It never changed
  what the extension did. The `ORDEWELL_RESEARCH_ENABLED` variable is
  unchanged.
- **Contributors:** the terminal UI's stepper says what a saved step does next
  instead of encoding it in a sentinel index (#123; thanks @haltingstate).

### Security

- **The planner's shell runs in an OS sandbox on macOS and Linux.** Every
  command a planner runs, through `bash`, a research subagent or
  `run_command`, can write nothing outside a scratch directory of its
  session, and one that runs without asking has no network. The command rules
  are unchanged. Where no sandbox can start (Windows, a Linux host without
  bubblewrap or with user namespaces restricted), commands run as before and
  the planner says so once per session, with the fix
  ([ADR-0011](docs/adr/planner-envelope/0011-sandboxing-the-planners-shell.md)).
- **A read-only task can no longer write outside the sandbox.** Its runner's
  own edit, write and shell tools are withheld on Claude Code, Codex and
  OpenCode alike, so every write it makes is a sealed command's; before, Claude
  Code's plan mode could write its plan file outside the workspace. Its
  runner's own web fetch and search are refused; its only web reads are
  Ordewell's `fetch` and `web_search`, under the planner's web-read policy.
- **Once a read-only task has run a command sealed, all its later commands run
  sealed too**, allowlisted ones included, with no network. A sealed run can
  rewrite a script or config file in the task's worktree, such as the `test`
  script an allowlisted `npm test` runs, and that command would otherwise have
  run it with the network and your files readable
  ([ADR-0046](docs/adr/planner-envelope/0046-a-read-only-task-reads-natively-runs-sealed-and-lands-nothing.md)).
- **A read-only task's sealed runs cannot plant a git repository for later git
  to load.** A sealed run can write the task's worktree, or each worktree in a
  repo group, but not the worktree root itself or its `.git`: on macOS Seatbelt
  denies renaming or removing the root and any write to the `.git`, and on
  Linux the worktree mount refuses a rename while the `.git` is bound
  read-only. In a repo group the task workspace root, where the group's runner
  starts its git, is not persistently writable: a write is refused where the
  root is bound read-only, and under bubblewrap's throwaway overlay one may
  succeed only into the layer discarded with the run. Every `.git` entry the
  checkout brought, such as a submodule's file or a vendored repository, is
  held still the same way and checked after each run for a changed identity,
  content or hooks. On macOS a sealed run also cannot create a `.git` anywhere
  in what it may write. A `.git` that was not there before the task's first
  sealed run is removed after every run; one that cannot be removed, or one the
  checkout brought that changed, stops that task's shell. These checks keep
  git outside the sandbox from loading a repository planted or armed by the
  sealed run. For a read-only task, `task_diff` reads its saved patch instead
  of inspecting the live worktree
  ([ADR-0046](docs/adr/planner-envelope/0046-a-read-only-task-reads-natively-runs-sealed-and-lands-nothing.md)).
- **Consent to a script task is consent to what it runs.** An edit that
  changes an approved script task's commands, script or time limit, or turns
  it into another type of task, takes it out of the approved set. Autorun in
  Guarded approves a script task only when the effect allowlist covers it;
  a denied or unanswered card leaves it unapproved.
- **The planner's shell closes three more escapes from its command rules.** A
  `git branch` or `git tag` whose `-f`, `-m` or `-C` swallowed the ref name no
  longer passes as a read, a glob such as `.?` that expands to `..` no longer
  reads outside the workspace, and a `jq` or `yq` program that reads `$ENV` or
  loads a module is refused or asks
  ([ADR-0008](docs/adr/planner-envelope/0008-planner-exploration-envelope.md)).
- **`ORDEWELL_AUTONOMOUS_MODE` can no longer raise your autonomy by accident.**
  Only `true`, `1`, `false`, `0` and the level names count; `off`, a typo or an
  unknown word no longer reads as Full.

### Fixed

- **Planner turns in the CLI and TUI are no longer cut off by the HTTP
  client's five-second idle socket timer.** Planner requests wait for the turn
  unless `ORDEWELL_HTTP_TIMEOUT_MS` sets an explicit timeout.
- **TUI selection and Escape follow the focused area.** Dragging across the
  composer selects its full width instead of stopping at a pane boundary.
  Escape backs out of an open plan editor or task details on the focused side
  before leaving the task chat.
- **A planner keeps Ordewell's plan tools for the whole conversation.** The
  attach is checked before every turn, not only when the agent starts: one whose
  running process lost its connection is restarted once on a fresh credential,
  its conversation resumed, instead of replying `No tool named … is currently
  available` and promising plan edits it cannot make
  ([ADR-0025](docs/adr/runners/0025-structured-only-runners.md)). A turn that
  still cannot attach says so and sends nothing.
- **Copying selected chat text works again in VS Code 1.143.** Cmd+C, Ctrl+C
  and context-menu Copy of text selected with the mouse in the planner
  conversation or the `Planner ctx` footer copied nothing once the composer had
  been focused, because VS Code moved focus back to the composer before
  copying. The selection now keeps focus, and is copied.
- **A supervisor's `merge_all` after a run that merged itself is a quiet
  no-op.** The run update says whether landed work is already merged, and a
  supervisor woken after the automatic Merge all no longer shows a refusal in
  the timeline, across restarts too
  ([ADR-0029](docs/adr/supervision/0029-the-supervisor.md)).
- **A supervisor at Act can start the task it just added.** Its `run_task`,
  fresh `retry_task` or `run_plan` in the reply whose edit adds the task now
  waits for the edit and then starts it, as the planner's start does in your
  turn, instead of being refused and left for you to click. Below Act it is
  still refused
  ([ADR-0029](docs/adr/supervision/0029-the-supervisor.md)).
- **Starting the plan no longer runs a task you stopped.** A task held by a
  stop, or by taking its completion back, stays held when the plan is started
  again, after Stop of the whole run, and when the plan is edited; only a retry
  or a force start runs it
  ([ADR-0034](docs/adr/supervision/0034-a-failed-task-blocks-only-its-dependents.md)).
- **A usage limit that pauses a task no longer closes the run.** Whether the
  limit ends the runner's turn, fails it or refuses the start, the task records
  no verdict and waits for its reset, and the run stays open until then. A
  retry or skip while it waits keeps the run held rather than closing it as
  finished
  ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md), U1).
- **A task at a checkpoint or waiting for input keeps that wait through an
  edit or a plan the planner reshapes.** Its runner is still live, so the plan
  no longer carries it over as pending and runs its work twice.
- **A control is refused while Mark complete is landing a task**, since
  stopping or retrying it would end the attempt whose work is being merged.
- **A conflict repair owed with every slot busy starts when one frees** instead
  of waiting for another event.
- **Ordewell's own git checks now see new files.** A
  `status.showUntrackedFiles=no` in your git config made a worktree that held
  only new files read as empty and be removed unkept; Ordewell asks git for
  untracked files itself. Merge all also checks the untracked and staged files
  its merge would write over, besides overlapping tracked edits, so it no
  longer starts a merge that leaves a half-merge in a tree holding your work.
  A merge or a landing that fails says what git said.
- **Clearing up never deletes landed work.** A run's integration branches and
  worktrees go only where your checked-out branch already contains the work, so
  a retry that dropped a task's record no longer takes the branch holding its
  landed work with it
  ([ADR-0013](docs/adr/isolation/0013-worktree-isolation.md)).
- **A stale worktree registration no longer blocks re-creating a task's
  worktree.** Preparing a task prunes what no run record names, keeps any work
  it finds on an `ordewell-preserved/…` branch, and never removes another
  task's worktree. A prepare that fails after it replaced an attempt says where
  that attempt's work was kept
  ([ADR-0013](docs/adr/isolation/0013-worktree-isolation.md)).
- **A planner goal that is refused no longer wipes the plan it was holding**,
  and a Stop while the planner condenses its context reads as a stopped turn
  rather than a refusal.
- **A plan is checked against the runners enabled at the time**, both when the
  planner submits it and when it lands, so a plan is no longer accepted with a
  runner you had switched off while it planned.
- **A VS Code Runners pill click is saved.** Switching a runner off or on in
  the chat header saves it in the enabled runners every surface shares, so the
  planner stops offering it on the next turn and on supervisor wake-ups.
- **A chat reloaded after the planner answered no longer keeps an old message
  marked as waiting.**
- **A task log's header shows the attempt on screen.** Its usage is that
  attempt's, with the task total beneath it, its `/` commands come from that
  attempt, and a skipped task's reason and a live turn read the same in the
  terminal and in VS Code.
- **A planner reply lost in transit no longer drops the session.** A timeout or
  a reset on a turn that is still running keeps the session and the queued
  messages; the next reply continues the same conversation, and a reconnected
  terminal reads the session back for the turn's end.
- **A `task_complete` call that is refused says what arrived.** Every bounded
  field names its received length and its limit, and tool-call markup leaked
  into the summary is named so the runner can resend each argument.
- **A coding-agent planner that exits before it answers reports its own
  words**, instead of being respawned and then failing as an MCP attach error.
- **An OpenCode command turn survives a POST whose socket died.** Requests
  carry a deadline, so one that never answers fails instead of hanging, and an
  interrupt is decided by the runner's own end, so the abort error OpenCode
  raises for it is not shown as a failure.
- **An OpenCode 2.x planner keeps its Ordewell tools after an hour idle.** The
  tools used to come back behind code mode, out of the planner's reach, until
  a later turn could not call one
  ([ADR-0022](docs/adr/runners/0022-ordewell-mcp-server.md)).
- **A crash mid-save cannot erase the only copy of a session or a plan.** Saves
  are written beside the file and renamed into place, and a session file that
  will not read is moved aside with its bytes kept rather than skipped
  silently.
- **A settings file that will not parse is kept aside instead of reset.** A
  read error no longer marks a healthy session corrupt, a hand-edited model
  allowlist written as one string no longer fails every planner turn, a
  read-only home no longer breaks skill reads, and a settings watcher error no
  longer takes the host down.
- **A plan change that withdraws a task's approval now says so.** The approval
  record is checked on each plan change, so a task the planner unapproves is
  announced as a plan update and a status instead of changing silently at the
  next save.
- **Stop ends a Gemini turn.**
- **`ordewell stop` checks the daemon's PID against the server before it
  signals**, so a stale PID file cannot kill an unrelated process. A daemon
  writes and removes its own PID file.
- **A refused daemon call no longer reads as success** in a CLI command, and a
  request body over the daemon's limit is refused with its reason.
- **`add-task --depends-on` resolves order numbers and titles**, and refuses one
  that names no task instead of adding a task that can start beside the one it
  should wait for. `ordewell setup` stores a key under the variable it came
  from, so a bare `OPENAI_API_KEY` is not saved as an OpenRouter key.
- **The TUI keeps its colours at narrow widths and your place while you
  copy.** A cut line no longer drops its colour, and a copy notice no longer
  moves a transcript you have scrolled back.
- **A Gemini planner's failed call no longer breaks its conversation.** The
  planner keeps its own history, so a failed call no longer drops the tool
  results Gemini needs paired with their calls.
- **The terminal's keys work in terminals that send kitty's codepoints.** A
  wrapped line keeps its colours and never splits an escape sequence, the
  composer scrolls around the caret instead of hiding it, and `NO_COLOR` keeps
  the caret, since inverse video marks a position rather than a colour.
- **An idle terminal keeps following its session.** A dropped stream is retried
  with a backoff, so a run the daemon starts on its own still shows, and a turn
  whose end was missed settles when the stream is back.
- **The CLI starts on every Node version its engines promise.** Its ESM-only
  width library is bundled, so Node 20.0 to 20.18 no longer fails before
  reading its arguments.
- **The npm packages and the VSIX ship NOTICE, AUTHORS.md and the third-party
  licences** of the code they bundle.
- **A script task and a manual task no longer show a runner they do not have.**
  The terminal's plan row and task header, the plan the planner reads, a task's
  prompt plan map and the `task-runner`, `task-model`, `task-effort` and
  `task-mode` commands (and their `/` forms) read a task's runner only for an
  AI task, and refuse the others instead of sending an edit nothing applies.
- **A script task's whole output is kept.** Its log still holds only the ends
  of a long output, which lost the failing package of a command such as
  `npm run ci`; the attempt's complete output is now saved in a file beside the
  log, and the verdict and the handoff name it
  ([ADR-0035](docs/adr/supervision/0035-effects-are-consented-and-recorded.md)).

## [0.10.12] - 2026-10-22

### Fixed

- **A forced message no longer discards a completion before it is read.** If
  the user sends now and then takes the message back, or the turn fails before
  the runner reads it, the task's `task_complete` report still counts. A forced
  message that is read, or that opens the next turn, still replaces the report.
- **A completion still wins over the exit verdict when a `message_undelivered`
  listener sends a reply.** The session now treats its exit as final before
  releasing the queue, so a reply queued from that notice cannot hold the
  report behind the exit.

## [0.10.11] - 2026-10-22

### Changed

- **The TUI and VS Code set run settings and planner steps in one place each.**
  `/settings` covers autonomy, supervisor, merging, autorun and parallel tasks;
  `/planner` covers harness, model and effort. The one-value slash commands
  (`/auto`, `/supervisor`, `/automerge`, `/autorun`, `/parallel`, `/model`,
  `/planner-effort`) are gone from both, and the VS Code "Set Parallel Tasks"
  palette command with them. The headless CLI keeps `ordewell auto`,
  `supervisor`, `automerge`, `autorun`, `parallel`, `model` and
  `planner-effort` for scripts, and `ordewell --help` marks them as such.
- **The VS Code Marketplace listing is rewritten**, and the README states the
  approval promise in its opening paragraph and links the first-run Discussion.

### Fixed

- **A task that reports `task_complete` now shows that call as a success, not a
  rejection.** Ordewell used to interrupt the open turn the moment the report
  landed, before the tool reply reached the runner, so Claude Code recorded
  "The user doesn't want to proceed with this tool use" as the task's last
  call. The report is now held until that turn closes, or until the same
  interrupt grace runs out, so the tool reply reaches the runner before the
  verdict stops it.

## [0.10.10] - 2026-10-19

### Added

- **Every surface shows the same usage line: context and cost only**, such as
  `ctx 61k (6%) · ≈$7.89`. The TUI, the status command and the VS Code panel
  word it from one place in core. On a subscription the cost reads
  `API-equivalent`, since nothing is billed per token, and an estimate a
  runner makes itself is marked as one. The Tasks total names the runners
  that report no cost, once one of their attempts has ended having reported
  usage, so a missing figure is never mistaken for zero.
- **Claude Code task attempts record the cost and context window their runner
  reports**, so they count in the Tasks total like Codex and OpenCode attempts.
- **The context meter shows the main model's real context from its first
  call**, not a sum across the calls of a turn or the side calls of
  subagents.

### Changed

- **A task's runner is stopped as soon as it reports completion.** Its closing
  message after `task_complete` is cut short; the task's output is the summary
  in that call. What the runner reports while it stops is still counted.
- **Compaction's size line uses the same token wording as the usage line** in
  the TUI and in VS Code (`25k → 3.6k tokens`).

### Fixed

- **Claude Code's counted cost stays right after a crash result and after
  `/clear`.** A resumed session that reports less than was already counted
  never lowers the count.
- **Each cost is counted once.** Fixes from two review rounds cover costs that
  were counted twice, dropped, or lost when a runner was stopped, restarted or
  continued.
- **The cost of the planner's own `/compact` summary turn is counted**,
  whether the compaction succeeds or fails. It moves no context meter.
- **The Tasks total no longer says a runner reports no cost while its first
  attempt is still running.**

## [0.10.9] - 2026-10-19

### Fixed

- **Release completion waits for the top-level `ordewell` package to resolve
  on npm**, as it already does for the packages it depends on.
- **Reloading VS Code keeps working under the same session.** A window reload
  used to start a second session file, which later reopened with completed
  tasks shown as not done. The session's identity is now saved with the
  workspace state and restored on reload. Sessions forked by earlier reloads
  stay as separate entries in session history, the newest file holding the
  run's latest state; nothing under `.ordewell/` is deleted.
- **A loaded session no longer offers Merge all for work already merged.**
  Loading a saved session now asks git again which of its work is in your
  branch. Merge all lists only what is still unmerged, work whose integration
  branch is gone counts as merged, and a finished run whose work is all merged
  is cleaned up. A run with kept, conflicted or failed work is left alone.
  Nothing starts as part of the check.
- **A run that starts while a loaded session's merged run is being cleaned up
  keeps its isolation** instead of silently falling back to the shared
  workspace.
- **A coding-agent planner whose process ended between turns is restarted on
  your next message** instead of answering "The claude-code planner exited with
  code 143." The planner resumes its own conversation. If the runner can no
  longer resume it (Claude Code refuses, or Codex or OpenCode would start an
  empty session), you are asked to send the message again and the planner
  picks the conversation up from its transcript.
- **The VS Code chat's stop button stops only the planner.** With an empty
  composer it appears while the planner is working; while tasks run and the
  planner is idle it is the inert send arrow, and **Stop run** in the plan
  pane halts the tasks.
- **Reloading VS Code after a crash mid-run no longer reverts finished
  tasks.** A restore snapshot older than the saved session no longer
  overwrites it.

### Changed

- **The Open log button on a task header spans the title and assignment
  lines** and is never overlapped by them. In a narrow panel the title and the
  runner, model and effort line are clipped before they reach it.
- **A running task's check ring shows a sweeping progress arc** in the VS Code
  chat instead of a faint glow. With reduced motion it is a still ring with a
  dot.

## [0.10.8] - 2026-10-18

### Fixed

- **The VS Code extension now ships its changelog**, including release notes
  for the saved-session loading fix.

## [0.10.7] - 2026-10-18

### Fixed

- **Loading a saved session stays idle until you ask it to continue.** Opening
  session history or reloading VS Code no longer replays unanswered planner
  messages, wakes the supervisor or restarts tasks at a saved usage-limit
  reset. Unanswered messages are preserved for your next message, and paused
  tasks wait for an explicit resume, even with autorun enabled.

## [0.10.6] - 2026-10-18

### Changed

- **VS Code task cards give the title the full row.** The runner, model and
  effort sit under it with **Open log** beside them, and the row below the card
  starts where the title does: dependencies, then the status, then Merge and
  Split, with the remove button after them.
- **A task's status reads as one badge after its dependencies.** The dot beside
  it is gone. A long skip or block reason is cut to that row, and a click (or
  Enter) unfolds the whole of it and folds it back.
- **A failed task's ring is red and a skipped one is dotted,** instead of the
  same empty ring as a task still to do.
- **The collapsed Run settings show their summary on the Run line,**
  right-aligned, instead of on a line of their own.
- **Every task control you press is kept in the timeline, and every surface
  sends it through the same checked path.** Resume now and Don't resume, Force
  start, Mark complete and Mark not done, Interrupt, a checkpoint answer, a
  request's Allow or Deny, approving the plan's review, Merge all, and sending,
  forcing or taking back a task message are recorded with a line worded for
  you, and a refusal is the same line in the terminal UI, VS Code and
  `ordewell`: the `ordewell` commands `mark-complete`, `uncomplete`, `skip`,
  `run-task`, `force-start`, `retry`, `cancel`, `continue`, `checkpoint`,
  `stop`, `run` and `approve` print it, the commands that take a task name it
  by id, `#order`, title or a unique id prefix, and the CLI reads no plan
  first. VS Code sends each control the same way, a Deny with a note included,
  and shows its reason when it is refused; the chat no longer writes its own
  "cancelled", "skipped", "marked complete" or "Execution stopped." beside the
  timeline's line. Stop with nothing running records nothing, Mark complete of
  a task already complete and Mark not done of one that is not say why, and a
  message already delivered or a resume nobody scheduled shows the refusal
  ([ADR-0029](docs/adr/supervision/0029-the-supervisor.md)).
- **Whether a task can start is one decision, and the planner is shown its
  answer.** The scheduler, a force start, Retry, Continue, the command
  refusals, a task's merge gate and the planner's view of the plan read the
  same rule, so the reasons cannot drift between paths. Force start and
  Continue run the task as it is when they start, so an edit made while the
  run was opening is no longer lost, and a force start waits for a dependency
  an edit added meanwhile. A queued force start waits for the planner's turn
  to end. A force start that waited for its dependencies no longer starts past
  a merge gate nobody confirmed: it waits for Merge all, or another force
  start, and says so, and a failed ops task reports its merge gate so starting
  it asks first; a gated Run you confirm from the CLI starts as a force start,
  since a plain Run cannot pass a gate. Merging automatically at a gate is not
  run for an ops task you have not approved. Marking a task complete while it
  starts no longer puts it back to not started or starts it again, a task with
  no prompt cannot be started, and hand-added tasks follow the plan's rules
  ([ADR-0034](docs/adr/supervision/0034-a-failed-task-blocks-only-its-dependents.md)).
- **Dependencies work across the whole plan, subtasks included, and the
  planner and your edits follow the same rules.** A dependency must exist and
  cannot name the task itself, an ancestor or a descendant, or form a cycle;
  depending on a later task is allowed when it is valid. Dependency pickers
  keep the choices outside the list they show, removing a parent detaches
  dependencies on its descendants and releases their runners, and a whole-plan
  rewrite no longer loses a task's skip reason. A planner's removal is refused
  while any task in the removed subtree is running or complete, not only the
  named one. `ordewell task-deps` lists every dependency a task has, the daemon
  resolves a unique id prefix for checkpoints and merge gates as the CLI and
  terminal UI do, and the terminal UI's task commands and its approval and
  checkpoint notices name tasks by their dotted reference.
- **A task moved to another runner gets a model that runner can run.** A move
  by the planner or by hand, and the parts of a split or merge, land on a
  model the new runner offers; a submitted task paired with another runner's
  model gets its runner's model; the planner is told about every swap, and one
  you did not ask for, such as an allowlist replacement, shows a notice. When
  a model changes, its thinking effort moves to the nearest level the new
  model offers, everywhere: the TUI and VS Code pickers, `ordewell
  task-model` and allowlist swaps (it used to be dropped). Direct edits can no
  longer set a task's status, verdict or subtasks, an edit that would put an
  ops task on a read-only mode is refused, a manual task turned into an AI
  task gets a proper mode and model, a runner change sent with other fields
  lands as one save, and editing or adding a task with a runner that does not
  exist is refused
  ([ADR-0003](docs/adr/routing/0003-per-runner-model-allowlist.md),
  [ADR-0001](docs/adr/routing/0001-autonomous-mode-resolution.md)).
- **A planner turn that fails, hits the planner's usage limit or is abandoned
  leaves nothing behind.** Its message, the skills the planner loads and its
  research subagents are written only by the save that settles the turn, even
  when the session was saved while it ran (a task finishing, a settings
  change, VS Code's Execute). A failed
  turn's skill bodies are no longer replayed to the planner later, loading
  another session while the planner researches no longer drops the old
  session's research into the new one, and pressing Execute during a reply no
  longer rolls back the planner's token totals
  ([ADR-0029](docs/adr/supervision/0029-the-supervisor.md)).
- **A surface drops the run's marks and cards only when the Session says the
  run is closed.** A Merge all during a run, or an automatic merge at a gate,
  no longer wipes the Branch and Worktree detail or the resolve-conflict key
  in the terminal UI or VS Code; they clear when a Merge all left nothing to
  hand over, or on a discard. Reloading or refreshing a session no longer
  rebuilds isolation marks from the saved run record, a refused Run task or
  Force start in VS Code no longer clears the handoff card, the command
  palette's Force start clears it as the plan pane's does, a refused Execute
  keeps the previous run's cards, and clearing a failed start drops the dead
  turn gate
  ([ADR-0013](docs/adr/isolation/0013-worktree-isolation.md)).
- **Contributors:** `npm run ci` runs every step of CI's workflow locally, in
  its order, and refuses to start when the workflow has a step it does not
  know. The VS Code integration test now runs on macOS (`@vscode/test-electron`
  3.1.0 finds the renamed app binary) and from a VS Code terminal. `vi.waitFor`
  waits up to ten seconds and a test may run for thirty in every package, so
  tests on real git and file-system events no longer fail on a loaded machine.
  CLAUDE.md imports AGENTS.md instead of keeping a shorter copy of it, and
  CONTRIBUTING's release steps name both changelogs, the root one and the
  extension's.
- **Contributors:** the plan now has one start rule
  (`readiness.startWaits`), one plan-tree module for placement and
  dependencies (`PlanTree`) and one resolver for task assignments
  (`TaskAssignment`) where copies had drifted apart; the command seam carries
  a command for every user control and the Session's per-verb control methods
  are gone, so a surface, a daemon route and a CLI command all take
  `Session.execute`. The three runner adapters share one reply-run reader
  (`ReplyRuns`), the planner conversation holds a turn's writes until it lands
  (`PlannerBriefing`, `SubagentRuns`), a task log's saved and live halves are
  joined in core (`followTaskLog`) by the read's stream position, and the
  stdio adapters keep one process-lifetime exit callback per runner.

### Fixed

- **The planner's words stay between the tool calls where it said them.**
  "I'll read README.md now" shows above the Read row it announced and the
  answer below it, live and after a reload, for Claude Code, Codex, OpenCode
  and API planners, and a sentence written just before a tool call no longer
  shows a second time below the tool's row. A corrective retry no longer
  erases what the planner said before its tool calls, a stopped or force-sent
  turn keeps it, and sessions saved before this update reload exactly as
  before ([ADR-0017](docs/adr/surfaces/0017-shared-conversation-view.md)).
- **A streamed task message no longer appears twice.** Codex tasks no longer
  show a message both where it streamed and in the summary handed to dependent
  tasks, and OpenCode text recovered at the end of a turn lands where it
  streamed, above later tool rows, and no longer shows twice on OpenCode 2.x.
  A task's log keeps a message in one piece when a model-switch note or a
  runner warning lands while it streams, and two messages streaming at once no
  longer swap or merge. A task's plain-text output has one blank line between
  messages ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md),
  [ADR-0009](docs/adr/planner/0009-coding-agents-as-planners.md)).
- **Opening a task log or switching attempts during a run keeps live text,
  tool rows, approval cards and turn endings.** Both the terminal UI and VS
  Code follow a new attempt and ignore late output from an older one. A
  completed task stops showing Working, Interrupt and Send now, and a runner's
  exit settles any unfinished command rows
  ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md),
  [ADR-0006](docs/adr/surfaces/0006-tui-pure-core-thin-driver.md)).
- **Force-sending a task message no longer overtakes one the runner already
  holds, or puts its reply under the wrong turn.** Consecutive Claude Code
  turns remain separate even when their output arrives in one chunk, and late
  subagent activity no longer leaves a task stuck with queued messages. A
  failed OpenCode permission answer keeps its card open, shows a warning and
  can be answered again, and OpenCode reconnects a lost event stream once,
  then reports a failed turn if the stream is lost again
  ([ADR-0023](docs/adr/runners/0023-messages-reach-a-running-task.md),
  [ADR-0026](docs/adr/planner-envelope/0026-one-envelope-for-every-planner.md)).
- **A usage-limit pause no longer ends the run.** When the last task at work
  pauses on its runner's limit, the run stays open and goes on at the reset
  instead of being handed over, and with Merge automatically on it is no
  longer merged before the paused work resumes. A pause with no reset time no
  longer freezes other runners, a task started on its own keeps its run open
  for the reset, and a force start, Retry or Skip releases only the wait it
  ends. Marking the paused task complete, cancelling its resume or removing it
  from the plan lets the run go on, and a Resume now that cannot start is
  refused and changes nothing, so the task and the others paused on that
  runner keep their automatic resumes. A task a direct edit turns into a
  manual task never runs, so the reset ends its pause rather than resuming it.
  A Retry in a finished plan no longer leaves the plan shown as completed
  ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md)).
- **Changing a setting while the planner is answering no longer loses the
  reply or your message.** Picking a planner, model or effort in VS Code,
  saving an API key, and `/planner` in the terminal UI wait until the turn
  ends. Stop in VS Code keeps the planner's live context, starting a new goal
  or loading another session while a supervisor turn hung no longer breaks the
  new session's first turn, and a hung turn the supervisor takes back no
  longer cuts the retry's live tool rows, draws late text or clears the
  retry's pending edit. A failed or stopped turn leaves the autorun,
  runners-changed and queued-start notes to be told again, and a reloaded
  planner chat keeps parallel tool calls where they were announced
  ([ADR-0009](docs/adr/planner/0009-coding-agents-as-planners.md)).
- **TUI: a plan refresh no longer ends a planner turn.** Editing, adding or
  removing a task, changing run settings or cancelling a resend while the
  planner works no longer sends your queued prompt early, and Esc still stops
  the turn. Loading another session mid-turn no longer sends the previous
  session's queued prompts to the loaded one, a repeated fixed reply ("Tasks
  updated" twice) is shown, a turn's replies appear in order, and after
  `/fork` `ctrl-s` sends normally instead of force-sending.
- **A plan file saved with an old `blocked` task status loads that task as
  pending.** A task could previously stay blocked with nothing to release it.
  Whether a task is blocked is now decided only by whether a task it depends
  on failed, and plans saved by current versions behave as before
  ([ADR-0034](docs/adr/supervision/0034-a-failed-task-blocks-only-its-dependents.md)).

## [0.10.5] - 2026-10-17

### Added

- **A `/model` you send in a task's chat is written to the plan.** The task
  card and every later Retry or Continue then use the model you picked in the
  runner, aliases resolved to the id the runner lists, even when it is not on the
  allowlist. Effort is written only when the runner reports one. The task log
  says what the plan now holds. A model change with no model command before it
  is stated in the log and never written to the plan, and Codex and OpenCode get
  no synthesized `/model`. While a task's runner is running its model and effort
  cannot be edited from outside: stop the task, edit, then continue
  ([ADR-0041](docs/adr/routing/0041-a-tasks-model-follows-the-runners-own-switch.md)).
- **A planner that hits its usage limit resends at the reset.** The turn shows
  as a failure with the reset time, what you sent and any wake-up wait with it,
  and everything goes again as one turn at the reset. A message you send
  meanwhile is saved and answered at once. When no reset time is known the
  messages are held for your next one. `/resend cancel` in the terminal UI,
  `ordewell resend cancel` and **Don't resend** in VS Code keep it from going on
  its own, and the terminal UI keeps a line above the composer, with that
  command, for as long as the resend waits
  ([ADR-0044](docs/adr/planner/0044-the-planners-usage-limit-waits-and-resends.md)).
- **The planner is told when you change runners or models.** On its next turn it
  hears which runners you switched on or off and what changed in an allowlist,
  and which plan tasks that leaves outside. Such a task is flagged on its row
  ("codex is switched off", "Opus 4 is not in the allowlist"), in VS Code and
  the terminal. What that means depends on where the task stands, in the same
  words on every surface and in the planner's note: a failed task runs there
  only if retried, one paused on a usage limit resumes there at the reset or on
  a retry, and the rest run as assigned until you or the planner move them
  ([ADR-0043](docs/adr/routing/0043-a-change-of-scope-reaches-the-planner-and-flags-tasks.md)).
- **Approve all.** VS Code shows an **Approve** button on a waiting task's
  card and an **Approve all** button when tasks wait for your approval. `/run`
  while a run is under way approves every waiting task and joins them to the
  run, each starting once its dependencies finish, and the terminal rows, footer
  and key sheet say that `f` approves
  ([ADR-0035](docs/adr/supervision/0035-effects-are-consented-and-recorded.md)).
- **VS Code shows a task's usage and assignment while it runs.** The task log
  has a usage line, and an executing task's card keeps its runner, model and
  mode readable.

### Fixed

- **A force start no longer starts a task before a dependency still under way.**
  Past a failed dependency it still waits for the others, and starts when they
  finish, however a dependency ends: a verdict, Mark complete, a skip, or a
  spawn that failed. Approving a dependent during a lone Run Task no longer
  leaves it stuck.
- **A model change saved in an older task log replays.** Logs written before the
  plan's side of a switch was recorded show the runner's change alone.
- **A task's log and its usage ledger name the same attempt.** A log file takes
  its attempt's own number, so a reloaded plan never overwrites an attempt's
  saved log.
- **A queued `/model` write-back cannot change a replacement plan.** If the
  attempt ended, or the plan was replaced, while the edit waited, nothing is
  written and the log says so.
- **A planner turn that failed no longer loses the runners-changed note.** The
  next turn carries it again.
- **A planner edit no longer undoes a `/model` you made in a task's chat.** An
  edit of another task left a model off the allowlist in place, where it had
  been snapped back to the allowlist's first.
- **A running task can no longer be moved to another runner, or have its model
  cleared.** Both are refused as a model edit is: stop the task first.
- **A force start past a failure waits for work still under way behind a
  blocked dependency**, rather than starting ahead of it.
- **Stop withdraws a queued force start when no run is under way.** It said
  nothing was running, and the task started later when its dependency finished.
- **A runner that exits mid-turn is read by its structured error first.** A
  Codex error naming another cause no longer pauses the task as a usage limit,
  and one naming the limit pauses it until the reset it reports.
- **A task from an older saved session no longer continues on another runner.**
  Its session belongs to the runner it was on when the plan loaded.
- **Two surfaces saving the settings file at the same moment no longer lose one
  save.** The last check and the swap happen under an exclusive lock file next
  to the settings file, and the wait for the lock is bounded: a save never
  moves another process's lock out of the way, a stale lock is taken over only
  once two looks a poll apart agree it is still the same one, and a lock that
  is still held after ten seconds, or cannot be removed, is reported with its
  path instead of retried for ever.
- **The context meter keeps a model's reported window** when the task switches
  away and back, when a task is continued, and across a continuation that
  reported nothing of its own.
- **The planner is no longer told a task paused on a usage limit is running.**
  Its note says the task resumes at the reset, or waits for a retry.
- **A planner edit still fits an untouched task's effort to its model.** An
  effort the model no longer offers is clamped, as before, unless the task is
  running or paused.
- **`ordewell status` flags a task on a runner you switched off, or a model off
  its allowlist**, as the terminal UI and VS Code do.
- **A model switch logged after its attempt ended no longer names the plan's
  model**, which could belong to a plan loaded since.

### Changed

- **A task's usage is its whole spend.** The usage line sums every attempt and
  every model the task used, so a stop, a model change or a continue no longer
  makes the earlier spend disappear, and a resumed Claude Code session counts
  only its new turns. The context meter follows the latest model and reads that
  model's window, from the runner's own report, its own model listing or the
  provider's own endpoint. Cost is shown only when the runner reported it, and
  the line carries no wall time
  ([ADR-0041](docs/adr/routing/0041-a-tasks-model-follows-the-runners-own-switch.md)).
- **Continue never crosses runners, and a Retry after a move carries the work
  over.** A saved session belongs to the runner that made it, so Continue is
  offered only while the task is still assigned to that runner. After moving a
  task to another runner, Retry starts a fresh session there with the earlier
  runner's files restored, whatever the task's state, not only after a usage
  limit pause ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md)).
- **Merge all lands only on the branch the run started on.** If any repository
  of the run is on another branch, in the middle of a rebase or on a detached
  HEAD, nothing is merged and the notice says which and how to fix it. The
  handoff, the Merge confirmation (VS Code's too, with the rule that the branch
  must be checked out), `ordewell status` and VS Code name the branch the run
  started on, as `main @ a1b2c3d`
  ([ADR-0042](docs/adr/isolation/0042-merge-all-lands-only-on-the-branch-the-run-started-on.md)).
- **The enabled runners are one list shared by VS Code and the terminal UI.**
  They are saved in Ordewell's settings file, and a toggle in one is the list
  the other plans with, picked up as it happens. A list set in VS Code's old
  `ordewell.enabledRunners` setting is copied there once and cleared.
- **A usage limit counts only when it ended a turn Ordewell started.** Limit
  words left by a turn that had already finished no longer pause a task.
  Codex's own limit signal is used, with its reset time, and a provider's
  throttle is no longer taken for an account limit, for tasks, the planner and
  supervisor wake-ups.
- **Approving a task is clearer.** A task the planner added after you approved
  the plan "waits for your approval", and the row names the key that approves it
  (`f`, `/run`, `ordewell force-start`). With autorun on, tasks the planner adds
  in your turn need no approval. A force start approves the task and never skips
  dependencies that have not finished: it queues behind them and says so. A
  status line too long for the terminal pane wraps instead of being cut off.

## [0.10.4] - 2026-10-17

### Fixed

- **Switching planner no longer looks frozen behind a slow coding-agent CLI.**
  The picked planner lights at once and the host confirms it; the planner pills
  are pushed before models are discovered, runners are discovered together, and a
  discovery that came back empty or failed is remembered briefly instead of being
  re-run on every switch and refresh. A failed discovery is retried only after a
  timeout, not after a plain non-zero exit
  ([ADR-0040](docs/adr/routing/0040-a-slow-model-discovery-never-gates-the-planner-pick.md)).
- **OpenCode v2 model variants are discovered again.** v2 removed
  `opencode models --verbose`; the catalog, with each model's variants, is now
  read from `opencode api model.list` when that flag is rejected.
- **A coding agent installed while Ordewell is running is noticed on the next
  refresh.** The runner list (`ordewell runners`, the VS Code runner panel) and
  a VS Code refresh re-check which agents are installed and re-derive the no-key
  default planner, instead of holding the startup answer until a restart or a
  window reload. An agent installed while a daemon or a VS Code window runs now
  becomes selectable and, with no planner chosen and no API key, the default
  ([ADR-0038](docs/adr/routing/0038-runner-install-verdicts-expire.md),
  [ADR-0039](docs/adr/routing/0038-runner-install-verdicts-expire.md#the-detected-planner-is-derived-again-on-a-refresh-adr-0039)).

### Changed

- **Contributors:** `bench/lab/` fakes which coding-agent CLIs a host has
  installed — a throwaway `HOME` and shim dir; `node bench/lab/lab.mjs
  --scenario none` prints ready-to-run env, and `--root <dir>` builds the lab
  at a fixed path for the new `Run Extension (no harness, no key)` launch
  configuration. The macOS-only symlink-canonicalization test failures in
  `plannerRepoConfig` and `CliAgentAiService` are fixed by resolving the
  expected paths the way ADR-0028 already judges them.
- **Contributors:** the architecture decision records live in eight folders under
  `docs/adr/`, grouped by area, with a README that indexes them and says when a
  decision deserves an ADR, where it goes and how to write one. ADR numbers and
  rule IDs do not change, so citations in code and docs still resolve. Five small
  ADRs (0007, 0019, 0021, 0031, 0039) and the worktree-isolation spec are folded
  into the documents they amended, and the README lists the retired numbers.
  `node scripts/verify-adr.mjs` runs in CI and fails on a citation, link, rule ID
  or front matter that does not resolve.

## [0.10.3] - 2026-10-16

### Changed

- **First-start API-key setup offers every supported provider.** A single
  **Add API key** button opens the provider picker instead of offering only
  OpenRouter and Gemini. Terminal startup help points to the same choice
  through `/key`.
- **Application text uses sentences and colons instead of em dashes.** This
  includes startup guidance, autorun notices, task cards and command output
  in VS Code and the terminal.
- **Task cards show the runner, model and thinking effort beneath the title.**
  VS Code keeps the assignment visible during execution and uses the same
  compact layout for subtasks, without an expand chevron. Both VS Code and the
  terminal leave supervisor attribution in the planner conversation instead
  of repeating it on tasks. Open log and dependency controls sit on the left
  of a single row below each VS Code task box, with Merge and Split on the right.

- **The first screen says nothing runs until you approve the plan.** The
  terminal welcome and VS Code's empty chat state it, and warn instead when
  autorun is on, since a plan then starts as soon as the planner submits it. The line
  appears only once autorun is known to be off, never while that is unknown,
  so a terminal attached to an already-running daemon waits for that daemon's
  own setting.

### Fixed

- **A first run with no API key plans with an installed coding agent.** With
  no `AI_PROVIDER` and no vendor key, the planner is the first usable one of
  Claude Code, Codex and OpenCode instead of failing on a missing OpenRouter
  key. A key in the environment or kept by the host still wins, and so does a
  planner you pick with `/planner`. The choice is detected on each start and
  never written to your settings. A goal typed while the daemon is still
  looking waits for the answer. A vendor model left over from an earlier
  setup no longer overrides the agent unless that vendor's key is set, and a
  model left over from an earlier vendor setup no longer breaks planning with
  an installed agent.
  A message restored from before a reload is never lost when the planner
  cannot run: it waits and goes with your next message. Stop works while the first
  turn is still waiting on that look. Adding or removing a key takes effect at
  once, an explicit `AI_PROVIDER` or `/planner` choice always wins, and the
  check looks at the selected provider's own key.
  A Codex-only or OpenCode-only install plans out of the box: with no saved
  runner choice, the installed agents are the enabled runners. A leftover
  vendor URL or a removed key no longer blocks the installed agent, and a
  model you picked for one provider is not sent to another, nor a leftover
  vendor model to an agent you name with `AI_PROVIDER` or `/planner` (which
  now refuses an agent that isn't installed). That holds for an OpenCode
  planner that runs none of the tasks and in VS Code too, and until the look
  for installed agents answers, the first screen in the terminal and in VS
  Code says it is detecting coding agents instead of reporting none.
- **A planner that cannot plan points to `/planner`, not to an OpenRouter
  key.** The refusal comes before the planner turn starts, in the terminal, in
  VS Code and from `ordewell plan` (which names `ordewell planner`), and it
  leaves the live session alone.
- **Plan approval, Guarded starts and proposed edits are more dependable.**
  The planner and supervisor can start a plan again after a run that ended with
  a failure, was stopped, or was reloaded, instead of being told the plan was
  never approved. In Guarded, when the planner tries to start tasks you asked
  it to add, it asks on the approval card instead of failing silently after
  the reply. Proposed plan changes now show up in VS Code and the terminal
  while the planner is still replying, marked as landing when the reply ends.
- **Tasks added while a plan runs wait for your approval, and Stop is
  complete.** Approval covers exactly the tasks you consented to and is
  revoked when a task is removed; a task added afterwards shows "waiting for
  your approval to start". Every start is checked for approval, Stop and
  capacity in one step. Stop also cancels queued starts and queued planner
  messages. Approval cards survive a reconnect or reload and appear on every
  attached surface, and the terminal no longer shows a stale preview of a
  plan edit. `ordewell plan` says when autorun has already started the plan.
- **An ops or user task waits for all the work it builds on to be merged into
  your branch**, including work its dependencies depend on, so an ops task
  after a verification no longer acts on your checkout before the fix that
  verification checked is merged.
- **The planner can start a task it adds in the same reply by the handle or
  title its edit gave it**: the start runs once the edit lands instead of
  failing then with "No task matches", and a name that matches nothing is
  refused at once.
- **Skipping a task no longer lets what depends on it start ahead of the work
  that task was waiting on**: its dependents start once that work is done,
  and a refused `run_task` names it.
- **Offline regression tests work without coding agents installed.** The
  daemon fixture supplies its fake runner's installation state, and the
  session-replacement tests await discarded turns during cleanup.

## [0.10.2] — 2026-10-14

### Added

- **Markdown in replies reads as Markdown.** Tables, lists, code blocks and
  quotes render in VS Code and in the terminal from one shared parser in
  `@ordewell/core`. Raw HTML is off, only `http(s)` links are links and
  images show as text; a single newline is a line break. In VS Code a wide
  table scrolls sideways. In the terminal a table too wide for the pane is
  printed one record per row, separated by a rule, and a link prints its URL
  after its text.
- **A paused task moved to another runner keeps its uncommitted work.** A task
  paused on a usage limit and moved to a different runner starts from the
  previous attempt's files, with a note in its prompt that they came from
  another runner and may be unfinished. If that work conflicts with what
  landed meanwhile, the task starts fresh and the note names the saved branch
  (#94).
- **VS Code Settings panel.** The panel's toggle stays pinned while the body
  scrolls, and the Run section is its own dropdown, collapsed by default with a
  one-line summary of its values; `/settings` expands it.

### Changed

- **A built-in runner is declared once.** Its manifest and connector are the
  only place a built-in runner is named; the CLI help, `/runners`, the
  pickers and VS Code read the registry instead of a copy (#72).
- **VS Code's planner setting is validated, not a fixed dropdown.**
  `ordewell.aiProvider` accepts any planner the registry knows; an unknown
  value raises a warning listing the valid choices and the planner is
  detected from your API keys instead.
- **Contributors:** `npm run test:quick` and `npm run test:changed` run a
  smaller test loop, and CONTRIBUTING's "Adding a runner" describes the
  manifest-and-connector path.

### Fixed

- **`ordewell key set claude-code …` no longer writes a key under an empty
  name.** A runner that is not an API provider is refused and points to
  `ordewell key` for the list (#72).
- **Esc in VS Code closes an expanded task first.** It no longer clears the
  draft, unsends a queued prompt or arms a stop on the planner turn while a
  task card is open.

## [0.10.1] — 2026-10-14

### Changed

- **A task at a checkpoint is answered by typing and pressing Enter.** In the
  task view, what you type and send goes to the task as its next directions
  and it carries on in the same session; `ctrl-y` approves as is. The card
  lists the choices with their keys, and the planner chat's notice for a
  checkpoint or a tool request says how to get to it: select the task in the
  plan and press enter, or `/open <id>`.

## [0.10.0] — 2026-10-14

### Security

- **The planner cannot raise its own consent.** The supervisor level, merge
  automatically, autorun and Full/Guarded are changed by your chat commands
  only; no planner tool, MCP tool or route the planner can reach sets them,
  and the commands never reach the planner as a message
  ([ADR-0030](docs/adr/supervision/0030-global-run-settings.md)).
- **A supervisor can narrow a runner's permissions, never widen them.**
  `answer_approval` denies a runner's request with a note or hands it to you;
  it cannot allow one. Effects still happen only in tasks: the planner still
  edits no file and runs nothing outside its envelope
  ([ADR-0029](docs/adr/supervision/0029-the-supervisor.md)).
- **A repository cannot poison Ordewell's TOML reader.** Ordewell reads a
  repository's `.codex/config.toml` before anything is approved;
  a `__proto__`, `constructor` or `prototype` key is now refused, and the
  tables it builds are prototype-free, so a key in the file can never reach an
  inherited member.
- **A repository's MCP server cannot wear Ordewell's name.** A project server
  named `ordewell_x` had its tools pre-approved as Ordewell's, which are never
  asked about. Ordewell now recognises its own tools by the exact tool or
  server name, never a prefix, and an OpenCode project server whose name could
  give one of its tools an Ordewell name is not offered to the planner at all
  ([ADR-0022](docs/adr/runners/0022-ordewell-mcp-server.md),
  [ADR-0028](docs/adr/planner-envelope/0028-planners-never-run-repository-config.md)).

### Added

- **A task's chat speaks its runner's own slash commands.** With a task open
  in the TUI or VS Code, `/` completes the commands and skills the runner
  reported for that task (its built-ins and your own and the project's skills and custom
  commands), and `/name args` runs the runner's `name` as a turn of its own:
  `/compact` is the runner's own compaction. Ordewell's run
  and plan commands stay on the plan pane, its keys and the planner chat. A
  name the runner did not report is refused with a note; a runner that
  reported no list is sent what you typed. The task log shows each command
  you ran and what it printed, marks every compaction the runner does, asked
  for or on its own, and records what the runner loaded (skills, commands,
  MCP servers) in a collapsed entry (ctrl-o in the TUI). Claude Code, Codex and
  OpenCode (1.x and 2.x) are supported. Codex exposes
  compaction and enabled skills; its app-server reports no custom slash
  prompts. OpenCode exposes native commands and skills plus compaction
  (`/summarize` is an alias). TUI-only runner commands are not offered
  ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md), #66).
- **A supervisor that watches your run, and optionally acts.** The planner
  conversation that wrote the plan now takes turns while the run goes on, at
  one of three levels: **Off** (it speaks only when you write), **Watch** (the
  default: it wakes on a failure, a task waiting for input or approval, an idle
  task, a landing conflict, an automatic merge that stopped, a usage-limit
  pause or the end of the run, reads what it needs and writes you a note), or
  **Act** (it may also run, stop and retry tasks, message runners, deny
  approvals, edit the plan task by task and merge, without asking). A wake-up
  is a digest, one line per event with the passes since the last one, never a
  log; it is a planner turn, so it uses the planner's usage, and
  `/supervisor off` turns it off. Its notes are marked as the supervisor's in
  the chat. It decides what to do next, never whether a task passed
  ([ADR-0029](docs/adr/supervision/0029-the-supervisor.md); wake-up
  policy from #68, thanks @directsol).
- **The supervisor can skip a task at Act.** `skip_task` gives up waiting for
  a task that failed, is blocked or is waiting for input, with a required
  reason that the timeline shows and the dependents are told. Like your Skip,
  it lands nothing; the supervisor can never mark work complete. At Watch it
  is refused like the other execution tools, and a planner turn you started
  cannot skip. A skip of a task the supervisor retried counts against its
  retry limit, it cannot skip a task its own edit adds in the same reply, and
  it never runs a skipped task again: that is yours to decide
  ([ADR-0029](docs/adr/supervision/0029-the-supervisor.md)).
- **Guards that keep Act from looping.** A task is retried at most twice by
  default (`/supervisor retries <n>`), an identical retry or re-adding a
  task it removed is refused, and more than six wake-ups in 30 minutes with no
  task passing drops the run to Watch with a notice. A turn that crashes or
  hangs is restarted once; after that the run carries on unsupervised, with a
  notice. Tasks Act adds count as approved, ops tasks included, so choosing Act
  accepts that an instruction injected into something the planner read could
  run unattended on real systems.
- **Supervision survives a daemon restart.** Wake-ups not yet delivered, the
  user's messages waiting for a turn, and the loop guards' counts are saved
  with the plan and restored when it is loaded again.
- **The planner can run the plan, not only write it.** Tools `run_plan`,
  `run_task`, `stop_task`, `stop_run`, `retry_task`, `message_task`,
  `answer_approval` and `merge_all` reach the scheduler through one command
  seam, the same one the surfaces' buttons now use, so the timeline records
  who acted: you, a planner turn or the supervisor. In a turn you started,
  stops and messages go through, starts and retries ask you in Guarded and
  follow plan approval in Full, and `merge_all` is refused because Merge all is
  yours to press. A start queued behind an edit in the same reply is checked
  against the task as edited, so one that could never run is refused while
  the planner can still say so. One refused after the edit lands is shown to
  you as a system line and passed to the planner's next turn, and a start
  waiting on an edit that never lands, or on a plan closed or replaced first,
  is dropped with a notice.
- **The planner can read why an attempt failed.** `task_output` reads any
  attempt's saved log, filtered by event kind and paged, and the new
  `task_diff` lists the files an attempt changed, then one file's diff.
- **Merge all at any point during a run.** Whenever landed work is not in your
  branch yet, the TUI plan pane says how many landed tasks are not merged
  (`/handoff merge`) and VS Code shows a Merge all button with the same
  count. A task gated on that work still waits for it
  ([ADR-0013](docs/adr/isolation/0013-worktree-isolation.md),
  [ADR-0020](docs/adr/isolation/0020-ops-tasks-and-merge-gates.md)).
- **Merge automatically.** `/automerge on` merges for you at each merge gate
  and at the end of a run: a run that settles with landed work not yet
  merged runs Merge all itself, by the same preflight. A conflict or a dirty
  overlap aborts with your tree untouched and the run is handed over as
  before. The timeline reads "auto-merged at the end of the run".
- **Run settings you set once.** `/supervisor [off|watch|act]`,
  `/supervisor retries <n>`, `/supervisor reads <n>`, `/automerge [on|off]`
  and `/autorun [on|off]` report the value when bare and set it with an
  argument; `ordewell supervisor`, `ordewell automerge` and `ordewell autorun`
  do the same from the shell. They are yours, not the plan's: saved
  machine-wide in `settings.json`, a change applies at once, in either
  direction, to the session it is typed in, and to other sessions from their
  next run, and your command also lifts a lowering a guard or a failure made,
  with the guards' counts kept. The welcome screen's Setup block gains an
  **Autonomy** row and a **Run** row, a badge at the right end of the terminal
  UI's status row shows the values (left off the bare welcome, whose Setup
  block shows the same), and so does VS Code's plan bar. `/supervisor act` and
  `/autorun on` ask you to confirm and say what they allow
  ([ADR-0030](docs/adr/supervision/0030-global-run-settings.md)).
- **Autorun.** With `/autorun on`, a plan the planner submits is approved and
  started as if you had pressed Execute, and the planner skips the outline
  gate but still asks clarifying questions. It fires on a submission only,
  never when a session loads with a plan waiting. With autorun on and Full, a
  planner turn you start may also start a task it added to an approved plan.
  Under Guarded those tasks wait for you as before.
- **Read-only tasks.** A review, an audit or an analysis that must not change
  files is marked read-only in the plan, and runs in its runner's read-only
  mode (`plan` on Claude Code, Codex and OpenCode) at either level. It stays
  read-only through a move or a split, and its AI subtasks inherit it. Only
  an AI task that is not an ops task can be read-only: a submitted plan that
  marks a manual or ops task ignores the mark with a warning, an edit that
  asks it of an ops task is refused, and the planner is told that a task which
  must run tests, scripts or builds is not read-only
  ([ADR-0031](docs/adr/routing/0001-autonomous-mode-resolution.md#the-planner-says-read-only-not-a-mode-adr-0031)).
- **Usage on every task attempt.** Each attempt records its tokens, reported
  cost and wall time, grouped by the model that actually ran. The terminal
  UI's task view pins the usage of the attempt on screen in its footer, with
  a per-model breakdown; `ordewell status` lists it under each task; and the
  plan pane and VS Code's plan card show a *Tasks total*. A task row names the
  model that reported usage, the assigned one until then. A measure a runner
  did not report reads "unknown", never zero, and usage with no model named is
  labelled "unattributed".
- **A task paused on a usage limit resumes by itself.** When the runner names
  the reset (Claude Code and Codex do, OpenCode does not), the task shows
  "Resumes at 8:10pm" with *Don't resume* and is continued from its saved
  session at that time. Tasks paused on one runner share one wait, and a plan
  loaded after the time resumes at once. Moving a paused task to another
  runner, by hand or by a planner edit, cancels its wait and makes it ready on
  the new runner; the other tasks on the old runner keep theirs, and a model
  change on the same runner keeps it. Without a time, after *Don't resume*, or
  when the limit is hit again at once, the task waits for a manual retry
  ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md)).
- **Resume now, when the limit resets early.** A task paused on a usage limit
  resumes in its saved session as soon as you say so, instead of waiting for
  its reset or starting over: *Resume now* on its row (`r` in the terminal UI,
  a button in VS Code), or a message typed into its box, which the runner gets
  after the reset notice. Every other task waiting on that runner's reset
  resumes with it. The planner and an Act supervisor resume it with
  `retry_task` from `"session"`, and a message sent to it with `message_task`
  resumes it too. A resume that hits the limit again at once waits for you.
  Skip is offered while the task is paused
  ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md)).
- **Send now in the planner chat and on pending messages.** `ctrl-s` in the
  terminal UI, and `Ctrl+Enter` (`Cmd+Enter` on macOS) in VS Code, interrupts
  the planner turn in flight — one another client started too — and answers
  the message alone in the turn that replaces it, ahead of every prompt
  already queued, which stays held until that turn ends; the run's tasks carry
  on untouched. A built-in command sent this way runs as it does on enter,
  while a skill invocation (`/name …`) goes to the planner as a prompt. A
  forced turn that fails puts your message back in the composer or its place
  in the queue, and the stop of the turn it replaced is not shown as an
  error. A supervisor wake-up it stops keeps its run update for the
  supervisor's next turn. A message sent this way is marked as sent now, in
  the chat and in a task's log, after a reload and when it wraps.
- **Every pending message shows its state and can be sent now.** In a task's
  log, and in the planner chat, a pending message reads *queued*, *waiting for
  the current step* (the runner already has it) or *sending now…*. In the
  terminal UI the targeted message, the newest until `ctrl-n`/`ctrl-p` picks
  another, shows `ctrl-s sends now` and, while it is still queued,
  `ctrl-r removes`. In VS Code there is one Send button: Enter queues while a
  turn runs, `Ctrl+Enter` sends now, and each pending message has its own
  *Send now*. A message the runner already has can be sent now too; it is
  never written to the runner twice. Claude Code keeps it and runs it as the
  next turn after the interrupt; Codex and OpenCode 1.x discard it at the
  interrupt, so it is sent again first, ahead of the other queued messages;
  OpenCode 2.x refuses messages mid-turn, so nothing changes there
  ([ADR-0023](docs/adr/runners/0023-messages-reach-a-running-task.md)).

### Changed

- **Esc from a task's chat returns to the plan pane on that task.** It used to
  drop back to the planner chat; now the cursor lands on the task you opened,
  revealing its parent if the task is a subtask.
- **The terminal UI's status row speaks for the selected chat only.** It said
  `Executing…` or `Researching… Read(file) (+2 more)` whichever chat was on
  screen. It now reads `Planning…` in the planner's chat and `Working…` in a
  running task's, pulses its dot while that chat is busy, and is empty when it
  is not; what the planner or runner is doing stays in the chat itself. A task
  that paused on a usage limit shows when it resumes. What the run waits on —
  tasks that wait for you, a pause for Merge all — moved to the plan pane's
  title, where it shows whichever chat is selected.
- **Skip no longer lands a task's work.** Skip used to mark the task complete,
  landing whatever it had done as if you had vouched for it. A skipped task now
  ends as **skipped**: no verdict, and nothing it produced lands. Its worktree
  and branch are kept, as a failed task's are, so you can still look at it,
  retry it or Mark complete it later. The tasks that depend on it go ahead
  without it, and their prompt says it was skipped and why. Skipped is shown
  apart from done and failed in the terminal UI, VS Code and `ordewell
  status`, and counted on its own in a run's summary. Skip is offered on a
  failed, blocked or waiting task; `ordewell skip <id> --reason "…"` takes an
  optional reason. **Mark complete is unchanged**: it is how you vouch for work,
  and it lands it.
- **A failed task blocks only its dependents.** A failure used to halt the
  whole run until it was retried. Now independent work keeps starting, the
  failed task's dependents (and theirs) are shown "blocked by #N" on every
  surface, and the run ends once nothing else can start, counting what
  completed, failed and is blocked. Retrying the failed task, or skipping it,
  continues that run, and what it blocked starts
  ([ADR-0034](docs/adr/supervision/0034-a-failed-task-blocks-only-its-dependents.md)).
- **Codex's read-only and Guarded modes are off where its sandbox cannot
  start.** Ordewell checks Codex's sandbox once per daemon. On a host where it
  cannot start (stock Ubuntu 23.10 and later, many containers), those modes are
  listed as unavailable with the reason, never assigned by the planner or the
  pickers, and a task already in one fails at start saying why; Ordewell never
  swaps the mode for another. Full access is not sandboxed and stays available.
  [docs/troubleshooting.md](docs/troubleshooting.md) explains the cause and how
  to fix it ([ADR-0033](docs/adr/planner-envelope/0033-codex-planner-without-its-sandbox.md)).
- **A task's report is its full `task_complete` summary.** The summary is kept
  whole as the task's `report` (cut at 20,000 characters, saying so), and
  `task_query` and `task_output` return it ahead of any log tail. A dependent's
  prior task outputs carry it in place of the tail, cut at 4,000 characters per
  dependency; `logTail` is kept only for attempts that ended without a report.
  Saved sessions load unchanged. The completion instruction now tells a runner
  that the summary is its whole result, and that a read-only task's findings
  belong there, not in a file.
- **A runner is reminded once when its turn ends without `task_complete`.** A
  clean turn end gets one reminder from Ordewell, once per attempt, before the
  task waits for input; never after a failed or interrupted turn, a usage
  limit, or while your message is queued. The task stays in progress and only
  `task_complete` settles it. Task messages carry a `from: 'ordewell'` marker,
  and the task log shows the reminder as an "Ordewell: …" system line
  ([ADR-0018](docs/adr/runners/0018-structured-runner-transport.md)).
- **Runners' own memory is off in Ordewell runs.** Claude Code's auto-memory
  and Codex's memories no longer load into planners or tasks, so a plan and a
  task depend on the repository and your instruction files, not on notes
  outside it. Your runners' memory outside Ordewell is untouched
  ([ADR-0032](docs/adr/planner-envelope/0032-runner-state-outside-the-workspace.md)).
- **Guarded planners read the web without asking.** Under the default `auto`
  approval mode, fetches and searches run at both levels, still behind the
  private-address guard, the secret check, `!` exclusions and the web-read
  budget. Set the approval mode to `ask` to approve each new site and search
  provider. `curl` and `wget` still ask per site in Guarded
  ([ADR-0027](docs/adr/planner-envelope/0027-web-reads-in-the-planner-envelope.md)).
- **The terminal UI takes the logo's teal, and the welcome's logo fits the
  terminal.** One
  accent, the logo's teal, marks the prompt, the planner, carets, headings and
  the logo's dot; yellow, green and red are left to mean a state. The welcome
  draws the full logo, icon and wordmark, when the terminal has room for it,
  and in a smaller one the wordmark alone, broken over two lines when narrow;
  a terminal too small for any of them skips the logo. The version sits after
  the workspace path at the foot of the welcome, and the description
  paragraph under the prompt is gone. Footer keys read brighter than what
  they do.
- **`/planner` is one stepped flow.** In the terminal UI and in VS Code it
  walks Harness › Model › Effort. In the terminal UI enter saves each step at
  once and moves on to the next, and esc closes from any step, keeping what
  was saved; VS Code saves once, at the end, and cancelling there applies
  nothing. `/planner <provider>`, `/model` and `/planner-effort` remain as
  shortcuts. The user-facing name is now *planner model*; the
  `orchestratorModel` setting and `ORCHESTRATOR_MODEL` are unchanged.
- **`/settings` walks your run settings.** Autonomy, supervisor (with retries
  and reads), merge automatically, autorun and parallel are set in one stepped
  panel in the terminal UI. Enter saves the step's value at once, if it
  changed, and stays on the step to show it; esc closes from any step, keeping
  what was saved; parallel, retries and reads are numbers, typed or moved by
  ↑/↓. In VS Code they are a Run block in the chat's Settings panel: each is
  clicked or typed and saved at once. Act and autorun still ask first on both.
  The individual commands remain.
- **Terminal pickers are restyled.** Short lists are numbered, labels and
  details are aligned, and the current value is marked. Multi-choice pickers
  switch steps with ←/→ (tab and shift-tab still work).
- **Your messages and the input box sit on a grey band.** In the terminal UI's
  chat and task view each message you sent is set off by a grey band the width
  of the pane, so it is easy to find when scrolling back, and the input box you
  type in is on the same band. The band is mixed from the background your
  terminal reports: a lighter step on a dark theme, a darker one on a light
  theme.
- **Plan rows are slimmer.** In the terminal UI a row is its title with runner
  and model hung under it, plus the thinking effort when the terminal is wide
  enough, and a blank line separates tasks; skills, effort and mode show when
  a row is expanded. VS Code task cards show model and mode only when
  expanded.
- **The plan footer shows only the keys that apply** to the selected task,
  plus `? keys` for the full key sheet.
- **A running task is marked quiet after 10 minutes without output** (was 5),
  so a long build and test run no longer wakes the supervisor for nothing.
- **Full/Guarded is saved machine-wide with the run settings**, in
  `settings.json`, and applies the way they do. A value in `~/.ordewell/.env`
  or in VS Code's `ordewell.autonomousMode` is copied to `settings.json` once.
  `ORDEWELL_AUTONOMOUS_MODE` still overrides it from the environment, and
  `/auto` says so when it does.
- **The planner says read-only, never a mode.** A plan or an edit that names a
  `taskMode` has it ignored or refused with `readOnly` named instead, and the
  planner is no longer shown runner mode lists. A task it adds or moves lands
  on its runner's mode for your level, and under Guarded an edit cannot reach a
  mode only Full allows. A mode you pick by hand is kept
  ([ADR-0031](docs/adr/routing/0001-autonomous-mode-resolution.md#the-planner-says-read-only-not-a-mode-adr-0031)).
- **A message during a run is answered at once.** It no longer waits in a queue
  for the scheduler to park between batches: a planner turn takes it while
  running tasks carry on, holds new starts for the length of the turn, and
  applies its edits at once to tasks not yet started. An edit to a running
  task is refused with "stop it first", and a whole new plan is refused while
  tasks run.
- **No pop-up for a merge that is on its way.** With merge automatically on,
  the end-of-run handoff is sent only if that merge stops. With an Act
  supervisor it is deferred: the TUI prints a transcript line without opening
  the overlay, the VS Code card says the supervisor may merge it and keeps its
  buttons, and `ordewell run` says so. If the supervisor's turn for the finished
  run ends without a merge, the handoff opens as before.
- **The built-in `tdd` task skill is model-invocable.** The planner attaches it
  on its own to tasks that implement or change behaviour, not to verification,
  docs or ops tasks. Set `disable-model-invocation: true` in your copy in
  `~/.ordewell/skills/tdd/` to opt out. The other built-ins stay user-only
  ([ADR-0024](docs/adr/planner/0024-unified-skills.md)).
- **Internals reorganized behind narrower modules.** The three runner adapters
  share one permission ledger; a run's settings and supervision have one owner
  (`RunSupervision`); a spawn-with-tools is one step over a per-conversation
  planner session; a Session's plan scope tears down in one place and each
  planner turn's deferred effects settle with it; a task reference resolves
  through one module; and the planner's task intake is one path for
  `submit_plan` and `edit_plan`. Dead planning code that only tests exercised
  is gone. Behaviour changed in a few places, listed here: `submit_plan` now
  refuses a duplicate task id, a dependency on a task that is not in the plan,
  a dependency cycle and ops on a subtask, as `edit_plan` always did, and a
  task's thinking effort is one field (saved plans are migrated on load), so an
  `edit_plan` effort change reaches the runner that task is spawned with. The
  rest of the changes are the fixes below.
- **The run view is decided once, in core.** The terminal UI and VS Code fold
  the same core view of a run instead of each rebuilding it, so a surface that
  joins a run already going receives its current state at once rather than
  waiting for the next change, and a task row's state reads the same in both.
- **Planner selection is decided in core.** `/planner`, `/model` and
  `/planner-effort` in every surface go through one decision. Reselecting the
  planner already in use changes nothing; choosing a model keeps the current
  effort only where that model offers it and drops one it does not; clearing
  the model clears its effort; and the terminal UI and CLI now save the effort
  the daemon answers to.
- **A subtask is named by its dotted reference on every surface and in every
  prompt.** A dependency on a task row in the terminal UI and on the VS Code
  card, the `ordewell task-*` commands, the terminal UI's pickers,
  confirmations, notices and task-log header, a handoff's landed list, the
  heading of a dependent's prior task output (where subtask 1.1 read as
  "Task 1"), and the prompts the planner is given for a merge, a split and a
  conflict all read `#2.1` now, never an order that only meant something at
  the top level.
- **VS Code's task cards stand out in light themes.** A card used the
  sidebar colour, which light themes paint the same near-white as the plan
  behind it, so only its outline showed. Cards now take a fill a step toward
  the theme's text colour, with hover and the open card a step further; dark
  themes look as before and high-contrast themes keep plain outlines. In light
  themes the badges, task numbers and secondary text on a card now reach AA
  contrast.
- **The terminal UI's task view names the key that stops a working runner.**
  While a runner works, the footer and status row show `ctrl-x stop runner`
  and the header leads with it, instead of listing `ctrl-x interrupt` in every
  state. Stopping ends the running turn; the task then waits for your next
  message.

### Documentation

- **What each part can touch.** [SECURITY.md](SECURITY.md#what-each-part-can-touch)
  states what planners, change tasks, ops tasks and read-only tasks can read,
  write and reach today, and what is planned
  ([#90](https://github.com/ordewell/ordewell/issues/90),
  [#93](https://github.com/ordewell/ordewell/issues/93),
  [#99](https://github.com/ordewell/ordewell/issues/99),
  [#104](https://github.com/ordewell/ordewell/issues/104)).

### Removed

- **Parts of `@ordewell/core`'s public surface.** The package now exports
  what the terminal UI, VS Code, the daemon and the benchmarks import by name,
  not whole modules. The `./order-labels` subpath is gone (use
  `@ordewell/core/plan-utils`), and so are `Planner.modify`,
  `IAiService.modifyPlan`, `migrateLegacyPlan`, `PlanStore`'s `merge`,
  `mergeMultiple` and `split` (a plan's merges and splits go through
  `applyTaskOps`), and the modify-plan prompt builders. An embedder that
  imported one of these names must use its replacement.
- **The `ordewell.autonomousMode` VS Code setting.** Use `/auto full` or
  `/auto guarded`.
- **The list of queued plan edits above VS Code's input**, with its withdraw
  buttons: a message sent during a run is a planner turn now.

### Fixed

- **A setup command that doesn't fit a repository no longer stops every task.**
  `worktreeSetupCommand` (or `ORDEWELL_WORKTREE_SETUP`) set in your User
  settings or shell follows you into every workspace, and in a multi-repo
  folder it runs in each repository. When it fails in one, that repository's
  task worktrees now get the default links instead, from a clean checkout, and
  Ordewell warns once per run naming the repository and the error. Before, no
  task could start.
- **A task's completion rule survives its runner compacting its own context.**
  How a task ends — `task_complete` with its full report — was only in the
  first message, which Claude Code, Codex and OpenCode may summarise or cut
  when they compact. It is now in the runner's instructions (system prompt,
  developer instructions, or OpenCode's instruction entry), which they keep
  whole, and a resumed session gets it again.
- **Planners read line ranges without asking.** `sed -n '10,40p' FILE` and
  the other line-number prints run like `head` and `tail`, so a planner on
  Full is no longer denied the way models most often read part of a file.
  Substitutions and regex addresses still ask. A denied command now says how
  to rewrite it: the line reads that run freely, or, for a path after a `cd`
  on a line with `;`, that only `&&` chains are followed
  ([ADR-0008](docs/adr/planner-envelope/0008-planner-exploration-envelope.md)).
- **Codex plans on stock Ubuntu.** Where Codex's sandbox cannot start
  (Ubuntu 23.10 and later restrict the user namespaces it needs), a Codex
  planner no longer stops with an error asking for `sudo`. It plans with its
  own shell off and reads the workspace through Ordewell's `run_command`, as
  the other planners do, and a note says how to give it its shell back. A
  Codex task that needs the sandbox is still refused, and the message now
  offers Full access or another runner
  ([ADR-0033](docs/adr/planner-envelope/0033-codex-planner-without-its-sandbox.md)).
- **A planner reads back its runner's saved output.** When Claude Code or
  OpenCode saves a long tool result to a file outside the workspace, the
  planner reads that file without asking, in Guarded and Full, as it did
  before planners stopped loading the repository's config. Only the files its
  own session saved count; a link out of them is still asked about
  ([ADR-0032](docs/adr/planner-envelope/0032-runner-state-outside-the-workspace.md)).
- **A one-shot planner reads the workspace.** A planner with nobody to ask
  had every Claude Code read refused, inside the workspace too.
- **A usage limit shows once.** Claude Code reports a limit as a message and
  again as the turn's error, worded alike. The planner chat, the task chat and
  task views, a reload and the task's plain text now show it once, as the
  failure, and a real reply before it stays (#79; thanks
  [@mayuriphad](https://github.com/mayuriphad), #96).
- **A resumed attempt keeps the paused attempt's uncommitted work in an
  isolated run.** A continue starts at the integration tips and restores the
  previous attempt's unlanded edits. If a conflict prevents that, the agent is
  told which preserved branches hold the work.
- **A plan edit after a run no longer shows every task as not done in the
  TUI.** The tasks were still completed; only the display read as if the run's
  work had been lost.
- **The TUI follows the session it shows.** Runs started by autorun, the
  planner's run tools or the supervisor, and the supervisor's reports after a
  run's end, are drawn without waiting for you to act.
- **An autorun plan's tasks show while the planner is still replying, and a
  message sent mid-run shows "Planning…".** The TUI tracked the planner's turn
  and the run in one status, so each could end the other: a run autorun
  started inside the turn that landed its plan left the plan pane empty until
  the turn ended, and a task update during a turn sent mid-run hid
  "Planning…", Esc-to-stop and Send now, and broke the held-prompt queue. The
  turn and the run now have separate states.
- **A failure that is not the planner's no longer ends a planner turn in the
  TUI.** A task log that would not load, an approval answer that could not be
  delivered or a failed session delete still print their error, but
  "Planning…", Esc-to-stop and Send now stay up and held prompts stay held
  until the turn really ends.
- **Running, stopping or a plan update during a planner turn no longer makes
  the VS Code chat think the planner has finished.** The working indicator,
  Esc-to-stop, queueing a message and Send now keep working until the turn
  ends, and a chat panel reloaded mid-turn shows the planner as working.
- **A coding-agent planner's reply stays beside the plan or edit it submits.**
  The message used to vanish the moment the turn settled, live and on reload.
- **A user message is no longer shown twice on replay**, and a view rebuilt
  mid-turn shows the turn's inputs.
- **A checkpoint's summary can be read in full in VS Code**, with Show full and
  Show less under its first line.
- **A task's runner is never swapped for another.** A plan or edit that names a
  runner the plan may not use is refused, instead of being silently moved to
  the first allowed runner; the model allowlist now walks subtasks as well as
  tasks and says what it changed
  ([ADR-0003](docs/adr/routing/0003-per-runner-model-allowlist.md)).
- **A subtask can be edited on its own.** A direct edit to a subtask, by its
  dotted label or its title, used to fail with "Task not found"; it now finds
  its target at any depth and checks its dependencies among its siblings, and
  the planner is shown subtasks under their dotted labels.
- **A plan replaced mid-turn keeps the old turn's research out of the new
  plan.** When another plan is adopted while a planner turn is in flight, that
  turn's saved subagent steps no longer land in the adopted plan or its save,
  and the old plan's run is stopped with it, so no agent of the old plan is
  left running.
- **Executing a plan whose tasks are all done announces the end once**, not
  twice.
- **An Ordewell-tool approval is logged as decided on Codex too.** Claude Code
  and Codex now cancel a permission request still open when the turn ends
  (Claude Code keeps it while background work that may have raised it runs),
  and a Codex MCP call is forgotten once it completes, so an approval can no
  longer take its tool from a finished call.
- **A planner process a failed send killed takes its token with it**, a start
  that lands after a reset or a newer conversation takes its own process and
  token back, and a permission answer the runner cannot take no longer surfaces
  as an unhandled rejection.
- **A runner's last line is not lost.** A pipe that closes with a final line
  that has no trailing newline — often the failure or the turn end — now
  delivers it, a process that dies mid-turn reports its stderr instead of
  hanging, and a failure inside a consumer fails the turn rather than escaping
  as an uncaught host exception.
- **Stopping a run goes before its runners are killed**, so a conflict repair
  that fires as the old session is killed cannot land work the stop just
  cancelled; and a second Mark complete no longer lands and announces the task
  again.
- **A planner's response survives any character.** A reply whose bytes are
  split across two reads is decoded once, so a multi-byte character is no
  longer turned into `�`.
- **Emoji and combining characters edit as one unit in the terminal UI.** The
  composer's cursor, backspace, delete, selection and line truncation move by
  grapheme, so `⚠️`, a family emoji and an accented `é` are no longer split.
- **Deleting a live session works.** The session is stopped before its file is
  removed, so a running session can no longer write itself back and reappear in
  the list.
- **A webview message that fails says so.** A handler error used to be dropped
  as an unhandled rejection; VS Code now logs it and shows the message.
- **An approval the runner never waited on is no longer announced as waiting.**
  An Ordewell tool, and a task's request under an auto-approving mode, is
  allowed at once; the chat still told you "Task N waits for approval" for it.
  The log now records that the request was already decided, and the notice, the
  task view and a saved-log read leave it settled.
- **A wrapped system notice keeps its colour in the terminal UI.** The second
  and later rows of a system, error or run-update line now stay grey, red or
  yellow like the first, and the doubled `·` before a system notice is gone.
- **A run that ended on a failure ends with the plan it failed in.** Loading a
  session after a failure left the run waiting on a retry, so the next retry
  would restart a run nobody started and a usage-limit move would arm the
  scheduler.
- **A stop cancels a repair for good.** A stop that arrived while a repair read
  its evidence used to let its merge go ahead anyway; the attempt is no longer
  the task's, so the conflict stays as it was and waits on you.
- **A worktree release after a plan load lets go of the right run's task.** The
  release is bound to the run it was asked in, not the one a plan load put in
  its place, whose records share the task ids.
- **Stop never signals a process-group id the system has recycled.** Once a
  runner's group leader has exited, every signal to its group is preceded by
  asking whether any member is left, so a group Ordewell cannot vouch for is
  left alone.
- **A descendant holding a runner's pipes no longer hangs its turn.** A runner
  whose process exited but whose stdout or stderr was still held open used to
  wait for `close` forever; the turn now ends a short grace after `exit`, and
  the output written before it is still delivered.
- **An OpenCode frame handler's throw is the turn's failure.** A throw while
  reading the event stream used to be swallowed until the stream closed,
  leaving a turn waiting on a permission request nobody would see; it now fails
  the turn, and a request Ordewell already allowed is answered even if showing
  it throws.
- **A Claude Code or Codex project MCP server named `ordewell` is left out.**
  Ordewell's own entry is written over that name, so an approval of it would
  never take effect; the planner is told the server was not offered.
- **A dependency cycle is refused as the chain it is.** The refusal names each
  task on the cycle in dependency order and pins it to one of them, instead of
  an unowned error a JSON retry repeated.
- **The terminal UI's run view keeps up with the session it shows.** A task
  updated by another surface shows here too, and starting, loading or forking
  a session begins from an empty run rather than the last one's tasks, merge
  gate and checkpoint.
- **A narrow queued prompt keeps its message.** The takeback hint is given only
  the columns the first row has left, instead of truncating the prompt it sits
  after; a row too narrow for it drops the hint.
- **Clearing a planner model no longer writes the word "undefined".** When the
  daemon reports no effort, `ordewell model` and the terminal UI's `/model`
  write an empty value, as `planner-effort default` does.
- **A read-only Claude task runs the model its plan names.** Under
  `--permission-mode plan` the `claude` CLI ran Sonnet for the `haiku` alias,
  so a read-only task on Haiku ran, and was billed, as Sonnet. The alias is
  now resolved and pinned before the first turn.
- **A planner sees nested files without `tree` installed.** Its workspace
  listing fell back to one level where the `tree` binary was missing (Windows
  by default), so it planned blind to nested files and reported real ones as
  missing.
- **A runner that exits while starting fails in its own words.** A `claude
  --resume` of a session it cannot find was reported as an MCP attach failure
  and respawned with the same arguments; a continue now says the saved session
  was not found, and a fresh start fails with the runner's own message.
- **A planner turn stopped before any reply is recorded as stopped**, not as
  "The planner returned an empty response".
- **A planner turn's stream stops at its close**, so the next turn no longer
  draws the same text twice.
- **The terminal UI keeps the last column of a full-width row.** The plan pane
  lost it on every row, so an effort of `low` read `lo` and truncated lines lost
  their ellipsis.
- **A finished task's log never shows a call as still running.** About half of
  the finished tasks showed `task_complete` as running for good, because the
  runner is ended before it reports that call's result; such calls now close as
  interrupted.
- **`ordewell status` shows each finished subtask once**, under its parent,
  and an id such as `2` no longer resolves to subtask 1.2 when that finished
  first.
- **A task log's header shows the task's settled status**, not "working", when
  its runner was ended before closing its last turn.
- **A daemon publishes its token only once its port is bound.** Two daemons
  starting on one port could leave the listening one's clients refused with
  401.
- **A task waiting at a checkpoint shows so on every surface.** Its row stayed
  "running", without the controls to answer it, until another update arrived.
- **OpenCode starts with `PWD` set to its workspace**, not to the directory the
  daemon or a previous workspace left in the environment.
- **A planner under worktree isolation names files from the workspace root.**
  An absolute path in a task's prompt pointed at your checkout instead of the
  task's own worktree, so a read-only task reported files without the earlier
  tasks' work in them.
- **A failure the runner reports without a `reason` says why.** Its verdict, and
  the supervisor's run update, read "no reason given" even when the runner's
  summary explained the failure; the summary's first paragraph is now used.
- **An approved checkpoint reads as approved to the runner.** The answer was the
  bare word "continue", which a runner could take as no answer to a yes/no
  question and ask again, or stop the task as unapproved.
- **A one-shot planner's backgrounded subagents are waited for.** A planner
  that launched Explore agents in the background and ended its turn waiting for
  them had its session thrown away with no plan submitted; it is now asked to
  wait for them in the same session, as the conversation planner already was.
- **Deleting the session the terminal UI shows starts a fresh one.** The view
  stayed on the deleted session, and every next action failed with a message
  that blamed a daemon restart; that message now names a deletion as well.
- **The session list counts "1 task"** in the singular.
- **Esc closes a task's prompt editor while the planner is running.** In the
  terminal UI's plan pane, Esc armed and then stopped the planner's turn
  before it reached an open task prompt editor or revealed subtask rows. It
  now closes the editor or collapses the rows first.

## [0.9.1] — 2026-10-11

### Security

- **Planners no longer run a repository's config.** Before anyone has
  approved anything, a planner could start what the repository it researches
  named: Claude Code's project hooks, `env` block and helper commands, an
  OpenCode plugin, or a project MCP server on any runner. Now a Claude Code
  planner reads only your user settings, with hooks off; an OpenCode planner
  loads no project config and no language servers; and a Codex planner treats
  the repository as untrusted. The project's instruction files (`CLAUDE.md`,
  `AGENTS.md`) still reach the planner, as text
  ([ADR-0028](docs/adr/planner-envelope/0028-planners-never-run-repository-config.md)).
- **Project MCP servers start only once you approve them.** A server a
  repository declares (`.mcp.json`, `opencode.json`, `.codex/config.toml`)
  is shown to you with exactly what would run, and your approval is
  remembered for that repository and that definition; a changed definition
  asks again. In Full nobody is asked, so it does not start unless the
  allowlist names it (`mcp-server:<name>@<hash>`); `!mcp-server:*` starts
  none. The planner is told which servers it does not have.
- **Web reads have guards that hold without a person.** The private-address
  guard now parses addresses (IPv4-mapped IPv6, shared and unique-local
  ranges, every DNS answer) and connects only to an address it checked.
  Redirects are followed one hop at a time, and a hop to another site is
  decided again. A name is looked up only after the exclusions, the budget
  and your approval pass. Only GET and HEAD are sent, with no credentials,
  and a URL or query that looks like it carries a secret is refused.
- **`curl` and `wget` in the planner's shell are approved per site.**
  Approving one site approves no other. Flags that write files are refused,
  flags that send data or credentials ask every time, startup files such as
  `.curlrc` are not read, and `curl` connects only to the address the guard
  checked. A `curl` or `wget` named by its path is refused, so a script the
  repository ships cannot reuse an approval, and both stay refused in Full
  and allowlist mode. A
  refused read points the planner to its own fetch tool; a refused effect
  points it to an ops task in the plan.
- **OpenCode 2.x planners cannot use code mode's `execute`.** Where OpenCode
  cannot list Ordewell's tools outside code mode, the planner fails to start
  with an error naming the version instead.

### Added

- **Web search and fetch for every planner.** Claude Code, Codex, OpenCode and
  API planners can read documentation and search the web, decided by one
  policy. Guarded asks once per site for a fetch and once per session for a
  search; Full under `auto` reads without asking; `allowlist` mode reads only
  what the allowlist names. Each runner uses its own provider's search where
  it can, and Ordewell's `fetch` and `web_search` otherwise. Research
  subagents get web reads too, and never prompt.
- **Ways to turn web reads down or off.** `!` exclusions win in every mode:
  `!web_search:*` turns every search off, and with `!https://*` and
  `!http://*` every web read. `ordewell.plannerWebReadBudget` /
  `ORDEWELL_WEB_READ_BUDGET` caps the reads in one planner turn, and 0 turns
  them off, Codex's own search included. Every web-read decision appears in
  the research timeline.

### Changed

- **The Stalled badge waits 5 minutes.** A task was marked Stalled after a
  minute without output, which long model turns and slow builds routinely
  reach.

### Fixed

- **DuckDuckGo search works.** Ordewell's own web search reads DuckDuckGo's
  real results page, recognises its bot challenge, and pauses for a short
  while when challenged instead of returning nothing.
- The VS Code model panel names the planner's actual provider instead of
  labelling every planner "via OpenRouter".
- A task card's skill picker reads "Add skill…" instead of "+ skill".
- The VS Code extension's host tests pass again.

## [0.9.0] — 2026-10-10

### Security

- **One research envelope for every planner.** Claude Code, Codex and OpenCode
  planners now research under the same rules as the API planner: read-only
  commands run, anything else is decided by your approval mode, and file
  writes are refused in every mode
  ([ADR-0026](docs/adr/planner-envelope/0026-one-envelope-for-every-planner.md)). An OpenCode
  planner no longer runs its own shell, subagents or any tool its user
  configuration allows; its permission policy is now Ordewell's alone.
- **A program named by its path no longer runs unasked.** `./cat README.md`
  ran a file the repository could ship under that name without a prompt. A
  path-named program now always asks, and approving `gh` does not approve
  `./bin/gh`.
- **The planner's approval settings cannot come from a repository.**
  `ordewell.plannerApprovals`, `ordewell.plannerAllowlist` and
  `ordewell.plannerAllowlistDefaults` are user settings only, and
  `ORDEWELL_APPROVAL_DEFAULTS` joins the approval variables refused from a
  workspace's environment files.

### Added

- **`run_command` for harness planners.** A Claude Code, Codex or OpenCode
  planner runs shell commands through Ordewell, so it can read issues, cloud
  resources or cluster state (`gh issue list`, `az vm list`,
  `kubectl get pods`) during research.
- **Your MCP tools in planning.** A harness planner can use the MCP servers you
  configured, such as an issue tracker or a todo list. Each tool is approved
  like a command; read-only tools on the allowlist run without asking.
- **Planner allowlist.** Standing approvals for planner research: command
  rules (`gh issue list`, `gcloud * * list`), MCP tool rules (`mcp:find-*`)
  and path or URL patterns, with `!` exclusions that always win. A built-in
  list covers read-only commands for GitHub, GitLab, Jira, Azure, Google
  Cloud, AWS and other clouds, Kubernetes, Docker and Podman, installed
  packages and local processes, plus MCP tools whose names start with a read
  verb. Set it with `ordewell.plannerAllowlist` or `ORDEWELL_APPROVAL_ALLOW`,
  and turn the built-in list off with `ordewell.plannerAllowlistDefaults` or
  `ORDEWELL_APPROVAL_DEFAULTS=false`.
- **Approval modes tied to autonomy.** `ordewell.plannerApprovals` /
  `ORDEWELL_APPROVAL_MODE`: `auto` (default) asks you in Guarded and, in Full,
  runs only the allowlist and refuses the rest without waiting on anyone, so
  the plan carries the change as an ops task instead. `ask`, `allowlist` and
  `allow` set it explicitly.

### Changed

- A Claude Code planner runs in Claude Code's `default` permission mode, with
  its tool requests answered by Ordewell, instead of `dontAsk`. A Codex
  planner asks before a user MCP tool instead of failing it.
- A command whose words the shell globs or computes, or that a leading
  `VAR=value` redirects, is never covered by an allowlist rule.

### Fixed

- **OpenCode 2.x.** Ordewell recognises OpenCode 2's MCP status, so planners
  and tasks start on it again, and lists its own tools outside OpenCode 2's
  code mode, so tasks find `task_complete` and `checkpoint`. The planner's
  policy also covers OpenCode 2's renamed `shell` and `subagent` tools and its
  `browser` tool.

## [0.8.1] — 2026-10-10

### Changed

- Up to five AI tasks now run at once by default, up from three. Change it with
  `ordewell parallel <n>`, `/parallel` or `ORDEWELL_MAX_PARALLEL`.

## [0.8.0] — 2026-10-10

### Security

- **A Claude Code planner can no longer write through its native plan file.**
  Claude Code's plan mode let a Bash heredoc write its own plan file, inside or
  outside the workspace, even with `Write` disallowed. A Claude Code planner
  now runs under `--permission-mode dontAsk` with `Bash`, `PowerShell`,
  `EnterPlanMode` and `ExitPlanMode` withheld alongside the edit tools, on
  fresh and resumed sessions alike. It researches with `Read`, `Grep` and
  `Glob`; it no longer runs shell commands
  ([ADR-0008](docs/adr/planner-envelope/0008-planner-exploration-envelope.md)).
- **A runner never inherits another Ordewell's MCP credential.** When Ordewell
  runs inside a task of another Ordewell, `ORDEWELL_MCP_TOKEN_*` variables from
  the host or workspace environment are dropped, and a parent's server entry
  and allow rule are removed from an inherited `OPENCODE_CONFIG_CONTENT`. Only
  the attempt's own launch variables carry a token.

### Added

- **Skills, unified.** Planner skills and task skills are now one thing: a
  `SKILL.md` folder (the Agent Skills format) with `applies-to: planner | task`
  (default `planner`) and Claude Code's `disable-model-invocation` and
  `user-invocable` fields. Skills live in `~/.ordewell/skills/` (global, written
  by you) or in a workspace's `.ordewell/skills/`, which is now committed to
  git (the `.ordewell/.gitignore` carves it out) and so reaches every task
  worktree; a task can write a skill there for later tasks. On a name clash the
  global skill wins and the workspace copy is reported as shadowed. All
  built-in skills are user-only. See [docs/skills.md](docs/skills.md) and
  [ADR-0024](docs/adr/planner/0024-unified-skills.md).
- **Task skills.** The planner attaches a skill to a task or subtask, and
  Ordewell puts its text in that task's prompt when it starts, so it works on
  every runner. In VS Code, skills are chips on task and subtask cards, locked
  while the plan executes like a task's model and mode; the TUI sets them with
  `K` or `/task-skills`. A name that does not exist yet is a warning when a
  plan is submitted, as is a workspace skill that is not committed (task
  worktrees only get what is committed); if a name still does not resolve at
  start, the task fails before its runner is spawned. Skills are resolved where
  the task runs, so skills created by an earlier task in its worktree are found.
  The skills an attempt was given are recorded on it and shown at the top of
  its task log. The planner sees and validates each task's skills on every planner
  path, including the API-key planners and plan edits, and sees them in its plan
  view and in `task_query`.
- **`tdd` is a task skill.** `/tdd` asks the planner to attach it to the tasks
  it fits.
- **The planner can load skills itself.** A planner with tools attached sees
  the model-invocable planner skills and loads one with the `load_skill` tool.
- **`ordewell task-skills <id> [a,b|none]`** (and `/task-skills` in the TUI)
  attaches task skills to a task; with no names it lists the task skills and
  marks the attached ones.
- **`ordewell skills`** lists the skills a workspace sees, with scope,
  `applies-to`, who can invoke each, any shadowed copy, and any skill folder
  skipped for an invalid name (lowercase letters, digits, `-` and `_`, starting
  with a letter or digit); `--json` for scripts.
- **Skills in a multi-repo group.** A group root's own `.ordewell/skills/` is
  read in place and each repo's committed folder is read as checked out (in the
  task's worktree when it runs). The planner's catalog, `/name`, the chips,
  `ordewell task-skills` and `ordewell skills` all see the same set; global
  still wins.

### Changed

- **Tools or nothing.** A task or coding-agent planner checks Ordewell's MCP
  tools after spawn and respawns once if they cannot connect. A second attach
  failure fails the task or planner turn before its prompt is sent.
- **Checkpoints use the `checkpoint` tool only.** Text checkpoint markers are
  no longer interpreted.
- **A coding-agent planner plans through tools only.** A Claude Code, Codex or
  OpenCode planner's plan or edit lands only from an accepted `submit_plan` or
  `edit_plan` call; plan JSON in its reply is prose. A one-shot planning
  session that ends without an accepted submission gets one corrective
  session, then fails with the reasons its calls were refused.
- Leftover plugin manifests in `~/.ordewell/plugins/` are skipped, with one
  notice at host startup.
- **`/name` keeps your text.** The message is sent as you typed it, with the
  skill's instructions beside it. The conversation records a snapshot of the
  skill as loaded and shows a one-line notice with its path (shortened and
  displayed correctly on Windows). In planner chat a `/word` that names no
  skill is plain text: in the TUI it goes to the planner as typed, where it used
  to be reported as an unknown command. In the TUI task view an unknown `/word`
  is still refused as an unknown command, and a skill name points to
  `/task-skills`.
- **TDD is no longer applied to every task by default.** The `tdd` toggle is
  gone; use `/tdd` or attach the skill to the tasks that need it.

### Fixed

- Skill files saved with CRLF line endings or a UTF-8 BOM (as git does for a
  committed skill on Windows) now load; their frontmatter was not read.

### Removed

- The terminal transport and its tmux requirement.
- Plugin runners and `ordewell plugins`.
- `ordewell terminal`, TUI `/terminal` and `t`, and the Structured/Terminal
  badges. Press Enter on a task in the TUI plan pane to open its task log.
- The completion marker; only an attempt-bound `task_complete` call completes
  a task.
- The `verify` and `tdd` mode toggles, and the `ordewell tdd` and `ordewell
  verify` commands with them, and `/tdd on|off` and `/verify on|off` in the
  TUI; `/tdd` is now the skill directive.
- The runner-transport setting, its pill, `/transport` and `ordewell
  transport`. Runners are structured-only
  ([ADR-0025](docs/adr/runners/0025-structured-only-runners.md)). A saved plan pinned
  to the terminal transport now runs structured.
- **Daemon API:** `SettingsResponse` no longer carries `tdd`, `verification` or
  `runnerTransport`, and a settings update that sends them ignores them.
  `/api/commands` lists no commands, and `POST /api/commands/:name` answers
  404.

## [0.7.2] — 2026-10-07

### Security

Planner research runs shell commands under a command policy: some are run
without asking, some ask, and some are refused outright. These inputs slipped
past the refusal tier, so a command that should have been refused asked for
approval or ran. Each is now refused.

- **A `!`-prefixed command is refused.** `!` is a shell keyword that negates the
  pipeline after it, and the command behind it was not judged as the command
  it is.
- **A line with more than 32 substitutions is refused**, instead of being
  judged on the first 32 and letting the rest through.
- **An interpreter fed through stdin counts as piped.** `bash <<< '…'`, a
  here-document, `sh < file` and `<&` hand an interpreter code exactly as
  `… | sh` does, and are refused the same way.
- **Every spelling of an inline-code flag is read.** Combined and glued flags
  (`bash -lc`, `perl -lne`, `perl -e'…'`), `node -p` and `--print`, `php -r`,
  PowerShell's `-EncodedCommand` and any abbreviation of its code parameters,
  `cmd /q/c`, `deno eval`, a `data:` URL handed to `node`, `deno` or `bun`, and
  PowerShell's positional command. A versioned or suffixed interpreter name
  (`python3.12`, `node22`, `nodejs`, `pwsh-preview`) is the interpreter too.
- **Quoting and escaping no longer hide a command inside a substitution.** A
  quoted or escaped `)` ended `$( )` early, `` \` `` inside backticks was not a
  nested substitution, a `${…}` holding a quote, paren or escape could close a
  `$( )` at the wrong place, and `$'…'` was lexed as plain single quotes, so a
  `\'` inside it let the rest of the line pass unread. A substitution the
  policy cannot read to its end now refuses the line.
- **A `<<` that is not a here-document no longer hides the lines after it.**
  Inside a comment, a `${…}` or `$[…]` expansion, or `(( ))` arithmetic, `<<`
  is not a here-document, but it was treated as one and the following lines
  were skipped as data. They are now read as commands; `(( ))` and an
  unreadable `${…}` refuse the line. A here-document body is still skipped to
  its delimiter, and an unclosed one refuses the line.
- **Command names are matched case-insensitively for refusal.** `DEL`, `Rd`,
  `RM` and `CMD /c` run on Windows and on case-insensitive filesystems, but a
  re-cased name was not recognised as the refused command. The permitted tier
  stays exact-case, so a re-cased name never gains the no-prompt tier.
- **`NAME+=value` is an assignment prefix**, and `env` takes any word holding
  `=`, so neither hides the command that follows from the refusal checks.
- **Windows `cmd` forms are read the way `cmd.exe` reads them.** `cmd/c del x`
  is `cmd /c`, `,del x` is `del`, and `cmd;/c del x` is refused. A command word
  still holding a `/` or `=` — `cmd"/c"`, `del=x` — is refused rather than read
  wrong, a drive-absolute path such as `C:/Git/usr/bin/rm.exe` can no longer
  scope to the bare drive, `call` is unwrapped to the command it runs, and
  `start` is refused.

### Changed

- **In the cmd dialect, a program path written with forward slashes is refused
  during planner research.** Use backslashes. A forward-slash path is read
  wrong by the policy — as a switch, or as the wrong program name — so it is
  refused instead.
- **A runner starts in its own process group without a controlling
  terminal.** A prompt that reads `/dev/tty` now fails instead of waiting on
  the terminal Ordewell runs in.
- **Stopping a planner turn is reported as a stop, not an error.** However the
  planner's backend names the error it throws on the way out, the TUI, the CLI
  and VS Code stay quiet for a stop, and the daemon answers 409
  (`planner_turn_stopped`) without logging a fault. A real failure whose
  message mentions "aborted" is still reported as one.

### Fixed

- **Stop ends everything a task started.** On Linux and macOS, stopping a task
  used to signal only the runner's own process, so the shells, MCP servers,
  test runs and dev servers it had started kept running. A runner now gets a
  process group of its own and Stop signals the whole group; quitting
  Ordewell, or pressing Ctrl-C in the terminal it runs in, does the same. An
  interactive (pty-wrapped) task is the exception: its agent runs in a session
  of its own under `script`, so Stop reaches `script` and relies on the pty
  hangup to end the agent and its foreground children. A process the agent
  deliberately detached can outlive Stop.
- **A runner that fails to start no longer stays running.** A Codex app-server
  whose handshake failed or timed out, or an OpenCode server that never
  became ready, was left running with nothing attached to it.
- **Non-ASCII output survives.** A character split across two reads of a
  runner's output turned into `�` in the task log and in error messages.
- **A reply to a runner that just exited no longer crashes the daemon** on the
  terminal transport.
- **Terminal-transport runners no longer inherit `CLAUDECODE` or Node debugging
  flags** from the process that started Ordewell, matching the structured
  transport. A workspace that sets one on purpose still passes it.
- **A second interrupt no longer overwrites the first** on Codex when it is
  asked for before Codex has named the turn.
- **OpenCode no longer accumulates listeners and buffer.** A retry delay left
  its abort listener behind, and the server banner was read without a bound
  on the pending line.
- **The scheduler no longer starts what it should not.** A task could be
  started after Stop, after it stopped being ready, or after the plan changed,
  and a start could push the run past the parallel limit. Each task is judged
  again just before it starts.
- **A failure while settling a verdict no longer leaves a task integrating
  forever.** The task now fails (a conflict repair waits on you, as its
  conflict did), the run halts, and the error is shown instead of being lost
  as an unhandled rejection.
- **Isolated-run start-up is safer.** A stash that fails keeps your choice open
  instead of dropping it, a stash that succeeds is always announced, and a run
  stopped while it was being set up no longer opens afterwards.
- **Queued plan edits are applied once, and to the plan they were meant for.**
  An edit could be applied twice after a reload, the run could go on before the
  planner's answer was applied, and an answer arriving for a plan you had
  since replaced could land in the new one. One drain runs at a time, and an
  edit sent during it is drained after.
- **A queued message you removed stays removed.** It could come back after a
  reload; a message the planner already has can no longer be removed.
- **Merging a task with itself no longer counts as two tasks.** Naming the
  same task twice in a merge now leaves one task, which a merge refuses.
- **Changes are saved before they are shown.** Approving a review,
  rescheduling, interrupting a task, controlling a queued task message and
  Merge all announced the change before saving it.
- **A planner turn that outlives its plan no longer writes into the next
  one.** A turn that settles after a new plan, another session or a closed
  session replaced its own is discarded; a superseded compaction no longer
  ends the planner turn that followed it; a second planner message sent while
  a turn is in flight is refused as busy.
- **Worktree landing cannot be undone mid-merge.** Hand-off, discard and
  orphan pruning now wait for a landing in flight instead of rolling back the
  merge it was making.
- **A git command can no longer hang forever.** One stuck on a hook is stopped
  after ten minutes and the error names the git subcommand that timed out.
- **A fatal error in the TUI stays on screen.** It was printed on the
  alternate screen and wiped when the screen was left.
- **A lost daemon connection is noticed.** The TUI used to show a run as still
  going, and `ordewell run` exited 0; the TUI now says the connection was lost
  (task statuses stay as last reported, since the daemon may still be running
  them), and `ordewell run` exits 1.
- **A stray rejection no longer takes the daemon down** with every session's
  runners. Starting a plan or loading a session over a live one now stops the
  old session's runners and planner turn instead of leaving them running.
- **OpenRouter is no longer reported as configured** when only
  `OPENAI_API_KEY` is set.
- **A task awaiting you shows as awaiting, not pending,** in CLI output.

## [0.7.1] — 2026-10-06

### Added

- **A message reaches a running task between tool calls.** On the structured
  transport, a message you send to a working Claude Code, Codex or OpenCode 1.x
  task is handed to the runner at once, and the model reads it after the
  command or edit in flight, inside the same turn. It used to wait until the
  turn ended, which for a task is usually when the work is done. The queue
  marks a message the runner already has as handed over (it can no longer be
  removed), and the task log shows it where the model read it. OpenCode 2.x,
  and a runner that refuses a message, keep the old behaviour: the message
  opens the next turn (ADR-0023).
- **Force send.** `ctrl-s` in the TUI task view, or *Send now*
  (`Ctrl+Enter`) in the VS Code task log, interrupts the running step and
  delivers the message straight away, ahead of anything queued. With the
  composer empty, `ctrl-s` force sends the selected queued message. The task
  stays in progress throughout. On Codex the interrupt stops the agent
  waiting on a command, not the command itself.
- **Answer a task's checkpoint from the TUI and the CLI.** The TUI task view
  shows the whole question as a card, answered with `ctrl-y` (approve) or
  `ctrl-g` (reject, with the composer text as the reason).
  `/checkpoint <id> approve|reject [reason]` and
  `ordewell checkpoint <id> approve|reject [reason]` work from anywhere, and
  the chat notice reads "Task N asks: … — t on it to answer".

### Changed

- **Internals reorganized behind narrower modules.** OpenCode 1.x and 2.x share
  one HTTP transport, each task row's state is decided once in core for the TUI
  and VS Code, each runner's Ordewell tools are declared in one place, plan
  editing has its own module, and what differs between change, ops, repair and
  continued attempts is read from one attempt kind. No behaviour change is
  intended beyond the fixes below.

### Fixed

- **OpenCode 2.x task logs show file edits as diffs**, as they do on 1.x. An edit
  row used to say only that the edit succeeded.
- **A message sent to a task is never lost.** A message still queued when the
  task reported done used to vanish with the task; the verdict now waits for
  it, and a report made before the agent read a message no longer counts. A
  message that can no longer reach the runner — its process ended, or its
  turn failed — is shown as undelivered, with its text.
- **A merge or clean-up never deletes a live task's worktree.** Stop puts the
  tasks it ends back to not started and keeps their worktrees; Merge all, Clean
  up and Discard leave a run alone while any task in it is live; and work that
  never landed is kept on an `ordewell-preserved/<run-id>/<task>` branch
  before a worktree is removed.
- **A task interrupted at a checkpoint can ask again.** An interrupt or a
  force send left the open checkpoint call pending, so the agent's next
  checkpoint was refused and the task stayed stuck at the old one.
- **The TUI shows how to answer a runner's tool request right under it**
  (`ctrl-y` allow, `ctrl-t` allow for the task, `ctrl-g` deny), and the notice in
  other panes names the keys too.

## [0.7.0] — 2026-10-05

### Added

- **A task reports done and asks its questions through Ordewell's own tools.**
  On the structured transport, a Claude Code, Codex or OpenCode task can finish
  by calling `task_complete` and ask you something by calling `checkpoint`,
  instead of printing the `<<<ORDEWELL_DONE_…>>>` and
  `<<<ORDEWELL_CHECKPOINT: …>>>` markers itself. Call and marker are the same
  evidence: whichever arrives first settles the attempt. Only a done call
  passes; a blocked or failed call ends the task with the reason the agent
  gave, and a call's summary is the output its dependents receive. The printed
  marker stays as the fallback for the terminal transport, plugin runners, and
  any session where the server did not attach. Nothing extra to install — the
  server ships with Ordewell and is injected into the runner it starts (#46).
- **A structured planner reads the live catalog and submits its work through
  tools.** A Claude Code, Codex or OpenCode planner lists the enabled runners
  and models with `list_runners` and `list_models`, reads tasks with
  `task_query` and `task_output`, and submits or edits the plan with
  `submit_plan` and `edit_plan`. The catalog is read when the call is made, so
  a runner you enable, or a model you allowlist, while the conversation is open
  now reaches the plan; a plan naming a runner that is switched off is refused
  by name. The plan and the `taskOps`/`taskQuery` JSON envelopes stay as the
  fallback (#69).

### Changed

- **A task's file edits read as diffs, on every runner.** An edit row in the
  TUI and VS Code task log now says what changed ("Added 3 lines, removed 2
  lines"). Below that come the edited lines, numbered, with additions marked
  `+` in green and removals `-` in red. Collapsed, a row previews the first ten
  lines; the detail switch (ctrl+o in the TUI) shows all of them. Claude Code
  and OpenCode rows used to say only that the edit succeeded.
- **A Codex patch shows one row per file**, named for the change
  (`Add`, `Update`, `Delete`), with paths relative to the task's worktree. A
  patch to six files used to be one row listing six absolute paths.

### Fixed

- **A long path in a command row keeps its file name in view.** The TUI and
  VS Code cut it from the left instead of the right, and VS Code shows the
  whole path on hover. A worktree path used to hide the file name entirely.

## [0.6.4] — 2026-10-04

### Security

- **Approving one `cd` no longer approves every later one.** A `cd` the planner
  could not follow — `cd "$HOME"`, `cd ~`, `pushd`, `builtin cd` — was
  remembered as approved for the whole session, and the paths after it are
  judged from the workspace root. Once `cd "$HOME"` was approved,
  `cd "$HOME" && cat .ssh/id_rsa` ran without a prompt. Such a command is now
  approved for that exact line only.
- **`builtin eval`, `builtin source` and `enable -f` are refused** during
  planner research, like `eval` and `source`. `builtin` hid the command it
  ran, so these only asked for approval, and one approved `builtin echo`
  covered them for the session. `enable -f` loads a library file into the
  shell and runs its code.

## [0.6.3] — 2026-10-04

### Security

- **Planner research no longer reads outside the workspace through a `cd`
  chain.** 0.6.2 followed `cd … &&` chains so research inside the workspace ran
  without a prompt, but a segment that ran no command — `X=1`, a redirect
  alone — hid the `||` or `|` that made the `cd` uncertain, and a `CDPATH` set
  on the same line could send a bare-name `cd` outside. Commands such as
  `cd nonexist || X=1 && cat ../secret` then read outside the workspace with
  no prompt. Following is now decided as each operator is read, and on a line
  that can steer a `cd` it asks again.

### Fixed

- **OpenCode 2.x runs on the terminal transport.** Its interactive command
  takes no `--model` or `--agent`, and its `run` has no `--variant`, so tasks
  either exited at once or ran on the wrong model. Ordewell reads the installed
  version and gives 2.x its own command lines: the TUI gets its agent and model
  through its config, `run` gets the variant on the model id, and both run on
  their own server in the task's directory. 1.x installs are unchanged.
- **The terminal transport runs TTY-needing runners on macOS without tmux.**
  Ordewell called `script` the util-linux way, which macOS's `script` rejects
  (`illegal option -- f`), so OpenCode tasks failed at once without tmux.
  macOS and the BSDs now get their own `script` invocation.
- **Codex tasks on the terminal transport no longer hang without tmux.**
  `codex exec` reads a piped stdin to its end before it starts, and Ordewell
  kept the task's stdin open, so the task never finished. A run with no
  terminal and its prompt in its arguments now has its stdin closed.

## [0.6.2] — 2026-10-04
### Changed

- The autonomy levels are now **Full** and **Guarded** (were Full auto and Auto):
  `/auto full` and `/auto guarded`, `ordewell auto full|guarded`. `auto`, `on`
  and `off` still work as aliases.

### Fixed

- A task waiting on a tool approval no longer also shows as idle once it has
  been silent for a minute; idle watching resumes when its last open approval
  is answered or withdrawn.
- **A `cd` into a repo inside the workspace no longer prompts.** Planner
  research asked for approval on `cd api && git log && cd ../web && git log`
  although both directories are inside the workspace: `cd` was never read-only
  navigation, and `../web` was judged from the workspace root instead of from
  `api`. A `cd` to a literal directory now runs without a prompt, and a chain
  of them joined by `&&` is followed, so later paths are judged from where the
  shell will be. Anything the classifier cannot follow — `;`, `||`, subshells,
  `$(…)`, a variable, `cd -`, or `CDPATH` set — behaves as before.
- **Planner search works on a Mac without ripgrep.** Without `rg` the search
  falls back to the system `grep`, and macOS's `grep` has no `-P`, so every
  planner grep and symbol lookup failed with `invalid option -- P`. The fallback
  now asks the machine's `grep` which regex mode it has and uses `-E` where
  `-P` is missing.
- **OpenCode 2.x works as a planner and a structured-transport runner.** OpenCode
  2.x replaced its server API, so planning with it failed at once with
  `POST /session failed: 405 Method Not Allowed`. Ordewell now recognises a 2.x
  server and speaks its API — plans, tasks, permission requests, interrupts,
  subagents and resumed sessions — and keeps the 1.x protocol for older installs.
  The terminal transport is not covered yet: 2.x's interactive command takes no
  `--model` or `--agent`, and its `run` command takes the variant on the model
  rather than as `--variant`.

## [0.6.1] — 2026-10-02

### Added

- **Ops tasks.** A plan can now carry a goal through to the operations around
  it — redeploy and watch the pipeline, whitelist an address, provision a
  resource, push a tag, reword commits. An ops task changes no repository files:
  it runs in your checkout, never in a worktree, in the session's mode, and in
  parallel as its dependencies allow. The planner decides which tasks are ops
  and splits "bump the version and redeploy" into a change and an ops task; you
  can flip a task with `O` in the TUI, `/task-ops`, `ordewell task-ops` or the
  task card in VS Code until it starts. An ops task that changes tracked files
  waits for you instead of completing, and a retry is told what the attempt
  before it did. (ADR-0020)
- **Merge gates, and Merge all during a run.** An ops task or a manual task that
  depends on change tasks waits until their work is merged into your branch, and
  says so ("waits for Merge all"). Merge all now works mid-run: it merges what
  has landed, the run goes on, and the waiting tasks start by themselves. A run
  with nothing else to do shows as paused for Merge all. Force start, or running
  a single task, passes a gate after a confirmation naming what is not merged
  (`--yes` answers it in the CLI). Ordewell still never merges for you.

### Changed

- **A dirty tree holds a run at its first change task**, not at its start, so a
  run of only ops tasks is never blocked by uncommitted changes.

## [0.6.0] — 2026-10-02

### Changed

- **The structured transport is now the default, and tmux is optional.** Tasks
  are driven through their runner's own protocol instead of a terminal screen
  and keyboard, for Claude Code, Codex and OpenCode alike; the experimental
  label is gone. To go back to the terminal transport, run `/transport terminal`
  (or `ordewell transport terminal`), or switch off the Structured toggle in
  VS Code; a choice you already stored is kept, and it applies from the next
  run. tmux is now needed only by the terminal transport, to give each task a
  terminal window you can open. Without it Ordewell starts as usual, and a run
  on the terminal transport says what is unavailable and how to get it. A runner
  with no structured connector still falls back to the terminal, with the reason
  shown on the task.
  - **Codex and OpenCode structured connectors.** Codex tasks run over
    `codex app-server` and OpenCode tasks over `opencode serve`, so those runners
    get the structured task log and runner approvals Claude Code already had.
  - **Full auto and Auto.** Two autonomy levels, set with `/auto [full|auto]`
    and shown on every surface. Each runner's manifest says what a level means
    for it, and the plan's level is held rather than rewritten when a task
    starts.
  - **Claude tasks ask clarifying questions in plain text.** A Claude Code task
    on the structured transport asks in its reply and waits for you, instead of
    using its built-in question tool.
- **The VS Code task log's message box works like the planner's.** Enter sends
  and Shift+Enter starts a new line; one button sends what is typed, stops the
  live turn when nothing is, and greys out when there is neither. Esc twice
  stops the turn too, with a hint after the first press. The separate Interrupt
  button is gone.

### Fixed

- **Opening a structured task after reopening a session.** `t` and `/terminal`
  looked for a tmux window the task never had, and said it "hasn't opened a
  terminal yet". A task with a saved log now opens that log, and a task with
  neither says so plainly.
- **The terminal UI keeps your place when you scroll back.** The planner chat
  jumped to the newest line whenever a block arrived, and a task log slid what
  you were reading upward as lines came in below. Both now hold the lines you
  were on while you read back, and follow new output once you are at the bottom
  again. What you send yourself still brings the pane to the bottom.
- **Live logs in VS Code follow new output again.** The task log, the planner
  conversation and a task card's runner output now stay on the newest lines
  while you are at the bottom, and stop following as soon as you scroll up to
  read back. Before, the task log never followed, the planner could lose its
  place when a large block arrived, and the runner output pulled you back down
  on every new line.

- **Fewer pointless approval prompts from planner research.** A search pattern
  or filter program that starts with `/` — `grep "/api/users" src`,
  `find . -path '/x/*'`, `sed -n '/start/,/end/p'`, `git log --grep=/fix/` — is
  no longer mistaken for a file outside the workspace, and `/dev/null` and the
  standard streams never ask. Files those commands read are still confined.
- **One prompt per command.** A command that needs approval and also reaches
  outside the workspace, or reads from several outside directories, now asks
  once and lists everything it covers, instead of one prompt after another.
  Each directory is still granted on its own.

## [0.5.6] — 2026-09-30

### Added

- **CI runs the VS Code integration test and reports coverage.** Every push
  now builds a real VS Code, drives the extension against a synthetic runner,
  and prints each package's statement/branch/function coverage in the job's
  summary — report-only, so it never fails a build on a percentage.
- **An experimental *structured* transport for Claude Code tasks.** Turn it on
  with `/transport structured` (or `ordewell transport structured`); the next
  run drives each Claude Code task through its own protocol instead of a tmux
  screen and keyboard, so "running", "waiting for approval" and "waiting for
  input" are read from the runner rather than guessed from silence. Off by
  default, and copied onto the plan when a run starts, so a change applies from
  the next run. A task whose runner has no structured connector yet (Codex,
  OpenCode) still runs on the terminal transport, with the fallback and its
  reason shown on the task — never a silent downgrade.
- **A task log for structured tasks, in the TUI and VS Code.** `t` or
  `/terminal` on a structured task swaps the TUI's chat pane to its log; VS Code
  opens the same log in an editor tab on demand from the task's "Open log". The
  log streams live and is saved one file per attempt, so reopening a session, or
  restarting the daemon, rebuilds the same view.
- **Runner approvals as cards in the task log.** When a task's runner asks to
  use a tool its mode does not cover, the request appears inline and waits — with
  *Allow*, *Allow for this task* where the runner offers its own session-scoped
  grant, and *Deny* with an optional note the agent reads. A task with a pending
  request shows a waiting badge and stays in progress; cancelling, stopping or
  retrying denies whatever is still open.
- **Talking to a running structured task.** A message sent to a task is queued
  and delivered when its turn ends, and can be taken back before it goes; a turn
  can be interrupted mid-flight. A turn that ends without the completion marker
  leaves the task waiting for input (or at a checkpoint) with no verdict
  invented, and a reply resumes it.
- **Continue a finished structured task.** A completed or failed structured task
  can be continued in its saved Claude session, with the message as the next
  turn; the continued attempt is verified and landed like any other. It is not
  offered for a conflicted task.

### Changed

- **The plan saves to disk the moment a task settles**, not only at certain
  points in a run, so a crash or a closed session loses less: reopening finds
  the last task's verdict already on disk.
- **TaskOrchestrator and Session were split into focused modules** — isolation
  and conflict repair, the runner-exit classifier, message queue and readiness,
  and the wiring that builds them — with no change to what a run does. Session
  itself is down to one composition root.

### Fixed

- **OpenCode's terminal fits its tab.** The agent was floored at 80 columns, so
  in a narrower tab its TUI was clipped on the right and its lines wrapped
  mid-word. The floor is now 45 columns, the limit below which OpenCode exits.

- **`/model set` with an API model while a coding agent plans.** Naming an
  OpenRouter (or other vendor) model such as `deepseek/deepseek-v4-flash` used
  to open a picker of the agent's own Claude models and set nothing. It now
  offers to switch the planner to that provider and sets the model. The
  `/model set` suggestions also follow the planner now: with a coding agent
  planning they list that agent's models, not the whole API catalog.

- **An API planner now uses the model you set last.** A planner conversation
  on OpenRouter (or any OpenAI-compatible provider) kept calling the model it
  started with, so `/model` and the model picker changed the setting but not
  the running conversation. The model is now read on every API call, as the key
  already is.

- **An API planner now uses the key you set last.** The planner kept the
  client it built with the first key, so after a wrong key gave
  `401 User not found.` a corrected `/key` (or edited endpoint) still went out
  with the old one, mid-conversation included. The client is rebuilt whenever
  the key or base URL changes, for OpenAI-compatible providers and Gemini alike.
  A missing key now names its own provider and variable, keyless local
  `openai_compatible` endpoints work, and keys and base URLs are trimmed.
  `.env` values in quotes or behind `export` are read without them.

- **An error from the UI while a task starts no longer corrupts that task.**
  Observers (the host broadcast, session persistence) could throw during
  `startTask`; one throwing observer now only fails to notify — the task keeps
  running, its worktree is not torn down, and the next ready task still
  starts.
- **A task that fails to spawn now stops the runner it partially started.**
  Previously only cancel, retry, Mark complete and stop did; a failed spawn
  could leave the runner process alive and the verifier still watching a
  worktree that was already deleted.
- **Cancelling a task that already finished no longer reverts it.** A cancel
  that arrives after the task's verdict has already landed — a race, most
  often when a task finishes right as you cancel it — is now a no-op instead
  of silently putting a completed task back to pending and discarding its
  verdict.
- **An unlisted command-runner is refused, not asked.** `xargs -a list rm`,
  `awk 'BEGIN{system(...)}'` and similar could land at the ask tier with a
  binary-wide remembered grant, contradicting ADR-0008's "refuse is not
  promptable." This narrows the planner's exploration envelope
  ([ADR-0008](docs/adr/planner-envelope/0008-planner-exploration-envelope.md)), it does not
  widen it.
- **Provider keys and the daemon token are written 0600**, even when they
  replace an existing file created with looser permissions — a plain write
  over an existing file keeps that file's old mode, so the write now goes
  through a fresh temp file renamed over the target instead.
- **The usage-limit pause message mentions a kept worktree only when there is
  one.** A paused task in a run without isolation has no worktree, so it is
  no longer told it does.
- **A failed planner turn rolls back even when a task settled mid-turn.**
  Save-on-verdict's background save could bump the same counter the rollback
  guard reads, so a turn that failed right after a task finished kept its
  unanswered message in memory and on disk. Execution-event saves no longer
  block the undo.

## [0.5.5] — 2026-09-28

### Added

- **Planner replies stream as they are written.** Every planner — the API
  providers and the harness planners alike — now shows its reply text as it
  arrives instead of after the turn settles, and a turn that is corrected
  withdraws the text it already streamed. The settled reply still wins: when a
  turn ends, its text replaces whatever was streamed for it, so a retry cannot
  leave a half-answer on screen. A reply that is a plan is never shown as
  prose; it keeps streaming as the "building plan" display until it becomes a
  plan marker.
- **A token line under the conversation.** The TUI and VS Code show what the
  session has used — input, output and cached tokens, per-currency cost, and
  how full the planner's context window is — taken only from what the provider
  or runner reports, and left out where none reports. No prices are guessed.
- **Research subagents draw as their own blocks.** A subagent announced by the
  planner gets a block carrying its brief, model and, when it finishes, its
  outcome and the digest it handed back; its own calls and thinking sit under
  it, and its usage is counted into the token line. A subagent's text no longer
  leaks into the planner's reply. A reloaded session regroups the subagent's
  saved steps rather than showing them loose or twice.
- **Readable command rows, with ctrl+o for everything.** A tool call reads as
  `Name(keyArg)` with one preview line of its output instead of a raw argument
  blob; a refused command, a denied path and a broken command read
  differently. ctrl+o expands or collapses full detail — arguments, whole
  output, subagent children and digests — for the whole conversation at once.
- **Queue a prompt while the planner is working.** A message sent mid-turn is
  held and sent when the turn ends, drawn under the conversation with how to
  take it back — Esc in the TUI unsends the newest one and puts its text back
  in the input, and VS Code withdraws one from the queue badge. The planner
  keeps running either way. ctrl+L clears the TUI conversation but keeps the
  token line.

### Changed

- **Double-Esc stops the planner in the TUI.** With the input already empty,
  the first Esc arms the stop and the second confirms it, so a stray tap cannot
  cancel a turn; the status line says what is armed. VS Code draws a planner
  approval as a card that names what is being approved and who decided it, and
  offers an expand-all button for the conversation.
- **The TUI's piped research log matches the chat pane.** Steps print as
  `Read(src/auth.ts)` rather than `read_file auth.ts`.
- **Adding a task mid-run applies at once.** A planner edit waits for the
  running batch only when it reaches a task a runner is executing. Added
  tasks, and edits to tasks that are not running, land in the plan
  immediately while the running tasks carry on.
- **`S` stops a run in the TUI.** The plan pane's footer names it. A run with
  no task running reads as idle, so Execute can start it again.
- **Cancelling a task keeps its worktree.** Runners are often cancelled
  because they look stuck after finishing, so the work is no longer thrown
  away. Mark complete can still land it, and the next attempt replaces it.
  Removing the task from the plan still discards it.

### Fixed

- **Finished tasks stay finished when the planner rewrites the plan.** A
  planner that answered "add a task" with the whole plan could send finished
  tasks back as pending, and they ran again. That happened both when nothing
  was running and when the change had been queued until the batch finished.
  A task that is done, running or waiting on you now keeps its status and
  content whatever the planner writes, and one the planner leaves out is put
  back. A queued change is applied once, and a reload no longer applies it
  again. A queued change the planner cannot apply is reported, and the run
  continues.
- **A task whose terminal was closed no longer counts as running forever.**
  Closing a task's tmux window, or losing the tmux server, left the task and
  its run "executing" with nothing left to finish them. The task now gets its
  verdict from what the runner printed: done if the completion marker is
  there, failed if not.
- **A runner that hits its usage limit pauses its task instead of failing
  it.** The task waits on you with its worktree kept, so you can retry once
  the limit resets. The run holds rather than spending the same limit on the
  next tasks.
- **A task that passed but could not be merged waits on you.** It no longer
  shows as failed, which contradicted its completion marker. The notice says
  what stopped the merge, such as a worktree that is gone, and the work is
  kept.
- **Reopening a plan keeps a worktree that still holds unmerged work.** The
  crash-recovery cleanup deleted every worktree still marked active, including
  one whose runner was still working under another host. It now keeps any
  that holds commits or edits, and says which tasks they belong to.
- **One "Started" notice per task in the TUI.** A task start could be
  announced several times.

- **The planner conversation draws each turn once.** While a run is going, a
  planner turn reaches the surfaces on two subscriptions at the same time; the
  TUI now shows one reply and one approval card for it, and a reply a reload
  has already drawn is not spoken again.
- **A harness planner's one-shot plan streams to the "building plan"
  display.** `ordewell plan` with research off showed an empty plan display
  while the model wrote the plan, because only the API providers' token stream
  was forwarded.
- **A planner conversation no longer breaks after a turn gives up on its tool
  calls.** When a model kept asking for tools past the turn's budget, the
  history was left with calls nothing had answered, and OpenAI-compatible APIs
  then refused every later message in that session.
- **The command classifier refuses a command name the shell computes.** A
  substitution in the command position (`$(printf rm) -rf build`), a brace
  list, or a path glued onto a short flag (`grep -f/etc/passwd`) is now
  refused or prompted instead of running unprompted; computed arguments are
  confined like any other path, and bash's `|&` reads as a pipe. This narrows
  the planner's exploration envelope ([ADR-0008](docs/adr/planner-envelope/0008-planner-exploration-envelope.md)),
  it does not widen it.
- **VS Code names a check you made as yours.** A task you marked complete
  reads "Marked by you" rather than presenting your decision as a model
  review.

## [0.5.4] — 2026-09-26

### Fixed

- **The VS Code chat panel follows light themes.** The focused chat input,
  hovered and expanded task cards and inline code no longer render as dark
  blocks, hover highlights and the runner chip in the model badge are visible,
  and muted text stays lighter than body text. Thanks to @directsol (#20).

## [0.5.3] — 2026-09-26

### Fixed

- **CLI commands work after the daemon restarts.** A session the new daemon
  had not adopted answered "Session not found" to every task command until
  you ran `ordewell sessions load`; it is now adopted from the workspace and
  the command goes through. The TUI recovers the same way after it restarts a
  stopped server.
- **`ordewell plan --no-chat` counts its tasks.** It printed "Plan: 0 tasks"
  over the tasks it had just made; it now reports them, and says "1 task".
- **npm no longer rewrites the `ordewell` package's `bin` path on publish.**

## [0.5.2] — 2026-09-26

### Added

- **Each project's own environment reaches its planner and agents (ADR-0016).**
  However Ordewell was started — a desktop launcher, another directory, a
  daemon already running for another project — the planner and every task's
  agent now get the project's variables: from its `.envrc` when direnv is
  installed and you have allowed it, then from an untracked `.ordewell/env`
  (`KEY=value` lines), which wins. A `CLAUDE_CONFIG_DIR` there picks the Claude
  Code account a project's agents run under, and task summaries are read from
  that account's transcripts. A blocked `.envrc`, an `.ordewell/env` that git
  tracks, and variables that change how processes load (`PATH`,
  `NODE_OPTIONS`, `LD_PRELOAD`, …) are never applied, and each is reported once
  per run. `ORDEWELL_DIRENV=false` leaves direnv out.
- **Choose how many AI tasks run at once, anywhere.** `ordewell parallel [<n>]`,
  `/parallel [<n>]` in the TUI and in VS Code's chat, and "Ordewell: Set
  Parallel Tasks" in the Command Palette set it; any whole number from 1 up is
  accepted — there is no longer a ceiling of 5. A change applies to a run
  already going: tasks waiting for a slot start at once.

### Fixed

- **A retry resumes a run its failure paused.** Retrying the task whose failed
  verdict halted a full run now starts it and carries on with the plan; it used
  to reset the task to pending and run nothing until the plan was run again. A
  retry after a single-task run still runs only that task.
- **Finished agents no longer pile up.** The agent a verdict leaves open for
  you to read is closed when the run is merged, cleaned up or discarded, and
  when a conflict repair or retry starts a new agent in the same worktree.
  Before, every task left an agent process running, in a worktree that no
  longer existed, until the daemon stopped.
- **A task stopped at an agent's question says so.** When Claude Code stops on
  its folder-trust or Bypass Permissions confirmation — which it shows even in
  Auto mode, in a folder it has never been trusted in — the task now warns that
  it is waiting for you and where to answer, instead of looking busy forever.
  Ordewell never answers these for you. A task that has gone quiet reads
  "quiet — t opens its terminal" in the TUI instead of "working".
- **OpenCode tasks no longer die in narrow VS Code terminals.** OpenCode's TUI
  exits with SIGILL (code 132) below about 45 columns, and each parallel task
  used to open beside the last one, halving the width every time. The agent now
  always gets at least 80 columns; task terminals open without taking focus, so
  parallel tasks share one side group as tabs, and each tab is named after its
  task's order and title rather than a slice of its id.
- **The TUI status line follows the run.** It names the tasks actually running,
  says when the run is only waiting on you, and stops naming a task once it
  finishes. A task's start is logged as a plain line instead of a research step
  that never settled.
- **The CLI finds the session the TUI is showing.** `ordewell handoff`,
  `terminal <n>` and the other one-shot commands default to the TUI's session
  in the same workspace, and `--session-id` accepts the short id
  `ordewell status` prints.
- **`ordewell --workspace <dir>` and `ordewell --port <n>` open the TUI**, as the
  help says, instead of failing as an unknown command; `ordewell handoff` is now
  listed in the help.

## [0.5.1] — 2026-09-26

### Added

- **A conflicted task repairs its own conflict first (ADR-0015).** When a
  passed task's landing conflicts, Ordewell now starts a bounded repair: the
  same task runs again in its kept worktree, on its own runner, model and
  mode, and is asked to merge the latest integration branch in and resolve the
  conflict so both sides' intent survives. The repair only counts when its
  marker appears, its branch really contains the integration tip it started
  from, no conflict markers are left, and the normal landing goes through
  cleanly — a repair that only claims to have done this waits for you like any
  other conflict. `conflictRepairAttempts` (default 2; env
  `ORDEWELL_CONFLICT_REPAIR_ATTEMPTS`, VS Code
  `ordewell.conflictRepairAttempts`) caps how many repairs one task gets; 0
  turns repair off and every conflict waits for you as before. A failed or
  exhausted repair never halts the run and never overwrites the task's own
  pass verdict — Mark complete, retry and resolve-as-a-task all still work.
- **Conflicting tasks name their conflicting files.** The task row, the
  conflict notice and the handoff on every surface — TUI, `ordewell handoff`,
  VS Code and the daemon's API — show which files conflicted, and the *Merge
  all* handoff names the tasks that only landed after a repair, with their
  files, so review knows where to concentrate. The files are cleared when the
  task merges or is retried.
- **Task worktrees resolve the workspace's own packages to their own code.** A
  worktree's `node_modules` is now a real directory mirrored entry by entry
  from your checkout: your own workspace packages resolve to the worktree's
  source, while every other dependency links live to the shared install. A
  package the main checkout no longer has falls back to the copy it can still
  reach, never to a broken link. Cleanup never touches your own
  `node_modules`, and `worktreeSetupCommand` behaves as before.
- **Fewer conflicts in the first place.** `CHANGELOG.md` and
  `packages/*/CHANGELOG.md` union-merge (`.gitattributes`), so two parallel
  tasks appending entries land cleanly; and the planner is told not to give
  parallel tasks the same append-only file to edit.

### Changed

- **Rewind forks the conversation instead of cutting it.** `/rewind` and
  `ordewell rewind <n>` now copy the conversation up to just before the chosen
  message, together with the current task list, into a new session and switch
  to it. The original session keeps its whole conversation, so you can go back
  with `/sessions` or `ordewell sessions load`. The message you rewound to is
  returned in full — `ordewell rewind` prints it so you can resend or edit it.
  Still refused while the planner is answering.
- **The TUI asks before it rewinds, then hands the message back.** Choosing a
  message in the `/rewind` picker, or typing `/rewind <n>`, opens a
  confirmation that quotes the whole message and says the conversation will be
  forked and the code left unchanged. Pick *Restore Conversation* (`1` or
  Enter) to switch to the fork with that message already in the input, ready to
  edit and send; *Never mind* (`2` or Esc) closes it and nothing happens. The
  rewind targets the daemon lists now carry each message's full text.
- **Page keys and the mouse wheel keep the plan selection on screen.** PgDn
  selects the first task fully visible at the top of the new page, PgUp the
  last at the bottom, and at either end they select the last or first task. The
  wheel scrolls freely and moves the selection only if it would leave the pane.
  The `↑↓ to follow` hint is gone, since the selected task is always visible.
- **Integration branches no longer pile up once their work is merged.** After a
  Merge all that merges everything, the run is cleared up: its worktrees, task
  branches and `ordewell/<run-id>/integration` branches go in every repository,
  and the handoff closes on every surface. When a run starts, it also deletes
  other runs' `ordewell/…` branches that your checked-out branch already
  contains — never one a worktree has checked out, one of a run that still has
  a worktree, or one holding work you have not merged. In a folder of
  repositories each repository is decided on its own. A blocked, conflicting or
  failed Merge all deletes nothing, and a sweep that fails only warns.

### Fixed

- **The welcome no longer jumps from the top to the bottom at launch.** The chat
  pane now hangs off the top while its content fits and shows the newest lines
  only once it overflows. The startup refresh no longer posts a "Refreshed…"
  notice; a typed `/refresh` still does.
- **The plan pane no longer scrolls the whole list when you press up.** After
  moving the cursor down past the bottom of the pane, pressing up used to
  scroll everything with the cursor stuck to the bottom row. The pane now keeps
  its place: the cursor walks up to the top visible task, and only then does
  the list scroll — by exactly that task's height, at whatever height each task
  has.
- **You can add the first task to an empty plan.** In the plan pane, `a` was
  swallowed when there were no tasks, and Tab moved focus into a pane that is
  hidden until a task exists. Tab now stays in chat while the plan is empty,
  focus returns to chat when the last task is removed, and the cursor can no
  longer land on row -1 — so the first task you add is selected. Without a
  session, `/add-task` now says to describe a goal first.

## [0.5.0] — 2026-09-25

### Added

- **Each AI task can run in its own git worktree (#12).** In a git repository,
  every AI task gets a worktree on its own branch instead of the shared
  workspace root, so tasks that edit the same files can run side by side
  without overwriting each other. A task that passes its verdict is committed
  and merged into one integration branch per run, lowest plan order first; its
  dependents start only once its work is on that branch. A merge conflict stops
  the task and keeps its worktree — it is never resolved automatically; resolve
  it by hand and mark the task complete, retry it, or add a task that resolves
  it. Nothing is merged into your checked-out branch until you ask: at the end
  of a run you review the diff, merge, discard the run or clean up its
  worktrees — `/handoff` in the TUI, `ordewell handoff` on the CLI, the handoff
  card in VS Code. Uncommitted changes to tracked files hold a run until you
  stash them or choose to run without isolation (`ordewell run --stash` /
  `--without-isolation`). The planner stops ordering tasks just because they
  touch the same file when isolation is on. Worktrees link `node_modules`,
  `.env*` and agent config from your checkout; set `worktreeSetupCommand`
  (`ORDEWELL_WORKTREE_SETUP`) to prepare them another way. Turn the feature off
  with the `worktreeIsolation` setting or `ORDEWELL_WORKTREE_ISOLATION=false`;
  in a folder with no git repository in it nothing changes.
- **A folder of git repositories isolates them together (ADR-0014).** Open a
  folder that holds several independent repositories and each AI task gets a
  task workspace laid out like the folder: a worktree of every repository at
  its usual path, all on one branch name, so relative paths between them keep
  working. A task lands in every repository it changed or in none — if its
  merge conflicts in one, what it merged in the others is taken back and the
  task waits for you, with the conflicting repository named, and its
  dependents wait with it. Repositories directly inside the folder are found on
  their own; list others, or pick a subset, with the `workspaceRepos` setting
  (`ORDEWELL_WORKSPACE_REPOS`, comma-separated). Loose files and folders beside
  the repositories, and any repository that cannot be isolated (one with no
  commits yet), are shared live with every task and named when the run starts;
  the planner is told about them so it does not run two tasks that edit one at
  the same time. Each repository's worktree links its own `node_modules`,
  `.env*` and agent config, plus anything matching the new `worktreeLinks`
  setting (`ORDEWELL_WORKTREE_LINKS`), such as `*.tfstate` or `.terraform/`;
  `worktreeSetupCommand` runs once per repository, in its worktree, with
  `ORDEWELL_REPO` (its path in the folder) and `ORDEWELL_MAIN_REPO` (the real
  repository) set. Uncommitted changes in any repository hold the whole run,
  and Stash stashes every one of them. At the end of a run, Merge all merges
  every repository or none: if any would conflict, has a merge of yours in
  progress, or has uncommitted edits to a file the run changed, it merges
  nothing and says which repository and why. On git older than 2.38 it merges
  repository by repository instead and says which landed. The review diff has
  a section per repository, and discard and clean-up cover all of them.
  `ordewell handoff`, `/handoff` in the TUI and
  the VS Code handoff card show each repository. A repository that itself holds
  other repositories that are not submodules is not isolated, since its
  worktrees would leave them out: tasks run in the workspace root with a notice
  naming them, and ignoring them in git or making them submodules brings
  isolation back.
- **Fork and rewind a planner conversation (#9).** Rewind cuts the conversation
  back to just before one of your messages; fork continues in a copy of the
  conversation and its tasks while the original stays as it was. Both act on
  the conversation only — the task list is kept as it is — and work with any
  planner. TUI and VS Code `/fork` and `/rewind`; CLI `ordewell fork` and
  `ordewell rewind [n]`; in VS Code also the Command Palette ("Ordewell: Fork
  Conversation" and "Ordewell: Rewind Conversation").
- **Condense a planner conversation on request (#10).** `/compact` in the TUI
  and VS Code (also "Ordewell: Compact Conversation" in the Command Palette) or
  `ordewell compact` replaces the conversation with a summary the planner
  writes, keeping the last two exchanges as they were. The tasks are untouched,
  the summary is shown to you, and a failed or stopped compaction changes
  nothing.
- **The planner can read a running task's recent output (#3).** A task read
  may ask for `output` — the clean-rendered tail of what the task is printing
  right now, with `outputLines` and `outputSince` to page through it — so the
  planner can look at a task that seems stuck instead of guessing. It uses the
  existing task-read channel, so it works the same for every planner and reads
  nothing outside what Ordewell captured.

### Changed

- **Internals reorganized behind narrower modules.** The planner conversation
  has one owner, each task run is one record from spawn to verdict, a task's
  output (the live tail and the final summary) has one owner, and terminal
  rendering is a pure module. No behaviour change is intended beyond the fixes
  below.

### Fixed

- **A task's summary is its own.** When parallel tasks ran in one directory, a
  task could be summarized from another task's transcript; transcripts are now
  matched by the task's completion marker, and a dependent's prompt no longer
  carries its predecessor's marker id. Claude Code transcripts are now found
  for a working directory with a dot in its path, or one long enough that
  Claude Code shortens its name.
- **A stale runner can no longer decide a newer attempt.** A retry, cancel,
  Mark complete, stop or plan load that landed while a verdict was being read
  was overwritten by that verdict; a retried task's runner could be dropped by
  the previous attempt's exit; and a terminal that outlived a stop could fail
  or pass the task's next attempt.
- **Marking a task complete while its runner was starting is no longer undone**
  when the runner comes up.
- **One-shot plan changes and queued mid-run edits appear in the conversation**,
  so the planner's replayed dialogue and the plan no longer drift apart.
- **Two sessions saved in the same second with the same goal** — a conversation
  forked twice — no longer overwrite each other's file.

## [0.4.23] — 2026-09-23

### Fixed

- **The planner can use models you allowlist mid-session (#17).** Adding a
  model to a runner's allowlist during a session showed it to the planner, but
  its edits assigning that model were refused as "does not offer model" when
  the session's start-up model discovery hadn't listed it. The planner now uses
  the allowlist in force on each turn and the latest discovered model catalog.
  Clearing the allowlist mid-session also lifts the restriction; before, it
  fell back to the list the session started with.

## [0.4.22] — 2026-09-23

### Fixed

- **Codex tasks now run with full access under autonomous mode.** A task moved
  onto Codex, or added by hand, took the first mode Codex lists — its
  workspace-write sandbox — instead of the mode the autonomous toggle selects.
  With approvals off, a sandboxed Codex task could not ask for more access, so
  it stopped at the first blocked command. New and retargeted tasks now land on
  the toggle's mode (`fullAccess` when autonomous mode is on), and a planned
  task with no mode resolves the same way. Existing tasks keep the mode they
  have — change it per task or regenerate the plan.

## [0.4.21] — 2026-09-22

### Fixed

- **Dependent tasks now receive their predecessor's real final message, not a
  frozen frame of the runner's UI.** The output summary captured as context for
  dependent tasks was the raw terminal tail — for interactive runners that is
  mostly TUI paint (spinner lines, the `ctx:` status bar, cursor-positioned
  fragments) with the actual answer scattered or absent (#14). Capture is now
  screen-rendered and cut at the completion marker, so everything below the
  marker — the persistent status bar, spinner and input gutter — is dropped.

### Added

- **The summary prefers the agent's own session transcript.** Claude Code
  (JSONL transcripts), OpenCode (its SQLite store) and Codex (rollout files)
  all write a clean, structured record of the conversation. When the runner's
  transcript can be located for the task's working directory and start time,
  the dependent task now reads the agent's actual prose; the cleaned terminal
  capture remains the fallback when no transcript exists (#16). The terminal
  is untouched as the source of verdict evidence — this changes only what is
  summarized for downstream consumers. Thanks to @directsol for verifying the
  Codex reader against a live rollout store.

## [0.4.20] — 2026-09-22

### Fixed

- **OpenCode tasks no longer sit waiting for a manual Enter to start.** In a
  tmux window or a VS Code terminal tab, OpenCode's `--prompt` flag only
  pre-fills its TUI's composer — it never submits it, unlike Claude Code's and
  Codex's own interactive prompts. A task's window opened with the prompt
  visibly typed in but idle, and a human had to press Enter in the terminal
  before it would run. The runner now sends that Enter itself right after
  launch.

## [0.4.19] — 2026-09-10

### Fixed

- **Expanding a task in the plan dock now collapses any other open task.** The
  cards acted like independent toggles, so opening several meant closing each
  one by hand before the list was readable again. They now behave as an
  accordion: at most one task body is open at a time.

## [0.4.18] — 2026-09-07

### Fixed

- **A long OpenCode planning turn no longer fails with "fetch failed".** The
  turn is one HTTP request held open for its whole duration, and OpenCode
  sends no response headers until it ends — so Node's global `fetch`, which
  gives up after 300 seconds, abandoned any turn past five minutes while the
  server was still planning. The request is the turn's transport, not its
  work: the reply is now read back out of the session instead of the turn
  being lost, and a turn still in progress keeps the planner watchdog fed.
  Failures that stay unrecoverable name the underlying cause rather than
  reporting a bare `fetch failed`.

## [0.4.17] — 2026-09-02

### Added

- **A third built-in skill, `improve-codebase-architecture`.** Adapted from
  [Matt Pocock's skill of the same name](https://github.com/mattpocock/skills):
  scans the codebase for deepening opportunities and presents them prioritized
  directly in chat (the original's HTML report has no analog here — the
  planner is read-only and can never write a file), then splits however many
  candidates the user wants to act on into ordered plan tasks instead of
  grilling through a single live refactor. Two selected candidates that touch
  overlapping files are made dependent on each other so independent runners
  never edit the same file in parallel. Invoke with `/improve-codebase-architecture`.

## [0.4.16] — 2026-08-31

### Fixed

- **The VS Code extension no longer false-positives "The planner stopped
  responding" while Claude Code is still actively working.** The webview's
  idle watchdog reset only when a progress event reached it, but Claude
  Code's adapter deliberately drops every raw line belonging to a native
  subagent before it becomes an event. A subagent doing long nested
  exploration produced nothing for over two minutes, starving the watchdog
  into interrupting a session that was never actually stuck. Liveness is now
  signaled at the shared raw-line boundary, below any adapter's content
  filtering, so it no longer depends on what a given runner chooses to
  surface — closing the same gap for every harness planner, not just Claude
  Code.
- **`/skill-name` now expands anywhere in a message, not only when it is the
  entire message.** `resolveSkillInvocation` substituted a skill invocation
  only when a message matched it exactly, so `/grilling do this` sent the
  literal, unexpanded token to the model even though the TUI and VS Code
  webview both highlighted it as recognized. Any whitespace-bounded
  `/skill-name` token is now spliced in wherever it appears.
- **Pressing Tab on a highlighted `/model set` suggestion no longer crashes.**
  It called `modelCmdPrefix(text)`, a function that was never defined
  anywhere in the codebase. A model row is only ever completed onto
  `/model set`, so that prefix is now inlined directly.

## [0.4.15] — 2026-08-31

### Fixed

- **A brand-new project directory can now be initialized instead of just
  being refused.** `assertWorkspaceIsProject` (the 0.4.9 confinement-boundary
  check — see below) rejected any workspace without a `.git`/`.ordewell`/
  manifest marker, but nothing ever bootstrapped one: there was no `init`
  command, and `.ordewell/` was only ever created lazily on first session
  save, after this check had already thrown. Starting `ordewell` in a
  genuinely fresh folder had no way through. The check itself is unchanged —
  an unmarked directory is still never admitted silently — but the TUI now
  offers an explicit "Initialize this as a new workspace?" prompt on
  rejection, and only on confirmation does it create `.ordewell/` and retry.

## [0.4.14] — 2026-08-27

### Fixed

- **Changing a subtask's model, runner, effort or mode no longer shows an
  empty picker.** Every per-task picker (`o`/`R`/`e`/`M`/`D` and their
  `/task-*` slash commands) looked a task up with a flat `state.tasks.find`,
  which only sees top-level tasks — a subtask lives nested under its parent's
  `subtasks`. That silently produced the generic empty-picker fallback
  ("Nothing to show yet…") for any subtask, and crashed a few command paths
  outright. All of those lookups now use the existing recursive task-tree
  search.
- **A VS Code subtask assigned to a different runner than its parent now gets
  its own runner's model catalog.** The per-task card passed its own
  parent-scoped model and mode lists straight through to every subtask card,
  so a subtask running on a different agent than its parent saw the wrong
  agent's models (or none). Subtasks are now scoped to their own
  `assignedRunner`.
- **VS Code's per-task model dropdown re-discovers when opened**, the same
  way the TUI's already did. Discovery only ran on activation, a config
  change, or a webview reconnect, so a catalog left degraded by a cold runner
  CLI at one of those moments never healed on its own — even after the CLI
  was clearly working, an already-assigned task's dropdown stayed empty until
  the window was reloaded.
- **The planner's `/model` picker now shows which provider each model comes
  from**, matching every other model picker in the TUI. It was the only one
  that dropped this, so two same-named models from different providers (e.g.
  OpenCode's own catalog vs. an OpenRouter-backed one) were indistinguishable.

## [0.4.13] — 2026-08-26

### Fixed

- **OpenCode (or any installed-but-not-"enabled" runner) no longer shows the
  wrong models, or none at all.** Model discovery was scoped to
  `enabledRunners` — a setting meant only to control which runners the
  planner may auto-assign tasks to — but the per-task Runner dropdown and the
  planner backend pills let you pick *any installed* runner regardless of
  that setting. Picking one outside `enabledRunners` left its catalog
  undiscovered: the VS Code extension's degraded-discovery fallback then
  silently substituted another runner's models (typically Claude Code's),
  and the TUI's task-model picker showed an unexplained empty list. Discovery
  now covers every installed runner, and the TUI's picker explains an empty
  catalog the way the planner's already did ("No `<runner>` models discovered
  yet — run `/refresh`"). (#1)

## [0.4.12] — 2026-08-26

TUI plan pane and VS Code chat-panel fixes, plus a live-resizing PTY for
in-editor agent terminals.

### Added

- **The agent PTY resizes live.** `script` allocates its PTY at 0×0 off a
  pipe, so a TUI reading its size via `ioctl` rendered as garbage until
  something called `stty`. The wrapper now sets the tab's real size before
  the agent starts and keeps a control channel (fd 3) open so later tab
  resizes reach the PTY slave too.

### Fixed

- **The TUI plan pane can now reach subtask rows.** Enter on a task with
  subtasks used to expand it and open its prompt editor in the same step,
  which hijacked every following key — including up/down — into the text
  draft. There was no key sequence that actually landed the cursor on a
  3.1/3.2 row, so subtasks read as collapsed away even though the plan tree
  had them. Enter now only reveals subtask rows on a parent's first press; a
  second enter (or any row without subtasks) opens the editor as before, and
  escape backs out of that browsing state one level at a time instead of
  leaving the plan pane. Editing a subtask's prompt no longer has its
  keystrokes swallowed as pane shortcuts, and a plan refresh no longer
  silently collapses a subtask being edited.
- **Task output in the VS Code chat panel no longer shows raw ANSI escapes.**
  Runner output is PTY text full of colour/cursor codes meant for a real
  terminal; the webview's `<pre>` rendered them as literal garbage. Escapes
  and control bytes are now stripped per chunk, and CR-only redraws are
  split onto separate lines instead of being jammed together.
- **Checkpoint summaries are truncated to a single line.** Multi-line
  reasoning could spill across the CLI notice and the extension's
  `CheckpointPanel`; both now show only the first line, capped at 120
  chars, with the full text still available via the panel's title tooltip.

## [0.4.11] — 2026-08-20

Planner and skills rework, task-idle visibility, TUI/session isolation, and a
targeted hardening of credential redaction in response to the 0.4.9 disclosure
follow-up.

### Added

- **The `grill-me`/PRD toggles are replaced with a general skills system.**
  Built-in `grilling` and `to-spec` skills (backed by `SkillsService` and a
  global skills data dir) are now invoked via slash commands, across core,
  CLI, VS Code and web.
- **Running tasks now surface when they go idle.** An `idleSince` state —
  tracked per task, emitted by the VerdictEngine and cleared when output
  resumes — shows a static idle icon in the TUI and the VS Code chat view for
  a task that is running but has produced nothing recently.

### Changed

- **Review mode is removed** from the planner prompts, settings service and
  session management (and cleaned out of the VS Code extension and web server
  routes). No tests reference it any longer.
- **Concurrent TUI sessions are isolated.** `ordewell tui` now spawns its own
  private daemon on a free port by default, so two terminals against the same
  workspace no longer pull each other's tasks into view (shared-port handoff
  for VS Code/web-UI is opt-in via `--port`/`ORDEWELL_PORT`), and that owned
  daemon self-terminates if its spawning CLI dies with a signal it can't
  deliver (e.g. `kill -9`).
- **CLI session pointers and config migration are scoped and fixed.** The
  machine-global `~/.config/ordewell/last-session.json` pointer is now
  `<workspace>/.ordewell/last-session.json`, so a one-shot command can no
  longer silently fall back to a session from an unrelated terminal.
  `migrateOldConfigDir()` now lifts each file independently, so a real `.env`
  with API keys stranded in `~/.config/ordewell` is no longer skipped once
  `settings.json` had already migrated.

### Fixed

- **A long, plain-word secret under an unambiguous credential name is now
  redacted.** Research output where the value carries no digit, no mixed case
  and no punctuation — a passphrase like `password: "correcthorsebatterystaple"`
  or `secret: "batterystaple"` — previously leaked through the identifier
  bypass. An unambiguous name (`password`, `secret`, `privateKey`,
  `passphrase`, `credentials`) with a value ≥12 chars is now treated as key
  material even without a digit. The length floor keeps short
  settings-references (`secretStoreKey: 'cohereKey'`) from being rewritten, so
  config-shaped code is still left intact — a deliberate, documented
  false-negative trade-off for sub-floor no-digit values.
- A stale `grill-me` seed left in `~/.ordewell/skills` by a build from before
  the rename to `grilling` is now pruned on upgrade, so it stops lingering
  in the skill list forever. Only untouched seeds are removed — anything a
  user added or modified under that name is left alone.

## [0.4.10] — 2026-08-17

Planner and TUI fixes, and a read/edit channel that lets the planner work on
the plan during a conversation instead of only regenerating it.

### Added

- **The planner can read and edit tasks mid-conversation.** A `task_query`
  read channel and validated `task_ops` editing during an active session,
  with batch reference semantics, an enriched plan/catalog context block,
  AI↔MAN type coherence, model and task-mode validity checks, topological
  dependency repair, and re-arming of failed or completed tasks that releases
  their blocked dependents. The shared edit rules live in `TaskEditValidator`
  so the `Session` and `TaskOps` seams cannot drift apart. See
  [ADR-0012](docs/adr/planner/0012-the-task-query-read-channel.md).

### Fixed

- **Foreign control codes no longer reach the terminal.** Everything the TUI
  shows that it did not write itself — a planner turn, a research result, a
  task title, a runner's error — routinely carries terminal control codes, and
  only literal tabs were being stripped. These are not text: `width()` measures
  an escape as zero columns because the terminal acts on it rather than
  printing it, so a cursor-forward shifted the pane divider and painted the
  plan pane over the chat, an erase-in-line wiped the row beneath it, an
  unclosed colour bled down the screen, and a BEL rang once per frame — every
  120ms during a run. Whole sequences are now dropped rather than just their
  ESC byte, across three paths that had no sanitizing at all: streamed planner
  reasoning, every string in a normalized plan, and pastes.
- **A failed planner turn no longer leaves a prompt with no reply.** The user
  message was appended to the transcript and research log before the model was
  called, so a turn that threw left both holding a message the session never
  answered — replayed into the next turn, and shown against a plan on disk that
  had neither. A failed turn now undoes exactly its own writes, while a
  `task_ops` turn that persisted before throwing keeps its edits.
- **`/model` and `/planner` switches take effect mid-session.** `WebConfig`
  cached the resolved provider on first read and held it for the life of the
  session, so a switch left the transport pinned to the original provider while
  `apiKey` — which reads live — handed it a key belonging to someone else.
- **A Claude Code planner no longer answers as its own subagents.** Claude Code
  replays a subagent's transcript on the planner's stream, parented to the tool
  call that spawned it; read as the planner talking, an exploration agent's
  commentary opened the reply — often an answer to a prompt the user never sent
  — and its tool calls padded the research log. Subagent traffic is now dropped
  at the adapter, leaving the spawning `Agent` call and its result as the
  planner-level record.
- **A harness planner no longer loses its own research.** Backgrounding an
  exploration agent ended the turn on "I'll report back once they land", and
  everything said afterwards — including the finished research — arrived with no
  turn open and reached no one. The planner is now told to await its agents
  inside the reply, and a turn that backgrounds one anyway is asked to wait for
  the results while a turn is still open, at most twice.
- **A closed turn's straggling work stays out of the next turn.** Tool activity
  arriving after a turn ended — a backgrounded subagent finishing, a late read —
  was held and replayed into the following turn, where it read as research done
  for the user's new message. Only pre-first-turn startup warnings are held now.
- **Planner messages no longer run together.** Each Claude Code message, and
  each OpenCode text part, opens a paragraph after the first — as Codex's
  already did — instead of being concatenated onto the previous sentence.

## [0.4.9] — 2026-08-17

Completes the command-policy hardening started in 0.4.8. Four advisories
publish alongside this release with full technical detail now that the fixes
are shipped:

- [GHSA-r72g-cw5r-pxv2](https://github.com/ordewell/ordewell/security/advisories/GHSA-r72g-cw5r-pxv2)
  — command classifier bypass, high. Fixed here, including the approval-scope
  collisions found in maintainer review.
- [GHSA-q8mp-gq5v-28w8](https://github.com/ordewell/ordewell/security/advisories/GHSA-q8mp-gq5v-28w8)
  — credentials in researched files written to the session file and sent to
  the model provider, medium. Fixed here.
- [GHSA-px4h-42r5-qvhf](https://github.com/ordewell/ordewell/security/advisories/GHSA-px4h-42r5-qvhf)
  — unauthenticated daemon attack chain, high. Fixed in 0.4.8, disclosed here.
- [GHSA-7898-43ch-jgqv](https://github.com/ordewell/ordewell/security/advisories/GHSA-7898-43ch-jgqv)
  — plugin install code execution, critical. Fixed in 0.4.8, disclosed here.

**Upgrading does not undo a credential disclosure that already happened.** If
planning sessions ran in a workspace where credentials were readable, read
GHSA-q8mp-gq5v-28w8 — session files written before 0.4.9 may hold them in
plaintext, and rotation rather than upgrading is the remedy for anything a
provider or a commit already received.

### Fixed

- **The permitted command tier is a per-binary flag allowlist, not a binary
  denylist.** A binary that was previously permitted with any flag at all is
  now only permitted with the flags it's declared read-only with; an
  unrecognised flag is refused rather than allowed.
- **Bare positional ref-writes are refused.** `git branch <name>` and
  `git tag <name>` create or move a ref with no flag involved, so the guard
  covering the delete/move flag forms (`-d`, `-M`, `--delete`, ...) never saw
  them and they classified as read-only. A positional ref name is now refused
  unless `-l`/`--list` marks it as a filter pattern.
- **Shell keywords and compound-command openers are refused.** The classifier
  reads a segment's first token as the command to classify, so `{ ... }`,
  `if ... then ... fi`, `for`, `while`, `time` and `export` sat in that
  position while the command they introduce went unclassified — `if rm -rf
  src; then :; fi` really did run `rm -rf src`. These are now refused
  outright, and `source`/`.` join `eval`/`exec` rather than prompting, where
  one approval would otherwise cover every other script sourced that session.
- **Approval grants no longer collide across distinct operations.** Grant
  scope was the multiplexer name plus its first non-flag argument, which
  let approving one operation (`npm run test`, `az group list`, `aws s3 ls`)
  silently authorise a different one (`npm run <other-script>`, `az group
  delete`, `aws s3 rm`). Scope is now the binary plus up to two leading
  non-flag arguments before the first flag.
- **The daemon refuses to treat an arbitrary directory as a workspace.** A
  workspace root now has to carry a project marker (`.ordewell` or a VCS
  directory); without one, the filesystem root or any system directory could
  become the confinement boundary for every read, search and permitted
  command the planner runs.
- **Session identifiers are unguessable.** Session ids were timestamp-based,
  letting an attacker who knew roughly when planning started enumerate the
  identifier space.
- **Credentials are redacted from research output.** A planner that read a
  configuration file during research previously put its credentials into the
  provider payload, the persisted session file, and — since the session
  directory lives inside the workspace with no ignore rule — a commit waiting
  to happen. Redaction is now applied where a tool result is constructed, so
  one application covers every sink downstream, and the state directory gets
  a match-everything ignore file written inside it on first save. An
  unambiguously named credential whose value looked like an identifier
  (`password: "TopSecretValue123"`) initially slipped past the rule that
  exists to leave setting names alone; the credential name now wins.
- **The plan surface marks which tasks run without permission prompts.** The
  TUI and VS Code extension now surface a task's `autonomous: true` tag on
  its mode.

## [0.4.8] — 2026-08-11

Hardening release across the daemon and command-handling paths. This entry was
written deliberately neutral at the time, while the advisories were still
private; the detail is now public in
[GHSA-px4h-42r5-qvhf](https://github.com/ordewell/ordewell/security/advisories/GHSA-px4h-42r5-qvhf)
(unauthenticated daemon attack chain — this is the release that breaks that
chain) and
[GHSA-7898-43ch-jgqv](https://github.com/ordewell/ordewell/security/advisories/GHSA-7898-43ch-jgqv)
(plugin install code execution — fixed in full here). Note that 0.4.8 does
*not* fix the command classifier bypass
([GHSA-r72g-cw5r-pxv2](https://github.com/ordewell/ordewell/security/advisories/GHSA-r72g-cw5r-pxv2))
or the credential disclosure
([GHSA-q8mp-gq5v-28w8](https://github.com/ordewell/ordewell/security/advisories/GHSA-q8mp-gq5v-28w8));
both need 0.4.9.

No API changes. Upgrading is recommended for all users. Per this project's security
policy, fixes ship forward and are not backported to 0.4.6 or 0.4.7.

## [0.4.7] — 2026-08-10

No functional changes. Re-releases 0.4.6, whose npm and VS Code Marketplace
publishes never completed after being pushed as a tag — both registries
reject re-publishing a version number they already have on file.

## [0.4.6] — 2026-08-09

### Added

- **The planner model survives a planner switch.** Switching back to a planner
  restores the model (and thinking effort) last used with it instead of forcing
  a re-pick; with nothing remembered it falls back to the first model in that
  planner's catalog, and the model is left unset only when no models have been
  discovered. The memory lives in the same `settings.json` as `modelAllowlist`,
  so the TUI, the CLI and the VS Code extension all share it.

## [0.4.5] — 2026-08-04

### Fixed

- **Text in a task's tmux terminal is selectable and copyable.** The runner
  session sets `mouse on` for wheel scrolling, which hands mouse events to tmux
  and so takes the emulator's own drag-select with it — and tmux's replacement
  selection lands in a paste buffer no other application can read, so copying a
  stack trace out of a task's terminal was impossible. Drag-release now copies
  and leaves copy mode, piped through a detected clipboard binary (`wl-copy`,
  `xclip`, `xsel`, `pbcopy`, `clip.exe`) that also backs the default
  double-click, triple-click, `Enter` and `y` copy paths; `set-clipboard on`
  carries the cases no local binary can, such as viewing over SSH. Each option
  is applied independently, so an older tmux without `copy-command` (pre-3.2)
  no longer loses the scrollback bindings that followed it.

## [0.4.4] — 2026-08-04

### Fixed

- **TUI text is selectable and copyable again.** The TUI captured the terminal's
  mouse to read wheel events, and an app that captures the mouse takes
  drag-to-select with it — Shift+drag is not the universal escape hatch it is
  claimed to be (Terminal.app wants Fn, iTerm2 Option, tmux swallows it first).
  Copying a task prompt or an error out of the transcript matters more than a
  three-line wheel notch, so the mouse is left to the terminal by default and
  the wheel is opt-in via `/mouse on` (persisted as `ORDEWELL_TUI_MOUSE`).
  `pgup`/`pgdn` now scroll the plan pane as well as the transcript, and
  alternate scroll is disabled while the TUI is up so an uncaptured wheel cannot
  arrive as arrow keys and quietly replace the draft with a history entry.
- **The planner no longer says the same thing twice in chat.** One turn reaches
  the TUI over the session socket *and* as the last assistant entry of the plan
  the REST call returns, and while a run is live there are two subscriptions to
  that one channel — so a turn taken during execution was transcribed twice. The
  socket is now the live path, the REST reply is only a fallback for a turn it
  did not carry, and a repeat of the newest turn is dropped rather than appended.
- **Codex and OpenCode tasks open their real TUI in tmux.** Opening a task's
  terminal showed `codex exec` / `opencode run` log lines scrolling past instead
  of the agent's interface, which is the whole point of running tasks in a tmux
  window — you could watch, but not steer. One `headless` flag was deciding two
  unrelated things: whether the run is unattended (so the agent must never stop
  to ask permission) and whether it gets a terminal. A tmux window is both at
  once, so those are now separate axes and the tmux transport asks for the
  interactive shape. Claude Code, which had no non-interactive branch in its
  invocation, is unaffected.
- **Codex no longer stalls on its own approval and directory-trust prompts.**
  Both are questions `codex exec` never asks and its TUI asks by default — an
  orchestrated task has nobody to answer them, so it would sit on a menu
  forever. The interactive invocation now carries `-a never` and pre-trusts the
  task's workspace directory, matching what `exec` did implicitly.
- **VS Code tasks keep their permission-skipping flags.** The extension's
  terminal was treated as "not headless" and so lost them, meaning a task could
  block on a permission prompt in a tab nobody was watching.

## [0.4.3] — 2026-08-02

### Added

- **`ordewell --version`.** It was never implemented — the flag fell through to
  `Unknown command`, which read as a broken install rather than a missing
  feature. `version` and `-v` answer the same way, printing a bare version
  string so scripts can compare it without parsing.

## [0.4.2] — 2026-08-02

### Fixed

- **The runner selection survives a restart.** Enabled runners were held only in
  the daemon's memory, so closing and reopening Ordewell threw the choice away
  and silently reinstated the environment's defaults. They now persist to the
  same `settings.json` the model allowlist uses.

### Changed

- **One key convention for every multi-select in the TUI.** `/runners` is now a
  multi-select like `/allowlist` and `/task-deps`: space toggles, enter confirms
  the whole set, escape discards. It previously applied each toggle immediately
  on enter, with escape merely closing. Single-select pickers (`/planner`,
  `/model`, per-task assignment, sessions, keys) still confirm on enter.
- The selection mark in a picker is spaced off the cursor arrow, which rendered
  as one smudged glyph at most terminal font sizes.

## [0.4.0] — 2026-07-31

First public release.

### Added

- **Planner as a conversation.** One continuous chat that researches the repo
  read-only, asks when a goal is vague, and whose final message *is* the plan
  ([ADR-0002](docs/adr/planner/0002-planner-as-conversation-loop.md)).
- **Per-task model routing.** Every task carries its own runner, model, thinking
  effort and mode, chosen by the planner across the whole plan and editable
  before anything runs.
- **Harness planners.** Claude Code, Codex or OpenCode can act as the planner on
  a subscription you already hold, with no separate API key
  ([ADR-0009](docs/adr/planner/0009-coding-agents-as-planners.md)).
- **Evidence-based verdicts.** A task completes only when its unique completion
  marker appears in the runner's output; exit code is kept as diagnostic
  evidence and the model is never the tie-breaker.
- **Three surfaces over one core** — a VS Code extension, a full-screen terminal
  UI ([ADR-0006](docs/adr/surfaces/0006-tui-pure-core-thin-driver.md)), and a CLI where
  every slash command is also a subcommand.
- **Read-only exploration envelope.** Reads run in parallel, anything reaching
  outside the workspace asks once, and commands that would write are refused
  ([ADR-0008](docs/adr/planner-envelope/0008-planner-exploration-envelope.md)).
- **Runner plugins.** Claude Code, Codex and OpenCode are built in; any other
  CLI agent is a manifest, not a code change.
- **Windows support** across every surface except the tmux-backed TUI
  ([ADR-0010](docs/adr/platform/0010-windows-support.md)).
- Deep-interview planning modes: `grill-me`, PRD drafting, TDD augmentation,
  review and verify.

[Unreleased]: https://github.com/ordewell/ordewell/compare/v0.14.16...HEAD
[0.14.16]: https://github.com/ordewell/ordewell/compare/v0.14.15...v0.14.16
[0.14.15]: https://github.com/ordewell/ordewell/compare/v0.14.14...v0.14.15
[0.14.14]: https://github.com/ordewell/ordewell/compare/v0.14.13...v0.14.14
[0.14.13]: https://github.com/ordewell/ordewell/compare/v0.14.12...v0.14.13
[0.14.12]: https://github.com/ordewell/ordewell/compare/v0.14.11...v0.14.12
[0.14.11]: https://github.com/ordewell/ordewell/compare/v0.14.10...v0.14.11
[0.14.10]: https://github.com/ordewell/ordewell/compare/v0.14.9...v0.14.10
[0.14.9]: https://github.com/ordewell/ordewell/compare/v0.14.8...v0.14.9
[0.14.8]: https://github.com/ordewell/ordewell/compare/v0.14.7...v0.14.8
[0.14.7]: https://github.com/ordewell/ordewell/compare/v0.14.6...v0.14.7
[0.14.6]: https://github.com/ordewell/ordewell/compare/v0.14.5...v0.14.6
[0.14.5]: https://github.com/ordewell/ordewell/compare/v0.14.4...v0.14.5
[0.14.4]: https://github.com/ordewell/ordewell/compare/v0.14.3...v0.14.4
[0.14.3]: https://github.com/ordewell/ordewell/compare/v0.14.2...v0.14.3
[0.14.2]: https://github.com/ordewell/ordewell/compare/v0.14.1...v0.14.2
[0.14.1]: https://github.com/ordewell/ordewell/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/ordewell/ordewell/compare/v0.13.4...v0.14.0
[0.13.4]: https://github.com/ordewell/ordewell/compare/v0.13.3...v0.13.4
[0.13.3]: https://github.com/ordewell/ordewell/compare/v0.13.2...v0.13.3
[0.13.2]: https://github.com/ordewell/ordewell/compare/v0.13.1...v0.13.2
[0.13.1]: https://github.com/ordewell/ordewell/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/ordewell/ordewell/compare/v0.12.6...v0.13.0
[0.12.6]: https://github.com/ordewell/ordewell/compare/v0.12.5...v0.12.6
[0.12.5]: https://github.com/ordewell/ordewell/compare/v0.12.4...v0.12.5
[0.12.4]: https://github.com/ordewell/ordewell/compare/v0.12.3...v0.12.4
[0.12.3]: https://github.com/ordewell/ordewell/compare/v0.12.2...v0.12.3
[0.12.2]: https://github.com/ordewell/ordewell/compare/v0.12.1...v0.12.2
[0.12.1]: https://github.com/ordewell/ordewell/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/ordewell/ordewell/compare/v0.11.3...v0.12.0
[0.11.1]: https://github.com/ordewell/ordewell/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/ordewell/ordewell/compare/v0.10.12...v0.11.0
[0.4.5]: https://github.com/ordewell/ordewell/releases/tag/v0.4.5
[0.4.4]: https://github.com/ordewell/ordewell/releases/tag/v0.4.4
[0.4.3]: https://github.com/ordewell/ordewell/releases/tag/v0.4.3
[0.4.2]: https://github.com/ordewell/ordewell/releases/tag/v0.4.2
[0.4.0]: https://github.com/ordewell/ordewell/releases/tag/v0.4.0
