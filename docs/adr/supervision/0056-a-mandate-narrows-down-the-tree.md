---
status: accepted
implemented: partial
amends: ["0001", "0008", "0022", "0029", "0030", "0035", "0036", "0037", "0053"]
note: "Settles #23, #92 and #112 as far as subplanners need. Built: M1 to M10 in core. Every surface sends a raise: the daemon's route, the CLI, the TUI, VS Code's checkpoint card and the inbox's Approve. A flat run does not change."
---

# 0056 — A mandate says what a node may do without a person, and what it can hand on only narrows down the tree

## Problem

[ADR-0029](0029-the-supervisor.md) gave the supervisor three levels as "a slim
precursor of the mandate", and left grants, limits, inheritance and revocation to
#23. [ADR-0035](0035-effects-are-consented-and-recorded.md) said the mandate takes
over its consent table and the effect allowlist when it lands. #92 asks that
security settings only get stricter down the tree, and #112 that there be one kind
of node, told apart by roles and grants.

A delegated task ([ADR-0055](0055-a-delegated-task-is-a-child-plan-behind-the-runner-seam.md))
makes this necessary. A subplanner has no person at it. The consent rules are
written around one user behind every approval, one actor table, one global
autonomy level read live. And several starts and approvals never pass the seam
where a grant would be checked. The research's case against deep autonomy applies
in full: a node with a repository, untrusted reports and a network is not made safe
by its prompt.

## Decision

**A mandate is a typed object: what a node may do without a person, and within what
limits. The root's is derived from today's settings, so a flat run does not change.
A child's is one pure function of its parent's and its request, which can only
narrow what the parent may hand on. Authority stays at `consent()`, spending at the claim, and capability at the
boundary a session runs in. Deeper nodes decide how to work without asking, and hold
less authority over anything shared.**

ADR-0035's three questions stay apart. Capability is what a session can technically
do, and a mandate gives none: M9 says what it holds back. Authority is this ADR.
Judgment stays the planner's.

## Key properties

- **A typed object (M1).**

  ```ts
  type Grant = 'observe' | 'steer' | 'control' | 'replan' | 'approve'
             | 'delegate' | 'effect' | 'research' | 'merge';

  interface Mandate {
    grants: ReadonlySet<Grant>;      // what this node may do
    grantable: ReadonlySet<Grant>;   // what it may hand a child
    autonomy: 'full' | 'guarded';    // read in place of the global level
    limits: MandateLimits;           // M3
    exclusions: MandateExclusions;   // accumulate: protected paths
    effectRules: readonly EffectRules[]; // one per level, each with its own `!` rules (M4)
    ownEffectRules: readonly EffectRules[]; // the level this node added: what it keeps as the levels above are read afresh
    unattended: boolean;             // its scripts run as the root planner's: the root is Full with autorun (M9)
    own: { autonomy, unattended };   // what its own request left of those two, read against the levels above
  }
  ```

  A child's is carved from its delegated task's request each time that child opens,
  and held in memory: a reopened one is narrowed afresh, so it holds no more than its
  parent can hand on now. The root's is derived on each
  read by `rootMandate` and never saved. It reads each value where it lives today: the
  supervisor's level from the plan's `runSettings`, the run's own copy
  ([ADR-0030](0030-global-run-settings.md)), where a failure lowers it and
  the user's change lands, and the rest where they are read now. A saved mandate could
  only disagree with those: a level a failure lowered, or the user changed, reads so at the
  next check, and a continued run keeps its level. What holds at a node is its saved
  mandate narrowed by every ancestor's as it stands now, its grants against each
  ancestor's `grantable`, its effect rules those levels as they stand with its own
  beneath them, and `autonomy` and `unattended` the lowest of its own and theirs, read at each check, so a change at the root reaches the subtree at once
  (M10), a narrowed allowlist and a widened one alike. That reading intersects and
  refuses nothing.
- **Grants (M2).** Each grant is a set of things a node may do unasked:

  | grant | what it allows |
  |---|---|
  | `observe` | being woken by attention events, and the reads of a wake-up turn |
  | `steer` | `message_task`, `answer_checkpoint`, `answer_approval` (deny or escalate; the root's supervisor at Act also allows what the request classifier allows) |
  | `control` | `run_plan`, `run_task`, `run_script`, `retry_task`, `stop_task`, `stop_run`, `skip_task` |
  | `replan` | `edit_plan` in a wake-up turn; a child's `submit_plan` for its own plan |
  | `approve` | what this node's planner writes is approved as it lands |
  | `delegate` | writing a delegated task |
  | `effect` | a script task that runs unsealed (M9) |
  | `research` | research tasks, and a harness's own subagents |
  | `merge` | merging its own subtree: `merge_all` and the automatic merges |

  `merge` at the root is the user's branch, as ever. Below the root it is the
  delegated task's branch, and merging into the user's branch is never grantable
  there: a child's checkout is not theirs (ADR-0055 D12).

  Today's settings map onto them:

  | setting | in the root's mandate |
  |---|---|
  | supervisor Off | `research` |
  | supervisor Watch | `observe`, `research` |
  | supervisor Act | `observe`, `steer`, `control`, `replan`, `research`, `merge` |
  | autorun | `approve`, read with `autonomy` as ADR-0030 reads the two together |
  | Full, Guarded | `autonomy` |
  | the effect allowlist | `effect`, its rules in `effectRules` |
  | delegation on (ADR-0055 D21) | `delegate`, the user's token limit, and fills `grantable` |

  The mandate replaces `SUPERVISOR_LEVELS` at the seam, as ADR-0029 said it would.
  A turn the user opened keeps ADR-0029's table: the user is present, and a person
  needs no mandate.

  `grantable` is what keeps M4 and M7 both true. The default level is Watch, whose
  `control` is absent, and a subplanner is Act with autorun. So delegation on fills
  the root's `grantable` with `observe`, `steer`, `control`, `replan`, `approve`,
  `research`, `merge` and `delegate`, and `effect` while the root holds it, whatever
  the supervisor's level: the level says what the root planner does in its own wake-up
  turns, and the setting says what a subplanner may. `observe`, `steer`, `control`,
  `replan`, `approve` and `merge` are the floor: a mandate without one of them could
  not finish, so a child holds them without asking and `narrow` refuses a mandate that
  would lack one. So a child can hold a grant the root does not: what narrows is
  `grantable`, and turning delegation on is the user's consent to that. A delegated
  task's `grants` names what it asks for past the floor, and absent asks for
  `delegate` and `research`. So a subtree grows deeper by default, within the depth
  the user set: a child holds `delegate` while its own depth is above 0 and its
  parent may hand it on, and never at 0, where every delegated task it wrote would be
  refused. And it explores the way its prompt teaches, with research tasks: they only
  read, and spend from the child's own budget. A written `grants` is the whole ask,
  so a parent withholds `delegate` or `research` by writing a list that leaves it
  out, `[]` included, and a child without `research` is taught no research task.
  `effect` is grantable only by name: a child holds it only where its delegated
  task's `grants` names it, so a subtree reaches out only where its parent wrote
  that down, or where the root is Full with autorun and no parent wrote a list that
  leaves it out (M9). The list is read as the child is carved, so an edit of it is
  refused while the child is at its question, as one of its budget or its protected
  paths is: it holds once the child is stopped and continued.
- **Limits (M3).**

  | limit | root | child |
  |---|---|---|
  | tokens | the user's limit for each main subplanner, or none | the parent's, or its own budget where that is less (M5) |
  | wall-clock time | none | carved; a day when the task states none |
  | depth | ADR-0055 D19 | one level less |
  | allowed runners and models | what `SessionCatalog` allows | a subset |

  A child's `SessionCatalog` assigns inside the runners and models its mandate holds
  (`withinLimits`), so it can write no task its parent could not. The lists are what
  the parent held at the carve, and the user's settings can take a runner or a model
  from a running child and never hand one back; one set back to the empty list that
  allows any stays the list the child was carved with. A delegated task's fields ask
  for grants, tokens, wall-clock time and protected paths and nothing else, so a child
  holds these limits at its parent's values until a field asks for fewer. None counts the
  tasks a plan holds over its life (ADR-0055 D19).

  Wall-clock time stops while the tree is held on a usage limit, a task's or a
  subplanner's own, and while a main subplanner waits for the user at their token limit
  (M5), up to the usage limit's reset or their answer: a resume waiting on a slot past it
  (ADR-0055 D18) is on the clock. The reset is what ends the hold, so a limit that
  lifts early gives a child that much more. When it runs out the node stops as a Stop
  does and ends `blocked`, so nothing waits for ever (M8).
- **Narrowing is one pure function (M4).** `narrow(parent, request)` returns a mandate
  or a refusal naming the level that refused, the field, what was asked and what is
  there. A mandate does not say where in the tree it stands, so the request names the
  level narrowing. `parent` carries what it has left in its limits, which the caller
  reads from the ledger (M5):

  | field | rule |
  |---|---|
  | `grants` | `(floor ∪ request) ∩ parent.grantable`, refused if that loses a floor grant |
  | `grantable` | the same set: a child hands on what it holds |
  | `autonomy` | the lower |
  | tokens | the lower of the parent's and the budget asked, if any; no limit is above every number |
  | wall-clock time | carved from what the parent has left |
  | depth | the parent's less one, refused at 0 |
  | runners, models | intersect, refused where nothing is kept: a model list left empty allows any, so an empty result would be the widest answer |
  | exclusions | accumulate |
  | `effectRules` | append: a command must match at every level, so no rule is widened by a wildcard, a `!` rule holds below its level, and no rules are intersected as text |
  | `ownEffectRules` | the level the request adds, if any |
  | `unattended` | the parent's, and not where the request writes `grants` without `effect`, asks for Guarded, or lands nothing and does not name `effect` |
  | `own` | what the request leaves of `autonomy` and `unattended`, never read without the levels above |

  The table is a `Record` over `keyof Mandate` and, for `limits`, `keyof MandateLimits`,
  so a new field or limit fails to compile until it has a rule, and a property test
  proves for each that no result is wider than its parent: `grants` and `grantable`
  against the parent's `grantable`, and every other field against the same field. It
  runs as a delegated task's fields are written (`PlanChangeCheck`, through its
  `PlanChangeScope`) and again in `ChildPlanRunner` as the child is built. Every
  refusal, at any check, names the level that refused.
- **Budgets are in tokens (M5).** Tokens work where dollars cannot: a subscription has
  no per-token price. Spend is what `UsageTotals` counts, input and output, cache
  reads included, the same number a surface shows. A long context is what burns them,
  and measured cost is mostly cache reads.
  - The user sets one number, the limit of **each** delegated task of the root's plan, a
    *main subplanner*, for it and everything below it (`personLimit`). Two at once have the
    whole of it each, and a finished one counts for nothing. No limit is a choice of its
    own, `null` in the engine, never a large number and never 0, which is off (ADR-0030).
  - A delegated task may carry a token budget and need not: without one it shares what is
    above it. A budget is a **cap** on what that task and everything below it spend, and holds
    nothing back from the plans beside it, so budgets may add up to more than there is, and
    one larger than what is above it gives no more than that. Every cap over a node holds
    at once: its own budget, each one above it, and the user's limit. A node's `spent` is its
    own and what its closed children spent; an open child's is read from the child.
  - Spend is checked in `startRefusal`, which `claim` and `claimRefusal` both read, the
    one point every attempt passes: `tick`, `startRound`, `resumeTask` and
    `startOwedRepairs` never reach the command seam. It is the last check before the
    slot, and a refusal keeps no Session: a budget is not a wait another node's end
    can answer. The seam may check early for a better refusal, and a subplanner's turn
    is checked as it starts, at the gate every turn passes. A script task runs no model
    and spends no tokens, so a node out of them can still run its checks.
  - Nothing can recall a request already sent, and a call's usage arrives with the next
    already on its way, so a node stops short of its limit. The
    reserve is an allowance per live session for what is in flight, held from the claim
    to the attempt's end, and what is left of the subplanner's own share beside it. A
    session's allowance is twice the largest single call its node's own sessions have
    reported (an aggregate across calls is no call, an ACP agent's total for its turn among them), since the call on its way and the one
    after are each as large as a long context has grown: never under a floor of 200,000,
    which is what a node that has seen no call holds, and never over a cap of five floors, 1,000,000, so one
    outsized call cannot hold a whole budget. A subplanner's turn is sized the
    same way by its own calls alone, a task's context being none of its: finished work
    is not refused the turn that reports it for one large call a task made. The sizes
    are read from the log as the rest of the ledger is, so a restart keeps them. A claim
    that would breach a session's allowance is refused, and a turn that would breach a
    turn's, naming the cap and no number (ADR-0055 D19). What is live is not logged: nothing is live
    after a restart. A start that finds no room only for what others under the same cap have
    in flight waits, and is offered again as that ends.
  - What the report needs is kept apart from the work. A cap keeps back for the
    subplanner it is on eight of that planner's largest call, at most a fifth of the limit and
    never less than one turn's allowance, and neither a claim nor an attempt's spending
    may take it. When what a cap leaves beside that share would no longer pay for
    what is on its way, two calls of the size just reported for each live session and
    never more than that session's allowance, whichever node under the cap it is at, an aggregate counting as a call of its size
    since none in it was larger, the cap is reached. A budget a planner wrote ends in its
    subplanner's report: its tasks and those below stop, each attempt ends with its session and
    worktree kept, a planner turn under way is cut, and nothing more starts. Its
    subplanner then has one last turn, told why and that the turn is for the report, and may ask for a raise instead. Nothing
    that waited opens a turn before it: a run update goes with it. That turn is paid for
    even where one total an agent reported at the end of its turn went past the limit,
    so a node can pass its limit by that turn's calls more, and it may spend the whole of its share. A last turn that ends with
    neither a report nor a question ends the node `blocked` with a derived report, and so
    does a turn that spends the share itself. A node with no subplanner stops as its
    tasks do.
  - An agent that reports no tokens is charged an estimate, `UsageEstimator`'s: Cline and
    Cursor report none, and Qwen Code, DeepSeek Harness and Kimi Code only the size of
    their context. goose states the size of its context and the tokens of a turn's last
    call alone, so that call is counted as stated and those before it are estimated.
    Each model call it can be seen to make is charged the whole context it reads, from
    the text in and out at three bytes a token over a start of 20,000, or from
    the size the agent states, and what it wrote. A known silent agent is charged as each
    call starts, since its turn can be the whole attempt; any other agent's turn is
    estimated once it ended, or was cut, with no input reported, but not a turn of words
    alone, which are its program's own notice. What the agent reports takes the
    estimate's place, late too, so the two never add up and nothing is charged under what
    was reported; from an agent listed as silent only a whole turn's total is taken so. A
    stop of a node's tasks that only the estimate had called for ends with it. An estimate is kept apart in the log
    and in totals, never moves a context meter, and shows as `≈`. It errs high: replayed
    over recorded short sessions of agents that do report it came to 1.4 to 8 times what
    they reported, the start weighing most where a session is short, and to 1.05 and 1.5
    times over two long Claude Code sessions. Hidden reasoning, and what an agent does
    without showing it, are not seen.
  - **The user's limit reached is one question to the user**, under Needs you, on the main
    subplanner's task, whichever plan below it met the limit and once for them all:
    Continue, which gives the same amount again from where the task stands, as often as
    they like, or Stop here, which leaves its subplanner the last turn above and ends as a
    budget does. Until they answer, nothing starts under that main subplanner, scripts and
    child plans included, a turn waits at its gate, and what ran is cut with its session and
    worktree kept, so that a Continue goes on in it, at every depth. The rest of the
    session goes on. It is a checkpoint, marked `atLimit`, so it counts and notifies as one
    ([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)) and an
    older client shows it with its own two buttons, which mean the same. It is on no clock (M3).
    It is saved on the task and in the log (`limit_reached`), so a restart keeps it, and
    `limit_continued` or `limit_stopped` is the answer. A limit the user raises or lifts in
    the setting answers it too where the new one has room. Of two answers given at once
    the first stands. What fell due during the wait, a usage limit's reset or a retry, goes
    once there is room, and a closing turn the wait cut is had again.
  - **No planner may answer it or get round it**, at any level and in any autonomy: an
    answer, a raise, a stop, of the task or of the run, a skip, a retry and an edit that takes the task out are refused
    to every actor but the user while it waits. A raise moves a planner's own budget and
    never the user's limit, and what a task spent counts over all its attempts (M10), so
    a Continue or a fresh attempt of one stopped there asks the user again before it spends.
  - No subplanner is told a token number: not its budget, not what is left or was spent,
    not what work typically costs (ADR-0055 D19 has why). The main planner hears in a run
    update what a child has spent of a budget it wrote for it, once that moved by a tenth.
    What a stop ended goes on in its saved session, unless it was edited since.
  - A child that ended for its budget is raised as it is continued: `retry_task` from
    `session` with `raiseTokens`, or `ordewell continue <task> <message> --raise <tokens>`.
    The raise is a grant to the task (below), refused where it would still leave nothing. Finished tasks
    stay finished, and the rest starts as on any Continue. The derived report says how.
  - A ready task that waits for its plan's budget, or for a place among its tree's
    sessions, says so on its row and on its line in the plan its planner reads. Ready work refused with nothing
    live under that cap to free room is another thing, since no event would tick it again: the
    cap is then reached, as above. One with no subplanner stops. A runner's own subagents add requests nobody sees until their
    usage arrives, so the reserve is an estimate and not a guarantee.
  - When a child ends, on confirmed close, its parent is charged what it spent, and what
    still arrives from a runner winding down goes to the nearest node still open. Every end
    closes it: its verdict, a Stop, a refused open and its parent going. A crash cannot, so
    what a crash left open closes at the next carve of its task, or of any task once its own
    has left the plan. A root's ledger shuts only once its children have gone, so what they
    still spend, and their close, reach the log.
  - A child with a budget of its own that needs more asks with a checkpoint. A raise is `answer_checkpoint` with
    `raiseTokens`, or the same on the inbox's Approve or a surface's (the CLI's `--raise`, the TUI's typed number, VS Code's field), given by the planner above
    with nobody asked, and recorded as a budget event ([ADR-0058](0058-a-tree-holds-many-nodes-and-few-live-sessions.md) S3)
    and in the timeline. It goes only with an approval. It moves numbers, so the child's
    Session starts its run again as it hears of one.
  - A raise is a grant to the task, not to one node. The tree keeps what it granted, in
    the budget events its log already holds, and what a raise gave outlives the child it
    went to, so the task's next child is carved from it too (M10). Only
    an open child can be raised: a closed one has no Session to start again, so a parent
    that wants a task to have more raises the child it next opens.
  - Only children are charged. The root's own tasks and planner are charged nothing: a flat
    run has no budget and no limit. No sum bounds a whole tree: how many main subplanners a
    session opens is its planner's to decide, and each has the user's whole limit.
- **Authority stays at the seam (M6).** `consent()` in `ExecutionCommands` stays the one
  place. `ExecutionActor` gains `subplanner`, at its depth: every turn of a child acts as
  it, and consent is its grants alone, allow or refuse, never `ask`. `USERS_ONLY` is
  refused to it as to any model. It has no user to act for, so what it starts carries the
  supervisor's authority: a run it opens, a queued research start and a report turn alike
  (`actorAuthority`). These paths reach around the seam and are closed:

  | path | what goes wrong | closed by |
  |---|---|---|
  | `adoptPlannerTasks`, `autorunApproves` | a commit approves with no command | `PlanChangeCheck` reads `replan`, `delegate`, and `research` for a research task the change brings, and the approval reads `approve` |
  | `adoptResearch`, `startAtGate` | research is approved and queued as it lands | reads `research`, which every root holds |
  | `mergeLanded`, from `tick` and the run's end | an automatic merge passes no command | below the root, reads `merge`; ADR-0055 D9. At the root the user's setting is the consent, at any level (ADR-0029) |
  | `{ kind: 'autorun' }` | allowed all but the user's controls | below the root, narrowed by `approve` and `control`. At the root it is the user's standing instruction, which no level holds back (ADR-0030) |
  | `ModeResolver` | a runner's mode reads global autonomy | a child's reads `autonomy` |
  | `spawn_research_agent`, harness subagents | uncounted fan-out | spend counts usage events with a subagent id; without `research` a subplanner's harness subagents are withheld, each runner by its own switch: Claude Code's `--disallowedTools`, Codex's `multi_agent` features on the thread, and OpenCode has none for a planner at all, so its prompt says it has none |

  `PlanChangeCheck` refuses a research task without `research`, as well as the landing
  leaving it unapproved: a child's `approve` and `run_plan` approve what its plan holds, so
  a task left in the plan would start with no grant. A child's `replan` is read by the check
  and not at `run_script`, which `control` allows.

  What a runner's own subagents do stays the runner's: only a subplanner's are withheld,
  and a child's task runners keep theirs, whose usage is an estimate until it arrives (M5).

  **The tool list is filtered by grants and fixed at session start**, in a stable order,
  through `PlannerTokenScope.hidden`, because a changed list breaks the prompt cache. MCP
  2026-07-28 allows a list to vary by the authorization on the request, and forbids only
  per-connection variation, so one endpoint stands. The list is a courtesy: what stops a
  call is the seam, so a grant lost mid-session is refused at once with the list
  unchanged. The root's list is not filtered.
- **Autonomy, the owner's view made safe (M7).** Deeper nodes decide how to work without
  asking. A subplanner is Act with autorun inside its mandate: it approves its own plan,
  starts and retries its tasks, answers its runners within its grants and merges its
  subtree. It holds less authority over what is shared. These go up:

  | goes up | held by |
  |---|---|
  | changing an interface outside its scope | detected: the paths its branch changed outside `scope` are derived as its report is taken and put in that report's `open` ([ADR-0057](0057-information-moves-by-reference.md) R2), since scopes are advisory (R6) |
  | widening its scope | `scope` is on the parent's plan, which the child cannot edit |
  | spending more | a planner's budget: refused at the claim, and its parent's to raise; the user's limit: theirs alone (M5) |
  | any outward effect | sealed (M9) |

  A subplanner is told to ask before the first of these; the code catches it afterwards,
  and the parent decides.
- **Questions go up one level at a time (M8).** A subplanner's `checkpoint` wakes its
  parent, which answers it (`steer`) or asks its own parent. The call answers at once
  that the question is asked, its turn ends and it parks, and the answer opens its next
  turn: a blocking call would hold a process and a place for as long as a person takes
  (ADR-0055 D18), where a runner's `checkpoint` waits as
  [ADR-0022](../runners/0022-ordewell-mcp-server.md) V5 says. A question wants an
  answer and not a yes, so on a delegated task an approval's `reason` reaches the
  subplanner, where a runner's approval carries no words. A stop of its budget that
  comes while a question waits waits with it, since the answer is what can bring room:
  it ends the node only if the turn that answer opens is refused.
  - A question left to a planner at Act is rejected after ten minutes
    ([ADR-0029](0029-the-supervisor.md)), and a subplanner is at Act, so one whose turn
    ends without answering does not stall its subtree. The ten minutes do not run while
    that planner has a question of its own open: the question is then waiting higher up,
    perhaps on a person, and rejecting it would end the subtree with the answer on its
    way. Only the planner right above a question is looked at. Its own question is held
    in the same way, so the rule reaches the user from any depth. Once it is answered,
    rejected or withdrawn, each question below has ten whole minutes again, counted from
    when the turn the answer opens runs, since a busy tree or a usage limit can hold that
    turn back. A turn that runs and says nothing, or hangs, is on the clock. The hold is
    read off the live attempt and never saved: a restart loses both questions, and each
    is asked again. The first time a subplanner's question is asked it is no different:
    its ten minutes count from when the turn that reads it runs, so they do not run while
    a full tree, a usage limit's reset or another turn holds that turn back. Behind
    another turn that is for at most half an hour of it, since that turn may hang, and
    where no turn is coming by itself they run from the asking. A task runner's
    checkpoint has them from when it was asked. A subplanner whose question ran out is told that nobody answered, not
    that the plan above said no.
  - A surface shows a question left to the person under Needs you, on the row of the
    delegated task it is below, and one a planner still has under Running.
  - Only the root reaches the user, through the inbox
    ([ADR-0053](0053-what-waits-on-a-person-is-derived-and-answered-in-one-call.md)): a
    depth-1 subplanner's question there is the delegated task's `checkpoint`, already
    derived at every level, its reason naming the path. A supervisor at Act answers as
    it does any checkpoint. At Watch the root's planner is woken and holds no `steer`,
    and at Off it is not woken, so the user answers. Deeper, a question is its parent
    subplanner's to handle, and is never a list item for the user unless that parent
    asks it as its own, or read it and left it (ADR-0053). A person who opens that parent's plan may answer it there, under
    that parent's own `steer`, as any checkpoint it holds (ADR-0055 D20).
  - Whether a question concerns an outward effect stays judgment: a question is free
    text, so ADR-0029's rule that the supervisor never approves one on an irreversible
    or outward effect stays in the brief. What code holds is where an effect can run (M9).
  - A child works under its parent's approval settings. Each request of its planner and
    of its read-only tasks is decided by the policy of the plan above as it stands at
    that moment: its mode for that kind of request, the user's standing approvals and
    exclusions, what the person declined in that conversation, and what they allowed there
    of the web. A yes to a command is not carried down: it was to what it runs in the
    checkout they work in, and a child writes the files its own commands run. So a web
    read the parent's settings let through unasked passes at any depth, and one they
    refuse is refused at every depth. What they would ask about is refused below, since
    a subplanner never prompts, as a research subagent's is
    ([ADR-0008](../planner-envelope/0008-planner-exploration-envelope.md) T6): a command
    that would ask runs sealed
    ([ADR-0036](../planner-envelope/0036-the-planners-shell-sealed-runs-and-native-opt-in.md)
    S5), and is refused where nothing can seal. A runner's approval below the root is
    denied at once with a note and told in the next run update: nobody there may allow
    it (ADR-0029), and absent is denial (T5). At the root at Act absent is
    denial too, later: a request nobody answers in ten minutes is denied, and a
    wake-up turn's own is denied at once
    ([ADR-0078](0078-act-is-the-one-delegation-dial.md)).
  - A stuck subtree ends `failed` or `blocked` with a report, so its parent can decide.
    Nothing waits for ever: a question nobody answers ends with the child's wall-clock
    time, which answers nothing on the user's behalf and leaves ADR-0053's rule of no
    deadline and no default answer as it is.
  - ADR-0029's "the run never depends on the supervisor" holds at the root, where a person
    remains. A child has nobody else. One whose planner fails its restart ends the child
    `failed`, its tasks stopped first, where the root at Act would keep trying; a child
    whose level is no longer Act ends `blocked`. A tripped wake-up rate pauses a child's
    supervisor as it does the root's, and the child waits the pause out within its
    wall-clock time; its parent is told at once until when and what waits, and a new
    question from below still opens a turn in it (ADR-0029). A Continue picks a stopped child up, Act again.
- **Outward effects (M9).** No ops task runs below the root (ADR-0055 D2). A child's
  script task runs by this rule whether its plan holds it or `run_script` added it.
  Without the `effect` grant it runs sealed, as a sealed check does (ADR-0055 D8):
  capability is held at the boundary, so a script can test and cannot reach out, and
  where nothing can seal it is refused as a script check is (ADR-0055 D8). With it
  they run in the child's checkout, a worktree, and only a body covered at every level
  of `effectRules`; a script body is covered by nothing (ADR-0035), and any other body
  runs sealed as it lands, or is refused if an edit moves it past the rules. Consent by
  mandate answers for a sealed run alone, so `run_script` refuses any other. The rules
  are read again as a script starts: one that landed covered and no longer is fails
  there, saying so, rather than running unsealed or being sealed silently, which would
  rewrite what the plan holds (ADR-0001). A child that holds the grant is told the rules
  as it starts. So an effect in a child is a list of commands
  the user wrote rules for, and anything else goes up, where the root runs it as a
  script task under ADR-0035.

  **While the root is Full with autorun** a child's scripts run as the root planner's do,
  shell text included, at any depth: nobody is asked at the root there (ADR-0035), so a
  seal below it answered no question and only stopped a child from pushing the branch it
  was asked to push. `unattended` says so, derived at the root on each read, so leaving
  Full or autorun seals the next script at once, and one that landed under it is refused
  as it starts. Three things still narrow it. A `grants` list that leaves `effect` out, on
  any level above, and a task that lands nothing and does not name it. The user's own `!`
  entries, of either allowlist: once the user has written one that a script can be held to,
  what runs unsealed is a `commands` body whose words no exclusion names, addresses with no
  scheme among them, and whose every command is `git push`, `fetch` or `tag` with options
  listed whole and a remote that is `origin`, `upstream` or on a host, since a push into a
  folder runs its hooks here, or a listed gh or glab subcommand (`isDirect`), and what an effect rule of
  the user's covers. Options are listed because git takes one by its first letters, and some
  name a program to run or a file to write. Everything else runs sealed, since a launcher, a shell, an
  interpreter or an alias spells an excluded command in more ways than a list could hold. At
  the root an exclusion stops no script in that mode, since the planner speaks for the user
  in front of it; a child has no such person, so it does not pass one. The words are read as
  written: the same effect in other words, and what a hook, a link, a configuration file or a
  remote's name leads to, are not seen, as nowhere an exclusion is read
  ([ADR-0026](../planner-envelope/0026-one-envelope-for-every-planner.md)). The built-in
  exclusions do not count: they keep a read from writing. And what was never a child's: ops
  tasks (ADR-0055 D2).

  What that accepts, plainly: such a script acts before the child's check has read the work,
  as the main planner's does before the user has. Protected paths and the merge into the
  delegated task's branch hold what Ordewell lands, not what a script pushes or writes
  elsewhere. A change task's runner could do as much in Full already. The confirmation of
  delegation says it, and a parent that wants none of it leaves `effect` out. Every script a child starts unsealed, in any mode, is in
  the tree's log as `effect_started`, with its plan, its depth and its body, and what
  `run_script` ran is in that plan's timeline as the subplanner's act at its depth, never as
  the user's or the main planner's.

  The known limit, plainly: a change-task runner in a child keeps the network it has in
  a flat run, unless the `containers` setting runs it in a container
  ([ADR-0059](../isolation/0059-an-execution-lease-reserves-in-the-claim-and-opens-after-it.md)).
  Then a child's change tasks and repairs take that path as a root's do, each held to
  its lease's list of hosts, and a script this rule seals runs there with no network.
  Deep autonomy adds no capability today. It does remove a person from plan approval, so
  an instruction injected into something a subplanner read can become a plan nobody read
  and run with that network. ADR-0029 and ADR-0030 accept that risk at the root under
  Act and autorun; delegation, on by default (ADR-0055 D21), carries it below, and turning it back on asks and says so, and that delegation starts no container of its own: containers are opt-in.
- **What differs between a child and its parent (M11).** A child works under its parent's
  approval settings, and each difference that is left answers a danger, or is dropped. A
  planner that may delegate is told them as it writes a goal, and a subplanner as it starts.

  | what | in a child | why |
  |---|---|---|
  | web reads and searches | the parent's mode, allowlists and standing answers (M8) | the same |
  | what the parent would ask about | refused, or sealed for a command | nobody is there, and a prompt nobody sees is a hang |
  | the network | the parent's: open to a change task, none in a sealed run | the same |
  | scripts under Full with autorun | the parent's, but for the user's exclusions (M9) | a person writes the exclusions, and none is there to pass one |
  | scripts otherwise | sealed, but for `effect` and a rule (M9) | the parent would ask |
  | a runner's request that needs a person | denied at once (M8) | allowing one widens the mode the plan set (ADR-0001), and nobody is there |
  | runner modes | the parent's autonomy, as it stands (M6) | the same |
  | supervisor level and autorun, wake-up turns included | always Act with autorun, inside the mandate (M7) | nobody else would carry its run. It gives no more than the mandate, and turning delegation on is the consent to it |
  | a command the person allowed above | sealed (M8) | it runs files the child has changed since |
  | merges Ordewell makes | into the delegated task's branch only (ADR-0055 D12) | the user's branch is judged by the check above and landed there |
  | ops and manual tasks | none (ADR-0055 D2) | they act from the user's checkout, or wait on a person |
  | protected paths | held at every level, on what lands (M4) | a child that rewrites its check passes it |
  | `delegate`, `research` | asked for by default (M2) | bounded by the user's limit and the depth |
  | claude.ai connectors, for its tasks | the user's setting, once `taskRunnerConfig` is `user` | they come with the user's whole setup, in the next row |
  | claude.ai connectors, for its planner | none | the main planner has them because the user may ask it to use one, and no user speaks here; its tools act on the user's accounts, in reach of what a page says ([ADR-0028](../planner-envelope/0028-planners-never-run-repository-config.md)) |
  | the user's settings and MCP servers | not loaded unless the settings file says so ([ADR-0057](0057-information-moves-by-reference.md) R11) | not an approval: a subtree multiplies what each call carries |
  | saved sessions and private files | closed, as to a flat task | the same |
- **Retries and revocation (M10).** Retries multiply across levels: three at each of three
  levels is twenty-seven times the work. The user's limit and any budget bound that, and each node keeps its own
  loop guards (ADR-0029): a subplanner has the root's retry limit and may not retry unchanged,
  and one that is stopped goes on without the task or asks the plan above, never a person. So a parent's retry of a delegated task, a Continue
  (ADR-0055 D17) or a fresh retry (D15), spends what is left, and no retry mints
  budget. It is carved from what the tree granted the task, its stated tokens and every
  raise (M5), less what every child of that task spent, closed ones included, and a main
  subplanner's from the user's limit and every Continue the same way. The time its attempts took comes off its clock, which a
  crash's last attempt did not record. One with nothing left of its budget is refused,
  `blocked`; one with nothing left of the user's limit asks them (M5). A provider's error is another thing, and only one layer retries it
  ([ADR-0058](0058-a-tree-holds-many-nodes-and-few-live-sessions.md) S5). The user can
  narrow or revoke at the root, and that holds for the subtree at once, by M1: a start
  under a lost grant is refused at its next check, which for a child's attempt is
  `claimRefusal` reading `control`, since a scheduler's start passes no command. Turning
  delegation off empties the root's `grantable`, so a saved child loses its grants,
  the floor with them: the floor binds `narrow`, which writes a new child, and not
  M1's reading. Nothing in the subtree starts, no new turn included, its work in flight
  finishes, and code then ends each child `blocked` with a derived report. So a lost
  `control` is no stop: nothing is cut short, as a Stop or a spent budget cuts it.

## Testing decisions

- A table test holds `rootMandate` to today: for each level, each actor and each
  `ExecutionCommandName`, the answer is what `SUPERVISOR_LEVELS` and `consent()` answered.
  It is what "a flat run does not change" means, and it stays.
- `narrow` is a property test over generated mandates and requests, for every field and
  limit, with the type's exhaustiveness behind it.
- M10 is tested on a live child: with delegation turned off nothing starts, its work in flight
  finishes, and it ends `blocked`. M1 is tested with a guard lowering an Act run.
- The ledger runs on `FakeRunnerSession` usage: a claim refused, a stop short of
  each cap, the user's limit whole for each main subplanner, their two answers, a raise,
  across a tree. `subplannerLimit.e2e.test.ts` and `subplannerLimit.tree.e2e.test.ts` hold the
  question on real repositories: twice in a row, two levels down, after a restart, and
  against every way round it a planner has. A start path added past
  `startRefusal` fails it.
- `TreeLedger.test.ts` generates histories: claims made in one step cannot together spend
  past any cap over them, and a replay of the log answers as the live ledger does, after a torn
  write too, a log from before 2026-12-28 included. `treeBudget.test.ts` runs the same on real Sessions, and `treeLedger.flatRun.test.ts`
  holds a flat run to no ledger.
- Each leak in M6 gets a test through its own path, not through the seam.

## Out of scope

- Whether tasks a supervisor adds at Act should wait for the user, which ADR-0029 left for
  #23: the root keeps its rule, since a flat run does not change.
- Budgets on a flat run, and a dollar budget.
- Scoped credentials per node (ADR-0059), and a grant that widens a runner's mode.

## Considered options

- **More autonomy deeper down (the owner's position).** Split. Freedom in how to do the work
  grows with depth; authority over what subtrees share does not, and no node gains
  capability. A deep node with a goal and little oversight is where a failure is hardest
  to see, and its report is the only thing anyone reads of it.
- **Delegation only under Act and autorun at the root.** Rejected. It would hold M4 with no
  `grantable`, at the cost of a Guarded, Watch user being unable to delegate, and of tying
  two consents ADR-0030 keeps apart: what the root planner does and what a subplanner may.
- **A person approving each child plan.** Rejected. It is Watch with extra steps, and the
  user who wanted a tree has a queue. They approve the goal and its limits at the root.
- **A second kind of node, with its own consent table.** Rejected (#112).
- **Enforcing the mandate in the prompt.** Rejected: ADR-0029's reason. A prompt is advice.
- **Budgets at the command seam.** Rejected: the scheduler's starts never reach it.
- **Dollars.** Rejected: no price table is kept in Ordewell, and a subscription has none.
- **One budget for the whole tree, carved and held back as each child opens.** Built, and
  dropped on 2026-12-28 (see History). Spending of children long finished counted, so a long
  session ended up refusing its next one; a planner had to guess a number for each child, and
  what one held back unspent another was refused; and a child out of tokens ended `blocked`
  with the user never asked. It also took a parked reserve, room taken back from children
  and a check of a plan's budgets together, none of which a cap needs.
- **Asking the user at every level that meets the limit.** Rejected: one limit is met once,
  and answers at three depths would each move the same number.
- **Letting a planner at Act answer at the user's limit.** Rejected: the limit is what the
  user leaves an unattended tree under, and a planner that lifts it leaves none.
- **`effect` in a child's grants by default under Full with autorun.** Rejected for a
  field of its own: a saved grant would have outlived the mode, and covered a rule the
  user wrote for Guarded in a child nobody named `effect` for.
- **Every script sealed as soon as the user has written an exclusion.** Rejected: one about
  `kubectl` would have stopped every push.
- **A list of the shells and spellings that could hide an excluded command.** Dropped: review
  passed it by a launcher, a git alias, an interpreter and an address with no scheme.
- **Excluding cache reads from spend.** Rejected: they are most of a long session's cost, and
  a budget that ignores them would let context grow unbounded.
- **A raise that moves one node's limit alone.** Dropped: a Continue or a fresh retry
  re-carved from the stated tokens, so a tree that granted a raise could refuse the
  attempt that would spend it, naming a budget nobody had set.
- **`research` by default on a delegated task.** Dropped at first: a harness's subagents
  pass no claim and their usage arrives afterwards, so a task that left `grants` out would
  have turned on fan-out that nothing refuses. Adopted on 2026-12-21 (see History): every
  child's prompt teaches research tasks as how it explores, so a child without the grant
  planned them and was refused, and what its subagents spend still counts against the
  child's own budget, which stops it.
- **Letting a parent allow a child's runner approval.** Rejected: it widens the mode the plan
  set (ADR-0001, ADR-0029).
- **A separate URL per role's tool list.** Dropped: the MCP specification allows lists to vary
  by authorization.
- **A list that changes as a grant changes.** Rejected: it rebuilds the prompt cache to say what
  the seam says.
- **Stopping a node as its `spent` reaches its limit.** Dropped: usage arrives after the
  call it counts, so a real run went past its grant by a call and could never have
  stopped in time. A stop at `limit` less the whole reserve was too early the other way,
  giving up work a node could pay for.
- **Allowlist mode for every child.** Dropped: it was there so that what would ask ran
  sealed, and it also refused every web search and page that a flat read-only task of
  the same session read unasked, so three research children worked without the web. The
  danger it answers is a prompt nobody would see, which refusing only what would ask
  answers as well. A web page is data at every depth, and the outbound secret check, the
  private-address guard, the exclusions and the count of web reads hold in a child as
  they do above.
- **Weighing a child's plan against its budget, refused or warned of.** Rejected, then dropped:
  one attempt's spend varies several times over, and the warning told a subplanner numbers.
- **One reserve for a node's work and its report.** Dropped: only claims left it alone, so
  a running task spent it and the node ended with its findings unreported.
- **A fixed allowance of 200,000 per session.** Dropped: over 12,660 real calls the median
  was 132,000 tokens, p90 281,000 and p99 423,000, a quarter of them over 200,000, so a
  start gate of 200,000 did not cover one p90 call and a node passed its limit by some
  360,000 per live session. Twice the largest call seen keeps the next two covered; the
  floor stays at 200,000, which the smallest delegated budget is sized from.
- **One size for a node's turns and its tasks' sessions.** Dropped: a child whose task had
  made one call of 423,000 and passed was refused its closing turn with 777,000 left, and
  ended out of budget with its work done.
- **A deadline or a default answer to a child's question.** Rejected: ADR-0053's reason.
  The checkpoint deadline of ADR-0029 is on a task's checkpoint, not on a
  subplanner's question to its parent.
- **Stopping a node as soon as its budget refuses a start.** Dropped: a node that still
  has a turn could ask for what it needs, and it would have ended `blocked` before it
  could.
- **A wall clock paused and resumed by events.** Dropped: the holds are the tree's and
  overlap, and a child that was not told of one would run out. A deadline read again as
  it runs out needs only when each hold began and when it resets.

## Consequences

- A flat run does not change, and a test says so.
- A person leaves plan approval below the root. That is the trade delegation asks for, and the
  gain in autonomy is exactly that and no more.
- A child's verdict is judged by evidence and a check, and its plan by nobody: a parent reads a
  report.
- Every actor switch in the seam gains a case, and 36 prompt lines that name the user need a
  parent's wording. Refusals name a level.
- A tree has no bound in tokens as a whole: a planner that opens many main subplanners can
  spend the limit many times over. What bounds that is what runs at once, each one's limit
  and time, and the user, who is asked by each that reaches it.
- The reserve and the size of the next call are estimates, so overshoot is bounded only as
  well as a harness reports, and a call cut off by a stop is never reported at all.

## History

- 2026-10-31 — accepted. Not yet implemented.
- 2026-10-31 — checked against the code: what the root may hand down, where the root's mandate reads its level, what the floor binds and what a revocation does to a saved child, `run_script`'s grant, a fresh retry, and the names of the types.
- 2026-10-31 — checked against the code again: what narrows is `grantable`, a delegated task's absent `grants` ask for nothing, the clock past a reset, who answers a depth-1 question at each level, and a sealed script where nothing can seal.
- 2026-10-31 — a subplanner's turns come before its carves: a parked subplanner keeps its reserve, a turn past its room takes from its children's, and a turn nothing covers ends the node `blocked`.
- 2026-10-31 — a parked subplanner's reserve funds its next turn, which spends it before room, and is kept again as it parks; what covers a turn is said.
- 2026-10-31 — implemented in part: `Mandate`, `rootMandate`, `narrow`, the seam, the paths around it and a child's tool list, on a faked child, and the delegation setting (ADR-0055 D21). Built closest to the text where it could not hold: an automatic merge and `{ kind: 'autorun' }` read their grants below the root only, since Off and Watch hold neither and a flat run does not change; `PlanChangeCheck` reads `research` too; a request names the level narrowing.
- 2026-10-31 — a subplanner's starts take the supervisor's authority as its report turns do, so a run it opens carries on rather than starting supervision afresh from a user's settings.
- 2026-10-31 — M5's ledger implemented in `TreeLedger`, rebuilt from the tree's log. Built closest to the text where it could not hold: spend is checked in `startRefusal`; a script holds nothing; an attempt's overrun takes its children's room, and a node stops at what that leaves of `limit`, not at `limit`, or its own work could spend what its children hold; ready work refused with nothing live stops the node too.
- 2026-11-01 — M10 and M5's stop implemented: a lost `control` refuses at the claim and the turn gate and lets what is in flight finish, where it had stopped it; a budget stop reaches the subtree; a Continue and a fresh retry carve what the task has left, so no retry mints budget; a child's mandate is carved as it opens and not saved; a planner that fails its restart ends the child `failed`, as M8 says, where it had read `blocked`.
- 2026-11-01 — a child runs under its mandate: `delegate` and D19's limits are held as a change is written, nobody below the root may allow a runner's request, a child's script runs sealed without `effect`, and a child that may do nothing more ends `blocked` with a derived report. Wall-clock time runs from the child's start: it does not stop yet for a usage limit.
- 2026-11-01 — M8's questions, `raiseTokens` and a child's wake on a refused start implemented, what a refused start ends in rewritten from a stop to a wake, a wall clock that stops for a tree's usage limits, and a body `effect` does not cover runs sealed. A denied runner request rides along in the next run update.
- 2026-11-01 — a subplanner's harness subagents are withheld without `research`, per runner, and its prompt names none; M7's paths reach its report; a subtree's task runners load `minimal` unless the settings file says otherwise.
- 2026-11-01 — from a real run: a claim leaves a whole share for its subplanner's next turn, an approval carries words to a child, a budget stop waits with a question, and the daemon's route, the CLI and the TUI send a raise.
- 2026-11-01 — VS Code's checkpoint card sends a raise and an answer's words, and M9's confirmation says delegation runs nothing in a container.
- 2026-11-01 — a raise is a grant to the task: M5 keeps it past its child, and M10 re-carves from the stated tokens plus every raise, less what was spent, its refusal naming that budget.
- 2026-11-01 — under the `containers` setting a child's change tasks, repairs and scripts take the container path, a sealed script with no network, and the confirmation says delegation starts no container of its own (M9).
- 2026-11-01 — from a real run: a node stops short of its limit, while what it can reach still pays for the calls on their way, where it stopped at the limit and passed it (M5).
- 2026-11-01 — from review: a child reads the effect rules above it as they stand, with `ownEffectRules` kept; a mandate's consent covers a sealed run alone; and a script past the rules fails at its start (M1, M9).
- 2026-11-02 — from an audit: `narrow` refuses a runner or model set that keeps nothing, a child's `SessionCatalog` assigns within its limits, and which of those limits a delegated task can ask for is said; a plan's budgets are held to its node's room together, not one by one, and its brief says that room.
- 2026-11-02 — a person with a child plan open may answer what that plan holds, under its subplanner's `steer`; the list stays the root's (M8, ADR-0055 D20).
- 2026-12-02 — absent is denial at the root at Act too, the root's Act supervisor may allow what the classifier allows, and a tripped wake-up rate pauses rather than ending a child ([ADR-0078](0078-act-is-the-one-delegation-dial.md)).
- 2026-12-21 — a delegated task's absent `grants` ask for `delegate`, so subplanners nest by default while depth lasts, and a written list that leaves it out withholds it; a node with no depth left holds no `delegate`, is neither offered delegation nor taught it, and a delegated task it writes is refused by its depth (M2, ADR-0055 D19). Each planner that may delegate is told its budget, its depth left, and its delegated-task and child-plan task limits.
- 2026-12-21 — a session's reserve is twice the largest call its node has seen, within a floor of 200,000 and a cap of 1,000,000, where it was 200,000 whatever the calls: at p90's 281,000 a node passed its limit (M5).
- 2026-12-21 — absent `grants` ask for `research` too (M2): a child's prompt taught research tasks while its default mandate refused them. A child whose written list leaves `research` out is taught none: no research task, example or strategy that rests on one. A delegated task's budget is at least 3,000,000 tokens, refused below that as it is written, and the planner is told what calls and change tasks cost (ADR-0055 D19).
- 2026-12-22 — from review: a turn's allowance is sized by its subplanner's own calls, where one large task call could refuse a finished child its closing turn; an ACP agent's turn total is an aggregate and sizes nothing (M5); and a child that holds `effect` is told the commands it covers and shown the push and the CI wait (M9).
- 2026-12-22 — from a live run: a question's ten minutes at Act do not run while the planner that must answer it has its own question open, and start whole once that is over (M8). A question two levels down was rejected after ten minutes while a person still had it in front of them, asked again one level up.
- 2026-12-23 — a subplanner's question has its ten minutes at Act from when the turn of the planner above that reads it runs (M8). Reproduced: with the only slot taken for 25 minutes, or that planner waiting out a usage limit, it was rejected before anyone could read it.
- 2026-12-25: M8: a question its subplanner read and left reaches the user's list from any depth (ADR-0053).
- 2026-12-25 — from the first real trial, where two of three children ended with no report after 24 and 26 million tokens: what the report needs is kept from the node's own tasks, its subplanner is told early and has one last turn, a child that ended for its budget is raised as it is continued, its plan is weighed against its budget as it is written, and a wait for budget or a place is shown (M5).
- 2026-12-25 — a child's approvals are its parent's, where they were allowlist mode whatever the parent's were (M8).
- 2026-12-25 — while the root is Full with autorun a child's scripts run as the root's do, but for the user's exclusions, and each is in the tree's log (M9); a running child's autonomy follows the root's as it changes, where a switch to Guarded had left it at Full (M1); and what still differs is one table (M11). From review: a list of excluded spellings became a list of what still runs, and a person's yes to a command stays in their own checkout (M8, M9).
- 2026-12-25 — M7, from review: tasks a subplanner adds with `edit_plan` start as its turn ends, also in a turn a run update or a research report opened, where `submit_plan` stays refused. They were approved as they landed and nothing started them. What had failed stays failed.
- 2026-12-25 — from joining M9 with what reaches a running child since: `grants` are not edited under a child parked at its question, where the edit read as though it sealed the child's scripts and held nobody (M2). A person's message, answer or stop inside a child, and a script it adds in a turn a run update opened, leave its scripts to the settings as they stand (M9).
- 2026-12-25 — a mandate no longer limits how many tasks a plan holds (M3, M4), as ADR-0055 D19 says.
- 2026-12-25 — M5: an agent that reports no tokens is charged an estimate, marked as one, where it was charged nothing and only its time bounded it; and run updates say what a plan and its children have spent.
- 2026-12-26: M10: a subplanner's retries are held by the retry limit and the identical-retry guard. The guards checked the actor `supervisor` alone, so only a child's budget had bounded them.
- 2026-12-26: M8: a surface counts under Needs you only what is left to the person.
- 2026-12-28: M3, M5, M10: the user's number is the limit of each main subplanner, whole for each and with finished ones counting for nothing, where it was one budget for all a session ever started. At the limit the user is asked, Continue or Stop here, where the child ended `blocked`; nobody else can answer. A planner's budget is optional and a cap that holds nothing back, no limit is a choice of its own, and no subplanner is told a token number. A log from before is read as it stands: a child at work keeps its own budget as its cap.
- 2026-12-28: M8: a child whose wake-up guard paused it tells its parent, and still reads a new question from below. Its parent had heard nothing for half an hour.
- 2026-12-28: M5: the calls of a goose turn before its last are charged an estimate, where only the last had counted. What Antigravity read from its cache and what Gemini CLI and xAI thought count too: a record holds them, so the limit, the shown tokens and the cost read the same numbers.
- 2026-12-29: M9: delegation is on by default (ADR-0055 D21), so its confirmation is asked only of who turns it back on.
