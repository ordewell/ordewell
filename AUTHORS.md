# Authors

Ordewell is copyright 2026 Alessandro Costanzo Ciano and the Ordewell
contributors, and is released under the Apache License 2.0 (see [LICENSE](LICENSE)).

This repository starts from a single commit. The project was developed over a
longer private history, and that history is not published — so this file is the
record of who built what, rather than `git log`.

## Author and maintainer

- **Alessandro Costanzo Ciano** ([@ac-ciano](https://github.com/ac-ciano)) —
  author, maintainer and copyright owner. Wrote the core, the planner, the
  orchestrator, the verification engine, the VS Code extension, the terminal UI
  and the API server.

## Contributors

- **Luca Palumbo** ([@LucaPalumbo](https://github.com/LucaPalumbo)) — strict
  typing across the monorepo, the ESLint configuration, and the original CI
  workflow.
- [@directsol](https://github.com/directsol) — verified the Codex transcript
  reader against a live rollout store (#16), made the VS Code chat panel follow
  light themes (#20) and wrote the supervisor's wake-up policy (#68).
- **Mayuri** ([@mayuriphad](https://github.com/mayuriphad)) — diagnosed and fixed the
  planner's duplicated usage-limit message (#79, #96).
- [@haltingstate](https://github.com/haltingstate) — made the terminal UI's
  stepper say what a saved step does next, instead of encoding it in a
  sentinel index (#123), and improved tool-call errors (#124).
- [@Logic769](https://github.com/Logic769) — made `/resume` an alias of
  `/sessions` in the planner chat (#139).
- Hanbin Tan ([@hskl18](https://github.com/hskl18)) — documented how
  planners and runners get their models and credentials (#140), added command
  tips to the empty planner composer (#142) and added Pi as a runner and harness
  planner (#78).
- [@nabeelbaghoor](https://github.com/nabeelbaghoor) — added a Planning indicator to
  the open session in the sessions sidebar (#256).

- [@torialfaro](https://github.com/torialfaro) and [@aavykyy](https://github.com/aavykyy) — made VS Code task prompts keyboard accessible (#141).
- **Harmit Patel** ([@Harmit3](https://github.com/Harmit3)) — added tests for the
  wall-clock time helpers (#269) and made a mistyped CLI command suggest the
  closest one (#271).
- [@Fegendet](https://github.com/Fegendet) — suggested runner accounts, several
  sign-ins for one coding agent, and showed them working in a patched copy
  (#150).
- **Yash Kashyap** ([@yashh1323](https://github.com/yashh1323)) — added tests
  for the quoted lists in messages (#357).
- [@lb1192176991-lab](https://github.com/lb1192176991-lab) — added tests for the
  stop rules and the account sign-in wording (#358, #359) and documented GitHub
  Copilot CLI and Cursor as planners and runners (#360, #361).
- [@victorvlr](https://github.com/victorvlr) — added tests for session folders
  (#362) and wrote the planner skill walkthrough (#364).
- [@Friessein](https://github.com/Friessein) — suggested driving Ordewell on
  another machine, which became remote control over SSH (#335).
- **Xavier Salaices** ([@xsalaices](https://github.com/xsalaices)) — kept the
  Planning circle on desktop sessions whose planner is still at work (#450).
- **Advitiya Arya** ([@Advitiyyaaa](https://github.com/Advitiyyaaa)) — made
  links in terminal chat messages clickable (#453).
- **Sukhdeep Kaur** ([@sdeep-kaur](https://github.com/sdeep-kaur)) — made chat
  links in the desktop app open in the browser (#446).
- **Mehmet Ali Kaner** ([@mehmetalikaner](https://github.com/mehmetalikaner)) —
  kept the desktop app's planner and Parallel tasks across a restart (#451).

- **SeongJu Kim** ([@remorser58](https://github.com/remorser58)) — prevented a
  false **Run ended** notification when switching sessions (#473).
- [@hal-imax](https://github.com/hal-imaxabdi) — fixed a usage-limit test that
  depended on the time of day (#477).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)) — showed live
  progress in the terminal session pickers (#487), made terminal links point
  only to the address they show (#493), opened a notification's own session
  when clicked (#494), opened `http://` links in the desktop chats and previews
  (#495) and offered **Open patch** in the task tab's Details view (#496).
- [@calvinl345](https://github.com/calvinl345) — reported that removing a
  worktree on Windows could follow a junction into the user's own folders and
  empty their `node_modules` (discussion #115).

- [@kanalia7355](https://github.com/kanalia7355) — made `ordewell --help` list
  the options commands already accepted (#524).
- [@Friessein](https://github.com/Friessein) — made Ordewell's tools work with
  Antigravity CLI's lazy `call_mcp_tool` (#526).
- **Supreet Kaur** ([@supreeetkaur](https://github.com/supreeetkaur)) — made
  `ordewell key set` read the key from a hidden prompt or from stdin (#529).
- [@himanshujain112](https://github.com/himanshujain112) — made `ordewell
  status` show nested task details (#531).
- [@webinstudio-plugins](https://github.com/webinstudio-plugins) — made the
  desktop app's Needs you count, badge and notifications cover background
  sessions (#540) and added the read-only `ordewell leftovers` command (#550).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)) — kept a split
  character out of the tail of cut tool output (#546) and ordered prerelease
  versions by their numbers (#547).

- [@mappygrid](https://github.com/mappygrid) — reported four security issues
  fixed in 0.17.8: GHSA-8f54-p4wm-4j5x, GHSA-j33r-95qr-3rq4,
  GHSA-6cgq-f44m-5mgm and GHSA-3gmw-rwp9-rcxh.

- [@AbiPasundan](https://github.com/AbiPasundan) — added the Indonesian README
  (#555).
- **Kiryl Pastukhou** ([@AlabaAclydiem](https://github.com/AlabaAclydiem)) —
  made the help say that a session's runner toggle moves the default too (#556)
  and made adding a task answer with the task it created (#557).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)) — gave the desktop
  app's requests that change something the CLI's time limit (#561), made
  `ordewell setup` and `models` read `--model=` and `--set=` (#562), said sizes
  that round up in the next unit (#563), kept code fences and commas inside a
  planner reply's strings (#544), matched `**/` in the grep fallback (#545),
  made a fetched web page turn into text in one pass (#635), read `s-maxage`
  (#637) and ssh config comments (#636) as they are meant, and kept characters
  past U+FFFF whole where text is cut (#639).
- **Nabeel Hassan** ([@nabeelbaghoor](https://github.com/nabeelbaghoor)) — made
  the desktop Settings name the command palette's own shortcut (#580) and long
  words wrap inside a task card (#593).
- **Adam Amzar** ([@ADAMAMZAR](https://github.com/ADAMAMZAR)) — added tests for
  the runner account id helpers (#585), made "Task not found" say how to see the
  task numbers (#586), listed a queued message's files (#621) and ended a
  clipped file name with an ellipsis (#647).
- **Prajwal Ghadge** ([@GodBoii](https://github.com/GodBoii)) — aligned the
  container, skill size and runner refresh docs with the code (#592).
- [@teeps-heisenberg](https://github.com/teeps-heisenberg) — made the terminal
  app refuse an unknown `/compact` argument and complete `/compact` and
  `/resend` (#594).
- [@himanshujain112](https://github.com/himanshujain112) — made the chat model
  picker work from the keyboard (#605) and kept the CLI's session rows readable
  (#662).
- [@jay23606](https://github.com/jay23606) — made three VS Code messages say what
  to do next (#619).
- [@BalderSKY](https://github.com/BalderSKY) — kept runs of hyphens out of
  sanitized names (#577).
- **Advitiya Arya** ([@Advitiyyaaa](https://github.com/Advitiyyaaa)) — kept the
  chat's `/help` list open until it is closed (#659).
- **Lautaro Schiaffino** ([@lschiaffino](https://github.com/lschiaffino)) — made
  `ordewell allowlist set` refuse a runner that does not exist (#661).
- **Sujail Abdullah** ([@SujailXD](https://github.com/SujailXD)) — made `/delete`
  in the terminal app open the list of saved sessions (#663).
- **Utkarsh Chaudhary** ([@utkarsh623](https://github.com/utkarsh623)) — made
  short session ids work with `resume-run` and `--session-id=<id>` (#664).
- [@calvinl345](https://github.com/calvinl345) — suggested saying in plain words
  why a run stopped and what each choice does (#505).
- **Malcolm Chen** ([@MalcolmChen97](https://github.com/MalcolmChen97)) — made
  the terminal app's `/delete` list show each session's short id and warn before
  stopping a run (#667).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)) — made the built-in
  runner's edit tool keep the bytes of a file that is not UTF-8 (#673) and the
  planner's symbol lookup find more method definitions (#674), made the terminal
  app read keys as Kitty-protocol terminals send them (#686), and kept a comment
  after a value in `~/.ordewell/.env` out of the value (#701).
- **Soubhagya Kumar Behera**
  ([@soubhagya-behera](https://github.com/soubhagya-behera)) — made the cleanup of
  unused sessions' logs configurable (#671).
- **Nabeel Hassan** ([@nabeelbaghoor](https://github.com/nabeelbaghoor)) — made
  the desktop app keep a file's byte-order mark when saving (#683) and the
  built-in runner's write tool refuse to lose the characters of a file that is not
  UTF-8 (#685).
- **Adam Amzar** ([@ADAMAMZAR](https://github.com/ADAMAMZAR)) — kept short
  attachment names whole on a queued message (#678).
- **Mikeias Yuri** ([@MikeiasYuri](https://github.com/MikeiasYuri)) — made
  `/delete` in the terminal app take a session's short id and warn when the
  planner is answering (#684).
- **Sujail Abdullah** ([@SujailXD](https://github.com/SujailXD)) — added the
  Bangla README (#711).
- **Utkarsh Chaudhary** ([@utkarsh623](https://github.com/utkarsh623)) — added
  the Hindi README (#714).
- [@Devup1818](https://github.com/Devup1818) — made Ordewell's MCP tools show
  script and manual tasks as what they are and keep a session's goal on one line
  (#725).
- **Lautaro Schiaffino** ([@lschiaffino](https://github.com/lschiaffino)) — made
  `ordewell status --session-id` and `ordewell sessions load` print a goal on one
  line, with the session list's status words (#737).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)) — kept the options
  that a `checkpoint reject` reason or a `continue` message mentions in its text
  (#741).
- **Mohammed Abdulsalam** ([@MhDTam](https://github.com/MhDTam)) — made
  `ordewell run` name each task by its plan number and title (#739).
- [@tncraft2011-webdeveloper](https://github.com/tncraft2011-webdeveloper) —
  made the desktop app able to delete sessions that have not been used for a
  number of days (#749).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)) — reported that a
  pnpm command in a task could change the user's own install (#756), linked the
  packages of a pnpm workspace into task worktrees (#754) and made skill
  descriptions and flags in more layouts read correctly (#755, #757).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)) — made a fetched
  web page keep the lines and indentation of its code examples (#767) and its
  quotes, dashes and symbols (#770), and read pages in other text encodings (#766).
- **SunSung** ([@SUNsung](https://github.com/SUNsung)) — drew Mermaid diagrams
  in the desktop and VS Code chats and the Markdown preview (#814).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)) — made parallel
  tool calls that share an index run apart (#818, #824), made a search that hits
  its time limit say so (#817) and kept desktop diffs from showing a removed last
  line (#823).
- [@Etherandir](https://github.com/Etherandir) — documented that a blocked Merge
  all can already have merged some repositories (#847).
- **Yuki** ([@Yuki638](https://github.com/Yuki638)) — kept the Waiting for merge
  mark and Revert button of landed tasks when a plan is run again (#855).
- **Utkarsh Chaudhary** ([@utkarsh623](https://github.com/utkarsh623)) — made
  `ordewell leftovers` say when `--workspace` or `--port` has no value (#857).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)) — made diffs and
  single hunks work with the user's own git diff settings on (#863), made the
  built-in runner's shell return when a command leaves a process running (#862),
  made file patterns that begin with `./` match with ripgrep (#864) and made a
  settings file with a byte-order mark be read (#868).
- **Ammar Jamil** ([@AmmarJamil23](https://github.com/AmmarJamil23)) — wrote the
  reader of sent files that opening a picture or PDF again is built on (#646).
- **Nguyen Tuan Danh** ([@TuanDanhng](https://github.com/TuanDanhng)) — made
  `ordewell run` and `ordewell stop` refuse a bare session id instead of acting
  on the last session (#874).
- **SunSung** ([@SUNsung](https://github.com/SUNsung)) — let an Antigravity CLI
  planner use the user's own MCP servers (#878) and added the Russian, Ukrainian
  and Polish READMEs (#877).
- [@Etherandir](https://github.com/Etherandir) — made a Merge all that stops
  halfway say which repositories were already merged (#873).
- **Utkarsh Chaudhary** ([@utkarsh623](https://github.com/utkarsh623)) — made
  `--raise` without a number refused (#875).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)) — made Unstage and
  Discard act on both names of a renamed file (#883), made Stash work with a
  staged deletion or rename (#882), made the planner's symbol lookup find more C
  and C# functions (#884) and made an empty file read without an error (#885).
- **Shivam Gupta** ([@shi1720](https://github.com/shi1720)): made the "Run
  resumed" notice stay with its own session (#896).
- **Abdellah Sheikh** ([@aaas72](https://github.com/aaas72)): kept the chosen
  row in view in the desktop command menu and file search (#928).
- **Ivaylo** ([@mintstorms80](https://github.com/mintstorms80)): made a terminal
  command that takes no argument refuse the words after it (#946).
- **SunSung** ([@SUNsung](https://github.com/SUNsung)): added traces of runs for
  an OpenTelemetry receiver on the user's own computer (#929).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)): made kept work
  come back under `merge.ff=only` (#953), showed a rename marked with
  `git add -N` as its two files (#959) and kept the user's own search settings
  out of searches (#961).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)): made a conflict
  git remembers a resolution for be reported and repaired as a conflict (#960).
- **SunSung** ([@SUNsung](https://github.com/SUNsung)): made a working step show
  the model's latest thought on its folded line (#978).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)): made web pages read
  without their hidden comments (#989) and with their words whole (#996), made a
  `<br>` in a reply a line break (#997) and gave tasks the installs of packages at
  any depth below a `**` (#1004).
- **Nik Pavlov** ([@npyramid](https://github.com/npyramid)): made the terminal app
  installable with Nix (#980).
- **SunSung** ([@SUNsung](https://github.com/SUNsung)): gave code blocks buttons to
  copy and to wrap them (#1006).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)): made a plan that
  follows an unclosed quote be read (#1013) and showed the planner all that a
  failed command printed (#1014).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)): made project MCP
  files with a byte-order mark be read (#1020) and searches show short paths in
  files with Windows line ends (#1021).
- **Beehtrix** ([@Beehtrix](https://github.com/Beehtrix)): made a command refuse an
  option that is given no value (#1005).
- **Fayaz Noor** ([@FayazNoor](https://github.com/FayazNoor)): made searches find files
  in folders with brackets in their name (#1033), kept the depth of lines indented
  with tabs in the terminal (#1034), kept comments out of the values in
  `.ordewell/env` (#1035), made a blocked direnv file with a space in its path be
  reported (#1036), kept the commas of a README's image addresses (#1037), made a
  semicolon table under a title open in its columns (#1038) and made the planner find
  more kinds of declarations (#1039).

Thank you. Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Acknowledgements

The deep-interview planning workflows — `grill-me`, PRD drafting, and TDD task
augmentation — are adapted from
[Matt Pocock's skills](https://github.com/mattpocock/skills) (MIT).
