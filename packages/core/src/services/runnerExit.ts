/**
 * What a stopped runner says about why it stopped, and what ending an attempt
 * does to the runner it leaves behind. TaskOrchestrator acts on the answers.
 */

import { connectorFor } from './harness/connectors';
import type { ModeRefused, UsageLimitField } from './harness/AgentAdapter';
import { declaredLimit } from './harness/limitMessages';

/**
 * Why a runner stopped, as far as the tail of its own output says. `usage-limit`
 * is the account, not the task, running out; `transient` is its provider, or
 * the network to it, failing the turn, which a later try of the same turn may not meet
 * (ADR-0018 E1); anything else is `stopped`.
 */
export type RunnerStop = 'usage-limit' | 'transient' | 'stopped';

/**
 * What a runner says when its account, not the task, ran out. A stop with no
 * `task_complete` call that names a limit is retryable once the limit resets, so it pauses the
 * task instead of failing it. Deliberately narrow: a false positive would leave
 * a genuinely broken task waiting on the user forever, and the words below are
 * the ones the runners print for this and nothing else. Claude Code names
 * the limit it hit ("You've hit your 5-hour limit", "… your Opus limit"), so
 * its phrase is taken whatever the name, as its reset reader takes it.
 */
const USAGE_LIMIT_RE = /\b(?:usage|session|weekly|daily|monthly) limit\b|\byou['’]ve hit your (?:[\w'’-]+ ){0,3}?limit\b|\brate limit (?:exceeded|reached)\b|\brate[- ]limited\b|\blimit (?:will )?reset\b|\bquota (?:exceeded|reached)\b|\btoo many requests\b/i;

/**
 * What a runner says when its provider, not the account or the task, failed
 * the turn: a 5xx, an overload, a provider's own error (ADR-0018 E1). As narrow
 * as the limit's words, for the same reason: a false positive retries a turn
 * that will fail the same way, and only then asks the user. A bare number is
 * never enough, since a turn's error can quote a test's.
 */
const TRANSIENT_RE = /\bAPI Error: 5\d\d\b|\b(?:HTTP|status(?: code)?)[ :]*5\d\d\b|\b(?:internal server error|bad gateway|service unavailable|gateway timeout)\b|\boverloaded(?:_error)?\b|\bapi_error\b/i;

/**
 * What a runner says when the network between it and its provider failed: a
 * name that did not resolve (EAI_AGAIN, ENOTFOUND), a connection refused,
 * reset or timed out, Claude Code's "Can't reach the API server", an SDK's
 * "Connection error" or "Request timed out", Node's `fetch failed`. An outage
 * is waited out on the same backoff, not counted out (ADR-0018 E1). The error
 * codes are Node's own names for these and nothing else; a test's timeout is
 * not one, so a bare "timed out" is never enough.
 */
const NETWORK_RE = /\bcan(?:no|['’])?t reach the API\b|\b(?:EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b|\bconnection error\b|\bAPIConnection(?:Timeout)?Error\b|\b(?:request|connection) timed out\b|\bfetch failed\b|\bsocket hang up\b/i;

/**
 * A router's words for any upstream failure, its status beside them. Only the
 * status says whose: a 4xx other than a throttle's 429 (a bad key, a context
 * too long) is the request's, and fails the same way on every try. A context
 * too long says so in words even where no status is printed, and OpenCode 2.x
 * names a refusal by its type where it prints no status, as for an error raised
 * mid-stream: a bad key or request, a spent quota, a content filter, an
 * operation or model the provider lacks. Its invalid output stays retryable, as
 * another sample may parse. Reading a 4xx where there is none only asks the
 * user sooner, so this errs wide.
 */
const PROVIDER_ERROR_RE = /\bprovider returned error\b/i;
const CLIENT_ERROR_RE = /(?:\bAPI Error:|\bHTTP(?:\/[\d.]+)?|\bstatus(?:[ _]?code)?|\berror|"(?:code|status|status_?code)"\s*:\s*"?)[ :]*4(?!29)\d\d\b|\b4(?!29)\d\d\s+provider returned error\b|\bprovider\.(?:auth|invalid-request|quota|content-filter|unsupported-operation|no-route)\b|\bmaximum context length\b|\bcontext[ _]length[ _]exceeded\b/i;

/** A provider's throttle, once the runner's own field has said it is not the account's limit. */
const THROTTLE_RE = /\brate[- ]?limit|\btoo many requests\b|\b429\b/i;

/**
 * The backoff before each try of a turn its provider failed, a task's and the
 * planner's alike (ADR-0018 E1); its length is how many tries the turn gets
 * before its error goes to the user.
 */
export const PROVIDER_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000];

/**
 * The delay before each try of a turn that failed on its provider, its
 * account's balance or its login, or on a usage limit whose reset nobody
 * knows, at Act: a minute, doubling, at most half an hour, and never given up,
 * since such a failure ends by itself or by a top-up or login nobody tells
 * Ordewell of. `tries` is how many came before this one.
 */
export function retryDelayMs(tries: number): number {
  return Math.min(RETRY_FIRST_MS * 2 ** Math.max(0, tries), RETRY_MAX_MS);
}

const RETRY_FIRST_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;

/**
 * How a structured turn that ended without a `task_complete` call failed, as
 * its retry reads it: its provider or the network (`transient`), its
 * account's balance (`funds`), its login (`auth`), its usage limit, or
 * anything else, which no wait fixes.
 */
export type TurnFailureKind = 'transient' | 'funds' | 'auth' | 'usage-limit' | 'other';

/**
 * What a runner says when its account has no money left to spend: Anthropic's
 * "Credit balance is too low", OpenAI's `insufficient_quota` and its "check
 * your plan and billing details", a 402. Narrow, as the limit's words are.
 */
const FUNDS_RE = /\bcredit balance is too low\b|\binsufficient[ _](?:funds|credits?|balance|quota)\b|\bcheck your plan and billing\b|\bpayment required\b|\b(?:API Error:|HTTP|status(?: code)?)[ :]*402\b|\bout of credits\b/i;

/**
 * What a runner or a tool it relies on says when it is not signed in: a key
 * refused, a login asked for (Claude Code's "/login", `gh auth login`), a 401.
 * A runner's manifest knows its own signed-out line too, which the caller
 * passes in as `signedOut`.
 */
const AUTH_RE = /\binvalid (?:API|x-api|access) key\b|\bplease run \/login\b|\bnot logged in\b|\bgh auth login\b|\bauthentication(?:[ _](?:failed|required|error))\b|\bbad credentials\b|\b(?:API Error:|HTTP|status(?: code)?)[ :]*401\b|\b(?:OAuth )?token (?:has )?(?:expired|been revoked)\b/i;

/**
 * Classify a failed turn's error for its retry. The usage limit outranks the
 * rest, as in {@link classifyRunnerStop}; a balance or a login outranks a
 * transient error, since a provider's 4xx for them can read as its own failure.
 */
export function classifyTurnFailure(failure: TurnFailure, signedOut = false): TurnFailureKind {
  const stop = classifyRunnerStop(failure);
  if (stop === 'usage-limit') return 'usage-limit';
  const tail = failure.message.slice(-USAGE_LIMIT_TAIL);
  if (failure.usageLimit === 'funds' || FUNDS_RE.test(tail)) return 'funds';
  if (signedOut || AUTH_RE.test(tail)) return 'auth';
  return stop === 'transient' ? 'transient' : 'other';
}

/** How much of a stopped runner's tail is read for the limit signature: the error is the last thing it prints. */
const USAGE_LIMIT_TAIL = 4096;

/**
 * A turn's failure as its runner reported it: its words, `usageLimit`
 * where its protocol also says in a field whether it was the limit (Codex's
 * `codexErrorInfo`) or its profile declares the words ({@link withDeclaredLimit}), and `modeRefused` where it started in another mode.
 */
export interface TurnFailure {
  message: string;
  usageLimit?: UsageLimitField;
  /** The runner started in another mode than the one asked for (ADR-0018 B2). */
  modeRefused?: ModeRefused;
}

/**
 * Classify a stopped runner from the tail of its own output, or a failed turn
 * from its error. A runner's own field is believed over its words on whether
 * it was the usage limit; without one, the words decide. The limit outranks a
 * transient error: its words name the account, and retrying before it resets
 * meets it again.
 */
export function classifyRunnerStop(said: string | TurnFailure): RunnerStop {
  const tail = wordsOf(said).slice(-USAGE_LIMIT_TAIL);
  const field = typeof said === 'string' ? undefined : said.usageLimit;
  if (typeof field === 'object' || (field === undefined && USAGE_LIMIT_RE.test(tail))) return 'usage-limit';
  if (field === 'throttle') return 'transient';
  if (TRANSIENT_RE.test(tail) || NETWORK_RE.test(tail) || (PROVIDER_ERROR_RE.test(tail) && !CLIENT_ERROR_RE.test(tail))) return 'transient';
  // A throttle the runner said was not its limit (Codex's `rateLimitExceeded`) is the provider's, and passes.
  if (field === false && THROTTLE_RE.test(tail)) return 'transient';
  return 'stopped';
}

/**
 * The failure with what its runner's declared messages say of a limit, in the
 * field a runner that has one fills itself; unchanged where it already has the
 * field or says nothing declared, and the shared words then decide. Called as
 * the failure is heard, since "resets in 3h" counts from then.
 */
export function withDeclaredLimit<T extends TurnFailure>(runner: string, failure: T, now: Date = new Date()): T {
  const connector = failure.usageLimit === undefined ? connectorFor(runner) : undefined;
  const usageLimit = connector && declaredLimit(connector, failure.message.slice(-USAGE_LIMIT_TAIL), now);
  return usageLimit === undefined ? failure : { ...failure, usageLimit };
}

/**
 * Whether a limit ended a runner that is gone: it exited mid-turn, or refused
 * its start. No session is left to try the turn again in, so a throttle, or a
 * limit about to end, pauses its task too, where it would otherwise fail it.
 */
export function endedOnLimit(runner: string, said: string | TurnFailure): boolean {
  const failure = withDeclaredLimit(runner, typeof said === 'string' ? { message: said } : said);
  return failure.usageLimit === 'throttle' || classifyRunnerStop(failure) === 'usage-limit';
}

function wordsOf(said: string | TurnFailure): string {
  return typeof said === 'string' ? said : said.message;
}

/**
 * When a runner's usage limit resets: the time its failure carries in a field
 * where it has one, else read from the limit message it printed, or null when
 * that runner's wording carries no time Ordewell can read — the task then
 * waits for a manual retry. Each runner words it its own way, so its
 * connector reads it (`usageLimitReset`); a runner without a reader gets none.
 */
export function readUsageLimitReset(runner: string, said: string | TurnFailure, now: Date = new Date()): Date | null {
  const reset = (typeof said === 'string' ? null : reportedReset(said)) ?? readReset(runner, wordsOf(said), now);
  // A reset long past is not this stop's: the words were left over, and acting on them would retry at once.
  if (!reset || reset.getTime() < now.getTime() - DAY_MS) return null;
  return reset;
}

function reportedReset(failure: TurnFailure): Date | null {
  const at = typeof failure.usageLimit === 'object' ? failure.usageLimit.resetsAt : undefined;
  const reset = at === undefined ? null : new Date(at);
  return reset && !Number.isNaN(reset.getTime()) ? reset : null;
}

function readReset(runner: string, output: string, now: Date): Date | null {
  const read = connectorFor(runner)?.usageLimitReset;
  if (!read) return null;
  try {
    return read(output.slice(-USAGE_LIMIT_TAIL), now);
  } catch {
    // An unknown time zone name: the time cannot be placed, so it is not guessed.
    return null;
  }
}

const DAY_MS = 24 * 60 * 60_000;
