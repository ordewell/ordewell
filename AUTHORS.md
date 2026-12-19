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

Thank you. Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Acknowledgements

The deep-interview planning workflows — `grill-me`, PRD drafting, and TDD task
augmentation — are adapted from
[Matt Pocock's skills](https://github.com/mattpocock/skills) (MIT).
