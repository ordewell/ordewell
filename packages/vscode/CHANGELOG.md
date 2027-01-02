# Change Log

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

**A task that was cut short now reads "interrupted", not failed. The planner finds files
in folders with brackets in their name, as Next.js uses for routes.**

### Fixed

- A task that was cut short because Ordewell stopped reads "interrupted", not failed, on
  its card and in the summary of the plan. You can still retry it (#1032).
- The planner finds files in folders such as `app/[id]/`. Before, it was told that no file
  matched (#1033; thanks @FayazNoor).
- A comment after a value in `.ordewell/env` is no longer read as part of the value
  (#1035; thanks @FayazNoor).
- Ordewell tells you to run `direnv allow` also when the path of your project has a space
  in it (#1036; thanks @FayazNoor).
- When the planner looks up a name, it also finds C macros, generic Kotlin functions, Lua
  methods and Java annotations (#1039; thanks @FayazNoor).

## [0.20.4] - 2026-12-31

### Fixed

- A task that was cut short because Ordewell stopped now reads "interrupted", not failed, at
  the top of its log (#1028).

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
- In a very narrow sidebar, a closed subagent shows what it is about, not only a few
  letters of it. Open it to see its model (#1023).

## [0.20.2] - 2026-12-31

**When a task asks you a question, you can now answer it in your own words, and a long
answer from a subagent no longer fills the chat.**

### Added

- **Answer a task in words.** When a task asks something open, such as a name or a
  choice, type your answer and the agent goes on with it. **Approve** is still one
  click. An answer counts only for the question you were looking at (#1010).
- Code blocks in the chat have a button to copy them, and one to wrap long lines
  (#1006; thanks @SUNsung).

### Changed

- A closed subagent takes at most three rows, not its whole answer. Open it to read
  the brief, the steps and the answer (#1012).
- After you merge or discard a run, the planner knows it. It no longer says that the
  work still waits, or offers to undo work that is gone (#1007).
- Merging, a merge that is refused, and running a plan with nothing left are one line
  each, with what to do next (#1011).
- Resuming a run no longer tells you to rescue work that the task is already going on
  with (#1011).

### Fixed

- A plan is read also when the text before it has a quote that is never closed, such
  as `5" wide`. It was shown as chat text, and there was no plan (#1013; thanks
  @FayazNoor).
- When a command the planner runs fails, the planner sees all it printed, not only
  the errors (#1014; thanks @FayazNoor).

## [0.20.1] - 2026-12-30

**Your uncommitted changes stay where they are when a run starts, a task that was
cut short picks up where it was, and the first screen says less and helps more.**

**Did you choose "Stash and continue" in 0.20.0 or earlier?** Your edits may still
be in git's stash. `git stash list` shows them as "ordewell: stashed before an
isolated run", and `git stash pop` brings them back (`git stash pop stash@{1}` if
that entry is number 1 in the list, not 0).

### Changed

- Every **Merge all** asks before it merges, and the question tells you once about
  the `Planned-with: Ordewell` line (#979).
- Resuming a run picks up a task that was cut short where it was, before tasks
  that never started. If its agent cannot continue that session, the task starts
  afresh by itself, says so and keeps the files it had written (#992).
- Starting a run no longer takes your uncommitted changes out of the folder.
  "Stash and continue" is gone. The first choice is now "Start from my last
  commit": your edits stay as they are, and the agents do not see them. Every
  choice says what it does to your edits (#983).
- The first screen names your commit and your uncommitted changes as they are now,
  also after you commit, switch branch or stash somewhere else (#1001).
- With no coding agent and no API key, the first screen says so in one sentence
  with two buttons: **Choose a coding agent** or **Add an API key**. Each agent
  shows its install command and the account it needs (#966).
- The first page of a session says less: which agent plans, a few goals that fit
  your folder, and only the warnings you need. The example goals stay while you
  type (#984, #1003).

### Added

- **Cursor and Grok Build.** If you have the vendor's new Grok Build CLI, Ordewell
  runs tasks that may write on it, through either agent. Planning and read-only
  tasks with Cursor still need the earlier Cursor CLI, and Ordewell says so (#975).
- A folded line of steps shows the model's latest thought while it works, so you
  can see what it is doing (#978; thanks @SUNsung).

### Fixed

- When a message, a prompt or a new task could not be sent, your words come back to
  the box you typed them in (#994).
- A run no longer starts without a git name and address, and tells you how to set
  them. A name an agent writes into your repository's git settings is taken out
  again (#983).
- Tasks find the dependencies of every package when a monorepo lists its packages
  with `**` (#1004; thanks @FayazNoor).
- A task starts even when `node_modules`, `.venv` or another shared folder in your
  project is a link that points nowhere (#995).
- A lock file dated in the future no longer blocks every save (#995).
- Web pages are read without the comments hidden in them, and commands and version
  numbers no longer get spaces in the middle (#989, #996; thanks @FayazNoor).
- A `<br>` in a reply is shown as a line break, also in tables (#997; thanks
  @FayazNoor).

## [0.20.0] - 2026-12-29

**A big part of a goal can now get a planner of its own.** Where a part is large
and stands apart from the rest, your planner may hand it to a subplanner, which
writes its own plan, runs its tasks on a branch of its own and reports back. You
can open it, watch it work and write to it. Most goals need none, and then nothing
changes for you.

### Added

- **Sessions side by side stay up to date with your branch.** While a run is
  going, new commits on your branch, yours or another session's, flow into it, so
  its next tasks build on them. If Merge all meets a conflict with your branch, an
  agent repairs it in the run; you look at the result and press Merge all again.
  Your checkout and running tasks are not touched, and commits you removed stay
  out (#938).
- **A GitHub Copilot CLI or Qwen Code planner can use your own MCP servers.** It
  asks you first, except for tools with a read-like name and servers you marked as
  trusted in Qwen Code. Some server names are still refused, on Copilot CLI those
  with a `-` among them (#951).

### Changed

- **Subplanners are on by default** and no longer called experimental. Each one
  stops and asks you when it and everything it started have used 200 million
  tokens; you can change that limit or take it away. A subplanner starts its own
  plan without anyone reading it first, and it can use many tokens. If an agent you
  use may be billed per token, Ordewell tells you once that they are on. Turn them
  off in the Run settings of the chat; if you turned them off before, they stay off (#968).
- **Planners hand on less and search more narrowly.** Only a part with at least a
  dozen or so tasks gets a subplanner, searches start with one narrow question,
  and one check can judge several parts together (#958).

### Fixed

- A task or planner now pauses when Gemini CLI, Copilot CLI, Qwen Code, Cline,
  Grok Build, Kimi Code, Cursor or Antigravity CLI reaches its usage limit, and
  goes on by itself when the agent said when the limit ends (#962). So does one on
  OpenCode's free limit (#967).
- Merge all says so when there was nothing to merge, instead of "Merged" (#967).
- Your own git settings no longer stop a task's work from landing or drop part of
  it. When a setting on your branch stands against Merge all, such as
  `merge.ff=only`, Ordewell names it and changes nothing (#965).
- A conflict you or git settled once before is reported and repaired as a
  conflict, with `rerere.autoUpdate` on (#960; thanks @FayazNoor).

## [0.19.3] - 2026-12-29

### Added

- **Send traces of your runs to an OpenTelemetry receiver on your own computer**
  to see which tasks ran, on which agent and model, how long they took and how
  many tokens they used. It is off until you turn it on, goes only to
  `127.0.0.1`, and holds no titles, prompts or paths (#929; thanks @SUNsung).

### Changed

- **Ordewell asks before opening another session stops the run you are in**, or
  loses the answer its planner is writing (#926).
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

### Fixed

- **GitHub Copilot plans with only the automatic model choice**, such as Student
  and Free, are no longer shown as signed out. For every plan, only the models
  your account may use are offered (#943, #954, closes #940; thanks @darka06 for
  the report).
- **A message the planner refused comes back to the message box**, with its files
  (#899).
- **Two sessions that merge into one repository at once no longer undo each
  other's merge**, or one you began yourself (#930).
- **A stopped task continues from its kept work** when your git is set to
  `merge.ff=only` (#953; thanks @FayazNoor).
- **Your own ripgrep settings no longer change** what a planner's searches find
  (#961; thanks @FayazNoor).
- **A question to a planner is no longer left lying** while the planner is
  paused: it is answered, or shown to you (#918, #957).
- **A task waiting to retry after a failed turn** can move to another runner and
  starts at once, and work it depends on cannot be reverted (#902).

### Security

- **A task you approved asks again when a later edit would let it do more** than
  what you approved (#944).

## [0.19.2] - 2026-12-28

### Added

- **Your last goal is there when you open Ordewell.** The empty screen names it
  and says where it stands, such as "Running", "Not merged" or "Merged", and one
  click takes you back to it (#880).
- **Start a run from your last commit** when you have uncommitted edits: they
  stay exactly as they are, and the agents do not see them (#886).
- **After you merge a run, the message box offers the one thing it left open.**
  One click puts it there for you to edit and send. Nothing starts by itself, and
  when nothing is open nothing is offered (#881).
- **An Antigravity CLI planner can use your own MCP servers**, under the same
  approval rules as a Claude Code or Codex planner (#878; thanks @SUNsung).

### Changed

- **Ordewell's panel appears right away**, and your agents' models fill in as
  they are found (#887).
- **With git's `merge.autoStash` on, Merge all now stops on some edits it used to
  carry over**, and names the files: an uncommitted edit to a file the run also
  changed, and staged files when a merge commit is needed. Autostash can drop
  the staged version of a file (#894).

### Fixed

- **Merge all no longer overwrites, deletes or brings back a file of yours** that
  you deleted, that git ignores, or that you staged and edited again. It stops
  and names the file, however the run was started (#894).
- **When Merge all stops halfway, it says which repositories were already
  merged** (#873; thanks @Etherandir).
- **With OpenCode 2.4 or later, your own provider's models are no longer missing**
  when Ordewell asks while OpenCode is still starting (#888).
- **`find_symbol` finds C and C# functions** whose `{` is on the next line, and
  methods whose parameters go over several lines (#884; thanks @FayazNoor).
- **The built-in runner reads an empty file** without reporting an error (#885;
  thanks @FayazNoor).

### Security

- **An approval for a planner's MCP tool covers only that server's tool**, and a
  tool you exclude stays excluded when its whole server is allowed. A saved entry
  whose name can be read in two ways may ask again (#891).

## [0.19.1] - 2026-12-27

### Added

- **Open a picture or PDF you sent with a message again.** A picture shows small
  in the chat and a PDF by its name; a click opens it (#861, closes #576; thanks
  @AmmarJamil23, whose #646 was the start).

### Fixed

- **Diffs, Review diff and reverting work with your own git diff settings on**,
  among them `diff.noprefix`, `color.ui=always`, an external diff tool, a
  textconv driver, `diff.context=0` and `diff.suppressBlankEmpty` (#863, #866;
  thanks @FayazNoor).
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

- **Mermaid diagrams** are drawn in the chat and in task logs, with zoom and pan
  (#814; thanks @SUNsung).
- **The task list has four groups:** **Needs you**, **Running**, **Next** and
  **Done** (#837).

### Upgrade notes

- Finished tasks are folded under **Done**, at the end. **Running** also counts
  a task whose family needs you, so its heading can say "1 under Needs you".

### Changed

- **Needs you shows the question.** A task waiting for your reply shows what its
  agent asked, and a task of your own shows its first step (#836).
- **Parallel counts only the tasks at work.** A subplanner no longer takes a
  task's place (#825).
- **A planner can lift a rule it set for the plans below it**, and each rule says
  whose it is (#834).

### Fixed

- **A Needs you answer that could not be sent says so on its card** and keeps
  your note (#829).
- **Sending a message takes you to it** when you had scrolled up (#829).
- **A message refused for one of its files comes back with them**, and **Try
  Again** sends them too (#832).
- **A supervisor at Act keeps starting work** when one task is past its retry
  limit. Subplanners have the same limit, and resuming after a usage limit no
  longer counts as a retry (#835, #840).
- **A planner cannot record part of your sentence as your exact words** (#838).
- **A search that hits its time limit says so** instead of reporting no matches
  (#817; thanks @FayazNoor).
- **Two different tools called at once both run in more cases** (#824; thanks
  @FayazNoor).
- **Tasks that had already landed keep their Waiting for merge mark and Revert
  button** when you run the plan again after a Stop (#855; thanks @Yuki638).

### Security

- **A command you exclude with `!` now holds for the planner's own scripts too.**
  Ordewell asks before such a script runs, naming the rule and showing the
  command. Once you have written any `!` rule, it also asks for a script whose
  words do not say what it runs (#841, #854).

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
- **Fewer words on screen** (#816).
- **A subplanner's agent that reports no tokens now counts against its budget**,
  as an estimate marked `≈`. A delegated task whose work is in a pull request
  can end done, and each planner sees what was spent below it (#820).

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

- **An empty conversation offers three example goals.** A click only fills the
  message box, and nothing starts until you send it (#781).

### Changed

- **Subplanners: you can open any of them, see how it is doing and steer it, and
  they keep you and the planner above better informed.** Subplanners are
  experimental and off by default.
  - **Go in and steer.** Open a subplanner's plan to see what it has spent, what
    it has left and what it waits for. From there you can write to it, answer it,
    open a task's log and message its agent, or stop one task or that plan. A
    stop that would end more than that asks first. The planner above is told what
    you said or stopped there (#794).
  - **See every plan at once.** Open **Subplanners** over the task list (#794).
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

### Fixed

- **A task whose coding agent compacts its own context is told again what binds
  it**: the job it is on, its limits, what you or the planner told it since, and
  why you or the planner denied a request of its. A review in a loop is told again
  that open problems mean it failed. Cline and Cursor do not say when they
  compact, so there the agent has to look these up itself (#780, #793).
- **A planner's answer now counts only for a question it was shown in full.**
  When a task asked something new while the planner was still answering its last
  question, the approval could land on the new one, unread. Your own answer to a
  question in VS Code is now checked in the same way (#798).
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

- **Code examples on a web page that Ordewell fetches keep their line breaks and
  indentation**, so a YAML or Python example reads as the page shows it (#767;
  thanks @FayazNoor).
- **Quotes, dashes and symbols on a fetched web page read as the page shows
  them**, instead of as codes such as `&#34;`. A page that explains HTML keeps
  its `&lt;` (#770; thanks @FayazNoor).

## [0.18.6] - 2026-12-24

### Fixed

- **A pnpm command that a task runs no longer changes your own `node_modules`.**
  This hit projects installed with pnpm: with pnpm 12, `pnpm run` or `pnpm test`
  in a task was enough, and with pnpm 10 or 11 it took `pnpm install` or
  `pnpm add` there. To repair an install that was harmed, wait until no task is
  running, delete the `node_modules` folder at the root of the project and run
  `pnpm install`. `pnpm install` alone does not repair broken links. The same is
  fixed for the package stores of Yarn's pnpm linker, npm's linked install
  strategy and Bun's isolated installs (#756; thanks @FayazNoor).

### Changed

- **Tasks in a pnpm monorepo now find each package's dependencies**, also when
  `pnpm-workspace.yaml` has comments or a bracketed list (#754, #759; thanks
  @FayazNoor).
- **More skill files are read correctly.** A description written over several
  lines is now shown whole, and `disable-model-invocation: true` applies even
  when the line is indented by mistake (#755, #757; thanks @FayazNoor).

## [0.18.5] - 2026-12-24

### Changed

- **Turning Subplanners on or off now reaches the session you have open.** It
  applies with your next message, and until then the chat says so. A change made
  in another session still does not reach an open one (#747).
- **Subplanner budgets are in millions of tokens.** Type `200` for 200 million.
  The suggested first budget is now 200 million, and below 30 million you get a
  warning with a one-click suggestion. A budget you already saved is not changed
  (#747).

## [0.18.4] - 2026-12-24

### Changed

- **Closing or reloading a window no longer starts your work over.** A run it
  cuts off is left as after a crash: what was running reads as interrupted, a
  script or ops task is never run a second time by itself, and what was waiting
  for you or what you stopped stays that way (#740).
- **A first run that says what to do next.** With no coding agent installed, the
  chat gives the command that installs Claude Code or Codex, with a **Copy**
  button, and a link to a film if you are just looking. The chat moves on by
  itself once an agent is installed and signed in, without **Detect again**. In a
  window connected to WSL, SSH or a container, the command is for that system
  (#731, #744).
- The daily version check is not sent by the extension in development or test
  mode, or where `CI` is set (#738).

### Added

- **Resume run.** When a window reload cuts off a run, the window offers **Resume
  run** as it reopens, and **Ordewell: Resume Run** is in the Command Palette
  while there is something to resume. Nothing resumes without your click (#728).

### Fixed

- **Windows: an agent installed while VS Code is open is now found**, including
  Codex from its own installer, and the Claude Code install command also works in
  Command Prompt (#729).
- Reverting a task just after another one ends is no longer refused by mistake
  (#733).

## [0.18.3] - 2026-12-23

No changes to the extension. This release changes how the desktop app opens files
and links.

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
  script task that works outside the checkout, such as one watching CI, no longer
  counts, up to 16 of them at once, and the parallel limit's setting says what
  does (#709).
- **The same progress and the same words as the other apps.** A plan's n/m counts
  subtasks, and skipped tasks as done, and a task reads **Passed**, **Needs you**
  or **Not started** where some places said Done, Awaiting or To do (#697).
- **The planner chat answers by the same rules as in the desktop app.** Declining
  a risk question now keeps the whole Run settings change, and an approval that
  nothing waits for any more says so (#692, #699).
- goose, Antigravity CLI, DeepSeek Harness, Grok Build and Kimi Code have a runner
  badge in a colour of their own, where they were grey. The cost hover and the
  native-shell notice call every agent by its name (#706).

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
- A failed manual task no longer offers **Retry** in the Needs you list: it has no
  agent to run again. Mark it complete or skip it (#707).
- In a subplanner's child plan, merge results and merge gates name its delegated
  task's branch and worktree, not your branch and checkout (#694, #700, #707).
- A comment after a value in `~/.ordewell/.env`, as in
  `OPENROUTER_API_KEY=sk-or # work`, is no longer read as part of it (#701; thanks
  @FayazNoor).

## [0.18.1] - 2026-12-23

### Changed

- **Claude Code tasks start without your claude.ai connectors** (mail, documents
  and the like) unless you turn on **Let tasks use my claude.ai connectors** in
  the Run block of Settings. It applies from the next task that starts. Your
  planner keeps the connectors as before, and subplanners follow the rule for
  tasks (#689).
- **Opening a subplanner looks like the rest of the app.** You see which plan it
  belongs to, how far it is and what each of its tasks is doing, with the same
  status marks, runner, model and stages as the main plan. Back stays in view and
  names the plan it returns to, the goal is shown once, and the message box works
  like the planner's: Enter sends and Shift+Enter starts a new line (#669).
- In a long planning conversation, compacting it, with `/compact` or by itself
  with an API planner, now also tidies the planner's decision record: finished
  work, answered questions and status notes are closed and related decisions are
  merged, while your constraints keep your own words. The record panel marks
  which entries are closed (#679, #690).

### Fixed

- **A finished run no longer says "1 Needs you" when nothing is asked.** With the
  supervisor Off, the planner's closing words after the last run update were
  listed as a question waiting for your reply. A reply after a failure, a
  reported blocker or a research-only plan is still listed (#672).
- The Tasks total is shown only when an agent reported a cost, and a partial
  total names the agents without one as you know them (#672).
- **The built-in runner no longer destroys the characters of a file that is not
  UTF-8**, such as Windows-1252 or Shift-JIS. Changing one line with its `edit`
  tool replaced every accented character in the file with `�`. In such a file,
  `edit` refuses text that is not ASCII and a match that could start in the
  middle of a two-byte character, and `write` refuses content holding `�` (#673,
  #685; thanks @FayazNoor and @nabeelbaghoor).
- When the planner looks up where a method is defined, it now finds Go methods,
  TypeScript methods with a return type, Java methods with `throws`, C++ members
  defined outside their class and Ruby names such as `valid?`, instead of being
  told that nothing matched (#674; thanks @FayazNoor).
- A short attachment name on a queued message, such as `a.png`, stays whole
  beside a long one in a narrow panel (#678; thanks @ADAMAMZAR).

## [0.18.0] - 2026-12-22

- **Nested plans under one token budget:** hand a big task to a planner of its
  own, a subplanner, then open its plan and answer its questions. Off by default.
- **"Needs you" in plain words:** why a run stopped, what Ordewell recommends and
  what each choice does.

### Added

- **Subplanners:** a task in a plan can be delegated to a subplanner, which
  plans that part of the goal as a child plan on its own branch and runs it. The
  work lands in the parent plan once every child task has passed (#33).
  - Off by default. Turn them on in the Run block of the chat by giving a tree
    of plans a token budget. Ordewell asks you to confirm, and the change applies
    the next time a planner conversation opens.
  - Subplanners nest up to 2 levels below your plan by default (at most 4), with
    up to 8 delegated tasks in a plan (at most 30) and 30 tasks in a child plan
    (at most 100). One token budget covers the whole tree.
  - A subplanner approves and runs its own plan, and nobody reads it first. You
    can open its child plan, message it and answer its questions.
  - A question that is passed up to a person waits for that person, however many
    levels down it was asked. Otherwise it closes after 10 minutes and the
    subplanner is told that nobody answered.
  - They need a run with worktree isolation, so a git repository with a commit.
  - `ORDEWELL_DELEGATION=0` turns subplanners off entirely.
- **Needs you in plain words:** each item that waits on you, and each checkpoint
  card, says why the run stopped, what Ordewell recommends and why, what each
  choice does and whether the run carries on by itself (#505).

### Changed

- Messages say what to do next: a session that cannot be read names its id and
  points to `/sessions`, `/rewind` with a bad argument asks for a message number,
  and the empty-model-list warning no longer tells an installed extension to run
  `npm run build:core` (that advice goes to the log) (#571; thanks @jay23606).

### Fixed

- The commands of every script task are shown before you approve a plan,
  including a script nested under another task. A nested script's card said
  "Manual" and showed no commands (#656).
- A damaged or unreadable `pins.json` no longer makes the background cleanup
  remove the logs of sessions you pinned (#660).
- At Act, a retried task's checkpoint gets its own ten minutes instead of what
  was left of the last attempt's (#649).
- A setting saved, or an account renamed, on another surface in the moment a
  window opens is shown there. On macOS the window kept the old value until the
  next save (#648).
- Text that Ordewell cuts to length before sending it to a model, or keeping it
  in a transcript, no longer splits an emoji or another character past U+FFFF in
  two. Half a character could make the model API refuse the request, and every
  turn after it (thanks @FayazNoor).
- A web page the planner or a read-only task fetches is turned into text in one
  pass, so a page with many unclosed tags no longer holds Ordewell for minutes
  (thanks @FayazNoor).
- A fetched web page whose server sets `s-maxage` is kept in the shared cache no
  longer than that (thanks @FayazNoor).
- A plan, task edit or detail request the planner writes as text keeps the code
  fences and the commas before `]` or `}` inside its strings (thanks
  @FayazNoor).
- On a machine without ripgrep, a search limited to `src/**/*.tsx` now finds
  `src/App.tsx`, as it does with ripgrep (thanks @FayazNoor).
- A queued message in the planner chat lists the files it was sent with. A
  message with files and no text shows its files (#575; thanks @ADAMAMZAR).
- A long file name on a sent or queued message ends in an ellipsis (thanks
  @ADAMAMZAR).
- The `/help` list in the chat stays until you close it or send something else,
  instead of disappearing after 6 seconds. It has a Close button, and scrolls in
  a narrow or short panel (#655; thanks @Advitiyyaaa).
- The chat model picker works from the keyboard: Tab reaches it, Enter or Space
  opens it and picks a model, and Escape closes it (#569; thanks
  @himanshujain112).
- A task card's guide steps, description, review summary and check details wrap
  a long word such as a file path inside the card, instead of running past its
  edge and being cut off (#574; thanks @nabeelbaghoor).
- A sanitized name made from a title, for a PRD folder, a task branch or a
  worktree, no longer keeps runs of hyphens (#567; thanks @BalderSKY).
- Sizes and token counts just under the next unit are said in that unit: the
  session list shows `1.0 MB`, not `1024.0 KB` (thanks @FayazNoor).
- Grok Build and DeepSeek Harness planners are no longer told to use agents of
  their own, which they do not have while planning.

### Security

- The extension ships dependencies upgraded to versions with security fixes,
  among them zod 4.6 and ws 8.23.

## [0.17.10] - 2026-12-20

### Fixed

- Past sessions open with their conversation and approval again on a machine
  whose session seal key was made without its start time. Before, 0.17.8 and
  0.17.9 opened every such session stripped of its conversation, approval,
  decisions and run settings.

## [0.17.9] - 2026-12-19

### Added

- Where a provider has no model list (Zhipu, Qwen, Doubao, Hunyuan, Baichuan,
  Yi and Perplexity), Ordewell no longer asks it for one. You get suggestions
  from models.dev, and you can type any model id in the planner and runner
  pickers and in the allowlist (#481, #483, #535, #548).

### Changed

- A planner is now offered only its own vendor's models (#527).
- Model lists survive network failures. A listing times out instead of
  hanging, the last good list stays visible with its age, and a provider with a
  saved key no longer disappears from the pickers when its list cannot load.
  The message says what went wrong and offers Retry (#525, #549).
- Picking a planner or a model no longer probes your agents again, so the pick
  is instant and lists you already loaded stay filled (#537).
- Every agent Ordewell starts gets its environment built the same way, so a
  key you export in your own shell reaches your agents again (#528).
- A key saved in Ordewell reaches Cline, Gemini and Qwen only along a route each
  one declares, and an agent's own sign-in wins over a handed key (#542).

### Fixed

- Claude Code tasks no longer stall waiting for a wake-up nobody delivers
  (#552).
- With Antigravity CLI 1.5.30 as planner, Ordewell's tools are no longer refused
  when `agy` calls them through `call_mcp_tool` (#517, #526; thanks
  @Friessein).
- A runner's prerelease version is now ordered as semver orders it, so
  `0.2.2-rc.10` counts as newer than `0.2.2-rc.5` (#547; thanks @FayazNoor).
- When the built-in runner's shell tool cuts a long last line of output, the
  part it shows no longer starts with a stray `�` (#546; thanks @FayazNoor).

## [0.17.8] - 2026-12-18

### Changed

- Choosing a planner or runner applies immediately, and providers stay in the
  picker while the model list refreshes (#509).

### Fixed

- A provider key saved in Ordewell or `~/.ordewell/.env` no longer reaches
  Claude Code, Codex and other CLI runners, so a runner signed in with its own
  subscription keeps using that sign-in (#513, fixes #511).
- After you switch a task's runner, the model picker lists only the new
  runner's models and loads them quickly. You can type any model id (#515).

### Security

- A folder's `.vscode/settings.json` can no longer set the worktree setup
  command, worktree isolation, provider endpoints or API keys; these come from
  your user settings only (#514, GHSA-6cgq-f44m-5mgm).
- Session files not saved on this machine open with their approval and planner
  inputs cleared, and saved sessions are checked against the open workspace
  before cleanup (#514, #516, GHSA-8f54-p4wm-4j5x).
- A workspace's `.ordewell/env` can no longer redirect a runner's
  configuration or home folder, and a runner configuration change can no
  longer hide behind an incomplete scan (#514, #516, GHSA-j33r-95qr-3rq4,
  GHSA-3gmw-rwp9-rcxh).
- Workspace files opened from the Ordewell webview are refused when a link
  leads outside the workspace (#516).

## [0.17.7] - 2026-12-18

### Added

- A task that redoes a failed one now closes it once it passes: while the new
  task is running or ready to start, the old one leaves Needs you and its row
  reads "Being redone by #X"; once the new task passes, the old one ends
  skipped as "Replaced by #X" (#507, #510).

### Fixed

- On Windows, removing a worktree no longer follows a junction into your own
  folders, so it can no longer empty your own `node_modules` (thanks
  @calvinl345 for the report in discussion #115; #506).
- On Windows, a worktree another program still holds is left for a later
  cleanup instead of failing the task (Advitiya Arya, #508).

## [0.17.6] - 2026-12-17

### Fixed

- Saving a setting no longer drops settings that only a newer Ordewell build
  knows, or values this build cannot read: they stay in
  `~/.ordewell/settings.json` as they were. The retired `tdd`, `verification`
  and `runnerTransport` settings are still removed (#454).

## [0.17.5] - 2026-12-17

### Fixed

- In VS Code 1.143 and later, selecting text in a task log or a child plan and
  pressing Cmd/Ctrl+C copies the selection instead of returning focus to the
  composer (#456).
- The session pickers (**Ordewell: Load Session** and `/sessions`) now show the
  same status words as the terminal app and the desktop app: `started` instead
  of `approved`, `settled` for completed sessions, and `Running` when a
  session's run is live (#458).

## [0.17.4] - 2026-12-16

### Fixed

- Anthropic API keys now load their model list, and model lists from Cohere,
  DeepInfra, SiliconFlow, Kimi, MiniMax and Novita load correctly. Invalid
  responses now show an error instead of an empty list. Kimi, MiniMax and Novita
  use their current default servers: `api.moonshot.ai`, `api.minimax.io` and
  `api.novita.ai/openai/v1`. Other regions still work with a custom base URL.
- The model allowlist now limits only what the planner may list and pick. Tasks
  you add keep the model you chose, including models outside the allowlist.

## [0.17.3] - 2026-12-15

No changes to the extension. This release fixes merge handling in the desktop app.

## [0.17.2] - 2026-12-15

### Changed

- Runner toggles now belong to the window's session. Switching a runner on or off with **Ordewell: Toggle Runner** or a runner pill no longer changes what another window's session offers. A new session starts with the runners of the session you used last (the last one you switched a runner in or sent a message in), and a session you reopen keeps its own (#463).

## [0.17.1] - 2026-12-12

No changes to the extension. This release changes the desktop app's Markdown preview and adds a hint to the terminal and desktop apps.

## [0.17.0] - 2026-12-12

### Added

- Paste or drop images and PDFs on the composer to send them with your message. An image is shrunk to fit 2000 px and 5 MB, and a message takes up to 10 files of 20 MB each. The planner sees the files and can hand them to the tasks that need them. Remove attachments deletes a session's files after asking.
- Pin sessions from the session quick pick. Pins belong to the workspace, so a pin made in VS Code shows in the desktop app and the terminal app, and theirs show here.
- The session quick pick shows how much disk each session uses. A session whose logs were removed after 60 days without being opened says so when you open it.
- In a workspace of several repositories, a change task may list the repos it writes. With no list, it may write every repo, as before. With a list, work in a repo it did not list is refused when it lands, and the task waits on you with its work kept. The list is not yet a sandbox: the runner can still write to other repos while it runs, and only the landing refuses those writes.

### Changed

- A script task's output file keeps its first and last 1 MB. Output up to 2 MB is kept whole.

## [0.16.4] - 2026-12-11

### Fixed

- With automatic merging on, Ordewell now merges at every gate, also while a run waits out a usage limit, when you start a single task, and after `run_script`. The inbox lists the gates and approvals that need you. A refused merge tries again by itself, and a conflict waits for you until your branch moves. A script that only waits no longer holds back merges.

## [0.16.3] - 2026-12-11

No changes to the extension. This release fixes remote control of Windows machines in the desktop app and the terminal app.

## [0.16.2] - 2026-12-10

### Fixed

- When Ordewell cannot read the Git repositories, the note no longer ends in a doubled stop.

## [0.16.1] - 2026-12-10

### Added

- During a run, you can skip a task that has not started yet. The question before Skip names every task that was waiting on it.

## [0.16.0] - 2026-12-08

Remote control over SSH, new in this release, is in the desktop app and the terminal app. The extension does not connect to another machine.

### Fixed

- The planner can still read a task's diff after its run merges. Where there is no diff to show, it is told why instead of getting an error.

## [0.15.11] - 2026-12-07

### Fixed

- Cursor and Grok Build install links give the earlier installers, since the vendor's current pages install a new unified CLI that Ordewell has not been tested with. For Cursor: `curl https://cursor.com/install -fsS | bash`, or on Windows in PowerShell `irm 'https://cursor.com/install?win32=true' | iex`.
- A Cursor planner, a read-only Cursor task and a Grok Build planner refuse to start where Ordewell recognizes the unified Grok Build CLI, and say what to install instead. Writable tasks are not checked, and neither is Cursor on Windows.
- When automatic merging waits for an ops or script task running in your checkout, Ordewell says so and lists the merge gate under what needs you.

## [0.15.10] - 2026-12-06

No changes to the extension. This release trims the terminal app's slash-command list and adds argument completion to its chat.

## [0.15.9] - 2026-12-06

No changes to the extension. This release adds `ordewell report` and a next step at the end of `ordewell demo` to the terminal app.

## [0.15.8] - 2026-12-06

### Added

- goose can run on the OpenRouter key saved in Ordewell when it has no provider of its own set up.

### Changed

- Kimi Code, Grok Build and DeepSeek Harness list the models of the route their tasks run on. With both the agent's own sign-in and a provider key, you see both lists, and sign-in models have ids that start with `sign-in:`.
- A planner is offered only models it can start. Ordewell says which planners need a key, and a saved planner model the agent refuses stays marked.
- Each agent's models show as soon as that agent answers, instead of after all of them.

### Fixed

- An empty model list now says why.
- A task whose agent refuses to start now shows the agent's reason.
- Copilot lists its models only once one of them starts, so an account without Copilot access no longer offers models that all fail.
- Qwen Code on a provider key lists the key's models, and a model your own Qwen settings also list no longer fails at start.
- A coding agent that is slow to report its version is no longer shown as missing.

## [0.15.7] - 2026-12-05

### Changed

- On Claude Code, a message you send to a running task stays cancellable until the agent's next tool call.

### Fixed

- A session is kept as one file, so the session list no longer shows it twice.

## [0.15.6] - 2026-12-05

### Added

- A run warns you when your installed dependencies, which every task shares, are incomplete. It names the missing packages and gives the command to run; Ordewell installs nothing.

### Changed

- A task is told that the dependencies it can reach are yours and every other task's, and how to install without touching them.

### Fixed

- An install run inside a task's worktree no longer rewrites your package manager's record of your own install.
- Send now in a task log reaches a message the agent already holds: Send all now, or Cmd/Ctrl+Enter on an empty box, sends one that was waiting for the current step.

## [0.15.5] - 2026-12-04

### Added

- A built-in `land-pr` task skill, which the planner attaches to the task that lands a GitHub pull request: it waits for the checks, merges the tested head and confirms the merge.

### Changed

- A task's or planner's agent cannot reach Ordewell's new MCP server, `ordewell-plans`: every launch turns it off.

## [0.15.4] - 2026-12-04

### Added

- Runner accounts: **Ordewell: Manage accounts…** adds, signs in, renames and removes several sign-ins of one coding agent, each its own runner and planner (labelled like "Claude Code · Work"). Claude Code, Codex, Pi, Qwen Code and Kimi Code take accounts. Thanks @Fegendet for the idea (#150).
- DeepSeek Harness (`dsh`), Kimi Code and Grok Build can run change and ops tasks over ACP, and plan on a key Ordewell holds.
- goose and Antigravity CLI can plan, in a start that cannot write.

### Fixed

- Settings shows the supervisor level, automatic merging, supervisor retries and wake-up reads the run really uses, and a supervisor paused by its wake-up rate guard shows the pause with a Resume now button.
- An account's login terminal signs in that account's folder, not the workspace's default one, and account planners are no longer listed as not available.

## [0.15.3] - 2026-12-03

### Changed

- When the supervisor has stopped for a run, the Run block says why and offers a Turn back on button.
- Signing in to an agent waits the same way as in the desktop app and the terminal UI: a status check that fails no longer ends the wait, a failed login gets one more check, and the messages match.

### Fixed

- Retrying a task that was still starting now removes the worktree its start made instead of keeping it.

## [0.15.2] - 2026-12-02

### Added

- goose can run change and ops tasks over ACP, like the other ACP runners.
- Antigravity CLI can run change and ops tasks over ACP (`agy acp`). Ordewell says once per machine what Google's terms allow.

### Changed

- A task's verdict is recorded before Ordewell acts on it, so a session reopened after a crash settles that task instead of running it again.
- With reduced motion on in your system, spinners and pulsing dots hold still and transitions land at once.
- Clearer task states: a task waiting at a checkpoint is badged Checkpoint and points to its card, a run where nothing landed reads "Run ended: N failed" and offers only Clean up and Discard, and long messages fold behind Show more.

### Fixed

- The chat box no longer flickers between one and two rows when a line is exactly full, and the slash-command highlight stays on the right row once it scrolls.
- A task's log tab opened as its attempt starts now follows that attempt instead of staying empty, and a log that fails to load shows the error instead of a blank tab.
- A signed-out ACP planner added by a plugin is asked again whether it has signed in.

## [0.15.1] - 2026-12-02

### Changed

- Gemini CLI's sign-in hint says it needs a paid key: Google stopped serving free, AI Pro and AI Ultra accounts in it on 2026-06-18.

### Fixed

- The Marketplace and Open VSX listing no longer shows "retired badge".
- On Windows, a slow first start no longer makes every agent check time out, so installed agents are found.

## [0.15.0] - 2026-12-02

### Changed

- A run at supervisor level Act no longer stops to wait for you: requests and checkpoints get a safe answer or a no, and failed turns and usage limits retry by themselves. Switching between Full and Guarded now reaches tasks that have not started.

## [0.14.19] - 2026-12-02

### Added

- With no folder open, the Ordewell view says Ordewell works on a folder and offers an Open Folder button.

### Changed

- The Marketplace and Open VSX listing starts with a one-sentence summary, an animation of the panel and badges, and is listed under Chat too.

## [0.14.18] - 2026-11-28

No changes to the extension. This release fixes updating the desktop app from inside it.

## [0.14.17] - 2026-11-27

### Fixed

- On Windows, a discovery or install probe that times out, is cancelled or outlives the extension host now ends every process it started, even an agent behind a `.cmd` shim.

## [0.14.16] - 2026-11-27

### Fixed

- Withdrawn approval requests settle promptly without recording a denial, and timed-out approvals are labelled separately.
- Model discovery probes are cancelled when the extension deactivates.

## [0.14.15] - 2026-11-26

### Fixed

- Failed agent logins keep their terminal open so diagnostic output remains
  visible, with the exit code and a retry command.

## [0.14.14] - 2026-11-26

### Fixed

- Signing in to Cursor or Cline no longer spins until the terminal is closed or
  five minutes pass. The login runs as the terminal's own process, the same
  binary the agent check found, and its end is checked at once.
- Cline's "API key needed" now offers Set up Cline, which runs `cline auth`
  and asks for a provider's API key, in place of an Add key that ran the same
  login. A setup that leaves no key says Ordewell still has none for Cline,
  not that Cline reports being signed out.
- Cline gets a provider key the desktop app or the terminal saved in
  `~/.ordewell/.env`, as it already did outside VS Code.

## [0.14.13] - 2026-11-25

### Changed

- **Planner and runner pickers show readiness and recovery.** Ready runners
  appear first; blocked runners remain visible with a status and a way back.
  Sign-in refusals offer Sign in for the named agent and recheck it after login.
- **VS Code reads provider keys saved by Desktop and the terminal in
  `~/.ordewell/.env`.** It rereads the file on model refresh, after
  SecretStorage, the setting and the environment; a saved key stays with its
  saved endpoint or the provider's default.

### Fixed

- **VS Code asks for a folder before project-backed actions.** With no folder
  open, sending, Execute, loading or saving a session offers Open Folder and
  keeps the draft instead of using the extension host's working directory.

## [0.14.12] - 2026-11-25

### Added

- A finished task's card shows how many files it changed and how many lines
  it added and removed.
- A Codex planner's tool calls are logged in the extension host's log, and a
  turn whose calls all failed ends with a notice naming that log.
- The first merge that writes the `Planned-with: Ordewell` line says so once,
  and names `ordewell trailer off`.

### Changed

- **Execute Plan** is the one control that runs a plan: the *Ordewell: Approve
  Plan* command is gone from the Command Palette, and the walkthrough's last
  step is *Run the plan*. With autorun off, the planner submits its plan with
  the outline instead of asking you to confirm the outline first.
- The default planner skips a coding agent known to be signed out, and a
  signed-out agent is not offered to the planner until it reads as signed in
  again.
- The planner picker says what it knows about sign-in: *signed in · no API key
  needed* or *sign-in not checked · no API key needed*.
- The planner's tool calls no longer wait on other agents' model lists, so one
  CLI that hangs while listing its models no longer stalls planning.

### Fixed

- A Codex planner's failed tool calls read as failed, and a call that reached
  Codex's tool deadline no longer fails the whole turn.
- Try Again after a failed turn sends the message again without drawing it a
  second time.
- Typing `/` lists a skill that shares a built-in command's name once, as the
  built-in.

## [0.14.11] - 2026-11-24

### Added

- A task can depend on `"*"` to run after everything else in the plan, tasks
  added later included.
- The effort actually sent to the model is recorded beside the planned one.

### Changed

- Planned tasks default to medium reasoning effort.
- The plan review also catches plans whose parallel tasks wait on a wall of
  setup tasks.
- The opening task's note is clearer about what it checks.

## [0.14.10] - 2026-11-23

### Changed

- A refused plan edit names the pinned task that is really stuck and what it
  waits on.

### Fixed

- A task that pauses itself to wait for others (`wait_for`) no longer makes
  every later plan edit refused: the plan's order is repaired when it parks.
- The supervisor is told "run finished" once, not again for each repeat.
- Continuing a stopped task that has no saved session is refused as that, with
  Retry as the way on. A reloaded session keeps its supervision and
  continuation state.

## [0.14.9] - 2026-11-23

### Added

- The first activation after install opens the Ordewell view, and the *Get
  started with Ordewell* walkthrough has three steps: open the view, give it a
  goal, approve the plan. Each step ticks itself off when you do it.
- The extension declares that it does not run in Restricted Mode and says why:
  it runs coding agents in the folder. Trust the folder to use it.

### Changed

- An installed coding agent plans ahead of an API key found in the
  environment or saved in VS Code, unless the agent is signed out or you chose
  that provider: picked it with `/planner` or the `aiProvider` setting, or saved
  a planner model for it (`orchestratorModel`, or `geminiModel` for Gemini). A
  key alone used to take planning from the agent and refuse the first goal for
  having no model. If you already plan with a provider, nothing changes. When a
  key is passed over, the chat's first screen says which planner is active and
  why.
- A coding agent with no model picked reads as *Agent default* in the planner
  picker, the `orchestratorModel` setting no longer calls the model required,
  and `/planner` offers *Agent default* first for an agent and no longer gives
  up when the agent lists no models.
- A planner refused for having no model says to run `/planner` and pick a
  model for that provider.
- With no coding agent and no key, the chat's first screen gives the install
  command and install guide for Claude Code and for Codex, says that signing in
  happens in the agent, and offers *Detect again* beside *Add API key*.
- Saving a key whose provider then plans with no model picked opens the
  planner picker on that provider's models, from `/key-set`, *Add API key* and
  the *Configure API Key* command.

- While the chat waits for the first detection, it shows "Detecting coding
  agents…" and what that probe does, in place of a bare "Loading…".
- "No runner is enabled" points to Runners in the chat's Settings panel, and
  the guide names the *Execute Plan* button.

### Fixed

- A Claude Code task that cannot start in Auto mode, on a model or account
  without it, now fails saying so, and its inbox entry offers *Use Ask before
  edits and retry*. Nothing changes the mode until you pick that. The run's
  other Claude Code tasks in Auto on the same model wait on hold rather than
  each failing the same way, and the same option switches them too.
- A failed task shows the first sentence of why it failed on its card and row,
  and its notice no longer repeats "failed verification".
- An agent installed while VS Code is open is found on *Detect again*,
  `/refresh` or a no-planner error's *Try Again*, which now detects again:
  Ordewell reads the login shell's PATH again on each detection.

## [0.14.8] - 2026-11-23

### Changed

- The plan review can no longer make tasks wait on work they did not wait on as
  the planner wrote the plan, nor leave the parallel tasks without the opening
  task.
- The supervisor is told which actions its previous turn really carried out.

### Fixed

- A stopped task can be continued, in the same session and with the work it had
  committed; a fresh retry says where it starts and which branch keeps the
  stopped attempt's commits.
- A tool call written as text beside real tool calls is recorded as not
  executed, instead of being reported as sent.

## [0.14.7] - 2026-11-22

### Changed

- A planner or supervisor reply that writes a tool call out as text is asked
  again once, then recorded as not executed, instead of being taken as done.
- The supervisor is told a task's role (opening task, slice or closing check)
  when it is woken about that task.
- A wide one-shot plan's tasks get their role notes even when the plan has no
  closing check, so its opening task knows it may fix imports anywhere.
- Test directories that no task names are handed to a one-shot plan's closing
  check, by name, with their test-file counts.

### Fixed

- One-shot planning no longer fails when the model mistypes a dependency id: an
  id that clearly means one task is read as that task, and any other unknown id
  goes back to the model once with the valid ids.
- The plan review can no longer remove a plan's closing check.

## [0.14.6] - 2026-11-22

### Added

- A task can wait for a sibling's unlanded work without holding a slot
  (`wait_for`): its attempt ends with no verdict, the plan gains the
  dependency, and the task continues in the same session once the sibling has
  landed.
- The supervisor is woken at once when a task reports a defect in work that
  has landed, while the run can still land a fix.
- An optional setting, off by default, sends less old reasoning back to the
  built-in runner's model (`taskReasoningKept` in the settings file).

### Changed

- The built-in runner shows its model its real context fill and no longer lets
  it stop over a context or call budget it has not used.
- A one-shot plan's largest slices start first, sized from every test file
  they name, and small slices are no longer merged.

### Fixed

- A failure that blocks other tasks always reaches the supervisor, after an
  outage of the model or planner and after the supervision level is set back
  to Act.
- DeepSeek's reasoning is sent back on every turn.

## [0.14.5] - 2026-11-21

### Added

- Pi can run tasks and plan, on Pi 1.5.2 or later, and is offered once `pi` is
  installed on your PATH. A writable Pi task, its one writable mode, runs Pi's
  own tools, shell commands and file edits included, without asking, under
  Guarded as well as Full: Pi has no per-tool approval. A planner or read-only
  task reads only what Ordewell allows, and starts without Pi's context files,
  the repository's instructions coming from Ordewell. Pi does not run in a
  container. Pi has its own badge name and colour (#192; thanks @hskl18).
- A task's first message shows its brief first, with the handoffs and
  Ordewell's instructions folded into counted groups. The text the runner
  receives is unchanged.

### Changed

- The built-in runner counts its model calls for the model, and a remainder
  shown to be undoable is recorded as a known gap instead of being given a
  task.
- A task far slower than the run's passed tasks is flagged running long
  sooner, and a wide one-shot plan starts its largest slices first.

### Fixed

- An API planner sends a model call again when its stream stalls part way,
  instead of ending the plan.

## [0.14.4] - 2026-11-19

### Added

- A running change is told where a sibling's work lands and the merge that
  takes it in. Its diff, which a verdict checks, is read from its fork point,
  so work taken in from a sibling, or a revert's deletions, are not read as the
  task's own.
- A wide one-shot plan's opening task, slices and closing check each get a
  short note appended to their brief.
- OpenRouter calls prefer the upstream that served the last one, and each
  call's upstream is recorded in the task's usage.

### Changed

- The supervisor narrows a task that failed part-way before retrying it. A
  retry's running-long threshold counts from its last attempt, and a message to
  a task that has just been retried is refused with the retry's note named.

### Fixed

- The built-in runner continues the turn when a reply writes its tool call as
  text instead of ending it.

## [0.14.3] - 2026-11-18

### Changed

- A plan whose dependencies run in one long chain is reviewed once by the
  planner that wrote it, which keeps a revision only when it shortens the
  chain. A conversation planner is asked the same in `submit_plan`'s answer.

### Fixed

- A plan saved by an earlier version no longer lets a copy of it, such as the
  plan restored after a window reload, remove the original's worktrees.
- Picking a session with `/sessions` and reading a saved session's state no
  longer open every other saved session.

## [0.14.2] - 2026-11-18

### Added

- A supervisor or planner retry of a failed or held task can carry a note for
  the new attempt, given to the runner with its brief while the task's prompt
  stays as planned.

### Changed

- Long sessions stay responsive: the extension reloads the whole plan only
  when the plan itself changed, and status updates and saves do less work in
  sessions with many tasks.

### Fixed

- A failure the supervisor at Act leaves standing, with work waiting on it,
  wakes the supervisor once more, also after the closing turn at the end of a
  run.
- A session no longer removes another session's worktrees when a copy of its
  plan is opened under another session id.

## [0.14.1] - 2026-11-18

### Fixed

- The built-in runner continues a reply cut off at the model's output limit
  instead of ending the turn as if it had finished.
- A provider error that an aggregator such as OpenRouter wraps keeps the
  upstream's reason, so a rate limit or server error is retried and a context
  overflow is compacted.
- A run idle behind a task on hold wakes the supervisor at Act once, with
  which task holds the rest and who put it on hold.

## [0.14.0] - 2026-11-17

### Added

- A persistent status bar item and Update and What's new actions when a newer
  version is available. The notice names the newer version across surfaces.
- Links to the new desktop app for macOS, Windows and Linux, alongside the
  terminal and extension install paths.

## [0.13.4] - 2026-11-17

### Added

- **A built-in runner on every provider you have a key for.** It runs a task
  inside the extension on a provider key alone (OpenRouter, Anthropic, OpenAI,
  Gemini and the other providers Ordewell supports whose models can be
  listed, so not Perplexity, whose key still plans), with no coding-agent CLI
  to install. Each provider with a key is a runner of its own, under the
  provider's name ("OpenRouter"). Until you choose your runners, one is
  enabled when its key is in VS Code's secret storage or the extension's own
  environment; a key only in a workspace's `.ordewell/env` or `.envrc` lists
  the runner for you to turn on. A provider with no key is not listed, so
  there is nothing to sign in to. A key entered with `/key-set` is read from VS Code's secret storage
  and never put in the extension host's environment, so no coding agent or
  other extension inherits it. It has three modes: Full; Guarded, which asks
  before each shell command, where "Allow for this task" grants a command
  prefix; and read-only. It resumes with continue, takes messages between
  steps, can be interrupted, pauses on a usage limit and compacts its context
  when it fills. `ordewellStreamTimeouts` in the settings file sets how long a
  quiet stream is waited on.
- **Model details from models.dev.** The context size, prices and capabilities
  of a model show for every provider, in the runner's model list and in the
  planner's model picker.
- **`/model` is an alias of `/planner` in the chat.**
- **Any folder is a workspace.** The extension plans in a folder with no git
  repository or project file; its tasks run in the folder itself.
- **One setting, `taskCompactAt`, says where a task's context starts
  compacting** for every runner (`"auto"`, a number of tokens or `"off"`), in
  `~/.ordewell/settings.json` or `ORDEWELL_TASK_COMPACT_AT`.

### Changed

- **`/key` is now `/key-set`,** one word like the other surfaces' command.
  `/key` and `/key set <provider>` still open the key entry, and a provider
  Ordewell does not know is refused instead of opening the provider list.
  For Custom it asks for the endpoint URL, which is what sets it up, saved to
  the new `ordewell.openaiCompatibleBaseUrl` user setting, and then for a key
  it may go without: left empty, the key stored for Custom before is removed,
  so it is not sent to the new endpoint. An endpoint that refuses the check is
  asked for again, from what you typed. A provider whose key serves only the
  planner (Perplexity) is marked planner only in its list.
- **Toggle Runner and `/allowlist` offer the runners the chat's pills do:**
  the coding agents installed, and the built-in runner of each provider
  configured, a workspace's own `.ordewell/env` or `.envrc` included.
- **API planners call their provider differently.** Anthropic uses the native
  Messages API, with prompt caching, and thinking when an effort is set.
  OpenAI uses the Responses API, with reasoning effort. The planner effort
  setting now applies to API planners. Retries follow a provider's
  Retry-After, and a usage limit waits until its reset time. Gemini no longer
  sends a fixed temperature or topP.
- **Claude Code tasks no longer compact early,** at a fixed 150k tokens; by
  default they compact near the model's own window.
- **Plan validation refuses a task skill nothing provides,** and subtasks wait
  for their parent's dependencies.

### Fixed

- **A key is checked where it will be used:** at the base URL the provider is
  configured with, so a gateway's key is no longer refused. A Perplexity key,
  which has no model list to check it against, is saved without checking
  instead of being asked for again.
- **A task's worktree no longer commits the links Ordewell put there.**
- **A Claude Code planner starts on Windows,** and VS Code keys set with
  `/key-set` reach the built-in runner without entering the extension host's
  environment.
- **A checkpoint answered by you in a child plan says so** to the task.

## [0.13.3] - 2026-11-15

### Changed

- **The planner is taught to fan a plan out from shared contracts** instead of
  chaining slices that only add to one, and to check a brief's facts against the
  code before freezing them.

### Fixed

- **Merge all on a run with nothing left to merge now says so** instead of
  failing.
- **The planner is told only the controls of the client you typed in,** so it no
  longer names buttons another surface has.
- **A coding-agent subagent's own reads no longer count against the planner's
  read limit.**
- **A routine compaction no longer flags a task as running long** where Ordewell
  sets the compaction window; the flag comes from the third compaction on.

## [0.13.2] - 2026-11-14

### Added

- **A task that runs long is flagged.** An AI task's attempt that runs well
  past what the plan's finished AI tasks took, or whose runner compacts its
  context on its own, is flagged running long in its task row. It is advice,
  not a verdict.

### Changed

- **A run's notices now read as they do in the terminal.** The timeline says
  "Plan needs your sign-off." when a plan awaits review, "Plan approved." once
  it is, and "Execution finished: 2/3 tasks complete · 1 failed." (or
  "stopped") when a run ends. A task that starts twice without a retry between
  is announced once.
- **The planner's own reads in one turn are limited,** on by default; past the
  limit it is told to delegate the rest to a research agent or task.
  `plannerReadLimit` in the settings file or `ORDEWELL_PLANNER_READ_LIMIT`
  changes or turns it off.
- **A script task runs with the shell its `#!` line names,** and a turn that
  fails on a transient provider error (a 5xx, a 429 or a dropped connection) is
  retried.
- **The model picker no longer colours a model by its family,** and text that
  was smaller than 11px is now 11px.

### Fixed

- **Stopping a run no longer leaves a half-opened workspace behind.** A task
  stopped or cancelled while its workspace was still opening lets go of what
  that open made, once.
- **A planner edit that changes a task's type no longer leaves fields the new
  type cannot hold,** and a plan saved with an unknown task type now loads.
- **A tool permission a coding-agent planner withdraws, or whose turn ends, now
  leaves the screen at once.**
- **A disk that refuses a save is now told once** while it keeps refusing.
- **Queued messages now behave the same in the planner chat, a task chat and
  the terminal.** A turn's end and Send now (`Ctrl+Enter`, `Cmd+Enter` on macOS,
  or "Send all now") send everything queued as one message, in the order typed,
  even with an empty input; Esc takes back only the newest, and in a task chat
  empties the queue before going back to the planner.
- **The planner model picker holds while a planner switch is pending,** so the
  previous runner's models and efforts can no longer be picked.
- **Mark complete goes on with a run that had ended,** and a loop whose body
  did not run no longer offers a check retry that would fail again at once.

## [0.13.1] - 2026-11-07

### Fixed

- **A loop's AI check is now told by Ordewell itself that its status is the
  verdict:** `failed` when it confirms a problem, `done` only when it confirms
  none. Before, a review that found problems but reported `done` passed the
  loop and skipped the fix, unless its own prompt said otherwise.
- **The remove buttons on tasks and subtasks have accessible names.** Both
  now read "Remove task <title>" / "Remove subtask <title>" to a screen
  reader (#130).

## [0.13.0] - 2026-11-06

### Added

- **The update line names both versions.** When a newer Ordewell is out, a
  message says "Ordewell X is out (you have Y)" and points at the Extensions
  view. It shows once a day while the newer version exists. Turning off VS Code
  telemetry or setting `ORDEWELL_NO_VERSION_CHECK` still means no request and no
  message.
- **An agent too old for Ordewell, or one it cannot start, is listed as
  unavailable with the reason**, instead of failing on its first task. A refresh
  asks again, so an agent upgraded or removed meanwhile is offered, or refused,
  without a restart.

### Fixed

- **VS Code says when it cannot detect the installed agents, and offers
  Retry.** A failed read behind the planner and model lists no longer leaves the
  chat on "Detecting coding agents…" with no way forward: it says what failed,
  Retry asks again, and the error clears when a list arrives.

## [0.12.6] - 2026-11-05

### Added

- **Cursor runs tasks and plans.** Cursor appears among the runners a task
  can be assigned to, with its models and a Read-only mode, and among the
  planners. It can run read-only tasks too.
- **Gemini CLI runs tasks and plans.** Gemini CLI 0.66.0 or newer appears
  among the runners a task can be assigned to, with its models and a Read-only
  mode, and among the planners.
- **Cline runs tasks and plans.** Cline 3.0.74 or newer appears among the
  runners a task can be assigned to, with its models and a Read-only mode, and
  among the planners.
- **GitHub Copilot CLI runs tasks.** Copilot CLI 1.0.105 or newer appears among
  the runners a task can be assigned to, with its models and its login. It
  cannot be the planner or run a read-only task.
- **Qwen Code runs tasks and plans.** Qwen Code 0.26.6 or newer appears among
  the runners a task can be assigned to, with its models, and among the
  planners. It can run read-only tasks too.

## [0.12.5] - 2026-11-04

### Security

- **A Codex planner on Windows plans with its own shell off.** Codex's sandbox
  there cannot keep a command off the network, so a Codex planner reads through
  Ordewell's `run_command`, under the same command rules as every other planner
  on Windows.

### Fixed

- **An agent installed by npm starts whole on Windows.** Claude Code installed
  with npm was started through PowerShell, which dropped the quotes from its
  JSON settings and its prompt. Ordewell now starts what the shim names
  directly, for every npm-installed agent.
- **The planner's commands are confined to the folders Git Bash reaches**, so
  approving `/tmp` approves your temp folder, and `/dev/null` no longer asks.
- **A Codex task on Windows says what Codex grants it.** Until Codex's own
  Windows sandbox is set up, Codex runs a Guarded task read-only, with each
  write approved by its reviewer and run unconfined. The task now says so once,
  with how to set the sandbox up, and its model is told how to write through
  review rather than giving up.
- **A Codex task on Windows runs npm.** PowerShell's default execution policy
  refused `npm.ps1`, so its tests never ran; it is now told to call `npm.cmd`.
- **A planner on Windows is told which shell its commands run in**, so a Codex
  planner reads with `cat` rather than asking to run PowerShell's `Get-Content`.

## [0.12.4] - 2026-11-04

### Fixed

- **An npm-installed agent's login is read on Windows.** Codex, OpenCode or Claude
  Code installed as a `.cmd` shim no longer reads as an unknown login: when it is
  signed out, its pill is flagged and offers Log in.
- **Log in works on a stock Windows PowerShell.** On Windows the login terminal is
  cmd.exe, so PowerShell's default Restricted execution policy no longer refuses
  an npm-installed agent's `.ps1` shim and leaves the sign-in waiting until it
  times out.
- **Removing a task's worktree no longer empties your folders on Windows.** The
  folders a worktree linked from your checkout, such as `.claude`, and any a task
  linked itself, were emptied when it was removed. Every link now comes down
  first.
- **Stop stops a task's runner at once on Windows**, rather than five seconds
  later, when it had gone on writing to its worktree.
- **A task is held for runner settings as it is on Linux**: not for your own
  ignored `.claude/settings.local.json`, and for a shared `.mcp.json` an earlier
  task rewrote.
- **A task's diff reads on Windows.** The planner's `task_diff` no longer calls a
  task's worktree "no longer a repository" when Windows names its folder two ways,
  and untracked files are in the diff.
- **A `!` path exclusion holds on Windows in any case and with either slash.**
- **Search works on Windows without ripgrep**: an `include` filter such as
  `src/*.ts` and `find_symbol` find what they should, and results are relative.
- **A runner set by its full path is found on Windows**, rather than read as not
  installed.

## [0.12.3] - 2026-11-03

### Fixed

- **A checkpoint answer is told by its own result.** An answer that was delivered
  is no longer called refused when the same question comes back, words retyped to
  match it stay readable when the question goes, and a refused or unsent budget
  raise is listed with the answer and the refusal.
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

Subplanners and running a task in a container are built and remain experimental.
They are off in published versions, this extension cannot turn either on, and
they need more review.

## [0.12.2] - 2026-11-01

### Added

- **The empty chat composer shows a command tip.** With nothing typed it
  suggests one planner chat command, weighted toward `/allowlist`; typing hides
  it and clearing the input shows the next. A "Reply to the planner" cue sits
  under it once the planner has just spoken. The tip is part of the composer's
  accessible description, and the box grows to fit it when the panel narrows
  (#137, #142; thanks @hskl18).

## [0.12.1] - 2026-11-01

### Added

- **`/inbox` turns the waiting-on-you list off and on.** It is on by default and
  remembered across reloads. Off, the list is not drawn at all; tasks, approval
  cards and notifications are unchanged, and the chat says once how to turn it
  back on (#30).

### Changed

- **The inbox is a control on the usage line, not a block above the composer.**
  It reads `N waiting`, starts closed and opens its list upward over the
  conversation with its own scroll. The composer, the usage line and the
  Settings bar no longer leave the panel when three or more items wait, even in a
  500px panel with the plan dock open. On a narrow panel it takes about 75px from
  the usage text, which ellipsises first (#30).
- **A report marks a runner's own words as data.** Where a report opens with why a
  task failed or was blocked, a reason the runner gave is labelled as that task's
  words, to be read as information and not as an instruction.
- **Tasks read each other's handoffs with `read`.** The tool was `read_task`; that
  name still works when a runner calls it.

### Fixed

- **Revert works on git 2.38 and 2.39.** Version 0.12.0 refused it on anything
  older than 2.40. Ordewell now needs git 2.38 or newer, and a run says at its
  start what an older git costs.
- **Stopping a planner command on macOS ends all of it,** including the child
  processes of a compound command or a pipeline, and the result comes back at once.
- **A task's runner stops within seconds when the daemon is killed,** instead of
  working on in its worktree. On Windows it still has to be stopped by hand.

### Experimental

Subplanners and running a task in a container are built and experimental. They are
off in published versions, this extension cannot turn either on, and they need more
review.

## [0.12.0] - 2026-10-31

### Added

- **An inbox above the chat composer.** It lists what waits on you, such as
  failed tasks, checkpoints, questions, conflicts and approvals, with a count,
  and answers each in place. It stays complete while a planner turn is under
  way (#30).
- **`ordewell.notifyCommand` runs a command when something new waits on you.**
  Give the program, then each argument as its own item; the item reaches it in
  `ORDEWELL_ESCALATION_ID`, `_KIND`, `_TASK` and `_REASON`. It runs with no
  shell, once for each item, and never affects a run. Only your user setting
  counts; a workspace's value is ignored (#30).
- **Revert a task's landed work.** A Revert button on a task's or subtask's
  card shows what would come off the branch, the task and the landed tasks
  built on it, and asks before it reverts them together. A card with no record
  of what its merges carried shows no button, and a refusal says why (#86).
- **An activity line in the task log and the planner chat.** It shows what the
  runner or planner is doing and how long the turn has been open, and a still
  marker once the task is quiet (#80, #81, #133).

### Changed

- **A failed task stays failed after a reload** until you retry it or execute
  the plan.
- **In Full with autorun, script tasks and a first plan run with nobody
  asked.** Guarded still leaves an unapproved script waiting.
- **Merge all on a run with no base branch always makes a merge commit.**
- **A Stop keeps the supervisor down until the run is started again.**
- **The supervisor wakes in batches.** What needs you wakes it at once after a
  five-second window; a task failing or going quiet waits for the plan to have
  nothing left to start, for the tasks that became ready with it to end, or
  for a failure to hold work back, and at most four minutes after the event.
  The inbox and the notify command still show it at once.

### Fixed

- **Task and subtask prompts are keyboard accessible.** Editable prompts can be
  focused and activated from the keyboard; read-only prompts remain unchanged
  (#141; thanks @torialfaro and @aavykyy).
- **A branch of yours that holds a task's landing refuses that task's
  revert,** and the refusal names the branch, until it is deleted. **A run
  started on an earlier version refuses every revert,** and says it holds no
  record of what its merges carried.
- **A planner turn waiting on agent detection says "Detecting coding
  agents…"**, also in a chat opened during the wait, instead of reading as
  planning.
- **A workspace opened through a symlink** is no longer called a repository
  above itself.
## [0.11.3] - 2026-10-29

### Fixed

- **Repository configuration introduced during a run waits for your consent.**
  A landing that adds or edits the configuration a runner loads at launch
  holds the next task start, which names each path until the configuration is
  committed for a new run or removed. Configuration already present when the
  run started, and instruction files, are not held.
- **A repository MCP server cannot take Ordewell's name.** A Claude Code change
  or ops task does not start when its directory declares a server named
  `ordewell`, since Claude Code does not document which server wins. Rename or
  remove that server to start the task.

## [0.11.2] - 2026-10-29

### Added

- **`/resume` opens the session browser.** It answers as an alias of
  `/sessions` in the chat, and is listed beside it in `/help` and the command
  suggestions (#139; thanks @Logic769).

### Fixed

- **Claude Code's named usage limits resume tasks at reset.** A five-hour limit
  message is recognized; when a reset time is available, the task resumes with
  its existing session and any kept worktree.
- **Claude Code's configured picker models are available.** Models in
  `modelPicker.options` appear in planner and task pickers, using the runner's
  home and workspace environment. Planner settings are checked against the
  workspace's own catalog, including before its models have been listed.
- **A task connecting Ordewell's tools shows its status.** Its card and chat
  show when the runner is connecting, and stopping it stops the runner without
  waiting for the connection.
- **Failed tasks have a Retry button.** It appears on task and subtask cards
  during and after a run. The Force Start, Skip, Retry and Cancel Task palette
  commands now ask for an eligible task, including blocked tasks for Skip.
- **Replacing a plan asks for confirmation.** Regenerate Plan confirms when an
  existing plan has tasks, and `/new` warns when it will stop a run.
- **Session and task handling is more reliable.** Late errors and fork editors
  stay with their session, and overlapping task starts, landings and conflict
  repairs keep their worktrees and holds until safe to release.
- **Smaller fixes.** Clear All Tasks restores run settings from the settings
  file; Toggle Runner keeps the last runner enabled; Save Session explains when
  nothing was saved; and command errors after `/new` appear in the chat.

## [0.11.1] - 2026-10-27

### Changed

- **The Marketplace overview no longer opens with a session recording.** The
  listing leads with the written introduction.
- **No extension code changed.** This release carries the version bump and the
  listing text.

## [0.11.0] - 2026-10-27

### Upgrade notes

New installations now start in Guarded autonomy. A read-only task can test
changes in its own throwaway worktree and lands nothing, and the planner's
plan edits apply as it makes them. A saved autonomy level or `ORDEWELL_AUTONOMOUS_MODE`
override is kept. Run settings now apply to the session on screen and set the
defaults for new or reopened sessions; other open sessions keep their values.
Autonomy, Parallel tasks and the Planned-with trailer remain shared.

The inert `ordewell.researchEnabled` setting has been removed. See the
[project changelog](https://github.com/ordewell/ordewell/blob/main/CHANGELOG.md)
for daemon and API upgrade information.

### Added

- **Sign in to a coding agent from the chat.** A signed-out Claude Code or
  Codex stays selectable, with a red dot and **Log in** on its Planner and
  Runners pills and its own row on the first screen, with the active planner
  first. The action remains available after the chat starts. It runs that
  agent's login in an integrated terminal with the workspace's environment and
  confirms its status afterwards;
  signing in another agent leaves the planner choice alone. A confirmed
  signed-out planner is refused before a turn is sent, with its login command
  in the message; task runners are not blocked by this preflight. Unknown
  status never blocks, including Codex API-key or custom-provider setups its
  status command cannot judge. OpenCode has no declared status or login command
  and stays unflagged.
- **Account limits in the footers.** When Codex, Claude Code or OpenCode Go
  plans, the planner footer shows what that account has used of its plan's
  windows (five hours, a week, a month) beside the planner's context and cost,
  and a task log's footer shows its own runner's, in the order context,
  limits, cost.
  Limits are read from each runner's own account, with your workspace's
  environment, about once a minute while the window has focus; the footer
  stays on one line, with reset times in the hover. They are never saved and
  never pause work.
- **An API planner compacts its own context.** An OpenAI, OpenRouter,
  OpenAI-compatible or Gemini planner targets a prompt budget of 90% of its
  model's known window, first trimming older file reads, then condensing the
  conversation. The original history is kept, including after a manual
  `/compact`. The context meter says when automatic compaction is unavailable because the
  window is unknown or the setting is off. The chat shows a Compacting status
  with Stop, then one quiet "Context compacted automatically" marker whose
  summary opens on demand. If a call still cannot fit, only the planner pauses,
  with your message kept and
  tasks still running, and a Retry compaction button above the composer
  attempts recovery. `"plannerAutoCompaction": false` in
  `~/.ordewell/settings.json` turns it off.
- **The first screen shows the repositories and branches tasks will use**
  in a repository card, with each one's commit, any uncommitted changes, and
  whether code tasks get isolated worktrees. It only reads, and refreshes on
  focus and on a settings or workspace change. The screen also explains
  whether plan submission waits for approval or starts automatically with
  autorun.
- **"Completion received" as soon as a task reports.** The card says so at
  once while the attempt winds down; the verdict still comes when it ends.
- **Read-only and research tasks can read the web** through Ordewell's own
  `fetch` and `web_search`, under the planner's web-read policy and without
  asking you; each decision is in the task's log, not the planner chat.
- **Task handoffs.** A task's expanded details show the summary, numbered
  findings with severity and evidence, artifacts and a count of findings left
  in the log.
  Dependents can pull the full handoff, and a loop's check gets its fix's
  handoff and its own previous findings. Research run updates carry summaries
  and whole findings; long reports stay in attempt logs.
- **A read-only task's saved patch.** A task that tried a change can keep it as
  a patch. Its task card and its log show how many files and lines the patch
  changes, where it is saved and what it left out, with an Open patch button
  that opens the file in an editor tab. Saving requires an isolated worktree in
  a single repository and a working sandbox. A dependent change task can apply
  it with `apply_patch`, resolve any conflicts and validate it at its own base.
- **Script tasks.** A plan can hold a task with no runner and no model, a list
  of commands or one script that Ordewell runs at the workspace root; its exit
  status is its verdict. The plan shows its body, read-only, in place of a
  prompt.
- **The planner can carry out a small effect in your turn** with
  `run_script`: a push, a tag or one cloud setting, as a script task. In a
  user turn, its approval card shows exactly what will run, unless the effect
  allowlist covers it or Full with autorun permits it on an approved plan.
  A supervisor at Act may run it without asking; Watch can only suggest it.
- **`ordewell.effectAllowlist` names script tasks that run without asking.**
  A rule matches the whole command, flags included, and a task runs unasked
  only when every command is covered. It has no built-in rules.
- **Check-and-fix loops.** A task can be a loop's check: while it fails with
  rounds left, the tasks of its body fix what it found and the check runs
  again, with no planner turn in between. The plan shows each loop's rounds.
- **Research tasks.** When the planner must decide something on what a
  read-only task finds, it marks that task as research, and its report wakes it
  with the result, at every supervisor level. Research tasks run within the
  run's Parallel limit like any other task.
- **The planner chooses a strategy before it outlines a plan**, from answering
  a question with no plan to exploring an open problem one round at a time,
  and each of its turns tells it how full its context is and what remains of
  its budgets.
- **Planner skills `diagnose` and `explore`**, for a failure to explain and an
  open problem. Type `/diagnose` or `/explore`, or let the planner load one.
- **Sealed runs.** Where the planner's sandbox runs, a command its rules would
  refuse without asking can run sealed instead: the workspace read-only, no network,
  no home directory and none of your credentials.
- **`ordewell.plannerNativeShell` lets a Claude Code or OpenCode 2.x planner on
  macOS use its own shell**, off by default and on checked versions only, with
  every command run in Ordewell's sealed profile with the network. A
  workspace cannot set it.
- **A daily version check.** Once a day Ordewell asks ordewell.ai whether a
  newer version is out and shows one line when it is. The request carries the
  version you run and a random install ID, shared with the CLI through
  `~/.ordewell/version-check.json` and replaced every 30 days; nothing else is
  sent, though ordewell.ai sees the IP address of any request, which the notice
  says too. The first start shows a notice and sends nothing. Turn it off with
  VS Code's telemetry setting
  (`telemetry.telemetryLevel`), `ORDEWELL_NO_VERSION_CHECK=1` or
  `DO_NOT_TRACK=1`: off, no notice, no ID and no request.
- **Real commit messages.** A change task can state a commit message, and the
  commits Ordewell writes to land it use it instead of git's default merge
  message. Handoffs show the commit.
- **A `Planned-with: Ordewell` trailer** ends the commits Ordewell writes. Turn
  it off with `ordewell trailer off` (it is not in the settings panel).
- **Installed coding agents that are switched off now show in the Runners
  block.** Clicking one saves it in the shared enabled-runner list, so the
  planner can use it on the next turn, including in an existing conversation.

### Changed

- **Run settings belong to this window's open session.** The Run block shows
  and changes its supervisor level, auto-merge at gates, autorun and retry
  limit. Changes apply to its active run and are saved in
  `~/.ordewell/settings.json` as defaults for new or reopened sessions. Other
  open sessions keep their values, including for their next run. Headless
  settings commands and file edits set defaults for sessions opened afterwards;
  use `ordewell supervisor reads <n>` or the file for the wake-up read budget.
  Autonomy and Parallel tasks apply across sessions; the Planned-with setting
  is read at each commit.
- **Settings makes its open state clearer.** The collapsed header is simpler,
  and the first screen and sign-in controls follow light themes.
- **New installations start in Guarded autonomy.** A settings file with no
  level used to mean Full; tasks now run in their runner's safe mode and
  a planner request the allowlist does not cover asks you. A level you saved
  is kept.
- **The planner's `submit_plan` and `edit_plan` apply as the call answers.**
  The plan shows the change while the planner is still replying, a change
  stays if the reply is stopped or fails, and the "Proposed: lands when this
  reply ends" preview is gone.
- **A queued task can be edited while others run.** A task that has not
  started keeps its runner, model, effort, mode, prompt, dependency, skill and
  ops editors during a run.
- **Marking a task complete or not done is deliberate.** It is refused while a
  run could still advance the task, and asks you to confirm once it is
  stopped. A task's status circle only shows its status; the mark is at the
  bottom of its details.
- **Open log is now Open chat**, and a task offers it only once an attempt has
  started.
- **Execute Plan shows Starting… at once** and becomes Stop when a task
  starts.
- **The planner's activity stays visible for the whole turn**, including
  while it streams its thinking.
- **Supervisor reads is no longer in the Run block.** Set it with
  `ordewell supervisor reads <n>` or in `settings.json`; a saved value is
  kept.
- **The chat and task logs fold what an agent did.** Each run of thinking,
  calls, subagents and setup notices between two messages is one line that
  says what it did, such as "Ran 4 commands, fetched 2 pages (2 failed)", and
  opens to its rows. Each row, each step of a subagent and each long report
  opens on its own. A line with something failed or denied in it is coloured
  as a failure, and a call that never ran is never counted as run. Requests
  waiting for an answer, errors and every message stay in view, and a script
  task's log folds nothing: each command shows its whole output and exit. The
  Expand all and Collapse all buttons are gone.
- **Merge and Split are planner requests, not task-card buttons.** Ask the
  planner in chat to merge or split tasks; the task cards no longer carry the
  controls, their selection banner or their inline error.
- **A read-only task is the same on every runner.** It reads with its runner's
  own tools, runs commands sealed with its worktree writable, so a review can
  run the tests, and lands nothing: its report is its result.
- **A runner that cannot connect to Ordewell's tools holds its task** instead
  of failing it, and every hold shows its reason on the task's status badge.
- **The planner chooses between its own agents and a research task by what the
  result is, not by how long it will take.** A conclusion it needs this turn
  stays in the turn; evidence that needs a worktree, another runner's judgement
  or your eye, or that a later task acts on, is a task of its own, marked as
  research only when the planner must decide something on its report, and a
  search that takes rounds is the `explore` skill.
- **The planner is sent its plan whole once, then only what changed.** The
  whole plan goes again after a reorder, a reset or compaction, or a turn that
  did not land.
- **Opening a session another Ordewell host is running is refused.** The
  message names the window or process that holds it. Before, a second window
  loaded the session as well, and the two removed each other's task worktrees
  and overwrote its file
  ([ADR-0049](../../docs/adr/isolation/0049-a-session-has-one-live-host.md)).
- **A plan marker and a handoff preview use the terminal's words.** The marker
  reads `Plan generated · 3 tasks`, and the preview names the findings count,
  severity, commit and the first line of the summary.
- **The inert `ordewell.researchEnabled` setting is gone.** It never changed
  what the planner did.

### Fixed

- **A coding-agent planner keeps Ordewell's tools across turns.** A lost
  connection is checked before the next turn and recovered by restarting once
  and resuming the conversation. If the tools still cannot attach, the turn
  fails visibly without being sent.
- **Copying selected chat text works in VS Code 1.143.** Mouse selections in
  the planner conversation and `Planner ctx` footer keep focus for Cmd+C,
  Ctrl+C and context-menu Copy after the composer has been used.
- **A supervisor's Merge all after a run that merged itself no longer shows a
  refusal**; the run update says the work is already merged.
- **A Runners pill click is saved.** Switching a runner off or on in the chat
  header now saves it in the enabled runners every surface shares, so the
  planner stops offering it on the next turn of a conversation already under
  way, and on supervisor wake-ups too. The pills show that saved list after a
  reload, and the last runner on cannot be switched off from them.
- **A task log's header follows the attempt on screen.** Its usage is that
  attempt's, with the task total beneath it, its `/` commands come from that
  attempt, and a runner that has gone quiet reads Stalled after the next status
  update.
- **A task log tab reopens after a window reload.** The tab finds its task
  again, and a tab whose task left the plan closes instead of staying empty.
- **A subtask's log tab is named by its dotted reference** (`Task 2.1 · …`),
  and its card carries the same Waits for Merge all, Conflict and Repairing
  badges as its parent's.
- **An early Stop releases the chat.** Stopping before the planner turn opened
  no longer leaves the webview drawing the turn as working.
- **A turn waiting on your approval card is no longer called a hang** by the
  chat's watchdog.
- **Approving a plan no longer marks a manual task approved before the run
  reaches it**, and a task whose approval the planner withdraws is announced
  instead of changing silently.
- **Merge all's guidance in the handoff card is the terminal's next step**,
  including for a lone repository whose merge conflicted: your tree is as it
  was, and you merge the branch yourself with git.
- **A script task's or a manual task's log tab no longer names a runner** it does
  not have.

## [0.10.12] - 2026-10-22

### Fixed

- **A task's completion report survives a forced message that is taken back or
  never read.** A forced message that is read, or that opens the next turn,
  still replaces the report as before.

## [0.10.11] - 2026-10-22

### Changed

- **Run settings and planner steps live in one place each.** `/settings` covers
  autonomy, supervisor, merging, autorun and parallel tasks; `/planner` covers
  harness, model and effort. The one-value slash commands and the "Set Parallel
  Tasks" palette command are gone.
- **The Marketplace listing is rewritten.** Its description and overview lead
  with planning once and running across Claude Code, Codex and OpenCode, say
  that nothing runs until you approve the plan, and make an installed coding
  agent the default way to plan, with API keys as a secondary note.

### Security

- **The planner's shell runs in an OS sandbox on macOS and Linux**: it can
  write only to a scratch folder, and a command run without asking has no
  network.
- **A read-only task can no longer write outside the sandbox**: its runner's
  own edit, write, shell and web tools are withheld.
- **Once a read-only task has run a command sealed, all its later commands run
  sealed too**, allowlisted ones included, so none can run a script a sealed
  run rewrote with the network and your files in reach.
- **A read-only task's sealed runs cannot plant a git repository**: the
  worktree root itself and its `.git` are held still — on macOS Seatbelt denies
  renaming or removing the root and any write to the `.git`, and on Linux the
  worktree mount refuses a rename while the `.git` is bound read-only — and
  every `.git` entry the checkout brought is held the same way and checked
  after each run. In a repo group each worktree is writable, while the group's
  task workspace root is not persistently writable: a write is refused where
  it is bound read-only, and under bubblewrap's throwaway overlay one may
  succeed only into the layer discarded with the run. On macOS they cannot
  create a `.git` anywhere they may write. A `.git` that was not there before
  the task's first sealed run is removed after every run; one that cannot be
  removed, or one that changed, stops that task's shell. So git run later there
  loads no repository the run planted or armed with hooks or filters of its
  own, and `task_diff` refuses a read-only task.
- **An edit to an approved script task's body needs your consent again.**
### Fixed

- **A completed task's `task_complete` call shows as a success, not a
  rejection.** The tool reply now reaches the runner before Ordewell stops it.

## [0.10.10] - 2026-10-19

### Added

- **One usage line everywhere: context and cost only**, such as
  `ctx 61k (6%) · ≈$7.89`. On a subscription the cost reads `API-equivalent`,
  and an estimate a runner makes itself is marked as one. The Tasks total
  names runners that report no cost.
- **Claude Code task attempts record the cost and context window their runner
  reports**, so they count in the Tasks total.
- **The context meter shows the main model's real context from its first
  call.**

### Changed

- **A task's runner is stopped as soon as it reports completion**; its closing
  message is cut short, and what it reports while it stops is still counted.
- **Compaction's size line uses the same token wording as the usage line.**

### Fixed

- **Claude Code's counted cost stays right after a crash result and after
  `/clear`.**
- **Each cost is counted once**, including the cost of the planner's own
  `/compact` summary turn.
- **The Tasks total no longer says a runner reports no cost while its first
  attempt is still running.**

## [0.10.9] - 2026-10-19

### Fixed

- **Reloading the window keeps working under the same session.** A reload used
  to start a second session file, which later reopened with completed tasks
  shown as not done. Sessions forked by earlier reloads stay as separate
  entries in session history, the newest file holding the run's latest state.
- **A loaded session no longer offers Merge all for work already merged.**
  Loading a saved session re-checks git: Merge all lists only what is still
  unmerged, and a finished run whose work is all merged is cleaned up.
- **A coding-agent planner whose process ended between turns is restarted on
  your next message** instead of answering "The claude-code planner exited with
  code 143."
- **The chat's stop button stops only the planner.** With an empty composer it
  appears while the planner is working; while tasks run and the planner is
  idle it is the inert send arrow, and **Stop run** halts the tasks.
- **Reloading after a crash mid-run no longer reverts finished tasks.** A
  restore snapshot older than the saved session no longer overwrites it.

### Changed

- **The Open log button on a task header spans the title and assignment
  lines** and is never overlapped by them in a narrow panel.
- **A running task's check ring shows a sweeping progress arc** instead of a
  faint glow. With reduced motion it is a still ring with a dot.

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

- **Task cards give the title the full row.** The runner, model and effort sit
  under it with **Open log** beside them, and the row below the card starts
  where the title does: dependencies, the status, then Merge and Split.
- **A task's status is one badge after its dependencies.** A long skip or block
  reason is cut to that row; click it to read the whole of it.
- **A failed task's ring is red and a skipped one is dotted**, instead of the
  empty ring of a task still to do.
- **The collapsed Run settings show their summary on the Run line.**
- **Every task control is sent through the same checked path as the terminal
  UI's**, so each is kept in the timeline with who pressed it: Resume now,
  Don't Resume, Mark complete and Mark not done, Force start (card and command
  palette), Interrupt, queued messages, checkpoint answers and a request's
  Allow or Deny. A refused control shows its reason, and the chat no longer
  writes its own "cancelled" or "Execution stopped." beside the timeline's
  line.
- **A task moved to another runner gets a model that runner can run**, and its
  thinking effort moves to the nearest level the new model offers. An edit or a
  new task naming a runner that does not exist is refused, as is an edit that
  would put an ops task on its runner's read-only mode.
- **A usage-limit pause keeps the run open**, and a Retry in a finished plan
  no longer shows the plan as completed. A paused task you edit into a manual
  one stops waiting at the reset.
- **Changing a setting while the planner is answering no longer loses the
  turn**, and Stop keeps the planner's live context.
- **Dependencies work across the whole plan, subtasks included**, and the
  dependency picker keeps the choices outside its list. Removing a parent
  detaches dependencies on its descendants and releases their runners.
- **Whether a task can start is one rule, the same one the terminal UI uses.**
  A task with no prompt cannot be started, a force start waits for a dependency
  an edit added meanwhile and for the planner's turn to end, marking a task
  complete while it starts no longer starts it again, a failed ops task asks at
  its merge gate before it starts, and a hand-added task that breaks the plan's
  rules is refused.
- **Run marks and cards are dropped only for the run they belong to.** A
  refused Run task, Force start or Execute keeps the previous handoff and
  marks, while the command palette's Force start clears them as the plan
  pane's does.

### Fixed

- **The planner's words stay between the tool calls where it said them**, live
  and after a window reload.
- **A streamed task message no longer appears twice**, and opening a task log
  or switching attempts during a run keeps live text, tool rows, approval
  cards and turn endings.
- **Force-sending a message no longer overtakes one the runner already
  holds**, consecutive Claude Code turns stay separate, and a failed OpenCode
  permission answer keeps its card open and can be answered again.
- **A plan saved with an old blocked status loads as pending.**
- **Completed tasks stop showing Working, Interrupt and Send now.**
- **A planner turn that fails, hits its usage limit or is abandoned leaves
  nothing behind**, including the skills it loaded and its research, and
  Execute during a reply no longer rolls back the planner's token totals.

## [0.10.5] — 2026-10-17

### Added

- **A `/model` you send in a task's chat is written to the plan**, so the card
  and every later Retry or Continue use the model you picked in the runner.
- **A planner that hits its usage limit resends at the reset.** **Don't
  resend** keeps it from going on its own.
- **The planner is told when you change runners or models**, and a task the
  change leaves outside is flagged on its card ("codex is switched off").
- **Approve all.** A waiting task's card has an **Approve** button, and
  **Approve all** appears when tasks wait for your approval.
- **A task's usage and assignment stay visible while it runs:** a usage line in
  the task log, and the runner, model and mode on the card.

### Changed

- **A task's usage is its whole spend**, summed over every attempt and model.
  The context meter reads the latest model's window, and cost shows only when
  the runner reported it.
- **Continue stays on the runner that made the session**, and a Retry after
  moving a task to another runner carries its files over.
- **Merge all lands only on the branch the run started on**, and the Merge
  confirmation names it (`main @ a1b2c3d`).
- **The enabled runners are one list shared with the terminal UI**, saved in
  Ordewell's settings file. A list in the old `ordewell.enabledRunners` setting
  is copied there once and cleared.
- **A usage limit counts only when it ended a turn Ordewell started**, and a
  provider's throttle is no longer taken for an account limit.

### Fixed

- **A force start never starts a task ahead of a dependency still under way.**
- **VS Code and the terminal saving settings at the same moment no longer lose
  one save.**
- **A running task can no longer be moved to another runner or have its model
  cleared.** Stop it first.
- **The context meter keeps a model's reported window** when a task switches
  away and back, and across a Continue.

## [0.10.4] — 2026-10-17

### Fixed

- **Switching planner no longer looks frozen behind a slow coding-agent CLI.**
  The picked planner lights at once.
- **A coding agent installed while VS Code is open is noticed on the next
  refresh**, in the runner panel and as the no-key default planner, without a
  window reload.
- **OpenCode v2 model variants are discovered again.**

## [0.10.3] — 2026-10-16

### Changed

- **First-start API-key setup offers every supported provider** through a
  single **Add API key** button.
- **Task cards show the runner, model and thinking effort beneath the title**,
  during execution too.
- **The empty chat says nothing runs until you approve the plan**, or warns
  that a plan starts at once when autorun is on.

### Fixed

- **A first run with no API key plans with an installed coding agent** (Claude
  Code, Codex or OpenCode) instead of failing on a missing OpenRouter key, and
  says it is detecting coding agents until it knows.
- **A planner that cannot plan points to `/planner`**, not to an OpenRouter key.
- **Plan approval and Guarded starts are more dependable.** The planner can
  start a plan again after a run that failed, was stopped or was reloaded,
  Guarded asks on the approval card, and proposed plan changes show while the
  planner is still replying.
- **Tasks added while a plan runs wait for your approval, and Stop also cancels
  queued starts and messages.** Approval cards survive a reload.
- **An ops or user task waits until all the work it builds on is merged into
  your branch.**

## [0.10.2] — 2026-10-14

### Added

- **Markdown renders in chat.** Tables, lists, code blocks and quotes display
  properly; wide tables scroll sideways. Raw HTML is off, only `http(s)` links
  are links, images show as text, and a single newline is a line break.
- **Settings panel.** The toggle stays pinned while the body scrolls, and the
  Run section is a dropdown, collapsed by default with a one-line summary;
  `/settings` expands it.
- **A paused task moved to another runner keeps its uncommitted work** instead
  of starting from scratch (#94).

### Changed

- **`ordewell.aiProvider` is validated at runtime.** An unknown value shows a
  warning listing the valid choices, and the planner is detected from your API
  keys instead.

### Fixed

- **Esc closes an expanded task first**, before it reaches the planner turn or
  clears what you typed.

## [0.10.1] — 2026-10-14

No extension changes; released alongside the CLI's fixes.

## [0.10.0] — 2026-10-14

### Security

- **The planner cannot change your run settings.** `/supervisor`, `/automerge`,
  `/autorun` and `/auto` are yours alone; a supervisor can deny a runner's
  approval but never allow one.
- **A repository cannot poison Ordewell's TOML reader**, and a project MCP
  server named to look like Ordewell's own (`ordewell_x`) no longer has its
  tools pre-approved: Ordewell recognises its own tools by exact name.

### Added

- **Native runner commands in task chats.** Task cards and log tabs complete the runner’s commands and skills, and task logs show command results, compaction events and loaded commands, skills and MCP servers.
- **A supervisor.** The planner keeps watching your run and writes you notes,
  labelled "Supervisor" in the chat. Off, **Watch** (default) or **Act**, set
  with `/supervisor [off|watch|act]`. At Act it may run, stop, retry and skip
  tasks (a skip needs a reason, and never marks work complete), edit the plan
  and merge without asking; guards stop it from looping, and
  `/supervisor retries <n>` and `/supervisor reads <n>` set its limits.
- **Run settings in chat.** `/supervisor`, `/automerge [on|off]` and
  `/autorun [on|off]` report the value bare and set it with an argument, and
  the Settings panel's Run block sets each by a click or a typed number, saved
  at once. They are saved on your machine, not on the plan, and apply at once
  to the chat you change them in. The empty chat's Setup block has
  **Autonomy** and **Run** rows, and the plan bar shows the values.
  `/supervisor act` and `/autorun on` ask you to confirm.
- **Autorun.** `/autorun on` starts each plan the planner submits, as if you
  had pressed Execute.
- **Merge all at any time during a run.** A Merge all button and an "unmerged"
  count appear whenever landed work is not in your branch yet.
- **`/automerge on`** also merges at the end of a run. The handoff card says
  the supervisor may merge it when one is on its way, and keeps its buttons.
- **Read-only tasks.** A review or audit that must not change files runs in its
  runner's read-only mode. An ops task is never read-only: it runs the
  commands it exists for.
- **Usage across tasks.** Each task attempt's usage is recorded, and the plan
  card shows a *Tasks total* of tokens, cost and time; hover for the
  per-model breakdown.
- **A task paused on a usage limit resumes on its own.** The card reads
  "Resumes at 8:10pm" with a **Don't resume** button. A task moved to another
  runner leaves the wait and is ready on the new one.
- **Resume now.** When a usage limit resets early, **Resume now** on a paused
  task's card or in its log resumes it in its saved session, along with every
  other task waiting on that runner's reset. A message typed into its box
  resumes it too, and Skip is offered while it is paused, even with the run
  held on the limit.
- **Send now in the planner chat and on pending messages.** There is one Send
  button. While a turn runs, Enter queues your message and `Ctrl+Enter`
  (`Cmd+Enter` on macOS) stops the turn in flight and answers it in the turn
  that replaces it, ahead of anything queued; a hint under the input names
  both keys, and the run's tasks carry on. A skill invocation (`/name …`) sent
  this way goes to the planner as a prompt, while a built-in command still
  runs as Send does, and a supervisor wake-up it stops keeps its run update
  for the next turn. Pending messages sit above the input in the planner chat,
  a task's log and a running or waiting task's card, each marked *queued*,
  *waiting for the current step* or *sending now…* with its own *Send now*,
  and a message sent this way keeps its sent-now mark when the log is
  reopened. A message the runner already has can be sent now as well: Claude
  Code runs it as the next turn after the interrupt, while Codex and OpenCode
  1.x take it back and send it again first.

### Changed

- **Skip no longer lands a task's work.** It used to mark the task complete. A
  skipped task now ends as **Skipped**, with no verdict and nothing of its work
  landed; its worktree is kept, and you can retry it or Mark Complete it later.
  Its dependents go ahead without it, told it was skipped and why. The card
  shows a "Skipped" badge, never Done. Skip is offered on a failed, blocked or
  waiting task. **Mark Complete is unchanged**: it vouches for the work and
  lands it.
- **A failed task blocks only its dependents.** Independent work keeps running;
  a card a failure holds back reads "Blocked by #N", and a retry or a skip of
  the failed task lets it start.
- **Codex's read-only and Guarded modes are unavailable where its sandbox
  cannot start**, shown with the reason and never assigned. Full access stays
  available. See the repository's `docs/troubleshooting.md` for the fix.
- **A task's report is its full `task_complete` summary**, shown ahead of any
  log tail and handed whole (up to a cut) to dependent tasks.
- **A runner is reminded once when its turn ends without `task_complete`.** The
  reminder appears in the task view as an "Ordewell: …" line, not as your
  message.
- **Runners' own memory is off in Ordewell runs**: Claude Code's auto-memory
  and Codex's memories no longer load into planners or tasks.
- **Guarded planners read the web without asking**, as Full does, behind the
  same guards. Set `ordewell.plannerApprovals` to `ask` to approve each new
  site and search provider.
- **A message sent during a run is answered at once** instead of waiting for
  the current batch of tasks.
- **The planner no longer names a mode**; it marks a task read-only or not, and
  a task it adds or moves gets its runner's mode for your Full/Guarded level.
- **The built-in `tdd` task skill** is attached by the planner on its own.
- **The run is drawn from one core view.** A chat that joins a run already going
  receives its current state at once instead of waiting for the next change,
  and a task card reads the same as the terminal UI's row.
- **Planner selection is decided in core.** Reselecting the planner already in
  use changes nothing; choosing a model keeps the current effort only where
  that model offers it and drops one it does not; clearing the model clears its
  effort.
- **A subtask is named by its dotted reference** (`#2.1`) everywhere: a
  dependency on a task card, a handoff's landed list, the heading its report
  gets in a dependent task's prompt (where subtask 1.1 read as "Task 1"), and
  the prompts the planner is given, never by a bare order.
- **`/planner` is one stepped flow**, Harness › Model › Effort, saved once at
  the end; cancelling applies nothing.
- **Task cards are slimmer**: model and mode show when a card is expanded.
- **Task cards stand out in light themes.** A card has its own fill, a step
  toward the theme's text colour, instead of the plan's near-white, and hover
  and the open card go a step further; dark themes look as before and
  high-contrast themes keep plain outlines. Light themes also get darker
  orange, purple and cyan and the theme's link colour as the accent, so badges,
  task numbers and secondary text on a card reach AA contrast.

### Removed

- **`ordewell.autonomousMode`.** Your value is copied once; use `/auto full` or
  `/auto guarded`.
- **The list of queued edits above the input**: a message sent during a run is
  a planner turn now.

### Fixed

- **A setup command that doesn't fit a repository no longer stops every task.**
  When `ordewell.worktreeSetupCommand` fails in a repository, its task
  worktrees get the default links instead, with one warning per run naming the
  repository and the error.
- **Running, stopping or a plan update during a planner turn no longer makes
  the chat think the planner has finished.** The working indicator,
  Esc-to-stop, queueing a message and Send now keep working until the turn
  ends, and a chat panel reloaded mid-turn shows the planner as working.
- A planner reads a file's line range with `sed -n '10,40p'` without asking,
  as it does with `head` and `tail`, and a denied command says how to rewrite it.
- Codex works as the planner on machines where its sandbox cannot start,
  such as stock Ubuntu 24.04, instead of stopping with an error.
- A planner reads back the long tool output its runner saved outside the
  workspace, without asking.
- A usage limit shows once in the planner chat and in a task's log (#79; thanks
  [@mayuriphad](https://github.com/mayuriphad), #96).
- **Show full / Show less** reads a checkpoint's summary in full.
- A resumed task keeps the paused attempt's uncommitted work in an isolated
  run.
- A coding-agent planner's reply stays beside the plan it submits.
- A message is no longer shown twice after a reload.
- A task's runner is never swapped for another: a plan or edit naming a runner
  the plan may not use is refused, and the model allowlist now checks subtasks
  too.
- A subtask can be edited on its own, by its dotted label or its title, instead
  of failing with "Task not found".
- A plan replaced mid-turn keeps the old turn's saved research out of the new
  plan and stops the old plan's run with it.
- Executing a plan whose tasks are all done announces the end once, not twice.
- An Ordewell-tool approval is logged as decided on Codex too, and Claude Code
  and Codex cancel a permission request still open when the turn ends.
- A runner's final line is not lost when its pipe closes without a trailing
  newline, and a process that dies mid-turn reports its stderr instead of
  hanging.
- Stopping a run goes before its runners are killed, and a second Mark complete
  no longer lands the task again.
- **A webview message that fails says so**: the error is logged and shown
  instead of being dropped as an unhandled rejection.
- **Stopping a task while a repair reads its evidence no longer lands the
  repair's work anyway**; the conflict stays as it was and waits on you.
- **A runner whose process exited but whose output pipe is still held open no
  longer hangs its turn**; the turn ends a short grace after `exit`, and output
  written before it is still delivered.
- **Stopping a task no longer signals a process-group id the system has
  recycled** to another process.
- **An OpenCode event-stream error now fails the turn** instead of leaving it
  waiting on a permission request nobody would see.
- **A read-only Claude task runs the model its plan names**, not Sonnet, which
  the `claude` CLI ran for the `haiku` alias in plan mode.
- **A planner sees nested files without `tree` installed**, instead of planning
  from a one-level listing.
- **A continue whose saved Claude session is gone fails in Claude's own words**
  instead of being respawned as an MCP attach failure.
- **A planner turn stopped before replying is shown as stopped**,
  not as an empty response.
- **A finished task's log never shows a call as still running.**
- **A task waiting at a checkpoint shows so at once**, with the controls to
  answer it.
- **A planner under worktree isolation names files from the workspace root**,
  so a task reads its own worktree rather than your checkout.
- **A failure reported without a reason shows the runner's own explanation**
  instead of "no reason given".
- **An approved checkpoint reads as approved to the runner**, not as a bare
  "continue" it could take as no answer.
- **A one-shot planner's backgrounded subagents are waited for** before its
  plan is given up on.

## [0.9.1] — 2026-10-11

### Security

- **Planners no longer run a repository's config**: no project hooks, `env`,
  helper commands, plugins or language servers. The project's `CLAUDE.md` and
  `AGENTS.md` still reach the planner, as text.
- **Project MCP servers start only once you approve them**, remembered per
  repository and definition. In Full they start only if the planner allowlist
  names them.
- **Web reads are guarded without a person**: private addresses are refused,
  redirects to another site are decided again, nothing is attached, and a URL
  or query that looks like it carries a secret is refused.
- **`curl` and `wget` in the planner's shell are approved per site**, never
  write files, and stay refused in Full. A refused effect points the planner
  to an ops task.

### Added

- **Web search and fetch for every planner.** Guarded asks once per site for a
  fetch and once per session for a search; Full under `auto` reads without
  asking.
- **`ordewell.plannerWebReadBudget`** caps the web reads in one planner turn;
  0 turns them off. `!web_search:*`, `!https://*` and `!http://*` in
  `ordewell.plannerAllowlist` turn them off too.

### Changed

- The Stalled badge appears after 5 minutes without output, not one.

### Fixed

- Ordewell's own web search works with DuckDuckGo's real results page.
- The model panel names the planner's actual provider instead of "via
  OpenRouter".
- The skill picker reads "Add skill…".

## [0.9.0] — 2026-10-10

### Security

- **One research envelope for every planner.** Claude Code, Codex and OpenCode
  planners research under the same rules as the API planner; file writes are
  refused in every mode.
- **The planner's approval settings are user settings only**, so a
  repository's `.vscode/settings.json` cannot widen them.

### Added

- **Harness planners run commands and use your MCP tools**, approved like the
  API planner's research.
- **Planner allowlist** (`ordewell.plannerAllowlist`), with a built-in list of
  read-only commands and MCP tools (`ordewell.plannerAllowlistDefaults`).
- **`ordewell.plannerApprovals`**: `auto` (default) asks you in Guarded and
  runs only the allowlist in Full; or `ask`, `allowlist`, `allow`.

### Fixed

- Planners and tasks start again on OpenCode 2, and tasks find
  `task_complete` there.

## [0.8.1] — 2026-10-10

### Changed

- Up to five AI tasks now run at once by default, up from three
  (`ordewell.maxParallelSessions`).
- The extension's README is refreshed for 0.8: skills, reported completion,
  and Open VSX for Cursor, Windsurf and VSCodium.

## [0.8.0] — 2026-10-10

### Security

- **A Claude Code planner can no longer write through its native plan file.**
  It now researches with `Read`, `Grep` and `Glob` only; shell tools and
  Claude Code's plan-mode transitions are withheld.
- **A runner never inherits another Ordewell's MCP credential** when Ordewell
  runs inside another Ordewell's task.

### Added

- **Skills, unified.** Planner skills and task skills are one `SKILL.md`
  format, in `~/.ordewell/skills/` or a workspace's committed
  `.ordewell/skills/`. The planner can attach a skill to a task or subtask, and
  its text goes into that task's prompt on every runner.
- **Skill chips on task and subtask cards.** Add or remove a task's skills
  from the card; they lock while the plan executes, like its model and mode.
- **`/tdd` is a skill.** It asks the planner to attach `tdd` to the tasks it
  fits, instead of applying TDD to every task.

### Changed

- **`/name` keeps your text.** The message is sent as typed, with the skill's
  instructions beside it, and the chat shows which skill was loaded.
- **Tools or nothing.** A task or coding-agent planner whose Ordewell tools
  cannot connect is respawned once, then fails before its prompt is sent.
- **A coding-agent planner plans through tools only**; plan JSON in its reply
  is not taken as a plan.

### Removed

- The terminal transport, its tmux requirement, the Structured toggle and the
  Structured/Terminal badges. Every runner is driven through its own protocol.
- The `verify` and `tdd` toggles. Use `/tdd` or attach the skill to a task.
- Plugin runners.

## [0.7.2] — 2026-10-07

### Security

- **Planner research refuses more command-policy bypasses.** A `!`-prefixed
  command, more than 32 substitutions on a line, an interpreter fed through
  stdin, combined or glued inline-code flags and versioned interpreter names,
  quoting or escaping that hid a command inside `$( )`, `${…}` or `$'…'`, a
  `<<` inside a comment or expansion that hid the lines after it, re-cased
  command names, `NAME+=` prefixes and several Windows `cmd` forms used to ask
  for approval or run, and are now refused. In the cmd dialect, a program path
  written with forward slashes is refused too; use backslashes.

### Changed

- **Stopping a planner turn is not reported as an error.** Whatever the
  planner's backend names the error it throws on the way out, a stop stays
  quiet; a real failure whose message mentions "aborted" is still shown.
- **A runner starts in its own process group without a controlling terminal.**
  A prompt that reads `/dev/tty` fails instead of waiting on the host terminal.

### Fixed

- **Stop ends everything a task started.** On Linux and macOS, closing or
  stopping a task used to signal only the runner's own process, so the shells,
  MCP servers, test runs and dev servers it had started kept running. The whole
  process group is now signalled. An interactive (pty-wrapped) task is the
  exception: its agent runs in a session of its own under `script`, so Stop
  relies on the pty hangup to end the agent and its foreground children, and a
  process the agent deliberately detached can outlive Stop.
- **A runner that fails to start no longer stays running**, and non-ASCII
  output split across two reads no longer turns into `�`.
- **Task badges no longer outlive their session.** Restoring a session kept
  the previous plan's stalled and approval badges, which are keyed by task id.
- **A closed chat view is no longer posted to**, and the `/help` text clears
  on its own timer without a stale one wiping a later message.
- **A failed reschedule or model refresh after a settings change is logged**
  instead of surfacing as an unhandled rejection.
- **A plan replaced mid-turn is not written to by the old turn**, and a task
  the scheduler should not start (after Stop, no longer ready, or past the
  parallel limit) is not started.
- **Changes are saved before they are shown**, and a queued plan edit is
  applied once, to the plan it was queued for; a queued message you removed
  stays removed.
- **A git command stuck on a hook is stopped after ten minutes**, and a task
  whose verdict could not be settled fails with the reason instead of staying
  stuck integrating.

## [0.7.1] — 2026-10-06

### Added

- **A message reaches a running task between tool calls.** A message typed in
  a task log while a Claude Code, Codex or OpenCode 1.x task works is read by
  the model after the command or edit in flight, inside the same turn,
  instead of when the turn ends. A message the runner already has is marked
  handed over and can no longer be removed. OpenCode 2.x keeps the old
  behaviour.
- **Send now.** A button beside Send, and on each queued message, interrupts
  the running step and delivers the message straight away (`Ctrl+Enter` in
  the message box). On Codex it stops the agent waiting on a command, not the
  command itself.

### Fixed

- **A message sent to a task is never lost.** One still queued when the task
  reported done used to vanish; the verdict now waits for it. A message that
  can no longer reach the runner is shown as undelivered.
- **Merge all never deletes a live task's worktree.** A run with a task still
  live is left alone, and work that never landed is kept on an
  `ordewell-preserved/…` branch before a worktree is removed.

## [0.7.0] — 2026-10-05

## [0.6.4] — 2026-10-04

### Security

- **Approving one `cd` no longer approves every later one** during planner
  research. Once `cd "$HOME"` was approved, `cd "$HOME" && cat .ssh/id_rsa`
  ran without a prompt. Such a command is now approved for that exact line only.
- **`builtin eval`, `builtin source` and `enable -f` are refused** during
  planner research, like `eval` and `source`. They used to only ask.

## [0.6.3] — 2026-10-04

### Security

- **Planner research no longer reads outside the workspace through a `cd`
  chain.** A command such as `cd nonexist || X=1 && cat ../secret` read
  outside the workspace with no prompt in 0.6.2. It now asks.

### Fixed

- **OpenCode 2.x runs on the terminal transport**, with the plan's agent,
  model and variant.
- **The terminal transport works on macOS without tmux**: OpenCode tasks no
  longer fail at once on macOS's `script`, and Codex tasks no longer hang.

## [0.6.2] — 2026-10-04

### Fixed

- **A `cd` into a repo inside the workspace no longer prompts** during planner
  research, including a chain of them joined by `&&`.
- **Planner search works on a Mac without ripgrep.** The `grep` fallback no
  longer fails on macOS's `grep`, which has no `-P`.
- **OpenCode 2.x works as a planner and a structured-transport runner.** It
  replaced its server API, which made planning with it fail at once. The
  terminal transport is not covered yet.

## [0.6.1] — 2026-10-02

### Added

- **Ops tasks.** A task that changes no repository files — a deploy, a cloud
  CLI call, a push — can be an ops task: it runs in your checkout instead of a
  worktree. Its card says Ops, and a pending AI task's card can flip it.
- **Merge all during a run.** A task waiting for work to be merged into your
  branch says "Waits for Merge all", and the handoff card offers Merge all
  mid-run: the run goes on, and the waiting tasks start once it has merged.
  Starting a waiting task anyway asks first.

## [0.6.0] — 2026-10-02

### Changed

- **The structured transport is now the default.** Tasks are driven through
  their runner's own protocol — Claude Code, Codex and OpenCode alike — instead
  of a terminal screen and keyboard. Switch off the Structured toggle to go back
  to the terminal transport; a choice you already stored is kept, and it applies
  from the next run. tmux is needed only by the terminal transport.
- **The task log's message box works like the planner's.** Enter sends and
  Shift+Enter starts a new line; one button sends what is typed, stops the live
  turn when nothing is, and greys out when there is neither. Esc twice stops the
  turn too. The separate Interrupt button is gone.

### Added

- **The plan dock can be resized.** Drag its top edge (or focus it and use the
  arrow keys) to make the plan taller or shorter, up to nearly the whole chat.
  The height is remembered across sessions and VS Code restarts. It is a
  ceiling, not a fixed size: a plan shorter than it, or one with its tasks
  collapsed, still shrinks to where its content ends.

### Fixed

- **Live logs follow new output again.** The task log, the planner conversation
  and a task card's runner output stay on the newest lines while you are at the
  bottom, and stop following as soon as you scroll up to read back.

## [0.5.6] — 2026-09-30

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
  started with, so the picker changed the setting but not the running
  conversation. The model is now read on every API call.

- **A session saves into the workspace after Execute, not the extension
  host's own directory.** Approving a plan had handed the session an empty
  workspace path, so every later save under that plan landed in a stray
  `.ordewell` folder instead of the one you opened.
- **The usage-limit pause message mentions a kept worktree only when there is
  one.**

## [0.5.5] — 2026-09-28

### Added

- **The planner chat streams and shows what it used.** A planner's reply text
  appears as it is written instead of all at once, and the chat draws a token
  line from what the provider or runner reports — input, output and cached
  tokens, per-currency cost where stated, and context-window fill. Research
  subagents get their own cards with their brief, model, outcome and digest,
  and their usage counts into the line. A tool call reads as one line that the
  header's expand-all button opens.
- **Queue a prompt while the planner is working.** A message sent mid-turn is
  held and shown with an × to take it back; Esc withdraws the newest one, and
  with none queued the first Esc arms a stop and the second within about two
  seconds stops the turn (the button reads "Stop (Esc Esc)").
- **An approval card, plan markers and the plan dock.** A planner approval
  draws as a card naming what is approved and who decided it, and a committed
  plan becomes a marker in the conversation.

### Fixed

- **The chat panel follows light themes.** The focused input, hovered and
  expanded cards and inline code no longer render as dark blocks, and muted
  text stays readable.
- **A check you marked complete reads "Marked by you"**, not "Model Review" —
  your decision is no longer presented as a model verdict.
- **Finished tasks stay finished when the planner rewrites the plan.** A
  planner that answered "add a task" with the whole plan could send finished
  tasks back to pending, and they ran again. A task that is done, running or
  waiting on you now keeps its status whatever the planner writes, and an
  applied queued change is not applied again when the window reloads.
- **A usage limit or a failed merge no longer marks a finished task
  failed.** The task waits on you with its work kept, and the notice says why.
- **Cancelling a task keeps its worktree**, so Mark complete can still land
  work the runner finished before you cancelled it.

## [0.5.4] — 2026-09-26

### Fixed

- The chat panel follows light themes: the focused chat input, hovered and
  expanded task cards and inline code no longer render dark, and hover
  highlights and the runner chip in the model badge are visible. Thanks to
  @directsol (#20).

## [0.5.3] — 2026-09-26

No extension changes; released alongside the CLI's fixes.

## [0.5.2] — 2026-09-26

### Added

- **Each project's own environment reaches its planner and agents**, from its
  allowed direnv `.envrc` and an untracked `.ordewell/env`, however VS Code was
  launched — so a project's `CLAUDE_CONFIG_DIR` picks the Claude Code account
  its agents run under.
- **`/parallel [<n>]` and "Ordewell: Set Parallel Tasks"** set how many AI tasks
  run at once, with no ceiling; `ordewell.maxParallelSessions` no longer stops
  at 5, and a change applies to a run already going.

### Fixed

- **OpenCode tasks no longer die in narrow terminals.** OpenCode's TUI exits
  with SIGILL (code 132) below about 45 columns, and each parallel task used to
  open beside the last one, halving the width every time. The agent now always
  gets at least 80 columns; task terminals open without taking focus, so
  parallel tasks share one side group as tabs, each named after its task.
- **A retry resumes a run its failure paused**, instead of only resetting the
  task to pending.
- **Finished agents are closed** when the run is merged, cleaned up or
  discarded, and when a repair or retry replaces them.
- **A task stopped at Claude Code's folder-trust or Bypass Permissions
  confirmation warns that it is waiting for you** instead of looking busy.

## [0.5.1] — 2026-09-26

### Added

- **A conflicted task repairs its own conflict first (ADR-0015).** A passed
  task whose landing conflicts runs again in its kept worktree, on its own
  runner and model, to merge the latest work in and resolve the conflict
  within evidence and a bounded number of tries. The new
  `ordewell.conflictRepairAttempts` setting (default 2; 0 turns repair off)
  caps how many repairs one task gets. Task cards show a repairing task with
  its attempt and the conflicting files, and mark a landed task that only
  landed after a repair; the handoff card names repaired tasks and their
  files. A repair that fails or runs out leaves the conflict exactly as it
  was: files named, "Resolve as a task" and the rest of the ways out working.

### Changed

- **Rewind forks the conversation instead of cutting it.** `/rewind` ("Ordewell:
  Rewind Conversation") copies the conversation up to just before the chosen
  message, with the current tasks, into a new session and loads it. The
  original keeps its whole conversation; use `/sessions` to go back. Like
  `/fork`, it asks first while a run is executing, since loading stops it.
- **A fully merged run is cleared up.** Once Merge all has merged everything,
  the run's worktrees and branches are removed and the handoff card and task
  marks close. A new run also deletes earlier runs' branches your checked-out
  branch already contains.

## [0.5.0] — 2026-09-25

### Added

- **Each AI task can run in its own git worktree (#12).** In a git repository,
  tasks work on their own branches and land on one integration branch per run,
  so tasks that edit the same files no longer overwrite each other. A task card
  marks a merge conflict, with an opt-in "Resolve as a task" action, and the
  task details show its branch and worktree. Uncommitted changes open a prompt
  to stash them, run without isolation this time, or cancel. At the end of a
  run the handoff card shows the integration branch and the landed tasks, with
  Review diff, Merge, Discard and Clean up. Turn it off with the
  `ordewell.worktreeIsolation` setting; `ordewell.worktreeSetupCommand`
  prepares new worktrees your own way.
- **A folder of git repositories isolates them together (ADR-0014).** Each task
  gets a worktree of every repository at its usual path, and a task lands in
  every repository it changed or in none. The handoff card shows each
  repository, and Merge all merges every one or none, naming the repository
  and reason when it holds back. Pick the repositories with
  `ordewell.workspaceRepos`, and link extra gitignored state such as
  `*.tfstate` into worktrees with `ordewell.worktreeLinks`.
- **Fork, rewind and compact the planner conversation (#9, #10).** `/fork`
  continues in a copy of the conversation, `/rewind` cuts it back to before one
  of your messages, and `/compact` replaces it with a summary the planner
  writes, keeping the last two exchanges. Also in the Command Palette as
  "Ordewell: Fork Conversation", "Ordewell: Rewind Conversation" and
  "Ordewell: Compact Conversation". The task list is left as it is.
- The planner can read a running task's recent output, so it can look at a
  task that seems stuck instead of guessing (#3).

### Fixed

- A task's summary is taken from its own transcript, not from another task
  that ran in the same directory.
- A retry, cancel, Mark complete or stop is no longer overwritten by a verdict
  from the task's previous attempt, and marking a task complete while its
  runner starts is no longer undone.
- Conflict marks and the handoff card come back after a reconnect or a session
  load.

## [0.4.23] — 2026-09-23

### Fixed

- Models added to a runner's allowlist during a session can now be assigned
  by the planner, and clearing the allowlist lifts the restriction right away
  (#17).

## [0.4.22] — 2026-09-23

### Fixed

- Codex tasks added or moved onto Codex now run with full access when
  autonomous mode is on, instead of the workspace-write sandbox. The New Task
  card's mode defaults to "Runner default", which follows the toggle.

## [0.4.21] — 2026-09-22

### Fixed

- A dependent task's context about its predecessors now shows the runner's
  actual final message, cleaned from the terminal's TUI paint (#14), and reads
  the agent's own session transcript when one is available (#16).

## [0.4.20] — 2026-09-22

### Fixed

- An OpenCode task's terminal tab no longer sits with the prompt typed in but
  unsent — it now starts on its own instead of waiting for a manual Enter.

## [0.4.19] — 2026-09-10

### Fixed

- Expanding a task in the plan dock now collapses any other open task, so the
  list stays readable instead of accumulating open cards.

## [0.4.18] — 2026-09-07

### Fixed

- A long OpenCode planning turn no longer fails with "fetch failed" — the
  planner reads the reply back out of the session instead of losing the turn.

### Added

- A third built-in skill, `improve-codebase-architecture` — invoke with
  `/improve-codebase-architecture` to surface deepening opportunities and turn
  the ones you pick into ordered plan tasks.

### Changed

- **The `grill-me` skill is renamed to `grilling`**, invoked as `/grilling`.

## [0.4.2] — 2026-08-02

### Fixed

- **The extension could not start.** `uuid` was left out of the bundle while the
  .vsix ships no `node_modules`, so activation threw `Cannot find module 'uuid'`
  and the panel never rendered. Affects every 0.4.0 install; upgrade.

  The bundler externalises everything in `dependencies` by default, and the
  build only opted `@ordewell/core` back in. Builds now fail if any module is
  left external without being shipped.

## [0.4.1] — 2026-08-02 (unreleased)

### Changed

- Marketplace icon now carries its own background. It was a transparent PNG with
  near-black strokes, so the mark disappeared on every dark background VS Code
  and the Marketplace render it against.
- Marketplace listing: dropped the lead image, which was a mock VS Code window
  drawn around the panel rather than a screenshot of one.
- Corrected the planner setup step — it named the `OPENROUTER_API_KEY` and
  `GEMINI_API_KEY` environment variables as though they were settings. The
  settings are `ordewell.openAiApiKey` and `ordewell.apiKey`.
- Corrected the CLI install: `npm install -g ordewell`, then `ordewell`.

## [0.4.0] — 2026-07-31

First public release.

### Added

- Streaming planner timeline: live thinking, each research step with its
  outcome, and task cards you expand for the runner's own output.
- Editable plan cards — change a task's runner and its model, effort and mode
  re-derive in place.
- Planner bar: choose the planning backend, its model, and thinking effort,
  scoped to what that backend can actually run.
- Harness planners — plan with Claude Code, Codex or OpenCode on a subscription
  you already hold, with no separate API key.
- Evidence-based task verdicts, with *Mark complete* and *Mark not done* for the
  cases the marker can't settle.
- Deep-interview planning modes: grill-me, PRD drafting, TDD augmentation,
  review and verify.
- Windows support.

Full project changelog:
https://github.com/ordewell/ordewell/blob/main/CHANGELOG.md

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
