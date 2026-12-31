import { traceEnv } from '@ordewell/core/plan-utils';
import { execSync } from 'child_process';
import {
  clipboardCopyCommand, getProviderMeta, isApiProvider, isCliProvider, isUserMessage, plannerKeyNeeded, runnerForProvider, describeRefusedPlannerModel, mergeOutcome, confirmedOverride, newTaskFields, taskActionCommand, TERMINAL_UI_COMMANDS, type HasBinFn, type SerializedConversationMessage, type SurfacePlan,
  type PlannerModelRecall,
  type Attachment, type ModelsResponse, type RunnersResponse, type SettingsUpdateResponse, type AccountsResponse,
} from '@ordewell/core';
import { describeConnectionRefused, isConnectionRefused } from '../daemon';
import { RequestTimeoutError, UnreadableResponseError, deliveryOf, type ApiClient } from '../apiClient';
import { beforeOpenTurn, followPendingModels, DaemonRefusal, describeSignInOutcome, planEditChain, runnerEntryReadiness, TRIMMED_LOGS_NOTE, waitForSignIn, type LoginEnd, type SignInVerdict } from '@ordewell/core';
import { normalizeCatalog, type Catalog } from '../catalog';
import { plannerSwitchRecall, uninstalledPlannerRefusal } from '../plannerModelSwitch';
import { resolveDeleteId, SESSION_PREFIX } from '../utils/sessionDelete';
import type { Action, Effect } from './reducer';
import { answerWords, type ChatRestored, type MergeYes } from './reducers/shared';
import type { PickedPlanner, SessionView } from './state';
import { pickOf, type PickEffect } from './reducers/plannerPick';
import { changesOf, type RunnerChange } from './reducers/runnerPick';
import { closeChildLink, openChildLink, sessionLink, shownSession } from './sessionLink';
import { FIRST_RUN_FEEDBACK_LINE } from './firstRunFeedback';
import { CLIPBOARD_IMAGE_NAME, droppedPaths, hostClipboardHelpers, keptFile, readClipboardImage, takeDroppedFile, takeFile, type ClipboardHelpers, type ComposerFile, type TakenFile } from './attachFiles';
import { SHARE_HINT } from '@ordewell/core';
import { OWES_RESUME_NOTE, owesResume, resumeRunLines } from '../resumeRunView';

/**
 * The slice of the daemon client the TUI needs. Derived from `ApiClient` rather
 * than restated, so a response type is declared once (the daemon contract) and
 * a test double is checked against what the client really returns.
 */
export type OrdewellApi = Pick<ApiClient,
  | 'startConversation' | 'sendConversationMessage' | 'uploadAttachment' | 'forceSendPlannerMessage' | 'queuePlannerMessage' | 'unqueuePlannerMessage' | 'executePlan' | 'stopExecution' | 'resumeRun' | 'cancelPlanning'
  | 'execute' | 'cancelPlannerResend' | 'retryPlannerCompaction'
  | 'getTaskLogAttempts' | 'getTaskLog'
  | 'invokeTaskCommand' | 'answerEscalation' | 'approveTaskCheckpoint' | 'rejectTaskCheckpoint'
  | 'addTask' | 'updateTask' | 'removeTask'
  | 'getSessions' | 'getSession' | 'adoptSession' | 'deleteSession' | 'closeSession' | 'recordSessionOpen'
  | 'getSessionPins' | 'pinSession' | 'unpinSession'
  | 'getIsolationPreview' | 'getLastGoal' | 'revertPreview'
  | 'forkConversation' | 'rewindTargets' | 'rewindConversation' | 'compactConversation'
  | 'reviewRunDiff' | 'mergeRun' | 'discardRun' | 'cleanupRun' | 'continueFromLastCommit' | 'continueWithoutIsolation' | 'resolveConflictAsTask'
  | 'getSettings' | 'updateSettings' | 'updateRunSettings'
  | 'getRunners' | 'setRunnerEnabled' | 'getModels'
  | 'listAccounts' | 'addAccount' | 'renameAccount' | 'removeAccount' | 'accountLogin'
  | 'respondToApproval' | 'followSession' | 'disconnectMachine'
  | 'listChildren' | 'getChild' | 'getPlanTree' | 'getChildTaskLogAttempts' | 'getChildTaskLog' | 'messageChild' | 'messageChildTask' | 'answerChildCheckpoint' | 'stopChildTask' | 'followChild'
>;

export interface EffectDeps {
  api: OrdewellApi;
  workspace: string;
  /** The local daemon's port. */
  port: number;
  dispatch(action: Action): void;
  newSessionId(): string;
  /** Persists to the resolved `.env` and to `process.env`, as the daemon read it: an empty credential is taken out of both. */
  setEnvVar(key: string, value: string): void;
  /** Saves Full or Guarded in the user's settings (ADR-0030); `overridden` when the environment decides it anyway. */
  saveAutonomy(enabled: boolean): { overridden: boolean } | Promise<{ overridden: boolean }>;
  /**
   * Brings the daemon back after it has gone away, resolving to whether it is
   * now answering. The TUI outlives its daemon in every direction — the daemon
   * can crash, another client can `ordewell stop --server`, a rebuild can be
   * followed by a manual restart — and `ensureDaemonOwned` runs once, at
   * launch. Without this the session is dead from the first refused connection
   * onward, with no way back short of quitting.
   */
  reviveDaemon(): Promise<boolean>;
  /** In place of the local wording, where the daemon is on another machine (ADR-0084): why none answers, and what a revival did. */
  lost?: { unreachable(): string; revived: string };
  /** Hands the mouse to the app (wheel events) or back to the terminal (drag-select). */
  setMouseCapture(enabled: boolean): void;
  /**
   * Which binaries this host has — `clipboardCopyCommand`'s feature probe.
   * Injected only so a test can drive both the found and the missing branch;
   * the runtime leaves it out and takes core's `which`/`where` default.
   */
  hasBin?: HasBinFn;
  /** Runs `command` with `text` on its stdin. Injected for the same reason. */
  pipeToClipboard?(command: string, text: string): void;
  /**
   * Hands the terminal to a coding agent's own login command and resolves
   * with how the child ended; rejects when it could not start. `env` goes over
   * the workspace's variables: an account's sign-in folder (ADR-0082).
   * Injected so no test starts a real agent.
   */
  login(command: readonly string[], env?: Record<string, string>): Promise<LoginEnd>;
  /** `runner`'s login where it is run, when that is not the command the daemon names for this computer. */
  loginArgv?(runner: string): readonly string[] | undefined;
  /** Writes raw bytes to the terminal — the OSC 52 fallback's only route out. */
  writeTerminal(data: string): void;
  exit(): void;
  /** Whether quitting now would stop a run (ADR-0084 M7). Absent, none would. */
  hasLiveRun?(): Promise<boolean>;
  /**
   * `/update` (ADR-0048): `plan` says what would update this copy, `run` gives
   * the terminal to it and never hands it back, since the process exits with
   * the update's status. Absent where nothing should update, as in a test.
   */
  update?: {
    plan(): UpdatePlanView;
    run(): Promise<void>;
  };
  /**
   * Whether this machine still owes the first-run feedback notice, claiming it
   * if so (core's `claimFirstRunFeedback`, ADR-0075). Absent, it never shows.
   */
  claimFirstRunFeedback?(): boolean;
  /** Whether `workspace` still owes the hint to `ordewell report` after a merge, claiming it if so (core's `claimShareHint`). Absent, it never shows. */
  claimShareHint?(workspace: string): boolean;
  /** Whether this computer still owes the note on subplanners for `runners`, claiming it if so (ADR-0055 D22). Absent, it never shows. */
  claimSubplannerNote?(runners: string[]): Promise<boolean>;
  /** Opens `url` in the person's browser, resolving to whether one could be started. Absent, none can. */
  openLink?(url: string): Promise<boolean>;
  /**
   * Starts hearing the workspace's pins and opens change, whoever wrote them,
   * as `sessionsChanged`; asked each time the session list is read. Absent
   * (a TUI on another machine), only a session's socket says so.
   */
  followSessionList?(): void;
  /**
   * Told after each session list read that succeeded. A TUI on another
   * machine has no files to watch here, and with no session's socket open
   * nothing tells it of a pin made elsewhere: it reads an open picker's list
   * again a little later (sessionListFollow's pollSessionList).
   */
  sessionListRead?(): void;
  /** How a paste reads the system clipboard's image; this host's helpers when absent. Injected so no test reads the real clipboard. */
  clipboard?: ClipboardHelpers;
}

type UpdatePlanView = Extract<Action, { type: 'updatePlanned' }>['plan'];

/**
 * Performs one effect and feeds results back as actions. Every path is
 * caught: a daemon hiccup becomes an error turn in the transcript, never an
 * unhandled rejection that tears down the raw-mode terminal.
 *
 * Conversation turns need no client-side queue: the reducer only routes a
 * prompt to `sendMessage` when no planner turn is in flight (see
 * `drainQueue`/`submit`), so turn serialization is decided at the source and
 * the daemon's first-turn registration race never comes up.
 */
export async function runEffect(effect: Effect, deps: EffectDeps): Promise<void> {
  // An opening turn's session is minted before the first attempt, so its
  // failure can name it, and a revived daemon's retry opens the same one.
  const performed: Performed = effect.type === 'startConversation' ? { ...effect, sessionId: effect.sessionId ?? deps.newSessionId() } : effect;
  const opening = performed.type === 'startConversation' ? performed : null;
  const turn = isPlannerTurn(effect);
  // The user may have loaded another session while the turn ran; its failure
  // must not end that one's turn or drain that one's queue.
  const turnSession = turn && 'sessionId' in performed ? { sessionId: performed.sessionId } : {};
  const fail = (action: Extract<Action, { type: 'failed' }>): void => deps.dispatch(turn ? { ...action, turn, ...turnSession } : action);
  try {
    await perform(performed, deps);
  } catch (err) {
    if (!isConnectionRefused(err)) {
      fail({ ...failedFrom(err), ...unsentBy(effect, err) });
      return;
    }

    // Refused at the handshake means the request never reached a server, so
    // replaying it cannot be a second execution — which is the whole reason
    // only this one errno is retried. See `isConnectionRefused`. An opening
    // that carries its session is already the retry after a revive.
    let revived = false;
    if (effect.type !== 'startConversation' || effect.sessionId === undefined) {
      try {
        revived = await deps.reviveDaemon();
      } catch {
        revived = false;
      }
    }

    if (!revived) {
      // A refused opening kept its session for the retry; with none coming,
      // nothing holds it, so it is let go as any refused opening is.
      if (opening) deps.dispatch({ type: 'sessionCleared', sessionId: opening.sessionId, unreached: true });
      // Its files reached no server either: the composer has them again.
      const files = (effect.type === 'startConversation' || effect.type === 'sendMessage') && effect.files?.length ? { unsentFiles: effect.files } : {};
      fail({ type: 'failed', message: unreachable(deps), ...files });
      // The welcome is not any session: its run settings are the file's again
      // (ADR-0030). Read after the failure is shown, so a daemon that never
      // answers cannot hold the welcome in planning.
      if (opening) await reloadSession(deps);
      return;
    }

    if (opening) {
      // The user may have loaded, forked or started another session while the
      // daemon came back. Whether this opening is still the one on screen is
      // the reducer's to say: a retry from here would take that one over.
      deps.dispatch({ type: 'daemonReconnected' });
      deps.dispatch({ type: 'openingRevived', sessionId: opening.sessionId, goal: opening.goal, ...(opening.files?.length ? { files: opening.files } : {}) });
      return;
    }

    deps.dispatch({ type: 'notice', message: deps.lost?.revived ?? 'The server had stopped; started a new one and retried.' });
    // A replacement daemon may serve a different workspace configuration, so
    // the welcome's repository read starts again instead of outliving it. A
    // refresh or loadScope about to be retried asks for it anyway.
    if (effect.type !== 'loadIsolationPreview' && effect.type !== 'refresh' && effect.type !== 'loadScope') {
      deps.dispatch({ type: 'daemonReconnected' });
    }
    try {
      await perform(performed, deps);
    } catch (retryErr) {
      // A fresh daemon holds no sessions, so the retry of anything
      // session-scoped legitimately 404s. Say which of the two happened.
      fail(isConnectionRefused(retryErr) ? { type: 'failed', message: unreachable(deps) } : failedFrom(retryErr));
    }
  }
}

const unreachable = (deps: EffectDeps): string => deps.lost?.unreachable() ?? describeConnectionRefused(deps.port);

/**
 * A message's files, kept in its session through the daemon's upload route,
 * as the references the message names them by: the argument to spread after
 * the message's own, none for no files. Uploaded as the message goes, since
 * an opening's session is only minted then; a file the daemon refuses fails
 * the send, as the message's own refusal would.
 */
async function uploaded(deps: EffectDeps, sessionId: string, files: readonly ComposerFile[] | undefined): Promise<[Attachment[]] | []> {
  if (!files?.length) return [];
  const kept: Attachment[] = [];
  // One given back to the composer is the session's already: it goes as it is.
  for (const file of files) kept.push('kept' in file ? file.kept : await deps.api.uploadAttachment(sessionId, { name: file.name, mime: file.mime, data: file.data }));
  return [kept];
}

/** What a paste took, as the action that puts it on the composer. */
function filesTaken(taken: readonly TakenFile[]): Extract<Action, { type: 'filesTaken' }> {
  return {
    type: 'filesTaken',
    files: taken.flatMap((t) => ('file' in t ? [t.file] : [])),
    refused: taken.flatMap((t) => ('refused' in t ? [t.refused] : [])),
  };
}

/** An effect as `perform` runs it: an opening turn carries the session `runEffect` minted for it. */
type Performed = Exclude<Effect, { type: 'startConversation' }> | (Extract<Effect, { type: 'startConversation' }> & { sessionId: string });

/** The effects that are a planner turn: their failure is the turn's, and ends it. */
function isPlannerTurn(effect: Effect): boolean {
  return effect.type === 'startConversation' || effect.type === 'sendMessage'
    || effect.type === 'forceSendPlannerMessage' || effect.type === 'compactConversation' || effect.type === 'retryPlannerCompaction';
}

/**
 * Loading a session adopts it, so a 404 here means the daemon dropped it — a
 * restart, or another surface deleted it. Reloading re-adopts one that is still
 * saved; say so rather than passing the daemon's bare wording through.
 */
function explain(err: unknown): string {
  if (err instanceof DaemonRefusal && err.code === 'session_not_found') {
    return 'This server is no longer holding that session: it was deleted, or the server restarted. Reload it with /sessions if it is still listed.';
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Whether the daemon still holds the session an opening that failed was for:
 * it does once the goal was admitted and the first turn started. A refusal
 * before that (planner_not_ready) never leaves one, and a session the daemon
 * cannot be asked about is let go, as before.
 */
async function daemonKeeps(deps: EffectDeps, sessionId: string, err: unknown): Promise<boolean> {
  if (err instanceof DaemonRefusal && err.code === 'planner_not_ready') return false;
  try {
    await deps.api.getSession(sessionId, deps.workspace);
    return true;
  } catch {
    return false;
  }
}

/**
 * The user's message a refusal before any planner turn started (409
 * planner_not_ready) kept from being sent: nothing reached the planner, so the
 * composer gets it back. A turn that started and then failed was sent, and
 * keeps its place in the transcript.
 */
function unsentBy(effect: Effect, err: unknown): { unsent?: string; unsentFiles?: readonly ComposerFile[] } {
  if (!(err instanceof DaemonRefusal) || err.code !== 'planner_not_ready') return {};
  const files = (effect.type === 'startConversation' || effect.type === 'sendMessage') && effect.files ? { unsentFiles: effect.files } : {};
  if (effect.type === 'startConversation') return { unsent: effect.goal, ...files };
  if (effect.type === 'sendMessage') return { unsent: effect.message, ...files };
  return {};
}

/** Why an answer has no effect to show: `never` only when it never arrived; the daemon's word, or that it may have been taken, otherwise. */
function undelivered(err: unknown, never: string): string {
  return deliveryOf(err) === 'refused' ? never : explain(err);
}

/** The failure a rejected call becomes, carrying the daemon's reason when it gave one. */
function failedFrom(err: unknown): Extract<Action, { type: 'failed' }> {
  const code = err instanceof DaemonRefusal ? err.code : undefined;
  return { type: 'failed', message: explain(err), ...(code ? { code } : {}) };
}

/**
 * Write settings to `.env` only once the daemon has accepted them.
 *
 * The reverse order looks harmless and is not: `.env` is the disk, and a
 * refused connection left it holding a choice that neither the daemon nor the
 * on-screen state ever saw. A planner switch writes `ORCHESTRATOR_MODEL` and
 * `ORDEWELL_PLANNER_EFFORT` in the same breath as `AI_PROVIDER` — whatever the
 * daemon resolved them to — so a failed half-write would have persisted a
 * provider with a model from the backend it just left, and the next daemon
 * started from that file, silently, with the TUI still showing the old planner.
 */
function persistAfterDaemon(deps: EffectDeps, env: Record<string, string>): void {
  for (const [key, value] of Object.entries(env)) deps.setEnvVar(key, value);
}

/** Names which of the three model outcomes a planner switch landed on — one line, into the chat pane. */
function plannerModelNotice(recall: PlannerModelRecall): string {
  if (recall.refused) return `${describeRefusedPlannerModel(recall.model, recall.refused)} Pick another with /planner.`;
  switch (recall.source) {
    case 'remembered':
      return `Restored ${recall.model}.`;
    case 'catalog-default':
      return `Using its default model, ${recall.model}. Pick another with /planner.`;
    case 'none':
      return 'Pick a model with /planner.';
  }
}

async function perform(effect: Performed, deps: EffectDeps): Promise<void> {
  const { api, dispatch, workspace } = deps;

  switch (effect.type) {
    case 'startConversation': {
      const { sessionId } = effect;
      dispatch({ type: 'sessionStarted', sessionId, goal: effect.goal });
      try {
        await converse(deps, sessionId, async () => {
          const files = await uploaded(deps, sessionId, effect.files);
          if (effect.enabledRunners) return api.startConversation(sessionId, effect.goal, undefined, workspace, files[0], effect.planner, effect.enabledRunners);
          return effect.planner
            ? api.startConversation(sessionId, effect.goal, undefined, workspace, files[0], effect.planner)
            : api.startConversation(sessionId, effect.goal, undefined, workspace, ...files);
        }, true);
      } catch (err) {
        // The daemon registers a session before the opening turn runs, so a
        // stopped one — by a force send, whose forced turn carries on — leaves
        // a session the next reply belongs to.
        if (err instanceof DaemonRefusal && err.code === 'planner_turn_stopped') {
          dispatch({ type: 'runnerPickTaken', sessionId });
          await reloadSession(deps, sessionId);
          throw err;
        }
        // Refused, it reached no server: the session stays on screen for a
        // revived daemon's retry, so a session loaded meanwhile replaces it,
        // and the retry can tell (`openingRevived`). `runEffect` lets it go
        // when no retry comes.
        if (isConnectionRefused(err)) {
          sessionLink(deps, sessionId).close();
          throw err;
        }
        // A first turn that started and then failed was sent: the daemon saved
        // the session as it admitted the goal and keeps it, goal and failure,
        // for the next message to continue.
        if (await daemonKeeps(deps, sessionId, err)) {
          dispatch({ type: 'runnerPickTaken', sessionId });
          await reloadSession(deps, sessionId);
          throw err;
        }
        // What reaches here is a refusal before any turn (the planner not
        // ready, no runner enabled), or a request that never went out for
        // another reason (a lost reply is settled inside `converse`, the
        // session kept). Neither leaves a conversation a reply could continue,
        // so the id is let go: keeping it would 404 every following message.
        sessionLink(deps, sessionId).close();
        dispatch({ type: 'sessionCleared', sessionId });
        // The welcome is not any session: its run settings are the file's again (ADR-0030).
        await reloadSession(deps);
        throw err;
      }
      // Outside the block above: a settings read that fails must not take a
      // session that opened. The session holds its own run settings, seeded from
      // the file as it stood when the daemon opened it (ADR-0030).
      dispatch({ type: 'runnerPickTaken', sessionId });
      await reloadSettings(deps, sessionId);
      return;
    }

    // The stream said a turn whose reply was lost has ended: read it back.
    case 'reconcileTurn':
      await readBackSession(deps, effect.sessionId, { opening: false, turnEnded: true });
      return;

    case 'resyncConversation':
      await resyncConversation(deps, effect.sessionId);
      return;

    case 'sendMessage':
      await converse(deps, effect.sessionId, async () => api.sendConversationMessage(effect.sessionId, effect.message, ...await uploaded(deps, effect.sessionId, effect.files)));
      return;

    // Send now in the planner chat (ADR-0023, F5): the daemon stops the turn
    // in flight and answers the forced prompt in the turn that replaces it,
    // ahead of the queue; its reply settles here like any turn's.
    case 'forceSendPlannerMessage':
      await converse(deps, effect.sessionId, async () => {
        const [attachments] = await uploaded(deps, effect.sessionId, effect.files);
        const options = { ...(effect.queued ? { queued: true } : {}), ...(attachments ? { attachments } : {}) };
        return api.forceSendPlannerMessage(effect.sessionId, effect.message, ...(Object.keys(options).length > 0 ? [options] : []));
      });
      return;

    case 'queuePrompt':
      try {
        // Listening first, so the queue's own word on it is not missed.
        await sessionLink(deps, effect.sessionId).ensure();
        await api.queuePlannerMessage(effect.sessionId, effect.message, ...await uploaded(deps, effect.sessionId, effect.files));
      } catch (err) {
        dispatch({ type: 'promptsReturned', sessionId: effect.sessionId, texts: [effect.message], ...(effect.files ? { files: effect.files } : {}) });
        throw err;
      }
      return;

    case 'pasteClipboardImage': {
      const image = await readClipboardImage(deps.clipboard ?? hostClipboardHelpers());
      dispatch(filesTaken('bytes' in image ? [takeFile(image.bytes, CLIPBOARD_IMAGE_NAME)] : [{ refused: image.message }]));
      return;
    }

    // The paths are the terminal's, dragged from this machine, whichever machine the daemon is on.
    case 'attachDropped': {
      const paths = droppedPaths(effect.text, { cwd: process.cwd(), platform: process.platform });
      dispatch(paths.length > 0 ? filesTaken(paths.map(takeDroppedFile)) : { type: 'filesTaken', files: [], refused: [], text: effect.text });
      return;
    }

    case 'unqueuePrompt': {
      // A turn that took it meanwhile already has it: nothing comes back then.
      const { removed, text, attachments } = await api.unqueuePlannerMessage(effect.sessionId, effect.id);
      if (removed && text !== undefined) {
        dispatch({ type: 'promptTakenBack', sessionId: effect.sessionId, text, ...(attachments?.length ? { files: attachments.map(keptFile) } : {}) });
      }
      return;
    }

    case 'execute':
      await withRun(deps, effect.sessionId, () => api.executePlan(effect.sessionId));
      return;

    // The seam keeps its own line of a Stop in the timeline and the stream
    // announces the run's end, so this adds none (ADR-0029).
    case 'stopExecution':
      await api.stopExecution(effect.sessionId);
      return;

    // Listening first, so the run it starts is shown from its first task. No
    // wait on the run, as Execute has: a resume that only landed work starts none.
    case 'resumeRun': {
      await sessionLink(deps, effect.sessionId).ensure();
      const { result } = await api.resumeRun(effect.sessionId);
      dispatch({ type: 'notice', message: resumeRunLines(result, { retry: (ref) => `/retry ${ref}`, resume: '/resume-run' }).join('\n'), sessionId: effect.sessionId });
      await refreshPlan(deps, effect.sessionId);
      return;
    }

    case 'cancelPlanning': {
      const { cancelled, returned, returnedAttachments } = await api.cancelPlanning(effect.sessionId);
      if (returned?.length) {
        dispatch({ type: 'promptsReturned', sessionId: effect.sessionId, texts: returned, ...(returnedAttachments?.length ? { files: returnedAttachments.map(keptFile) } : {}) });
      }
      // Nothing to cancel — the turn already settled (a race with the daemon,
      // not a stale request), and its own planner_message/planUpdated already
      // carries whatever feedback there is.
      if (cancelled) dispatch({ type: 'notice', message: 'Planning stopped.' });
      return;
    }

    // The arm's expiry is the runtime's to schedule: the reducer is pure, so
    // it names the delay and this owns the timer that ends the arming. Unref'd,
    // so a pending arm never holds the process open on its way out.
    case 'disarmStop': {
      const timer = setTimeout(() => dispatch({ type: 'stopDisarmed', arm: effect.arm }), effect.afterMs);
      timer.unref?.();
      return;
    }

    case 'taskAction': {
      const { sessionId, taskId, action } = effect;
      // A refusal comes back in the seam's words, a task with no resume scheduled included.
      const command = taskActionCommand(action, taskId);
      const request = () => api.execute(sessionId, effect.confirmed ? confirmedOverride(command, effect.confirmed.seen) : command);
      // A spawning action (see `taskActionEffect`) reports its progress the same
      // way a whole run does, so it needs the same stream open around it.
      await (effect.watch ? withRun(deps, sessionId, request) : request());
      await refreshPlan(deps, sessionId);
      return;
    }

    case 'previewRevert':
      dispatch({ type: 'revertPreviewed', sessionId: effect.sessionId, taskId: effect.taskId, preview: await api.revertPreview(effect.sessionId, effect.taskId) });
      return;

    // A refusal at this point (a plan that changed, a conflict) comes back as the failure the seam worded.
    case 'revertTask': {
      const { message } = await api.execute(effect.sessionId, { command: 'revert_task', task: effect.taskId, confirmed: true, seen: effect.seen });
      await refreshPlan(deps, effect.sessionId);
      dispatch({ type: 'notice', message });
      return;
    }

    case 'answerEscalation': {
      const { sessionId, id, option, note, confirmed } = effect;
      // The daemon derives the list afresh and refuses a stale id in plain words, which `failedFrom` shows as they are.
      let said = '';
      const request = async (): Promise<void> => {
        said = (await keepingWords(deps, sessionId, note, undefined, () => api.answerEscalation(sessionId, { id, option, ...(note ? { note } : {}), ...(confirmed ? { confirmed } : {}) }))).message;
      };
      await (effect.watch ? withRun(deps, sessionId, request) : request());
      await refreshPlan(deps, sessionId);
      if (said) dispatch({ type: 'notice', message: said });
      return;
    }

    case 'addTask': {
      const fields = newTaskFields(effect.title);
      if (!fields) return;
      await editPlan(deps, effect.sessionId, effect.revision, (revision) => api.addTask(effect.sessionId, { ...fields }, ...(revision === undefined ? [] : [revision] as const)));
      await refreshPlan(deps, effect.sessionId);
      return;
    }

    case 'updateTask': {
      const { prompt } = effect.changes;
      await keepingWords(deps, effect.sessionId, typeof prompt === 'string' ? prompt : undefined, effect.taskId, () =>
        editPlan(deps, effect.sessionId, effect.revision, (revision) => api.updateTask(effect.sessionId, effect.taskId, effect.changes, ...(revision === undefined ? [] : [revision] as const))));
      await refreshPlan(deps, effect.sessionId);
      dispatch({ type: 'notice', message: effect.message });
      return;
    }

    case 'removeTask':
      await editPlan(deps, effect.sessionId, effect.revision, (revision) => api.removeTask(effect.sessionId, effect.taskId, ...(revision === undefined ? [] : [revision] as const)));
      await refreshPlan(deps, effect.sessionId);
      return;

    case 'respondApproval': {
      try {
        await api.respondToApproval(effect.sessionId, effect.approvalId, effect.granted);
      } catch (err) {
        // The planner's own timeout denies an unanswered request, so a lost
        // answer degrades to a denial rather than a stuck session. A refusal
        // is the daemon's word (answered elsewhere, timed out), not a lost answer.
        dispatch({ type: 'failed', message: undelivered(err, 'Could not deliver the approval answer: the planner will treat it as denied.'), sessionId: effect.sessionId });
      }
      return;
    }

    // The card settles when the task log reports the answer, not here.
    case 'answerTaskApproval': {
      try {
        await api.respondToApproval(effect.sessionId, effect.approvalId, effect.answer);
      } catch (err) {
        // A runner's request never times out, so a lost answer leaves it
        // waiting rather than denied. A refusal says the opposite: the request
        // is settled, and the daemon says how.
        dispatch({ type: 'failed', message: undelivered(err, 'Could not deliver the answer: the task is still waiting for approval.'), sessionId: effect.sessionId });
      }
      return;
    }

    // The card goes when the daemon's next status says the task left the
    // checkpoint; a refusal (settled elsewhere, withdrawn) surfaces as the
    // failure the daemon words.
    case 'answerTaskCheckpoint': {
      const answering = () => (effect.answer === 'approve'
        ? api.approveTaskCheckpoint(effect.sessionId, effect.taskId, { ...(effect.reason ? { reason: effect.reason } : {}), ...(effect.raiseTokens !== undefined ? { raiseTokens: effect.raiseTokens } : {}), ...(effect.question ? { question: effect.question } : {}) })
        : api.rejectTaskCheckpoint(effect.sessionId, effect.taskId, effect.reason, effect.question, ...(effect.answer === 'reply' ? [true] : [])));
      await (effect.below ? refusable(deps, effect.sessionId, answering, answerWords(effect)) : answering());
      return;
    }

    // The saved log is read off disk (ADR-0018, P1) so the view opens with the
    // task's history; the live `task_log` stream then catches it up in place.
    case 'openTaskLog': {
      const { rootId } = effect;
      const logOf = (attempt: number) => rootId
        ? api.getChildTaskLog(rootId, effect.sessionId, effect.taskId, attempt)
        : api.getTaskLog(effect.sessionId, effect.taskId, attempt, workspace);
      const { attempts, position } = await (rootId
        ? api.getChildTaskLogAttempts(rootId, effect.sessionId, effect.taskId)
        : api.getTaskLogAttempts(effect.sessionId, effect.taskId, workspace));
      if (attempts.length === 0) {
        dispatch({ type: 'taskLogLoaded', taskId: effect.taskId, attempts: [], attempt: 0, events: [], position, sessionId: effect.sessionId });
        return;
      }
      const log = await logOf(attempts[attempts.length - 1]);
      dispatch({ type: 'taskLogLoaded', taskId: effect.taskId, attempts, ...log, sessionId: effect.sessionId });
      return;
    }

    case 'loadTaskAttempt': {
      const log = await (effect.rootId
        ? api.getChildTaskLog(effect.rootId, effect.sessionId, effect.taskId, effect.attempt)
        : api.getTaskLog(effect.sessionId, effect.taskId, effect.attempt, workspace));
      dispatch({ type: 'taskLogLoaded', taskId: effect.taskId, ...log, sessionId: effect.sessionId });
      return;
    }

    // The daemon queues the message (or delivers it to a waiting task) and
    // broadcasts the `task_log` event that shows it; nothing to dispatch here.
    case 'followChild':
      await openChildLink(deps, effect.rootId, effect.childId);
      return;
    case 'closeChild':
      closeChildLink(deps.api, effect.childId);
      return;
    case 'readChild':
      await readChild(deps, effect.rootId, effect.childId);
      return;
    case 'listChildren': {
      const { children } = await api.listChildren(effect.rootId);
      dispatch({ type: 'childrenListed', sessionId: effect.rootId, children, ...(effect.open ? { open: effect.open } : {}) });
      return;
    }
    case 'readTree': {
      const { rootId, from } = effect;
      await latestOnly(api, 'tree', async () => {
        // It only adds to rows whose names and states are on screen already, so any failure leaves them as they are.
        const view = await api.getPlanTree(rootId, { from }).catch(() => undefined);
        if (view) dispatch({ type: 'treeRead', sessionId: rootId, view });
      });
      return;
    }
    case 'readPlanRow': {
      const { rootId, childId, node } = effect;
      await latestOnly(api, childId, async () => {
        // It only refreshes a line on screen, so any failure leaves the last one standing.
        const row = (await api.getPlanTree(rootId, { under: node }).catch(() => undefined))?.at;
        if (row) dispatch({ type: 'planRow', sessionId: childId, row });
      });
      return;
    }
    case 'messageChild': {
      const { rootId, childId, text } = effect;
      await refusable(deps, childId, async () => {
        const { status } = await api.messageChild(rootId, childId, text);
        dispatch({ type: 'childMessaged', sessionId: childId, status });
      }, text);
      return;
    }
    case 'messageChildTask': {
      const { rootId, childId, taskId, text } = effect;
      await refusable(deps, childId, () => api.messageChildTask(rootId, childId, taskId, text), text);
      return;
    }
    case 'answerChildCheckpoint': {
      const { rootId, childId, taskId, answer, question, reason } = effect;
      await refusable(deps, childId, () => api.answerChildCheckpoint(rootId, childId, taskId, { answer, question, ...(reason ? { reason } : {}) }), reason);
      return;
    }
    case 'stopTaskBelow': {
      const { rootId, planId, taskId, viewedId, done } = effect;
      await refusable(deps, viewedId, async () => {
        if (planId === rootId) await api.execute(rootId, taskActionCommand('cancel', taskId));
        else await stopChildTask(api, rootId, planId, taskId);
        dispatch({ type: 'notice', message: done, sessionId: viewedId });
      });
      return;
    }

    case 'sendTaskMessage':
      await api.execute(effect.sessionId, { command: 'message_task', task: effect.taskId, text: effect.text });
      return;
    case 'invokeTaskCommand':
      await api.invokeTaskCommand(effect.sessionId, effect.taskId, effect.name, effect.args);
      return;

    // The daemon starts the new attempt; its `task_log` and status arrive over
    // the execution stream, which a TUI not already watching a run holds open.
    case 'continueTask': {
      const { sessionId, taskId, text } = effect;
      const request = () => api.execute(sessionId, { command: 'retry_task', task: taskId, from: 'session', message: text });
      await (effect.watch ? withRun(deps, sessionId, request) : request());
      await refreshPlan(deps, sessionId);
      return;
    }

    // One already delivered is refused in the daemon's words, which the task
    // view shows while it takes back out any text Esc filled in for it. The
    // daemon being away is `runEffect`'s to revive.
    case 'removeTaskMessage': {
      const { sessionId, taskId, messageId, filled } = effect;
      try {
        await api.execute(sessionId, { command: 'remove_queued', task: taskId, id: messageId });
      } catch (err) {
        if (!(err instanceof DaemonRefusal)) throw err;
        deps.dispatch({ type: 'taskMessageKept', sessionId, taskId, messageId, ...(filled !== undefined ? { filled } : {}), message: explain(err) });
      }
      return;
    }

    // The task log shows the forced message at the head of the queue, then
    // the interrupt, then the turn it opens; nothing to dispatch here.
    case 'forceSendTaskMessage':
      await api.execute(effect.sessionId, { command: 'message_task', task: effect.taskId, text: effect.text, force: true });
      return;

    case 'forceSendQueuedTaskMessage':
      await api.execute(effect.sessionId, { command: 'force_send_queued', task: effect.taskId, id: effect.messageId });
      return;

    case 'interruptTask':
      await api.execute(effect.sessionId, { command: 'interrupt_task', task: effect.taskId });
      return;

    case 'setPlanner': {
      const meta = getProviderMeta(effect.provider);
      if (!meta) throw new Error(`Unknown planner: ${effect.provider}`);
      // Asked rather than read from state: a list not loaded yet would claim
      // every agent is missing. The daemon's held list answers first, so a pick
      // of an agent it lists costs no probe; one it does not list is asked
      // again afresh before it is refused, since an agent installed since that
      // list was held is missing from it until it expires. The daemon refuses
      // only a blocked sign-in, so a held list is never what turns a pick away.
      if (isCliProvider(effect.provider)) {
        const installedIn = async (options?: { cached: true }): Promise<string[]> => ((await api.getRunners(undefined, options)).runners ?? []).map((r) => r.id);
        const refuse = (installed: string[]): string | null => uninstalledPlannerRefusal(effect.provider, installed, TERMINAL_UI_COMMANDS.pickPlanner);
        const refusal = refuse(await installedIn({ cached: true })) && refuse(await installedIn());
        if (refusal) {
          dropPick(deps, effect);
          throw new Error(refusal);
        }
      }
      // Pushed to the live daemon and written to .env, like every other
      // provider setting. The daemon builds a fresh config per session, so the
      // switch lands on the next plan without a restart. Only the provider is
      // ours to send — the daemon resolves what its model and effort should
      // become (remembered for it, that backend's catalog default, or
      // nothing) and this consumes whatever comes back.
      const env: Record<string, string> = { AI_PROVIDER: effect.provider };
      let settings: SettingsUpdateResponse;
      try {
        settings = await api.updateSettings({ env, ...named(effect) });
      } catch (err) {
        // A refused connection is replayed, pick and all; any other answer refused it.
        if (!isConnectionRefused(err)) dropPick(deps, effect);
        throw err;
      }
      const recall = plannerSwitchRecall(settings);
      persistAfterDaemon(deps, { ...env, ORCHESTRATOR_MODEL: recall.model, ORDEWELL_PLANNER_EFFORT: recall.effort });
      keepPick(deps, effect, { provider: effect.provider, model: recall.model, effort: recall.effort });
      dispatchSettings(deps, { aiProvider: effect.provider, orchestratorModel: recall.model, plannerThinkingEffort: recall.effort }, effect.sessionId);
      // A switch that landed on no model where the planner has none to choose says why, not that all is ready.
      const runner = runnerForProvider(effect.provider);
      // From what the daemon holds: a pick never waits for an agent to list its models.
      const held = await loadHeldModels(deps);
      const noPlannerModel = recall.source === 'none' && runner ? held.plannerErrors[runner] : undefined;
      const ready = noPlannerModel || !isCliProvider(effect.provider)
        ? `Planner set to ${meta.label}.`
        : `Planning with ${meta.label}: ${plannerKeyNeeded(effect.provider) ? `it plans on ${plannerKeyNeeded(effect.provider)} saved in Ordewell` : 'no API key needed'}.`;
      // Said in the session it was made in, or on the screen with none: one loaded since plans with its own (ADR-0085).
      dispatch({
        type: 'notice',
        message: `${ready} ${noPlannerModel ?? plannerModelNotice(recall)}${effect.overrideNotice ? ` ${effect.overrideNotice}` : ''}`,
        sessionId: effect.sessionId ?? null,
      });
      fillModelsInBackground(deps);
      return;
    }

    case 'setPlannerChoice': {
      // One write, so the daemon never holds the new provider with the old
      // backend's model. An explicit model also turns off its switch recall
      // and is remembered for this provider, the way VS Code's
      // `PlannerSelection.setModel` remembers a pick.
      const env = { AI_PROVIDER: effect.provider, ORCHESTRATOR_MODEL: effect.modelId, ORDEWELL_PLANNER_EFFORT: effect.effort };
      let settings: SettingsUpdateResponse;
      try {
        settings = await api.updateSettings({ env, ...named(effect) });
      } catch (err) {
        // The stepper showed the pick before this answer. A refused one, say a
        // runner blocked since its row was read (ADR-0052), is undone by the
        // daemon's own word, and the rows are read again so they show why.
        if (!isConnectionRefused(err)) {
          dropPick(deps, effect);
          await loadRunners(deps, effect.sessionId).catch(() => undefined);
          await reloadSettings(deps, effect.sessionId);
        }
        throw err;
      }
      persistAfterDaemon(deps, env);
      keepPick(deps, effect, { provider: effect.provider, model: effect.modelId, effort: effect.effort });
      dispatchSettings(deps, {
        ...settings,
        aiProvider: effect.provider,
        orchestratorModel: effect.modelId,
        plannerThinkingEffort: effect.effort,
      }, effect.sessionId);
      dispatch({ type: 'notice', message: effect.notice, ...(effect.noticeLevel ? { level: effect.noticeLevel } : {}), sessionId: effect.sessionId ?? null });
      return;
    }

    case 'setApiKey': {
      const meta = isApiProvider(effect.provider) ? getProviderMeta(effect.provider) : undefined;
      if (!meta) throw new Error(`Unknown provider: ${effect.provider}`);
      // Custom's endpoint is what sets it up, its key optional. None given is
      // sent empty, which takes away the key saved before (`removesCredential`):
      // kept, it would be sent to an endpoint that was set up as taking none.
      const endpoint = effect.baseUrl !== undefined && meta.baseUrlEnvVar ? { name: meta.baseUrlEnvVar, url: effect.baseUrl } : undefined;
      const env: Record<string, string> = endpoint
        ? { [endpoint.name]: endpoint.url, [meta.apiKeyEnvVar]: effect.key }
        : effect.key ? { [meta.apiKeyEnvVar]: effect.key } : {};
      // The answer says who plans with the key saved, so the planner row is current at once.
      const answer = await api.updateSettings({ env, ...named(effect) });
      dispatchSettings(deps, answer, effect.sessionId);
      for (const [name, value] of Object.entries(env)) deps.setEnvVar(name, value);
      // Deliberately reports the provider, never the key — this line is on screen.
      const what = !endpoint ? 'key' : effect.key ? 'endpoint and key' : 'endpoint';
      const saved = Object.keys(env).filter((name) => env[name] !== '');
      const cleared = endpoint && !effect.key ? `, with no key: the ${meta.apiKeyEnvVar} Ordewell saved is cleared (one set in your shell or the workspace's env still applies)` : '';
      dispatch({ type: 'notice', message: `${meta.label} ${what} saved to ${saved.join(' and ')}${cleared}.` });
      // What the daemon holds is drawn at once: the key changed one vendor's catalog, and no agent's.
      const held = await loadHeldModels(deps);
      // The key lists that provider's built-in runner (ADR-0070), so the runner list is read again; it
      // needs no agent started, so it is read from what the daemon holds, not behind a sweep of every CLI.
      await loadRunners(deps, effect.sessionId, { cached: true });
      // A vendor that now plans has no default model, so the next goal would
      // be refused for want of one: go on to that pick, its catalog now in. A
      // coding agent that still plans needs none (ADR-0076).
      if (answer.aiProvider === effect.provider && !answer.orchestratorModel) {
        // Its own list is the one thing the pick needs: waited for as it lands at the daemon, never for every agent's.
        if (!held.orchestratorModels.some((option) => option.apiProvider === effect.provider)) await awaitVendorModels(deps, effect.provider);
        dispatch({ type: 'pickPlannerModel', provider: effect.provider });
      }
      fillModelsInBackground(deps);
      return;
    }

    case 'setSearchBackend': {
      // The backend and its key are the user's alone (ADR-0027): set here,
      // where the user types, and never from a workspace's env files. An
      // empty key takes away the one saved before (`removesCredential`).
      const env: Record<string, string> = effect.backend === 'brave'
        ? { ORDEWELL_WEB_SEARCH: 'brave', ORDEWELL_WEB_SEARCH_KEY: effect.key }
        : { ORDEWELL_WEB_SEARCH: 'searxng', ORDEWELL_WEB_SEARCH_URL: effect.url, ORDEWELL_WEB_SEARCH_KEY: effect.key };
      dispatchSettings(deps, await api.updateSettings({ env, ...named(effect) }), effect.sessionId);
      for (const [name, value] of Object.entries(env)) deps.setEnvVar(name, value);
      // Names the variables, never the key: this line is on screen.
      const saved = Object.keys(env).filter((name) => env[name] !== '');
      const where = effect.backend === 'brave' ? 'Brave Search' : `SearXNG at ${effect.url}`;
      const noKey = effect.backend === 'searxng' && !effect.key ? ', with no key' : '';
      dispatch({ type: 'notice', message: `Web search now goes to ${where}; saved to ${saved.join(' and ')}${noKey}.` });
      return;
    }

    case 'setAllowlist': {
      // null deletes the runner's entry server-side; [] would sit in
      // settings.json as a lingering no-op restriction.
      const ids = effect.modelIds.length > 0 ? effect.modelIds : null;
      const settings = await api.updateSettings({ modelAllowlist: { [effect.runner]: ids }, ...named(effect) });
      dispatchSettings(deps, settings, effect.sessionId);
      dispatch({
        type: 'notice',
        message: effect.modelIds.length
          ? `${effect.runner} limited to ${effect.modelIds.length} model(s).`
          : `${effect.runner} allowlist cleared.`,
      });
      return;
    }

    case 'setRunnerEnabled':
      await toggleRunners(deps, changesOf(effect), effect.sessionId);
      // Only the saved set changed: no agent is asked again.
      await loadRunners(deps, effect.sessionId, { cached: true });
      // Said in the session it was made in: one loaded since keeps its own list (ADR-0086).
      dispatch({ type: 'notice', message: `${effect.runner} ${effect.enabled ? 'enabled' : 'disabled'}.`, sessionId: effect.sessionId ?? null });
      return;

    case 'plannerLogin':
      await signIn(deps, effect);
      return;

    case 'accountLogin': {
      const login = await api.accountLogin(effect.runner);
      await signIn(deps, { command: login.argv, env: login.env, runner: effect.runner, label: login.label, sessionId: effect.sessionId });
      return;
    }

    case 'loadAccounts':
      dispatch({ type: 'accountsLoaded', accounts: await api.listAccounts() });
      return;

    case 'addAccount': {
      // Named, so the new runner is switched on in this session's list as well as the default's (ADR-0086).
      const change = await api.addAccount(effect.sessionId ? { ...effect.request, sessionId: effect.sessionId } : effect.request);
      const { name, runnerId, home, auth, byHand } = change.account;
      const signIn = byHand ? `Sign it in by hand: ${byHand}` : `Sign it in with /login ${runnerId}.`;
      await accountsChanged(deps, effect.sessionId, change, `Added ${name} (${runnerId}), signing in under ${home}. ${auth?.state === 'signed-in' ? 'It is already signed in.' : signIn}`);
      return;
    }

    case 'renameAccount': {
      const change = await api.renameAccount(effect.runner, effect.label);
      await accountsChanged(deps, effect.sessionId, change, `${change.account.runnerId} is now ${change.account.name}.`);
      return;
    }

    case 'disconnectMachine':
      await api.disconnectMachine(effect.sessionId, effect.machine);
      deps.dispatch({ type: 'notice', message: `Disconnected ${effect.name}.` });
      return;

    case 'removeAccount': {
      const change = await api.removeAccount(effect.runner);
      await accountsChanged(deps, effect.sessionId, change, `Removed ${change.account.name}. Its folder ${change.account.home} and the sign-in in it are left as they are.`);
      return;
    }

    case 'setRunners': {
      await toggleRunners(deps, effect.changes, effect.sessionId);
      await loadRunners(deps, effect.sessionId, { cached: true });
      dispatch({ type: 'notice', message: effect.message, sessionId: effect.sessionId ?? null });
      return;
    }

    case 'saveSettings': {
      if (Object.keys(effect.run).length > 0) {
        const settings = await api.updateRunSettings(effect.run, effect.sessionId);
        // Numbered when it answers: the save is newer than any read already in
        // flight, and must not be dropped by one that started before it.
        dispatchSettings(deps, settings, effect.sessionId);
        if (effect.sessionId) await refreshPlan(deps, effect.sessionId);
      }
      if (effect.maxParallel !== undefined) await saveMaxParallel(deps, effect.maxParallel);
      if (effect.traces) {
        const env = traceEnv(effect.traces);
        await api.updateSettings({ env });
        persistAfterDaemon(deps, env);
      }
      const overridden = effect.autonomous !== undefined && (await deps.saveAutonomy(effect.autonomous)).overridden;
      dispatch({ type: 'notice', message: overridden
        ? `${effect.message}: ORDEWELL_AUTONOMOUS_MODE in the environment decides the autonomy level until it is unset.`
        : effect.message });
      return;
    }

    case 'setMouseCapture':
      // The reducer already said which trade this is; persisting it only makes
      // the choice survive the next launch.
      deps.setMouseCapture(effect.enabled);
      deps.setEnvVar('ORDEWELL_TUI_MOUSE', String(effect.enabled));
      return;

    case 'copyText':
      copySelection(deps, effect.text);
      return;

    case 'loadModels':
      await loadModels(deps);
      return;

    case 'loadSessions':
      await loadSessions(deps);
      return;

    case 'loadSession': {
      // Followed first: a session still running goes on reporting while it loads.
      const shown = shownSession(deps.api);
      // The daemon greets a live session's socket with its run before this
      // session is the one on screen, where the reducer would drop it as stale;
      // the link holds it, with every broadcast after it, until the session is
      // on screen and drawn from its transcript, then delivers them on top (a
      // plan landed meanwhile replaces the one read, an end heard meanwhile
      // frees the turn or compaction just joined). The transcript holds no
      // approval card, so the requests the snapshot says are waiting go on
      // after it.
      const link = sessionLink(deps, effect.sessionId);
      let goal: string | undefined;
      let trimmed = false;
      let owes = false;
      try {
        await link.openFrom(async () => {
          // Adopting registers the session with the daemon, which is what makes the
          // restored plan executable — `getSession` alone only reads the file.
          const adopted = await api.adoptSession(effect.sessionId, workspace);
          const { plan, run } = adopted;
          // What the turn running now has shown since it started, onto the transcript as it stood then (ADR-0017 R1).
          const turn = adopted.plannerTurnId && adopted.plannerTurn?.turnId === adopted.plannerTurnId ? adopted.plannerTurn : undefined;
          return {
            ...(adopted.position ? { position: adopted.position } : {}),
            ...(run ? { run } : {}),
            apply: () => {
              goal = adopted.goal;
              trimmed = adopted.trimmedAt !== undefined;
              // A rejoined session's run went on in the daemon: nothing stopped, so nothing was left owed by a stop.
              owes = !effect.rejoined && owesResume(plan);
              dispatch({ type: 'sessionLoaded', sessionId: effect.sessionId, goal: adopted.goal });
              dispatch(restoredChat(plan ? beforeOpenTurn(plan, turn) : plan, effect.sessionId));
              dispatch({ type: 'planUpdated', plan, sessionId: effect.sessionId });
              if (run) dispatch({ type: 'runSnapshot', view: run, sessionId: effect.sessionId });
              // After the turn-settling `planUpdated`, which would otherwise read the
              // planner as free.
              if (adopted.plannerTurnId) dispatch({ type: 'turnJoined', turnId: adopted.plannerTurnId, sessionId: effect.sessionId, ...(turn ? { replay: turn } : {}) });
              if (adopted.plannerCompaction) dispatch({ type: 'sessionMessage', message: adopted.plannerCompaction, sessionId: effect.sessionId });
            },
          };
        });
      } catch (err) {
        // The TUI stays on the session it showed, so it goes on following that one.
        if (shown) await sessionLink(deps, shown).ensure();
        else link.close();
        throw err;
      }
      // The link closed under the load: nothing was drawn.
      if (goal === undefined) {
        dispatch({ type: 'loadAbandoned' });
        return;
      }
      // The user opened it, which every surface's list shows as its lastOpenedAt; a rejoin the TUI made itself is no open.
      // Not waited on: an older daemon that cannot record it still loaded the session.
      if (!effect.rejoined) void Promise.resolve().then(() => api.recordSessionOpen(effect.sessionId, workspace)).catch(() => undefined);
      // The restored session has its own run settings, seeded when it opened;
      // the file's values belong to whatever session starts next (ADR-0030).
      await reloadSession(deps, effect.sessionId);
      const name = goal || effect.sessionId;
      const said = effect.rejoined ? `Rejoined "${name}" on the daemon an earlier TUI left running.` : `Loaded "${name}".`;
      // Its task logs open empty: the session says why as it opens.
      dispatch({ type: 'notice', message: [said, ...(trimmed ? [TRIMMED_LOGS_NOTE] : []), ...(owes ? [OWES_RESUME_NOTE] : [])].join(' ') });
      return;
    }

    // The daemon has already adopted the fork, so switching is only the TUI
    // catching up — the original session is not closed: it may be running.
    case 'forkConversation': {
      const fork = await api.forkConversation(effect.sessionId);
      await sessionLink(deps, fork.sessionId).ensure();
      dispatch({ type: 'sessionForked', sessionId: fork.sessionId, goal: fork.goal });
      dispatch(restoredChat(fork.plan, fork.sessionId));
      dispatch({ type: 'planUpdated', plan: fork.plan, sessionId: fork.sessionId });
      await reloadSession(deps, fork.sessionId);
      dispatch({ type: 'notice', message: `Forked ${effect.sessionId} into ${fork.sessionId}: you are in the fork now. /sessions to go back.` });
      return;
    }

    case 'loadRewindTargets':
      dispatch({
        type: 'rewindTargetsLoaded',
        targets: await api.rewindTargets(effect.sessionId),
        sessionId: effect.sessionId,
        ...(effect.pick !== undefined && { pick: effect.pick }),
      });
      return;

    // A rewind is a fork from an earlier point, so the TUI follows it the way
    // it follows `/fork`; the original keeps its whole conversation. The
    // rewound message comes back into the input, to edit and send again.
    case 'rewindConversation': {
      const fork = await api.rewindConversation(effect.sessionId, effect.index);
      await sessionLink(deps, fork.sessionId).ensure();
      dispatch({ type: 'sessionForked', sessionId: fork.sessionId, goal: fork.goal });
      dispatch(restoredChat(fork.plan, fork.sessionId));
      dispatch({ type: 'planUpdated', plan: fork.plan, sessionId: fork.sessionId });
      await reloadSession(deps, fork.sessionId);
      // Its files were copied into the fork, which keeps them for the message to go again.
      dispatch({
        type: 'inputPrefilled', text: fork.rewoundMessage, sessionId: fork.sessionId,
        ...(fork.rewoundAttachments?.length ? { files: fork.rewoundAttachments.map(keptFile) } : {}),
      });
      dispatch({ type: 'notice', message: `Forked ${effect.sessionId} into ${fork.sessionId} from before that message: the original is kept (/sessions to go back). The message is ready to edit and resend.` });
      return;
    }

    // The paused turn opens again on the daemon and streams as any turn does;
    // its answer is the plan it landed, or paused again on.
    case 'retryPlannerCompaction':
      await converse(deps, effect.sessionId, () => api.retryPlannerCompaction(effect.sessionId));
      return;

    case 'cancelPlannerResend': {
      const { cancelled } = await api.cancelPlannerResend(effect.sessionId);
      dispatch({ type: 'notice', message: cancelled ? 'Resend cancelled: what waits goes with your next message.' : "Nothing waits on the planner's usage limit to be sent at a reset." });
      await refreshPlan(deps, effect.sessionId);
      return;
    }
    // The compaction folds into the conversation on screen as its events
    // arrive (ADR-0017), so the answer only has to carry what a lost frame
    // would have: the plan, whose transcript holds the summary. Nothing is
    // redrawn, which would drop the reader's place.
    case 'compactConversation': {
      const link = sessionLink(deps, effect.sessionId);
      let plan: unknown;
      let lost: string | null = null;
      try {
        await link.ensure();
        const sentAt = Date.now();
        try {
          ({ plan } = await api.compactConversation(effect.sessionId));
        } catch (err) {
          if (deliveryOf(err) !== 'unknown') throw err;
          lost = describeLoss(err, Date.now() - sentAt);
        }
      } finally {
        link.inbound.flush();
      }
      if (lost !== null) {
        await settleLostReply(deps, effect.sessionId, { opening: false, reason: lost });
        return;
      }
      dispatch({ type: 'compacted', plan, sessionId: effect.sessionId });
      return;
    }

    case 'isolationReviewDiff':
      dispatch({ type: 'handoffDiff', diff: await api.reviewRunDiff(effect.sessionId), sessionId: effect.sessionId });
      return;

    // A conflict or a refusal is an answer, not a fault: either way the user's
    // tree is exactly as it was, and the words say what to do next. A full
    // merge of a settled run leaves nothing to hand over — the daemon has
    // cleared the run up and says so on the stream (`run_closed`); one
    // mid-run leaves the run going (ADR-0020).
    case 'isolationMerge': {
      let merged: Awaited<ReturnType<typeof api.mergeRun>>;
      const given: MergeYes = { ...(effect.pastChecks ? { pastChecks: true } : {}), ...(effect.besideOps ? { besideOps: true } : {}) };
      try {
        merged = await api.mergeRun(effect.sessionId, given);
      } catch (err) {
        // A question for the user, with the checks or the ops tasks named: not a failure (ADR-0055 D9, ADR-0020).
        const asked = err instanceof DaemonRefusal ? err.code === 'merge_past_check' ? 'pastChecks' : err.code === 'merge_beside_ops' ? 'besideOps' : null : null;
        if (!asked || !(err instanceof DaemonRefusal)) {
          // Nothing was merged, so no result will come to be taken for the answer to this request.
          dispatch({ type: 'mergeAbandoned', sessionId: effect.sessionId });
          throw err;
        }
        dispatch({ type: 'mergeHeld', message: err.message, asked, ...(Object.keys(given).length > 0 ? { given } : {}), sessionId: effect.sessionId });
        return;
      }
      if (merged.outcome === 'nothing') {
        dispatch({ type: 'notice', message: merged.message });
        return;
      }
      // A merge that landed is told once, by the daemon's notice of it, which every surface draws; the reply's words are for a failure.
      const { ok, message } = mergeOutcome(merged, effect.branch, effect.group === true, effect.repaired ?? []);
      if (!ok) dispatch({ type: 'failed', message });
      return;
    }

    case 'isolationDiscard':
      await api.discardRun(effect.sessionId);
      dispatch({ type: 'notice', message: `Discarded the run and ${effect.branch}.` });
      return;

    case 'isolationCleanup':
      await api.cleanupRun(effect.sessionId);
      await refreshPlan(deps, effect.sessionId);
      dispatch({ type: 'notice', message: `Removed the run's worktrees and task branches; ${effect.branch} is kept.` });
      return;

    // Spawns runners again, so it needs the stream a run needs. Opening it ends
    // the blocked run's, which stayed open to show the ops tasks still running.
    case 'isolationContinue': {
      const { sessionId } = effect;
      await withRun(deps, sessionId, () => {
        switch (effect.mode) {
          case 'last-commit': return api.continueFromLastCommit(sessionId);
          case 'shared': return api.continueWithoutIsolation(sessionId);
        }
      });
      await refreshPlan(deps, sessionId);
      return;
    }

    // A refusal, a second resolver among them, comes back in the daemon's words.
    case 'resolveConflict': {
      const { sessionId, taskId } = effect;
      const request = () => api.resolveConflictAsTask(sessionId, taskId);
      await (effect.watch ? withRun(deps, sessionId, request) : request());
      await refreshPlan(deps, sessionId);
      dispatch({ type: 'notice', message: 'Added a task that merges the conflicted branch by hand. It starts once a slot is free; when it lands, the conflicted task lands through it.' });
      return;
    }

    // A refusal, a run holding unmerged work among them, comes back in the daemon's words.
    case 'deleteSession': {
      const resolved = await resolveDeleteSessionId(effect.sessionId, deps);
      if ('error' in resolved) {
        dispatch({ type: 'failed', message: resolved.error });
        return;
      }
      const { sessionId } = resolved;
      // Part of an id may have been meant as a row or a task number, so what it matched is asked about first.
      if (sessionId !== effect.sessionId) {
        await loadSessions(deps);
        dispatch({ type: 'deleteSessionResolved', id: sessionId, ...(effect.discardUnmerged ? { discardUnmerged: true } : {}) });
        return;
      }
      const { ok, message } = await api.deleteSession(sessionId, workspace, { discardUnmerged: effect.discardUnmerged === true });
      await loadSessions(deps);
      // The session is gone: a reconnect would open a socket on nothing.
      if (ok) sessionLink(deps, sessionId).close();
      if (ok) dispatch({ type: 'sessionDeleted', sessionId });
      dispatch(ok
        ? { type: 'notice', message: message ? `Deleted ${sessionId}. ${message}` : `Deleted ${sessionId}.` }
        : { type: 'failed', message: `Could not delete ${sessionId}: ${message ?? 'no saved session was removed.'}` });
      return;
    }

    case 'setSessionPin': {
      const { pins } = await (effect.pinned ? api.pinSession(effect.sessionId, workspace) : api.unpinSession(effect.sessionId, workspace));
      dispatch({ type: 'sessionPinsLoaded', pins });
      return;
    }

    case 'closeSession':
      sessionLink(deps, effect.sessionId).close();
      // Local state already moved on; a failure here must not surface as an
      // error in the new session's transcript.
      try {
        await api.closeSession(effect.sessionId);
      } catch {
        // ignore
      }
      // Back on the welcome, which shows the file's values, not the closed session's (ADR-0030).
      await Promise.all([reloadSession(deps), loadLastGoal(deps)]);
      return;

    case 'loadRunners':
      await loadRunners(deps, effect.sessionId);
      return;

    case 'loadScope':
      await Promise.all([loadRunnersThenSettings(deps, effect.sessionId), loadIsolationPreview(deps)]);
      return;

    case 'loadIsolationPreview':
      await loadIsolationPreview(deps, effect.quiet);
      return;

    case 'loadLastGoal':
      await loadLastGoal(deps);
      return;

    case 'refresh':
      // Only the announced one is the user's `/refresh`, which has every runner asked for its models again.
      await Promise.all([loadRunnersThenSettings(deps, effect.sessionId, effect.recheck?.length ? { recheck: effect.recheck.join(',') } : undefined), loadModels(deps, effect.announce), loadIsolationPreview(deps), loadLastGoal(deps)]);
      if (effect.announce) {
        // The runners' readiness was read while they were still being asked.
        await loadRunners(deps, effect.sessionId, { cached: true });
        dispatch({ type: 'notice', message: 'Refreshed runners, settings, models and repositories.' });
      }
      return;

    case 'exit':
      deps.exit();
      return;

    case 'checkQuit':
      dispatch({ type: 'quitChecked', live: (await deps.hasLiveRun?.()) ?? false });
      return;

    case 'planUpdate':
      dispatch({
        type: 'updatePlanned',
        plan: deps.update?.plan() ?? { kind: 'none', status: 1, message: 'This TUI cannot update itself: run `ordewell update` in a terminal instead.' },
      });
      return;

    case 'selfUpdate':
      await deps.update?.run();
      return;

    // Held in place: a notice must not move the conversation someone is reading.
    case 'firstRunFeedback':
      if (deps.claimFirstRunFeedback?.()) dispatch({ type: 'notice', message: FIRST_RUN_FEEDBACK_LINE, holdPlace: true });
      return;

    // Held in place, like the feedback notice, and said once per workspace.
    case 'shareHint':
      if (deps.claimShareHint?.(deps.workspace)) dispatch({ type: 'notice', message: SHARE_HINT, holdPlace: true });
      return;

    case 'subplannerNote':
      if (await deps.claimSubplannerNote?.(effect.runners)) dispatch({ type: 'notice', message: effect.message, holdPlace: true });
      return;

    case 'openLink':
      dispatch({
        type: 'notice',
        message: await deps.openLink?.(effect.url)
          ? `Opened ${effect.url} in your browser.`
          : `Could not open a browser from this terminal: open ${effect.url} yourself.`,
      });
      return;
  }
}

// ── Planner picks ────────────────────────────────────────────────────────────

/** A settings write's session, as its body names it: absent with none, which changes the default alone (ADR-0085). */
const named = ({ sessionId }: { sessionId?: string }): { sessionId?: string } => (sessionId ? { sessionId } : {});

function keepPick(deps: EffectDeps, effect: PickEffect, planner: PickedPlanner): void {
  if (!effect.sessionId) deps.dispatch({ type: 'plannerAccepted', pick: pickOf(effect), planner });
}

function dropPick(deps: EffectDeps, effect: PickEffect): void {
  if (!effect.sessionId) deps.dispatch({ type: 'plannerRefused', pick: pickOf(effect) });
}

// ── Clipboard ────────────────────────────────────────────────────────────────

const pipeToClipboardDefault = (command: string, text: string): void => {
  execSync(command, { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
};

/**
 * The terminal's own "put this on the clipboard": ESC ] 52 ; c ; <base64> BEL.
 * Only reached when the host has no clipboard binary — plenty of emulators
 * (VTE before 0.76, xterm without `allowWindowOps`) drop it on the floor, which
 * is why `clipboardCopyCommand` is tried first.
 */
function osc52(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
}

async function saveMaxParallel(deps: EffectDeps, limit: number): Promise<void> {
  await deps.api.updateSettings({ env: { ORDEWELL_MAX_PARALLEL: String(limit) } });
  deps.setEnvVar('ORDEWELL_MAX_PARALLEL', String(limit));
}

/**
 * A released selection, onto the clipboard. Synchronous and never throwing: a
 * missing `xclip`, or one that cannot open the display, falls through to the
 * terminal route rather than reporting a copy that did not happen.
 */
function copySelection(deps: EffectDeps, text: string): void {
  if (!text) return;
  const lines = text.split('\n').length;
  const command = clipboardCopyCommand(deps.hasBin);

  if (command) {
    try {
      (deps.pipeToClipboard ?? pipeToClipboardDefault)(command, text);
      deps.dispatch({ type: 'notice', message: `Copied ${lines} ${lines === 1 ? 'line' : 'lines'}.`, holdPlace: true });
      return;
    } catch {
      // fall through to OSC 52
    }
  }

  deps.writeTerminal(osc52(text));
  deps.dispatch({
    type: 'notice',
    holdPlace: true,
    message: `Copied ${lines} ${lines === 1 ? 'line' : 'lines'} through the terminal: no clipboard tool here (pbcopy, xclip, xsel or wl-copy), so it only lands if your terminal supports OSC 52.`,
  });
}

// ── Shared steps ─────────────────────────────────────────────────────────────

/** Per client, the newest preview read it started; answers carry the number they answer. */
const previewReads = new WeakMap<object, number>();
/** Per client, the newest settings read it started; an older answer must not paint over a newer one (ADR-0030). */
const settingsReads = new WeakMap<object, number>();

type SettingsAnswer = Awaited<ReturnType<OrdewellApi['getSettings']>>;

function nextSettingsRead(api: object): number {
  const read = (settingsReads.get(api) ?? 0) + 1;
  settingsReads.set(api, read);
  return read;
}

/** One settings answer, numbered so an older read cannot replace a newer one. */
function dispatchSettings(deps: EffectDeps, settings: Partial<SettingsAnswer>, sessionId?: string, read = nextSettingsRead(deps.api)): void {
  deps.dispatch({ type: 'settingsLoaded', settings, read, ...(sessionId ? { sessionId } : {}) });
}

/** Per client and name, whether a read is out and the last one asked for meanwhile. */
const reads = new WeakMap<object, Map<string, { next: (() => Promise<void>) | null }>>();

/** One read of a kind at a time: a tree can move many times while one is out, and only the last asked for is owed then. */
async function latestOnly(api: object, name: string, read: () => Promise<void>): Promise<void> {
  const mine = reads.get(api) ?? new Map<string, { next: (() => Promise<void>) | null }>();
  reads.set(api, mine);
  const out = mine.get(name);
  if (out) {
    out.next = read;
    return;
  }
  const slot: { next: (() => Promise<void>) | null } = { next: read };
  mine.set(name, slot);
  try {
    while (slot.next) {
      const now = slot.next;
      slot.next = null;
      await now();
    }
  } finally {
    mine.delete(name);
  }
}

const CANNOT_STOP_BELOW = 'The Ordewell server running here is an older version that cannot stop a task in a subplanner\'s plan. Restart it to update it, or stop the whole run.';

async function refusable(deps: EffectDeps, childId: string, call: () => Promise<unknown>, text?: string): Promise<void> {
  try {
    await call();
  } catch (err) {
    // Anything else is the daemon being away, which `runEffect` revives; a
    // refusal is the daemon's word on this plan, and the person's text is theirs.
    if (!(err instanceof DaemonRefusal)) throw err;
    deps.dispatch({ type: 'childFailed', sessionId: childId, message: err.message, ...(err.code ? { code: err.code } : {}), ...(text ? { text } : {}) });
  }
}

/** An older daemon has no such route, and says so with a bare 404. */
async function stopChildTask(api: OrdewellApi, rootId: string, planId: string, taskId: string): Promise<void> {
  try {
    await api.stopChildTask(rootId, planId, taskId);
  } catch (err) {
    if (err instanceof DaemonRefusal && err.status === 404 && !err.code) throw new DaemonRefusal(CANNOT_STOP_BELOW, err.status);
    throw err;
  }
}

async function readChild(deps: EffectDeps, rootId: string, childId: string): Promise<void> {
  await refusable(deps, childId, async () => {
    deps.dispatch({ type: 'childOpened', sessionId: childId, view: await deps.api.getChild(rootId, childId) });
  });
}

/**
 * A request that spawns runner work, with the session's socket listening
 * before it goes out — the orchestrator may launch at once, and a
 * status_update emitted before the socket listened is lost, which is how a
 * started task ended up with no running icon — and waited on until the run settles.
 */
function withRun(deps: EffectDeps, sessionId: string, request: () => Promise<unknown>): Promise<void> {
  return sessionLink(deps, sessionId).withRun(request);
}

/**
 * One planner turn: its messages stream over the websocket while the REST call
 * is in flight, and the reply is either a question or a plan.
 */
async function converse(deps: EffectDeps, sessionId: string, call: () => Promise<unknown>, opening = false): Promise<void> {
  const link = sessionLink(deps, sessionId);
  const { inbound } = link;
  let lost: string | null = null;
  // A reply that arrived but could not be used or shown. The daemon took the
  // turn and answered it, so it is its own error, not a loss: the session stays.
  let unusable: { err: unknown; shown: boolean } | null = null;

  try {
    // Listening before the call: the daemon broadcasts the turn's start the
    // moment the call reaches it. A socket that cannot open costs the progress
    // display, not the turn.
    await link.ensure();
    const sentAt = Date.now();
    let plan: unknown;
    try {
      plan = await call();
    } catch (err) {
      // Only a failure of the call itself can leave the turn running: one
      // before it went out, or one the daemon answered, is the turn's own end.
      if (err instanceof UnreadableResponseError) unusable = { err, shown: false };
      else if (deliveryOf(err) === 'unknown') lost = describeLoss(err, Date.now() - sentAt);
      else throw err;
    }
    if (lost === null && unusable === null) {
      try {
        inbound.flush();
        // Speak the turn before `planUpdated` settles it: the settle is also what
        // drains the next queued prompt, so the reply would otherwise land after
        // the prompt that queue sent, in the wrong order. The socket usually
        // delivered the same words; the backfill is dropped when it did.
        for (const reply of turnReplies(plan)) inbound.backfill(reply.content, reply.timestamp, reply.runs);
        deps.dispatch({ type: 'planUpdated', plan, sessionId });
      } catch (err) {
        unusable = { err, shown: true };
      }
    }
  } finally {
    inbound.flush();
  }
  if (unusable) {
    const { err, shown } = unusable;
    deps.dispatch({ ...failedFrom(shown ? new Error(`The planner's reply arrived but could not be shown: ${explain(err)}`) : err), turn: true, sessionId });
  } else if (lost !== null) {
    await settleLostReply(deps, sessionId, { opening, reason: lost });
  }
  // A turn's gate can have re-probed a signed-out planner and found it signed
  // in outside the TUI; the welcome line and picker still hold the old verdict.
  // A reload that fails is not the turn's failure.
  try {
    await loadRunners(deps, sessionId);
  } catch {
    // The turn's own outcome stands; the next refresh asks again.
  }
}

/**
 * Why a request that went out got no answer, in a few words and without the
 * request: a timeout or a broken connection, how long it waited and, for a
 * timeout, the bound it hit — when the request had one. What the user needs to tell a
 * configured bound from a reset, and a turn's own end from either.
 */
function describeLoss(err: unknown, elapsedMs: number): string {
  const waited = `after ${formatElapsed(elapsedMs)}`;
  if (err instanceof RequestTimeoutError) {
    if (err.timeoutMs === undefined) return `timed out ${waited}, no bound configured`;
    const bound = `${formatElapsed(err.timeoutMs)}${err.viaEnv ? ' from ORDEWELL_HTTP_TIMEOUT_MS' : ''}`;
    return `timed out ${waited}, limit ${bound}`;
  }
  return `the connection broke ${waited}`;
}

function formatElapsed(ms: number): string {
  return ms < 10_000 ? `${Math.round(ms)} ms` : `${Math.round(ms / 1000)} s`;
}

/**
 * The reply to a planner turn's call never came back, so whether the turn is
 * running, finished or never arrived is the daemon's to say. The session and
 * the queue stay as they are, nothing is sent again, and the session is read
 * back to show what the daemon holds. Cleared only when the daemon holds none.
 */
async function settleLostReply(deps: EffectDeps, sessionId: string, how: { opening: boolean; reason: string }): Promise<void> {
  deps.dispatch({ type: 'turnLost', sessionId, reason: how.reason });
  await readBackSession(deps, sessionId, { opening: how.opening, turnEnded: false, reason: how.reason });
}

/** How often a session the daemon is yet to open is asked for again. */
const OPENING_LOOK_MS = 1000;

/**
 * Adopting a live session returns the daemon's current state without
 * disturbing it. `turnEnded` is whether the stream has already said the turn is
 * over: only then is a failure to read back one that ends it.
 */
async function readBackSession(deps: EffectDeps, sessionId: string, how: { opening: boolean; turnEnded: boolean; reason?: string }): Promise<void> {
  try {
    const { plan, plannerTurnId, plannerCompaction } = await deps.api.adoptSession(sessionId, deps.workspace);
    deps.dispatch({
      type: 'turnReconciled', plan, plannerTurnId, ...(plannerCompaction ? { plannerCompaction } : {}),
      chat: restoredChat(plan, sessionId), sessionId, ...(how.reason ? { reason: how.reason } : {}),
    });
    // A daemon that had dropped the session re-adopted it from the file: its
    // run settings may be the file's now, not the copy this view held (ADR-0030).
    await reloadSession(deps, sessionId);
  } catch (err) {
    // The goal is there and waits for the planner to be found: there is no session to show yet, and nothing to send again.
    if (err instanceof DaemonRefusal && err.opening && how.opening) {
      await new Promise((resolve) => setTimeout(resolve, OPENING_LOOK_MS));
      return readBackSession(deps, sessionId, how);
    }
    if (err instanceof DaemonRefusal && err.code === 'session_not_found' && how.opening) {
      sessionLink(deps, sessionId).close();
      deps.dispatch({ type: 'sessionCleared', sessionId });
      deps.dispatch({ type: 'failed', message: 'The reply was lost and the server holds no session for it. Send your goal again to start over.', code: err.code, turn: true, sessionId });
      return;
    }
    if (how.turnEnded || (err instanceof DaemonRefusal && err.code === 'session_not_found')) {
      deps.dispatch({ ...failedFrom(err), turn: true, sessionId });
      return;
    }
    deps.dispatch({ type: 'notice', level: 'error', message: `Could not read the session back from the server: ${explain(err)}`, sessionId });
  }
}

/** The stream skipped a broadcast: the conversation, plan and run are read again from the daemon, without disturbing anything it runs. */
async function resyncConversation(deps: EffectDeps, sessionId: string): Promise<void> {
  try {
    const { plan, run, conversation } = await deps.api.getSession(sessionId, deps.workspace);
    // The phase-tagged plan keeps no transcript: the route sends it beside the plan, and a daemon that predates that sent none.
    deps.dispatch({ type: 'conversationResynced', chat: restoredChat(conversation ?? plan, sessionId), sessionId });
    deps.dispatch({ type: 'planRefreshed', plan, sessionId });
    if (run) deps.dispatch({ type: 'runSnapshot', view: run, sessionId });
  } catch (err) {
    deps.dispatch({ type: 'notice', level: 'error', message: `Missed part of this session and could not read it back from the server: ${explain(err)}`, sessionId });
  }
}

/** The conversation a saved plan reopens with: its transcript, research log and token line. */
function restoredChat(plan: unknown, sessionId: string): ChatRestored {
  const saved = plan as Pick<SurfacePlan, 'conversationHistory' | 'researchLog' | 'plannerUsage' | 'pendingTurns'> | null;
  return {
    type: 'chatRestored',
    history: saved?.conversationHistory ?? [],
    ...(saved?.researchLog ? { researchLog: saved.researchLog } : {}),
    ...(saved?.plannerUsage ? { plannerUsage: saved.plannerUsage } : {}),
    ...(saved?.pendingTurns ? { pendingTurns: saved.pendingTurns } : {}),
    sessionId,
  };
}

/**
 * The replies the turn settled on, in order, each with the timestamp and runs a
 * socket copy of it would carry. Only a plain entry is a reply: the markers a
 * turn leaves after it — a plan committed, a run autorun started, a skill
 * loaded — are drawn by their own broadcasts, and spoken here they were a
 * second planner line. Nothing before the user's message is this turn's.
 */
function turnReplies(plan: unknown): Array<Pick<SerializedConversationMessage, 'content' | 'runs'> & { timestamp?: string }> {
  const history = (plan as Pick<SurfacePlan, 'conversationHistory'> | null)?.conversationHistory ?? [];
  const replies: Array<Pick<SerializedConversationMessage, 'content' | 'runs'> & { timestamp?: string }> = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (isUserMessage(entry)) break;
    if (entry.role === 'assistant' && entry.kind === undefined) {
      const { content, timestamp, runs } = entry;
      replies.unshift({ content, ...(timestamp ? { timestamp } : {}), ...(runs ? { runs } : {}) });
    }
  }
  return replies;
}

/** One client's edits go in order, so a quick second one names the plan the first left (see `planEditChain`). */
const editChains = new WeakMap<object, ReturnType<typeof planEditChain>>();

/**
 * A call that carries typed words nothing else on screen holds any more. A
 * refused connection is left out: `runEffect` sends the same call again.
 */
async function keepingWords<T>(deps: EffectDeps, sessionId: string, text: string | undefined, taskId: string | undefined, send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (err) {
    if (text && !isConnectionRefused(err)) deps.dispatch({ type: 'wordsRefused', sessionId, ...(taskId ? { taskId } : {}), text });
    throw err;
  }
}

/**
 * One plan edit. A refusal because the plan moved on (ADR-0084 M8) shows the
 * newer plan the daemon answered with; the refusal's words are the error line.
 */
async function editPlan(deps: EffectDeps, sessionId: string, seen: string | undefined, send: (revision: string | undefined) => Promise<{ revision?: string } | void>): Promise<void> {
  let chain = editChains.get(deps.api);
  if (!chain) editChains.set(deps.api, chain = planEditChain());
  try {
    await chain(seen, async (revision) => (await send(revision)) ?? {});
  } catch (err) {
    if (err instanceof DaemonRefusal && err.plan) deps.dispatch({ type: 'planRefreshed', plan: err.plan, sessionId });
    throw err;
  }
}

async function refreshPlan(deps: EffectDeps, sessionId: string): Promise<void> {
  const { plan, run } = await deps.api.getSession(sessionId, deps.workspace);
  // Not `planUpdated`: that is a turn's end, and a refresh can land in the middle of one.
  deps.dispatch({ type: 'planRefreshed', plan, sessionId });
  // The Session's own word on the run, isolation marks and handoff included.
  if (run) deps.dispatch({ type: 'runSnapshot', view: run, sessionId });
}

/**
 * An account's change as this surface shows it: the list the daemon answered
 * with, the runners it now offers, and what was done. The models come last,
 * since asking a new account's agent for them is the slow part.
 */
async function accountsChanged(deps: EffectDeps, sessionId: string | undefined, { accounts, agents }: AccountsResponse, message: string): Promise<void> {
  deps.dispatch({ type: 'accountsLoaded', accounts: { accounts, agents } });
  await loadRunners(deps, sessionId);
  deps.dispatch({ type: 'notice', message });
  await loadModels(deps);
}

/** What the daemon holds of the catalog, drawn at once; no agent is asked. Answers what it drew. */
async function loadHeldModels(deps: EffectDeps): Promise<Catalog> {
  const catalog = normalizeCatalog(await deps.api.getModels({ cached: true }));
  deps.dispatch({ type: 'modelsLoaded', ...catalog });
  return catalog;
}

/** One read of the catalog within the daemon's bound, drawn; the answer names the runners still being asked. `refresh` is the user's own. */
async function readModels(deps: EffectDeps, refresh = false): Promise<ModelsResponse> {
  const answer = await deps.api.getModels({ partial: true, ...(refresh ? { refresh: true } : {}) });
  deps.dispatch({ type: 'modelsLoaded', ...normalizeCatalog(answer) });
  return answer;
}

/** How often the held catalog is read while the pick waits for one vendor's list, and how long it waits at most (the daemon's own bound on a read). */
const VENDOR_POLL_MS = 250;
const VENDOR_WAIT_MS = 8_000;

/**
 * Until the daemon holds `provider`'s own list, which a pick of its model needs. The full read is
 * started behind, since that is what asks the daemon for the list, and is not waited on: it ends
 * only when the slowest agent has answered. The held catalog is read until the vendor's list is in.
 */
async function awaitVendorModels(deps: EffectDeps, provider: string): Promise<void> {
  readModels(deps).catch(() => undefined);
  const until = Date.now() + VENDOR_WAIT_MS;
  for (;;) {
    const catalog = await loadHeldModels(deps);
    if (catalog.orchestratorModels.some((option) => option.apiProvider === provider) || Date.now() >= until) return;
    await new Promise((resolve) => setTimeout(resolve, VENDOR_POLL_MS));
  }
}

/**
 * The catalog as it fills in, as Desktop reads it: what the daemon holds,
 * drawn at once, so a list never blanks; then what answers within its bound;
 * then each runner still being asked, as it answers. `held` is false where
 * the held lists are drawn already.
 */
async function loadModels(deps: EffectDeps, rediscover = false, held = true): Promise<void> {
  if (held) await loadHeldModels(deps);
  const first = await readModels(deps, rediscover);
  // Never a refresh: that would start the slow runner over.
  await followPendingModels(first, {
    read: () => deps.api.getModels({ partial: true }),
    current: () => true,
    apply: (answer) => deps.dispatch({ type: 'modelsLoaded', ...normalizeCatalog(answer) }),
  });
}

/**
 * The rest of the catalog after a pick, behind it: the pick was made from the
 * held lists, and the agents' own fill in as they answer. A read that fails
 * leaves what is drawn and says so.
 */
function fillModelsInBackground(deps: EffectDeps): void {
  loadModels(deps, false, false).catch((err: unknown) => {
    if (!isConnectionRefused(err)) deps.dispatch(failedFrom(err));
  });
}

/**
 * The CLI's short-id rule against the daemon's session list rather than local
 * files, since the workspace may live on another machine.
 */
async function resolveDeleteSessionId(
  id: string,
  deps: EffectDeps,
): Promise<{ sessionId: string } | { error: string }> {
  if (!id || id.startsWith(SESSION_PREFIX)) return { sessionId: id };
  const sessions = await deps.api.getSessions(deps.workspace);
  return resolveDeleteId(id, sessions.map((s) => String(s.id)));
}

async function loadSessions(deps: EffectDeps): Promise<void> {
  // Before the read, so a pin made elsewhere after it is heard. A TUI that
  // follows no session has no socket to hear one on.
  deps.followSessionList?.();
  // Read beside the list: a daemon that cannot answer them (one older than the pin routes) still lists the sessions.
  const reading = Promise.resolve().then(() => deps.api.getSessionPins(deps.workspace)).then(({ pins }) => pins, () => undefined);
  const sessions = await deps.api.getSessions(deps.workspace);
  const pins = await reading;
  const list: SessionView[] = sessions.map((s) => ({
    id: String(s.id),
    goal: String(s.goal ?? ''),
    taskCount: Number(s.taskCount ?? 0),
    status: String(s.status ?? ''),
    createdAt: String(s.createdAt ?? ''),
    ...(s.run?.live ? { run: s.run } : {}),
    ...(s.planner?.live ? { planner: s.planner } : {}),
    ...(s.connected ? { connected: s.connected } : {}),
    ...(typeof s.dataBytes === 'number' ? { dataBytes: s.dataBytes } : {}),
    ...(s.heldBy ? { heldBy: s.heldBy } : {}),
  }));
  deps.dispatch({ type: 'sessionsLoaded', sessions: list, ...(pins ? { pins } : {}) });
  // After the read, so a daemon that cannot answer is not asked again on a timer.
  deps.sessionListRead?.();
}

/**
 * The child owns the terminal for as long as it runs (`deps.login` hands it
 * over and takes it back), so core's one sign-in wait asks nothing while it
 * runs and sets no time limit: the person at the terminal ends it. The
 * answer reaches the transcript once the runners have been read again, so
 * the welcome line and picker agree with it.
 */
async function signIn(
  deps: EffectDeps,
  { command, env, runner, label, sessionId }: { command: readonly string[]; env?: Record<string, string>; runner: string; label: string; sessionId?: string },
): Promise<void> {
  const { dispatch } = deps;
  let end: LoginEnd;
  try {
    const argv = deps.loginArgv?.(runner) ?? command;
    end = await (env ? deps.login(argv, env) : deps.login(argv));
  } catch (err) {
    // Nothing ran, so there is no sign-in to wait for: the reason is the answer.
    dispatch({ type: 'notice', message: explain(err) });
    return;
  }
  // The login has already run, so a read that cannot reach the daemon must
  // not escape to `runEffect`'s connection-refused retry: that would hand
  // the tty to the same command a second time. Say the list is stale and
  // leave the revival to a later /refresh.
  let unreachable = false;
  const row = async (options?: { recheck: string }) => {
    try {
      return (await loadRunners(deps, sessionId, options)).runners.find((r) => r.id === runner);
    } catch (err) {
      if (isConnectionRefused(err)) unreachable = true;
      throw err;
    }
  };
  const outcome = await waitForSignIn({
    ended: Promise.resolve(end),
    pollWhileRunning: false,
    timeoutMs: Infinity,
    // A failed login still reloads the list; the agent's status command has the last word on it.
    signedIn: async () => (await row())?.auth?.state === 'signed-in',
    // A login that finished is the user's recovery: the daemon forgets the
    // refusal it recorded and asks the agent again (ADR-0052).
    recheck: async () => recheckVerdict(await row({ recheck: runner })),
  });
  const message = describeSignInOutcome(outcome, { runner, label });
  dispatch({
    type: 'notice',
    message: unreachable ? `${message} The runner list could not be refreshed: the server is not answering.` : message,
  });
}

/** A rechecked row's verdict, with the ways in its readiness marks as a missing key, which the verdict alone may not. */
function recheckVerdict(row: RunnersResponse['runners'][number] | undefined): SignInVerdict | undefined {
  if (!row?.auth) return undefined;
  const readiness = runnerEntryReadiness(row);
  const signIn = readiness.kind === 'blocked' ? readiness.signIn : row.auth.signIn;
  return { state: row.auth.state, ...(signIn ? { signIn } : {}) };
}

async function loadRunners(deps: EffectDeps, sessionId?: string, options?: { recheck?: string; cached?: boolean }): Promise<RunnersResponse> {
  const state = await deps.api.getRunners(undefined, sessionId ? { ...options, sessionId } : options);
  deps.dispatch({
    type: 'runnersLoaded',
    sessionId: sessionId ?? null,
    // The daemon's own rows, auth included: re-typing the bag here is how the
    // login verdict used to get dropped before any surface could flag it.
    runners: state.runners ?? [],
    ...(state.platform ? { platform: state.platform } : {}),
    orchestratorModel: state.orchestratorModel,
  });
  return state;
}

/**
 * The runner list re-detects the installed agent on the daemon, which can
 * change who plans, so the settings are read once it has answered: read beside
 * it, they would still name the planner from before an agent was installed.
 */
async function loadRunnersThenSettings(deps: EffectDeps, sessionId?: string, options?: { recheck?: string }): Promise<void> {
  await loadRunners(deps, sessionId, options);
  await loadSettings(deps, sessionId);
}

async function loadSettings(deps: EffectDeps, sessionId?: string): Promise<void> {
  const read = nextSettingsRead(deps.api);
  const settings = await deps.api.getSettings(sessionId);
  dispatchSettings(deps, settings, sessionId, read);
}

/**
 * One toggle at a time: each request rewrites the same stored list, so firing
 * them together would have the last write drop the others. One the daemon
 * refuses is let go of, with those after it, rather than held for the next
 * session.
 */
async function toggleRunners(deps: EffectDeps, changes: readonly RunnerChange[], sessionId: string | undefined): Promise<void> {
  for (const [index, { runner, enabled }] of changes.entries()) {
    try {
      await (sessionId ? deps.api.setRunnerEnabled(runner, enabled, sessionId) : deps.api.setRunnerEnabled(runner, enabled));
    } catch (err) {
      // A refused connection is replayed, toggle and all; any other answer refused it.
      if (!isConnectionRefused(err)) {
        deps.dispatch({ type: 'runnerPickRefused', changes: changes.slice(index) });
        await loadRunners(deps, sessionId, { cached: true }).catch(() => undefined);
      }
      throw err;
    }
  }
}

/**
 * What a session opened, or left, is read back with: its runner list (ADR-0086)
 * and its settings. Only what the daemon holds changed, so no agent is asked.
 */
async function reloadSession(deps: EffectDeps, sessionId?: string): Promise<void> {
  try {
    await loadRunners(deps, sessionId, { cached: true });
  } catch (err) {
    // What the rows tick is then the last list read, which may be another session's: said, so it is not taken for this one's.
    if (sessionId) deps.dispatch({ type: 'notice', level: 'error', message: `Could not read this session's runners: ${explain(err)} /refresh reads them again.`, sessionId });
  }
  await reloadSettings(deps, sessionId);
}

/**
 * A lifecycle's own settings read. The session already opened, adopted or
 * closed, so a read that fails must not undo that: a later refresh asks again.
 */
async function reloadSettings(deps: EffectDeps, sessionId?: string): Promise<void> {
  try {
    await loadSettings(deps, sessionId);
  } catch (err) {
    // The session itself is the operation that mattered; the panel keeps what it has,
    // but for the planner, which is the session's own (ADR-0085): what is shown may be
    // the last session's, so it is let go, and the person told.
    if (sessionId) deps.dispatch({ type: 'plannerUnread', sessionId, reason: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Reads what the welcome says about repositories and branches. Reads can
 * overlap (launch, a settings change, a refresh); each gets a number the
 * reducer compares, so a slower older answer cannot replace a newer one.
 * A refused connection is left to the caller's revive-and-retry; any other
 * failure is a `failed` preview, never a claim that there is no repository.
 * A `quiet` read is one nobody asked for: it blanks nothing meanwhile and
 * starts no server.
 */
async function loadIsolationPreview(deps: EffectDeps, quiet = false): Promise<void> {
  const read = (previewReads.get(deps.api) ?? 0) + 1;
  previewReads.set(deps.api, read);
  if (!quiet) deps.dispatch({ type: 'isolationPreviewLoading', read });
  try {
    const { preview } = await deps.api.getIsolationPreview(deps.workspace);
    deps.dispatch({ type: 'isolationPreviewLoaded', preview, read });
  } catch (err) {
    if (isConnectionRefused(err)) {
      if (quiet) return;
      throw err;
    }
    deps.dispatch({ type: 'isolationPreviewFailed', message: explain(err), read });
  }
}

/** Per client, the newest read of the last goal it started; an older answer names a session that is no longer the last. */
const lastGoalReads = new WeakMap<object, number>();

/**
 * The start screen's line about the last goal. An extra, so a daemon that
 * cannot answer (one older than the route) leaves the screen without it and
 * says nothing.
 */
async function loadLastGoal(deps: EffectDeps): Promise<void> {
  const read = (lastGoalReads.get(deps.api) ?? 0) + 1;
  lastGoalReads.set(deps.api, read);
  const last = await Promise.resolve().then(() => deps.api.getLastGoal(deps.workspace)).then((answer) => answer.last, () => null);
  if (lastGoalReads.get(deps.api) === read) deps.dispatch({ type: 'lastGoalLoaded', last });
}
