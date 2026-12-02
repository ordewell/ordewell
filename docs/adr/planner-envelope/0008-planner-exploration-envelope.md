---
status: accepted
---

# 0008 — The planner's exploration envelope: tiered commands, confined paths, one approval seam

*Pending:* [ADR-0056](../supervision/0056-a-mandate-narrows-down-the-tree.md) — T6 holds for a subplanner too: anything that would ask a person is refused or sealed.

See also [ADR-0011](0011-sandboxing-the-planners-shell.md): the classifier
below is a denylist over a real shell, not an OS-level sandbox for it. That
ADR runs the planner's shell under the same kind of OS sandbox Codex already
requires for itself, beneath the classifier, where the platform has one, and
[ADR-0036](0036-the-planners-shell-sealed-runs-and-native-opt-in.md) runs
there, sealed, what this envelope would refuse without asking.

## Problem

Planner research was tightly boxed by a `bash` denylist (`BaseFileSystem`) that matched **substrings** against the raw command string: allowlisted binaries only, no pipes, no `&&`, and a forbidden-pattern list containing `rm`, `cp`, `kill`, `>`, `|`. It was simultaneously too strict and too loose.

Too strict: `az`, `gh`, `npm test`, `pytest`, `kubectl`, `jq` — everything a planner might legitimately run to *diagnose before planning* — were refused outright, so the model's only recourse was to guess. Too loose in the other direction: `ls docs/removed` tripped `rm`, `git show HEAD:src/kill.ts` tripped `kill`, and substring matching cannot see `$(rm -rf /)` at all.

Meanwhile paths were not confined at all. `PoolFileSystem.resolve()` was `path.isAbsolute(p) ? p : path.resolve(root, p)`, so `read_file("/etc/passwd")` worked with no prompt and no record, while `glob`/`grep` were pinned to the workspace `cwd` and could not be pointed outside even when the user explicitly named an external file. The dangerous capability was ungated and the useful one was unavailable.

`IWebFetcher` had no implementation in any surface, so the `fetch` tool was declared to every planner and always answered "not available in this environment."

## Decision

**One approval seam** (`IApproval`), with three capability tiers layered on top of it.

`bash` classification moved to `commandPolicy.ts`, which lexes the command the way a shell would — consuming quotes and backslashes, so only *unquoted* metacharacters are operators — splits it into segments (pipes, `&&`, `;`, and `$(…)`/backtick substitution) and classifies **per segment**:

| tier | behavior |
|---|---|
| `auto` | read-only inspection — runs with no prompt (the historical allowlist, widened with `rg`, `find`, `jq`, `tail`, …, and `sed` printing lines by number) |
| `ask` | anything else not obviously destructive — one approval, remembered at `scope` granularity for the session |
| `refuse` | writes, privilege escalation, output redirection, piping or redirecting code into an interpreter, inline code in any spelling the interpreter accepts — never runs as classified, never prompts; runs sealed where the planner's sandbox can seal it |

`refuse` is deliberately **not promptable**. A planner that can `rm` is a planner that can silently break the workspace it was asked to reason about, and this repo's thesis puts changes to repository files in the runners' change tasks. The envelope is for reading. Its refusals say where an effect goes instead ([ADR-0035](../supervision/0035-effects-are-consented-and-recorded.md)): `run_script` for one the planner can state as exact commands, which the user consents to as written; an ops task for one that needs judgment. Where ADR-0011's sandbox runs, a refused command, and one the approval mode refuses without asking, runs sealed instead ([ADR-0036](0036-the-planners-shell-sealed-runs-and-native-opt-in.md)): the workspace read-only, no home directory and no network, so an `rm` there only reports an error, and a loop or a few lines of Python compute without the classifier having to read them. A `!` exclusion and a person's denial still refuse. Elsewhere a refusal is a refusal.

Path confinement moved into `BaseFileSystem` as template methods: every public method resolves and authorizes before delegating to an adapter `*Impl`, which therefore only ever receives an absolute, approved path. Out-of-workspace access is an `ask`, scoped to the containing directory.

Both halves have to agree on what the shell will actually do with a string, or the confinement leaks. Four ways it did:

- **Quoting is the shell's, not ours.** Splitting on a bare `/[|;&]/` made `rg "error|warn" src` two segments — so the planner's commonest search asked for approval, scoped to the nonsense binary `warn"` — while leaving quotes on argument tokens hid `cat "/etc/passwd"` from the path check entirely (`looksLikePath('"/etc/passwd"')` is false). One lexer now owns both answers.
- **`~` is expanded because the shell expands it.** `path.resolve(root, '~/.ssh/id_rsa')` yields `<root>/~/.ssh/id_rsa`, which reads as *inside* the workspace, so an auto-tier `cat ~/.ssh/id_rsa` passed confinement unprompted and then read the real file. `resolveWithin` expands `~` before resolving.
- **A path is anything that climbs, not only what starts with `../`.** `looksLikePath` recognised a relative path by its first characters, so `cat src/../../etc/passwd` — which the shell resolves through a directory that exists — was a plain name to the check and read the file unprompted. An argument with a `..` segment anywhere is now a path.
- **A glob can climb too.** bash 3.2 (macOS `/bin/sh`) and dash let a name segment that starts with a dot match `..`, so `cat .?/secret.txt` read a file above the workspace while every path the line spells resolves inside it. An unquoted glob segment that starts with a dot (`.?`, `.*`, `.[.]`) takes a command off `auto`, and it asks under the exact line, as a steered `cd` does, so one approval never covers the next file it names. Patterns are not opened and are left alone.

`ApprovalPolicy` decides and remembers; `PendingApprovals` parks the promise; `Session` announces on the **existing broadcast seam** and exposes `resolveApproval(id, granted)`. Every surface answers through that one call.

## Key properties

- **Grants are scoped, not per-call (T1).** Approving `/tmp/dump/a.log` grants `/tmp/dump/*`; approving `az group list` grants `az group list`, derived for known multiplexers from the binary plus the leading non-flag arguments before the first flag, capped at two. Per-call prompting would make real research unusable, and users would reflexively approve.

  The scope is not the binary plus its **first** non-flag argument: that collapses distinct operations onto one grant. `npm run <script>` would scope to `npm run`, so approving the project's test script would pre-authorise every other script in the workspace manifest — attacker-authored on an untrusted repository — and `az group list`/`az group delete` and `aws s3 ls`/`aws s3 rm` would each share a grant across a read and its destructive sibling. Walking stops at the first flag so a flag's value never enters the scope, which keeps a log-style invocation one stable grant rather than a fresh prompt per limit; the cost is that a leading flag empties the lead (`mvn -q test` scopes to `mvn`), accepted deliberately. git is the exception: every flag it may take is declared and an unknown one refuses, so its scope is read from its operands past the flags, `git -C packages/core worktree list` as `git worktree list` rather than bare `git`, and `git ls-remote` is scoped to its whole line ([ADR-0027](0027-web-reads-in-the-planner-envelope.md)). gh takes flags before its subcommand too, so its lead, and the words an allowlist rule is matched against, start at the subcommand (`gh -R o/r release view` as `gh release view`); with none to name, the scope is the whole line. No note proposes an allowlist entry: an entry covers whatever follows its words (`gh api <path>` covers `-X DELETE`), and `ORDEWELL_APPROVAL_ALLOW` splits on commas, so an entry built from a command line can grant more than that line. What to allow is the user's choice.
- **Denials are remembered too (T2).** A model that retries a blocked lookup burns one tool round instead of re-prompting the user each time.
- **One in-flight ask per scope (T3).** Parallel tool rounds cannot raise two prompts for the same thing.
- **Nothing in core knows which UI is listening (T4).** Requests ride the same `SessionMessage` broadcast as every other planner event. VS Code answers in-process via `INotification.confirm`; the CLI and TUI answer over `POST /api/approvals/:sessionId/:approvalId`. A prompt outlives the socket that announced it, which is why answers are HTTP rather than a socket reply.
- **Absent is denial, everywhere (T5).** No approval channel wired, a dismissed modal, an empty CLI answer, a malformed request body, a five-minute timeout — all deny. The timeout is load-bearing, not defensive: an unanswered prompt would otherwise hang the research loop with no visible cause. A request also ends with what raised it: a planner turn that is over, however it ended (stopped, abandoned, or settled with a harness's tool call still parked), withdraws every request it raised, and a cancelled tool call withdraws its own. A withdrawn request is a denial that is not remembered, its card closes on every surface, and a late answer finds nothing to settle; without this, a harness that ended its turn mid-call left a modal card that swallowed the user's next message. A task runner's request is not the planner's, and stays open until it is answered.
- **Research subagents can never prompt (T6).** They run in the background with nobody watching, so the command gate's `subagent` site decides at the capability boundary — auto-tier commands still work, and anything that *would* ask runs sealed where the sandbox can seal it, which asks nobody ([ADR-0036](0036-the-planners-shell-sealed-runs-and-native-opt-in.md), S5); elsewhere it is refused with a message telling the agent to report the gap in its digest. Enforced by the gate, not by prompt instruction.
- **Session boundaries are hard (T7).** `Session.reset()` clears granted scopes. A path approved for one goal is not approved for the next, consistent with the rest of the session-isolation rules.

## Visibility: the outcome is data, not a string to re-parse

An envelope only works if the user can see it working. The original render path
flipped a `✓` for every settled call, so a refused `rm`, a denied out-of-workspace
read, and a successful `grep` were indistinguishable in all three UIs — and a
whole round dropped at the tool-budget boundary appeared never to have happened
at all.

`ResearchStep` therefore carries `success`, an `outcome`
(`success | failure | refused | denied | not_executed`), and the model's
`toolCallId`. `classifyOutcome` in `researchStepSummary.ts` owns the refusal and
denial signatures, next to the human summary the same surfaces already share, so
no UI pattern-matches refusal text of its own. Over-budget calls are reported as
`not_executed` steps rather than dropped.

- **The tool_call id is load-bearing, not decorative.** Read-only tools now run
  as a parallel round (`executeToolCalls`), so several calls to the same tool are
  in flight at once and results return in any order. Matching a result to its
  pending line by tool *name* — what every surface did — put one file's body on
  another file's row. Matching is by id, with the name scan surviving only for
  calls that announced no id.
- **Each surface renders it in its own idiom, from the same fields.** VS Code
  gives each call an icon plus a chevron to its output; the TUI appends one
  transcript line per call and settles it in place, and its status row says
  only that the planner is planning, never which call is out; `ordewell plan` —
  the only audit log a piped or CI run leaves — prints the issued call and then
  the outcome line. Reasoning is behind `--verbose` there, and collapsed in the
  TUI transcript, because it is the noisiest part of the stream.
- **Runner output reaches the VS Code task card.** `task_output` was dropped by
  `handleSessionMessage`, so a task that failed mid-run showed a red card and
  nothing else. The webview keeps a per-task tail and clears it on every session
  boundary, like the rest of the webview state.

## Search quality, fixed alongside

Three defects were structural rather than incidental, so they are recorded here:

- **`--max-count` is per file, not global.** `rg --max-count 100` over 300 matching files returned ~30 000 rows, exceeded the 1 MB exec buffer, threw `ENOBUFS`, and surfaced as `{ success: false, output: '' }` — a silent empty result on exactly the broad searches where the model most needed a signal. The cap now applies at the row level after the fact (`applyHeadLimit`), and truncation is stated in the output rather than implied.
- **Arguments are a list, never an interpolated string.** The old `"${pattern.replace(/"/g,'\\"')}"` escaped only double quotes, so a pattern containing a backtick or `$(` was command injection through the planner's own search box. Everything now goes through `execFile` with an argv array.
- **`glob` excluded `node_modules`/`dist`/`.ordewell`; `grep` excluded nothing.** Both now share `SEARCH_EXCLUSIONS`, and both sort by recency (`--sortr modified`) — with a hard result cap, *what gets dropped* is the result quality.

`find_symbol` was added rather than extending `grep`: searching for a named symbol returns every import and call site, so with a 100-row cap the definition frequently fell outside the returned page. It runs two bounded searches (definitions, then per-file reference counts) using language-aware declaration patterns.

## Words the shell computes

The classifier must judge the command the shell will run, not a different one
it reads. The rule, as for `eval` and assignments: what the classifier cannot
read is refused, and an argument it cannot see into prompts.

- **A computed command name is refused.** `$(printf rm) -rf build` lexed to an
  empty first word, and a segment without a binary was dropped before
  classification, so only the inner `printf` was judged — `rm` ran as `auto`.
  Substitutions now stay in their word as written, and a command name holding a
  substitution, a `$` expansion or a brace list is refused.
- **A computed argument prompts.** `cat $(printf /etc/passwd)`, bash's
  `$'…'`/`$"…"` quoting, special parameters (`$0`, `$@`) and brace lists
  (`cat {,/etc/passwd}`) hid a path from confinement the way `cat $x` did, and
  now take the same prompt path. Brace expansion is read even though Linux's
  `/bin/sh` is dash: on macOS, Fedora and Git for Windows it is bash.
- **`|&` is a pipe.** Read as `|` and a separate `&`, it dropped the next
  stage's pipe, so piping into an interpreter was only asked about.
- **A value glued onto a short flag is confined.** `grep -f/etc/passwd` skipped
  the path check that `grep -f /etc/passwd` gets.

## Reading the line the way the shell does

Each of these reached `ask` or `auto` while the shell ran a refused command.
The fix in every case fails closed:

- **`!` is a keyword.** `! rm -rf src` negates the pipeline's status and still
  runs it; it is refused with the other keywords.
- **Substitution bodies are matched quote- and escape-aware.** A quoted or
  escaped `)` no longer closes `$(…)`, and `` \` `` inside backticks is a nested
  substitution. A here-document, a comment, or a `${…}` holding a quote, paren,
  escape or nested expansion inside `$(…)` refuses the line, since only a
  parser could find its end: `"$(ls ${x%)}; rm -rf ~)"` closed at the `)` of
  the pattern. Past 32 bodies the line is refused rather than judged on the
  bodies read so far.
- **`$'…'` is its own quoting.** A backslash escapes inside it, `\'` included,
  so `echo $'\''; rm -rf ~ #'` is an `echo` and an `rm`, not one `echo`. One
  left open refuses the line.
- **A here-document body is data.** Lexed as commands, a quote in the body hid
  the lines after the delimiter. The body is skipped to its delimiter line
  (`<<-` strips tabs) only when the `<<` is provably a here-document operator:
  an unquoted top-level word position, not inside a comment, a `${…}` or `$[…]`
  expansion, or `(( ))` arithmetic — where a `<<` is a shift the top-level lexer
  does not otherwise model. Where it is not provable, the following lines are
  lexed as commands instead; `(( ))` and an unreadable `${…}` refuse. An
  unquoted delimiter still expands the body, so its substitutions are
  classified. A here-document never closed, or a delimiter holding `$` or a
  backtick, refuses the line.
- **Stdin is a pipe for an interpreter.** `bash <<< '…'`, a here-document, and
  `sh < x.sh` hand the interpreter code exactly as `… | sh` does.
- **Inline-code flags are read in every spelling.** Clusters and glued code
  (`bash -lc`, `perl -lne`, `perl -e'…'`), `node -p`/`--print`, `php -r`,
  PowerShell's `-EncodedCommand` and any prefix of its code parameters, and
  `cmd /q/c`.
- **Inline code has more spellings than flags.** Interpreters are matched by
  family, so a versioned or suffixed name (`python3.12`, `node22`, `php8.2`,
  `python3.12m`, `python3.12-dbg`, `pwsh-preview`) or alias (`nodejs`) is one
  too; the suffix must start with a digit or `-`, so `nodemon` is not `node`.
  `deno eval`, a `data:` URL handed to `node`, `deno` or
  `bun` (`--import`, `--require`, `--loader`, a script operand), and
  PowerShell's positional command (`powershell Remove-Item x`) are refused.
  PowerShell's first argument passes only as a plain `.ps1` path — under
  `powershell`, only as the last argument, since the rest join its command —
  and a parameter it cannot place refuses.
- **cmd.exe ends a command name where it reads one.** `cmd/c del x` is `cmd
  /c`, `,del x` is `del`, and a command word starting with `/` (`cmd;/c del x`,
  where `;` is a space to cmd.exe) refuses. A command word that still holds a
  `/` or `=` is refused rather than read wrong: a drive-absolute path
  (`C:/Git/usr/bin/rm.exe`) or a quoted switch (`cmd"/c"`) would otherwise
  basename to the wrong name or collapse to the bare drive `C:`, and `del=x` is
  not a `NAME=value` assignment cmd.exe has no syntax for. `call` is unwrapped
  to the command it runs; `start` is refused, since its optional title and
  switches cannot be reliably told from the command.
- **Refusal reads names case-insensitively.** `DEL`, `Rd`, `CMD /c` and `RM`
  run on cmd.exe and on case-insensitive filesystems. The permitted tier stays
  exact-case, so a re-cased name never gains `auto`.
- **`NAME+=value` is an assignment**, so the command behind it is classified;
  `env` takes any word holding `=` as one.

## Command runners, and programs inside filters

The refusal tier rests on one premise: a destructive verb never reaches `ask`,
because `ask` is remembered at `scope` granularity and one approval would
cover every later use. Wrappers (`env`, `nice`, `timeout`, `command`, `builtin`, …) are unwrapped for
that reason, and so are commands that *run* another command and the filters
that carry a program. Before they were, the premise had these holes, each
classified as `ask` with a binary-wide scope:

- `xargs rm < list`, `xargs -a list rm` — `xargs` was refused only when piped
  or given `-c`/`-e`.
- `parallel`, `watch`, `flock`, `script`, `chroot`, `unshare`, `strace` and
  their kind were unknown binaries, so the command they run was an unexamined
  argument.
- `awk 'BEGIN{system("rm -rf x")}'`, `print | "sh"`, `"cmd" | getline`,
  `print > file`.
- `sed '1e rm x'`, `sed 's/x/y/e'`, and the `w`/`W` commands and `w` flag that
  write a file.
- sed's `r`/`R` commands, awk's `getline < file` and an assignment to `ARGV`,
  which read a file the program names where path confinement, reading only
  the arguments, never sees it; and awk's `ENVIRON`, which reads the provider
  keys bare `env` asks before printing, and gawk's `SYMTAB`, which reaches
  both arrays by a name the program can build as it runs.
- `git rm`, `git mv`, `git worktree remove`, `git format-patch` and the other
  git subcommands that write the working tree, the index, the object store or
  a file of their own. On a host with no sandbox the classifier is the only
  guard, and one approval of `git rm` deleted the file. A list of those
  writers was never complete (`git symbolic-ref HEAD <ref>`,
  `git hash-object -w`, `git commit-graph write` still asked), so git is an
  allowlist: a subcommand not known to read is refused, and one that reads
  under some arguments and writes under others (`worktree list`,
  `symbolic-ref HEAD`, `hash-object` without `-w`) asks only in its reading
  form.
- `enable -f lib.so name`, which loads a shared object into the shell and runs
  its code, as `source` runs a script. Refused; plain `enable` still asks.

How they are read, under the file's rule: when unsure, refuse.

- **A runner whose command is a plain argv is unwrapped; one that hands it to a
  shell is refused.** `xargs` is the one runner unwrapped: its flags are walked
  like a wrapper's (an unknown flag refuses) and the command it runs is
  classified by the same machinery. `parallel` (a shell-evaluated template),
  `watch` (joins its arguments for `sh -c`), `script`, `sg`, `flock` (creates
  its lock file when missing — the write `touch` is refused for — and runs a
  string under `-c`), `chroot`, `unshare`, `nsenter`, `setpriv`, `runuser`,
  `pkexec`, the tracers and debuggers, and the scheduling and sandbox runners
  (`taskset`, `systemd-run`, `bwrap`, …) are refused.
- **A runner is never `auto`, and its scope includes the inner command.**
  `xargs grep foo < list` prompts as `xargs grep`, so an approval never covers
  `xargs cat`, let alone `xargs rm`.
- **What `xargs` may run is an allowlist.** `xargs` appends arguments it reads
  at run time, after everything the classifier sees, so the inner command is
  only as safe as the worst argument it could be handed: `xargs sh < list`
  runs `sh -c …` if the list says so, `xargs env < list` runs whatever the list
  names, `xargs rg foo < list` takes `--pre`. Only read-only binaries with no
  argument that runs a program or writes a file (`grep`, `cat`, `head`, `wc`,
  `ls`, …) may run under it. Piping into `xargs` stays refused.
- **sed and awk programs are read.** A small parser for each finds the
  commands and reads above, and refuses a program it cannot read — including
  one loaded from a file (`-f`), one the shell rewrites first, and a construct
  GNU and BSD sed, or gawk and the one-true-awk, would end in different places.
  Substitution, regex addresses and field work stay on the prompt tier.
- **jq and yq programs are read.** They stay `auto`, but a program can read
  the process environment (`$ENV`, `env`, yq's `strenv` and `envsubst`), which
  holds provider keys and is why bare `env` asks, or load a file from a
  directory no argument names (`import … {search: "~"}`, `include`, yq's
  `load` family). A program that names one, outside a string literal, is
  refused, as is one read from a file (`-f`) or rewritten by the shell, and
  yq's `eval`, which would hide the rest from the reading. A field (`.env`)
  and an object key (`{env: …}`) are not calls.
- **sed that prints lines by number is `auto`.** `sed -n '10,40p' f`,
  `'$p'`, `'5,+3p'` and `'100q'` read what `head` and `tail` read, and models
  reach for them to read part of a file; on the prompt tier every one was
  denied under Full. A separate strict check admits only line-number or `$`
  addresses with `p` or `q`, and the boolean options and `-e` before the
  first operand, so GNU's argument permutation and BSD's first-operand
  script agree on which word is the script. Anything else is read by the
  general parser as before. Its files still go to path confinement.
- **The word after `<` is a file, not an argument.** It was lexed as an
  argument, and it can come first, so `< cat rm x` classified as an auto-tier
  `cat` while the shell ran `rm x`. Input redirect targets are now kept apart
  from the arguments and still handed to path confinement.

The residual is the one `ask` always had: an approved `xargs grep` reads
whatever files its input lists, outside the workspace included, because the
arguments are not visible to confinement. That is why it prompts.

## The seam also carries runner tool requests

The approval seam (`IApproval` / `PendingApprovals` / `resolveApproval`) also
carries a task runner's tool requests under the structured transport, as
kind `runner_tool` ([ADR-0018](../runners/0018-structured-runner-transport.md)). Below
a supervisor at Act they have no timeout: T5's five-minute auto-deny is the
planner's, where an unanswered prompt would hang a research loop; a task's
request waits for a person. At Act nobody is there, so one is denied after ten
minutes, and a request the planner raises in its own wake-up turn is denied at
once with a note ([ADR-0029](../supervision/0029-the-supervisor.md)). The
planner's envelope is unchanged.

`resolveApproval` takes the whole decision — allow,
allow for this task, or deny with a note — and a boolean still answers a
planner prompt exactly as before. A turn's abort and a plan change deny only
the planner's own prompts; a runner's is denied when its attempt's runner
stops.

## Patterns are not paths, and one command is one prompt

Path confinement must not read every `/`-leading argument as a file. When it
did, a search pattern (`grep "/api/users" src`), a `find -name`/`-path`/`-regex` value, a
`git log --grep`/`-S`/`-G` value, or a sed script or awk program prompted to
leave the workspace, and `curl -o /dev/null` asked for `/dev/*`. Each was a
prompt about nothing, and teaching people to approve `/dev/*` or `/api/*` to
get past them wears down the prompts that matter.

- **Patterns.** `pathLikeArgs` skips the arguments that are patterns or
  programs: the leading pattern of `grep`/`rg`/`git grep` unless a flag
  supplied one, the values of their pattern flags, `find`'s name tests, and the
  script or program `sedRefusal`/`awkRefusal` already locate. It fails closed:
  past a flag the binary's set does not declare, nothing is called a pattern,
  and a sed operand counts as a script only when no `-e` appears anywhere,
  because GNU sed then reads it as a file.
- **Inert devices.** `/dev/null`, `/dev/stdin`, `/dev/stdout` and
  `/dev/stderr` are not outside the workspace. The rest of `/dev` still asks.
- **One prompt per command.** A command's own approval and every outside
  directory it touches are one `ApprovalRequest`, with `scopes` listing each.
  The policy asks only about the scopes not already granted and grants each one
  separately, so a later command naming another directory still asks. A denial
  is remembered for that set of scopes together, not for each scope, since the
  answer may have been about any one of them.

None of this changes what is reachable. Every path argument is still confined,
and every grant still covers only its own scope.

## `cd` is followed where the shell's directory is certain

`cd api && git log && cd ../web && git log` stays inside the workspace, so it
must not prompt. Judging every path from the workspace root would read `../web`
as a sibling of the workspace, so confinement follows the `cd`s it can be sure
of.

- **A literal `cd` is `auto`** where nothing else on the line can steer it.
  One operand the command line spells out: no variable, substitution, glob,
  flag (`-P`, `-`), `~`, or second operand. Bare `cd`, `cd -` and `pushd` still
  ask. A line with a segment that runs no command — a bare `CDPATH=…`, a
  redirect alone — or a builtin that changes shell state (`export`, `set`,
  `shopt`, `source`, `eval`, the directory stack) can send a bare-name `cd`
  somewhere no argument names, so on such a line `cd` asks. With `CDPATH` set
  in the environment none of this applies.
- **A chain is followed only where it is certain.** Confinement resolves a path
  from the `cd` targets that must have run before it, and only when the command
  is commands joined by `&&` and `|`, each with a command name: a failed `cd`
  ends the list, so everything after it ran in the new directory. The lexer
  decides this as it reads each operator, not from the segments it keeps — a
  segment that never becomes a command can still carry the `||` or `;` that
  makes the shell's directory depend on what ran. Any `;`, `||`, `&`, newline,
  subshell, substitution, state-changing builtin or `cd` it cannot read stops
  following for the whole command, and so does a `cd` re-cased for cmd.exe
  (`CD`) or spelled `chdir`, which cmd.exe and zsh run as `cd`. A `cd` inside
  a multi-stage pipeline runs in a subshell and is not counted.
- **The fallback never relaxes.** When nothing is followed, paths are judged
  from the root. That is never more permissive than the truth while every `cd`
  stays inside the workspace: a path with no net climb stays inside from any
  deeper directory, and a `cd` that climbs is itself a path argument and asks.
  Where a followed chain leaves the workspace, later paths are judged from there
  and ask under their own scopes.
- **A `cd` that asks is granted for its line only.** Its grant is the exact
  command, not `cd`, and so is the grant of a builtin that can move the shell
  (`chdir`, `pushd`, `popd`, `builtin`, the other state-changing builtins). Confinement
  did not follow it, so the paths after it were judged from the root; under a
  binary-name grant, approving `cd "$HOME"` would have approved
  `cd "$HOME" && cat .ssh/id_rsa`.
- **Symlinks stay lexical,** as in `pathScope.ts`: `cd link && cat ../x` is
  judged by name, not by where `link` points.

Research subagents use the same resolution, so a chain that stays inside the
workspace works for them, and one that leaves it runs sealed (T6) or, where
nothing can seal it, is refused, named by where it resolves rather than as
written.

## Harness planners and native plan files

Harness planners research inside this envelope too
([ADR-0026](0026-one-envelope-for-every-planner.md)): their commands run
through the Ordewell server's `run_command`, which is this file's `bash`, and
the Claude planner's own tool requests reach `IApproval`. Their native
permission controls must still preserve the no-mutation invariant; a native
plan file has no exception to it, inside or outside the workspace. Ordewell's
plan is submitted through its validated plan tools or reply envelope
(ADR-0022), not a runner-owned Markdown file.

Claude Code planners run in `default` mode with `--permission-prompt-tool
stdio`, with `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `KillShell`, `Bash`,
`PowerShell`, `EnterPlanMode` and `ExitPlanMode` disallowed. Direct file
research through `Read`, `Grep` and `Glob` remains available. The native shell
is withheld entirely: command-pattern denials cannot cover every spelling of a
write, and saved permission allow rules run commands without asking. Bare tool
denials take precedence over allow rules ([Claude Code permissions](https://code.claude.com/docs/en/permissions)).
The same fixed flags apply to fresh and
resumed planners, regardless of any task mode fields passed to the adapter.
Task runners retain their manifest-selected modes.

Native Claude plan mode is unsuitable for this boundary. Claude Code 2.1.295
blocks a disallowed `Write` but permits a Bash heredoc to its native plan file,
including under `CLAUDE_CONFIG_DIR` outside the workspace. `plansDirectory`
changes where that file goes; moving it into the workspace still violates the
no-mutation invariant. Denying the shell tools and the plan-mode transitions
closes that route independently of the native plan-file exception.

Codex planner threads use `sandbox: read-only` and `approvalPolicy: on-request`:
a user's MCP tool reaches the envelope as an approval
([ADR-0026](0026-one-envelope-for-every-planner.md)), while command and
file-change requests are declined at once and every other request is refused
([ADR-0009](../planner/0009-coding-agents-as-planners.md), T1). This is OS-level
enforcement for agent commands on supported hosts. Claude's tool denials are native CLI enforcement,
not an OS sandbox or a prohibition on the CLI persisting its own session data.

OpenCode's planner shell gap is closed by ADR-0026: its `bash` and `task`
tools are withheld, and its server runs under Ordewell's own permission
policy, which denies every write and shell tool. The plan agent's name and a
model's refusal to write were never security evidence.

An ACP runner plans only when its profile claims the planner role on the
evidence [ADR-0060](../runners/0060-acp-runners-are-data-on-one-connector.md)
R3 asks for: spawn controls that take its own write and shell tools away,
Ordewell refusing every edit, delete, move, command and mode switch it still
requests, and a recorded refusal of both. Its other requests reach the
envelope as the Claude planner's do. GitHub Copilot CLI and Qwen Code plan
so, each started in a private directory of its own: it asks for each path in
the worktree, and the envelope decides every one. Gemini CLI plans so too,
from a private directory its own reads cannot leave, so it reaches the
worktree only through `run_command`, which the envelope decides. Cursor plans
from a private directory too, with its own reads denied as well as its writes
and shell, so it reads the worktree only through `run_command`, which the
envelope decides. Cline plans from a private directory too, asking before
each of its own tools: the envelope decides each of its reads by the one
path its arguments name, and refuses its edits, which name none, and its
own searches, which name no path either.

An ACP runner's own read or search is a path ask only when it names exactly
one path. That path is the call's location or, for an agent that names its
files only in the model's arguments, the one its profile reads from them
(ADR-0060 R3), resolved against the directory the agent runs in. It meets
the same containment as any path: inside the workspace it is decided as a
read, outside it asks or is refused. A call naming several paths is refused,
never widened to the directory they share, and one naming none is `other`
and refused. Reading the arguments adds no permission, only an ask the
envelope can judge.

## Considered options

- **Native Claude plan mode plus direct write-tool denials.** Rejected: its
  native plan-file exception reaches Bash even when `Write` is disallowed.
- **`dontAsk` alone, or a denylist of shell write patterns.** Rejected: saved
  allow rules still authorize commands, and command text has too many ways to
  express a write. Withholding shell tools is the accepted narrowing.
- **Redirect native plans with `plansDirectory`.** Rejected: relocation still
  grants the planner a filesystem write; Ordewell already owns the plan.
- **Widen the `bash` allowlist (M1).** Rejected: it fixes the too-strict half and leaves the substring matching, the invisible `$(…)`, and the ungated path escape untouched.
- **opencode-style LSP for structural lookups (M2).** Rejected. Its `packages/opencode/src/lsp/` is ~98 KB across 6 files, and `server.ts` is a toolchain installer — `go install gopls`, `gem install rubocop`, `dotnet tool install`, GitHub release downloads for zls/clangd/rust-analyzer — plus per-server initialize handshakes and index waits. `@ordewell/core` has three dependencies and is pinned as "pure TypeScript, zero UI deps"; making *planning*, the deliberately cheap half of the architecture, slower to start is the wrong trade. A planner needs to scope tasks ("defined here, used across ~14 files in 3 packages"), not prove rename-safety — that is the runner's job, and runners have their own tools.
- **tree-sitter in-process (M3).** Rejected: per-language WASM grammars plus hand-written queries, a real dependency in a three-dep core, to get definitions that regex or optional `universal-ctags` already provide adequately.
- **TypeScript compiler API only (M4).** Rejected despite `typescript` already being a devDependency and giving genuinely precise results: it covers TS/JS only. A planner that is sharp on TS repos and blunt everywhere else is worse than one that is consistent.
- **Answer approvals over the WebSocket (M5).** Rejected: the CLI and TUI already speak HTTP to the daemon, a prompt can outlive the socket that announced it, and a plain POST is answerable from any surface — including `curl` when debugging.
- **Prompt per exact command rather than per scope (M6).** Rejected as the default (T1). opencode parses commands with tree-sitter and asks per command pattern; that precision costs a grammar dependency, and for a read-mostly planner whose destructive verbs are already hard-refused, binary-plus-leading-arguments is the useful granularity.

## History

- 2026-07-31 — accepted.
- 2026-08-11 — (0.4.9) a grant's scope is the leading non-flag arguments before the first flag, capped at two, not only the first: `npm run <script>` and a read and its destructive sibling no longer share a grant.
- 2026-09-27 — computed command names refused, computed arguments prompt, `|&`, glued short-flag values.
- 2026-09-28 — command runners unwrapped or refused, `xargs` allowlist, sed and awk programs read, `<` targets confined.
- 2026-09-29 — the seam carries runner tool requests (ADR-0018, #56).
- 2026-10-01 — patterns are not paths, inert devices, one prompt per command.
- 2026-10-01 — `cd` followed through `&&` chains where the shell's directory is certain.
- 2026-10-04 — `cd` following decided by the lexer; a line that can steer `cd` keeps it asking.
- 2026-10-04 — a `cd` or shell-moving builtin that asks is granted for its exact line.
- 2026-10-04 — `builtin` unwrapped; `enable -f` refused.
- 2026-10-07 — `!`, quote-aware substitution matching, stdin-fed interpreters, inline-code spellings, case-insensitive refusal, `+=` assignments.
- 2026-10-07 — `${…}` in substitutions, `$'…'` escapes, here-document bodies, interpreter families, `deno eval`, `data:` URLs, PowerShell's positional command, cmd.exe command names.
- 2026-10-07 — here-document skipping fails closed outside a provable `<<` (comment, `${…}`/`$[…]`, `(( ))`); cmd.exe command words holding `/` or `=` refuse and never scope to a bare drive, `call` unwrapped and `start` refused; interpreter families match a version or suffix.
- 2026-10-09 — Claude harness planners deny shell tools and native plan-mode transitions; the OpenCode shell enforcement gap is recorded.
- 2026-10-10 — harness planners research inside this envelope through `run_command`, every planner's own requests reach `IApproval`, and pre-approved entries become allowlist rules with a mode tied to autonomy (ADR-0026).
- 2026-10-10 — web reads decided by one policy for every planner, a hardened SSRF guard with pinned connections, `fetch`/`web_search` for research subagents without prompting, and `curl`/`wget` approved per origin ([ADR-0027](0027-web-reads-in-the-planner-envelope.md)).
- 2026-10-11 — planners never run the repository's config (hooks, settings environment, helpers, plugins, unapproved MCP servers), and a harness planner's in-workspace read is judged on its resolved path ([ADR-0028](0028-planners-never-run-repository-config.md)).
- 2026-10-13 — a harness planner reads back the output its runner saved for it this session, outside the workspace, as part of the envelope, and reads the workspace even with nobody to ask ([ADR-0032](0032-runner-state-outside-the-workspace.md)).
- 2026-10-13 — `sed` printing lines by number moves to `auto`; a denied `sed` names the line reads that run without asking, and a path denied after an unfollowed `cd` says why it was judged from the root.
- 2026-10-14 — the TUI status row no longer lists the planner's in-flight calls: it relates to the selected chat only and says Planning, with the calls in the transcript.
- 2026-10-17 — the Codex planner paragraph reads `approvalPolicy: on-request`, as ADR-0026 made it on 2026-10-10; it still said `never`.
- 2026-10-21 — where the planner's sandbox runs, a command refused without asking, by the classifier or the approval mode, runs sealed instead, and so does what a research subagent would have asked about ([ADR-0036](0036-the-planners-shell-sealed-runs-and-native-opt-in.md), #109).
- 2026-10-21 — the planner performs an exact effect itself as a script task through `run_script`, outside this envelope, and the refusals and the `allowlist` mode's refusal point there instead of at an ops task alone ([ADR-0035](../supervision/0035-effects-are-consented-and-recorded.md)).
- 2026-10-24 — a glob that can match `..` asks under its line; jq and yq programs are read for environment access and module or file loads.
- 2026-10-29 — sed and awk programs that read a file they name or the environment are refused, and so are git's subcommands that write.
- 2026-10-29 — git's subcommands are an allowlist with per-subcommand reading forms, and gawk's `SYMTAB` is refused.
- 2026-10-29 — git is scoped by its operands past leading flags, so `git -C <dir> …` no longer scopes to bare `git`.
- 2026-10-29 — `chdir` and a re-cased `CD` move the shell: following stops, and the grant is the line.
- 2026-11-04 — an ACP runner is a harness planner only on its profile's evidence; GitHub Copilot CLI is none (ADR-0060).
- 2026-11-04 — GitHub Copilot CLI is a harness planner, its every worktree read put to the envelope (ADR-0060).
- 2026-11-04 — Qwen Code is a harness planner, its every worktree read put to the envelope (ADR-0060).
- 2026-11-04 — Gemini CLI is a harness planner, reaching the worktree only through `run_command` (ADR-0060).
- 2026-11-04 — Cursor is a harness planner, reading the worktree only through `run_command` (ADR-0060).
- 2026-11-04 — an ACP runner's own read or search is judged by the one path its location or, per its profile, its arguments name; several or none are refused (ADR-0060).
- 2026-11-05 — Cline is a harness planner, its own reads judged by the one path their arguments name (ADR-0060).
- 2026-11-10 — a planner request is withdrawn when the turn that raised it ends, however it ends, or when its tool call is cancelled (T5).
- 2026-11-13 — a research subagent's commands are decided by the command gate's `subagent` site, no longer by a wrapper of its own (T6).
- 2026-11-28 — gh's scope is read from its subcommand past any leading flag, and no note proposes an allowlist entry (T1).
- 2026-12-02 — at Act a task runner's request is denied after ten minutes and a wake-up turn's own request at once ([ADR-0078](../supervision/0078-act-is-the-one-delegation-dial.md)).
