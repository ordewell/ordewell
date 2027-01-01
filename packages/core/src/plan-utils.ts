/**
 * Browser-safe entry point: pure plan-validation utilities with no Node or
 * AI-service dependencies. UI surfaces (the VS Code webview runs in a browser)
 * import runtime values from here instead of the main barrel, which bundles the
 * Gemini/OpenAI services and their `fs`/`child_process` imports.
 */
export { canSetDependencies, dependencyCandidates, dependentsOf } from './services/PlanTree';
// Whether a stopped run left Resume run anything (ADR-0081), by the rule every surface offers it by.
export { resumeOwed } from './services/resumeRun';
// A task a restart cut reads as interrupted on every surface (ADR-0081).
export { isInterrupted, isInterruptedWait, statusName } from './models/cutReasons';
export { summarizeToolCall } from './services/researchStepSummary';
// Who is connected, and the machine an action came from (ADR-0084 M9), worded alike on every surface.
export { controlledFrom, DISCONNECT_NOTE, DISCONNECTED_CLOSE_CODE, shownMachine, type ConnectedMachine, type MachineIdentity, type MachineLabel } from './models/Machine';
// A daemon refusal flattened once, so the desktop renderer reads it as the CLI does.
export { DaemonRefusal, refusalOf } from './utils/daemonRefusal';
// Which agent tools write a file, so a surface's summary of a run of calls
// counts an edit the way a row's diff is decided.
export { isFileEditTool } from './services/harness/agentTools';
export { beforeOpenTurn, truncateCheckpointSummary, CHECKPOINT_TRUNCATE_LENGTH, IDLE_ACTIVITY, everyTaskPassed } from './services/SessionMessage';
// The first-run feedback notice's words and links (ADR-0075), which a renderer draws.
export { FIRST_RUN_FEEDBACK, SHARE_HINT, FEEDBACK_DISCUSSION_URL, REPOSITORY_URL, type FeedbackAction } from './services/feedbackNotice';
export { capConflictFiles } from './services/conflictFiles';
// Which changed files agents load when they start (ADR-0028), so a list of changes marks them.
export { isAgentSettingsPath } from './services/repositoryRunnerConfig';
// What the planner's decision record still holds (ADR-0067): a surface shows it without the closed entries, or marks each with what closed it.
export { live as standingRecord, successors as recordSuccessors } from './services/decisionRecord';
export { describeMergeResult, mergeOutcome, blockNotice, blockNotices, repairedLanded, repairedNotice } from './services/mergeResultNotice';
export { exampleGoalsFor } from './services/exampleGoals';
export { awaitsMerge, interruptedFacts, lastGoalFacts, lastGoalState, NOT_MERGED, type LastGoalState } from './services/lastGoalWords';
export { describeIsolationPreview } from './services/isolationPreviewText';
export { EXAMPLES_LEAD, unaskedNotice, uncommittedNotice } from './services/firstScreenText';
export { bytesWord, deletedWords, freedWords, leftoversNotice, TRIM_AFTER_DAYS, TRIMMED_LOGS_NOTE, trimmedWords } from './services/leftoverWords';
export type { IsolationPreviewNotice } from './services/isolationPreviewText';
export { checkoutRule, handoffBaseLine, handoffBranchName, isRepoGroup, mergeBesideOpsConfirmation, mergePastChecksConfirmation, mergeTarget, repoBaseLine, repoResultLines, reposWithWork } from './services/mergeWording';
export type { HandoffForkRepo } from './services/mergeWording';
export { blockingFailures, repeatingChecks, planBlocks, type BlockingSubject, type PlanBlocks } from './services/blocking';
// "*" in a dependency list (ADR-0077), read and named the way core reads it.
export { AFTER_ALL, AFTER_ALL_TEXT, afterAllReader, resolveAfterAll, waitsOnAll, type AfterAllSubject } from './services/AfterAll';
// What the Parallel limit counts, in the words every surface uses (ADR-0059 L1).
export { parallelHint } from './services/runSettingsText';
export { perTokenLine, perTokenRunners, SUBPLANNER_NOTE_KEEP, SUBPLANNER_NOTE_OFF, SUBPLANNER_NOTE_TITLE, SUBPLANNER_OFF_TEXT, SUBPLANNER_OFF_TITLE, subplannerNoteAbout, subplannerNoteText, type BilledRunner } from './services/subplannerNote';
// What a loop's rows say (ADR-0045) is read the way the scheduler reads it.
export { betweenRounds, outOfRounds, loopRoundOf, checkOf, loopRemovalRefusal, type TaskLoop } from './models/Loop';
// A checkpoint's answer and its refusal, built once for the webview hosts and the daemon (ADR-0063 H7).
export { checkpointCommand, checkpointNotWaiting } from './services/checkpointAnswer';
export { LIMIT_OPTIONS } from './services/limitQuestion';
export { tokensUsed, type TokensUsed } from './models/Delegation';
export { subplannerLimit } from './services/runSettingsDefaults';
export type { TokenLimit } from './models/TokenLimit';
// The run settings' own defaults, for a surface that restores them; pure, so a renderer may read them.
export { DEFAULT_AUTONOMOUS_MODE, DEFAULT_SUPERVISOR_RETRY_LIMIT, DEFAULT_WAKE_UP_READ_BUDGET, MAX_LOG_CLEANUP_DAYS, MAX_SESSION_DELETION_DAYS, MIN_LOG_CLEANUP_DAYS, MIN_SESSION_DELETION_DAYS, RUN_SETTINGS_DEFAULTS, DEPTH_LIMIT, SUGGESTED_SESSION_DELETION_DAYS, type GlobalRunSettings } from './services/runSettingsDefaults';
export { DEFAULT_MAX_PARALLEL } from './utils/maxParallel';
export { ACT_RISK, AUTORUN_RISK, DELEGATION_NETWORK_RISK, DELEGATION_RISK, containersOffered, PLANNED_WITH_LABEL, TASK_CONNECTORS_HINT, TASK_CONNECTORS_LABEL, SUBPLANNER_APPLIES, SUBPLANNER_CHILD, SUBPLANNER_PENDING, SUBPLANNER_PENDING_HINT, SUBPLANNER_SCOPE, SUPERVISOR_LEVEL_LABEL, supervisorPausedLine, parseCount, plural, rememberDelegationBudget, turnSubplannersOn, CHANGE_LIMIT, LIMIT_LABEL, LIMIT_UNIT, NO_LIMIT, limitField, limitHint, limitLine, limitWarning, readLimit, SUGGESTED_LIMIT } from './services/runSettingsText';
export { CHILD_PLAN_ENDED, CHILD_PLAN_NOT_OPEN } from './services/childPlanText';
// The empty planner composer's tips (#137), one table for both planner chats.
export { answersPlanner, COMPOSER_TIPS, composerPrompt, composerTip, planDrafted, REPLY_TO_PLANNER, type ComposerMoment, type ComposerTip } from './services/composerTips';
// The shared conversation view (#51) is pure too, so every surface — a webview
// included — draws from the same reducer.
export * from './conversation';
// The task row view is pure for the same reason: the webview draws a task card
// from the facts the TUI paints its plan row from.
export * from './taskRow';
// A handoff's own wording (ADR-0047), shared by both task views so a severity
// and a reference read the same wherever they are drawn.
export { SEVERITY_LABEL, severityLabel, worstSeverity, handoffReferenceText, heldWords, changeText, patchLinesText } from './models/Handoff';
export { onOneLine } from './models/lineBreaks';
export type { FindingSeverity, HandoffArtifact, HandoffChange, HandoffDigest, HandoffEvidence, HandoffFinding, StoredHandoff } from './models/Handoff';
export { taskOrderLabel, taskRef, taskRefOf, titledTaskRef, titledTaskRefOf, resolveTaskRef, resolveUserTaskRef } from './services/TaskRefs';
export type { RefTask } from './services/TaskRefs';
export { goneTaskText } from './services/TaskNumbers';
export type { TaskNumbers } from './services/TaskNumbers';
// The one runner default, shared with the webview so its initial state cannot
// drift from the plans the host builds.
export { DEFAULT_RUNNERS, pausedOnLimit } from './models/Task';
// The runner catalog is pure, so a renderer can list every agent, its name and
// its install page without the manifests' Node-only readers.
export { RUNNER_CATALOG, RUNNER_IDS, RUNNER_LABELS, RUNNER_INSTALL_DOCS, type RunnerCatalogEntry } from './services/runnerCatalog';
export { ACCOUNT_ID, accountIdFor, accountRunnerId, accountRunnerLabel, baseRunnerOf, isAccountRunnerId, splitRunnerId, type RunnerAccountRef } from './services/runnerAccountIds';
export { describeRefusedPlannerModel, NO_PLANNER_MODEL, plannerCandidates, plannerCatalogOf, plannerModelRefusal, plannerModels, typedPlannerModelId, typedRunnerModelId, unlistedPicks, plannerModelName, type PlannerCandidates, type PlannerCandidateSources, type PlannerRunnerModel, type PlannerVendorOption } from './services/plannerModels';
export { builtinPlannerBackends, withAccountPlanners, plannerKeyNeeded, HARNESS_PLANNER_REASON, HARNESS_PLANNER_UNAVAILABLE_REASON, type PlannerBackendEntry, type PlannerUsability } from './services/plannerBackends';
// The model a task's log last served, for ui's TaskLogViewHost, which the
// desktop renderer runs as the extension does: its account limits are that model's.
export { lastServedModel } from './models/TaskLog';
// A script task's body as its card and the approval card show it (ADR-0035).
export { scriptTaskLine, scriptTaskText } from './models/ScriptTask';
// The VS Code webview words a signed-out agent from the verdict it is handed (ADR-0052).
export { describeLoginStillBlocked, describeRunnerSignIn, describeSignIn, describeSignInLead, describeSignInWays, setsUpKey, signInAction, signInOfVerdict, TERMINAL_UI_SIGN_IN, type RunnerSignIn, type SignInSyntax } from './services/signInHint';
// The one sign-in wait and its words, which the desktop renderer runs as the other hosts do (ADR-0052).
export { describeSignInOutcome, loginEndOf, SIGN_IN_POLL_MS, SIGN_IN_TIMEOUT_MS, waitForSignIn, type LoginEnd, type SignInOutcome, type SignInVerdict, type SignInWaitPort, type SignInWords } from './services/signInWait';
// The one readiness-to-choice rule (ADR-0052), for a webview's planner and runner pickers.
export { noModelListMessage, orderByChoice, runnerChoice, runnerChoiceRefusal, runnerEntryChoice, runnerEntryReadiness, runnerReadiness, type RunnerChoice, type RunnerReadiness, type RunnerReadinessFields, type RunnerRecoveryKind } from './services/runnerChoice';
export { daemonWaitLine, daemonStillWaitingLine, DAEMON_STILL_WAITING_MS, DETECTING_AGENTS, DETECTING_AGENTS_DETAIL } from './services/startupWait';
// A catalog still being listed is read again until its slow runners answer: the one reader of it for every surface.
export { CATALOG_POLL_MS, followPendingModels } from './services/catalogFollow';
// The vendors' labels and key variables, pure data a webview may hold: the key entry names the vendor it is for.
export { VENDORS, PROVIDER_PRIORITY, endpointUrlProblem, hasModelList, vendorHasNoModelList, type ProviderRegistration } from './services/apiProviders';
export { AGENT_DEFAULT_MODEL, agentInstallChoices, describeUnusedPlanningKey, NEEDS_AGENT_OR_KEY, type AgentInstallChoice } from './services/plannerNotices';
// The built-in runner is one runner per provider, under the provider's id and name (ADR-0070): a surface
// tells such a runner from a coding agent here, and never offers it as a harness planner or a Log in.
export { PROVIDER_RUNNER_IDS, isProviderRunner, runnerHasNoModelList, providerRunnerLabel, providerRunnerLoginNote, providerRunnerNamed, configuredProviderRunners } from './services/providerRunners';
// The run view is pure too: a surface seeds its state from the one empty run
// rather than re-declaring the shape, and a host in a renderer folds it the same way.
export { EMPTY_RUN, reduceRun } from './services/runView';
// A session read in parts, put together by a client as the daemon took it apart.
export { entryStart, fillTask, joinConversation, outlineTask, planRows, readPlanPart, type PlanReading } from './services/sessionParts';

export * from './models/Usage';
// An account's limits are worded once too, for the planner footer and each task log alike.
export * from './models/AccountLimits';

export { walkPlan, taskPlacement, subtreeIds } from './services/PlanTree';
export type { TreeTask, TaskPlacement } from './services/PlanTree';
export { rejoinPlanTree } from './models/Task';

// The one rule for the effort a model change keeps, so a surface's model
// picker lands where core's resolver would.
export { clampThinkingEffort } from './services/ModelAllowlistResolver';
// The order a session's stamped broadcasts arrive in (ADR-0017), read the same by the TUI and the desktop.
export { StreamOrder, stampOf, type Placement } from './utils/streamOrder';
// Following a daemon socket behind a REST read, and when to follow it again, one way for every surface.
export { DaemonStream, type ConnectedFrame, type DaemonFrame } from './utils/daemonStream';
export { planEditChain } from './utils/planEditChain';
export { ReconnectBackoff } from './utils/reconnectBackoff';
// The Sessions list's order with the pins laid over it, the same on every surface.
export { pinnedFirst } from './utils/pinnedFirst';
// The daemon's routes, from which the desktop derives the allowlist its renderer calls through (ADR-0063 H4).
export { DAEMON_ROUTES, type DaemonRoute, type DaemonRouteId, type HttpMethod, type PhoneAccess, type RouteBody, type RouteResponse, type RouteSpec } from './daemonRoutes';
// *Control from another machine* and the setup helper's steps (ADR-0084 M12, M13), which a renderer draws.
export { otherMachineGuide, remoteControlGuide, sshOsOf, type GuideLine, type GuideSection, type RemoteGuideInput } from './remote/controlGuide';
// The phones list and the pairing code a renderer draws (ADR-0088).
export { IPHONE_APP_URL, REMOTE_ACCESS_REFUSAL, REMOTE_ACCESS_WORDS, lastSeenWords, remoteAccessWords } from './remote/phoneWords';
export { RELAY_LIMITS } from './remote/relay/codec';
export { groupTypedCode } from './remote/relay/typedCode';
export { qrCode } from './utils/qrCode';
// A folder on another machine is read by its path's own shape, drive letters and backslashes included.
export { isWindowsPath, onMachine, remoteBasename, remoteJoin, remoteParent } from './remote/paths';
// The attachment contract and its caps, so a renderer checks a file the way the daemon does before it sends it.
export * from './models/Attachment';
export * from './telemetry/otlp';
