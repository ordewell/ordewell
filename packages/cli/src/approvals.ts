/**
 * The CLI's side of a planner approval prompt.
 *
 * Kept out of `plan.ts` so it is testable without a server, a socket, or a TTY:
 * the whole interaction is a pure function of the event plus three injected
 * capabilities. `plan.ts` supplies the real reader, stderr, and API client.
 */

import { inset, visibleRequest } from './tui/ansi';

export interface ApprovalDeps {
  respond: (sessionId: string, approvalId: string, granted: boolean) => Promise<unknown>;
  ask: (question: string) => Promise<string>;
  write: (text: string) => void;
  /** `--yes`: grant without prompting. Still printed, so the log records what ran. */
  autoApprove?: boolean;
  /** False in a pipe or CI, where there is nobody to answer. Defaults to true. */
  interactive?: boolean;
}

/** A socket event, which may or may not be an approval request. */
export interface ApprovalEvent {
  type: string;
  id?: unknown;
  kind?: unknown;
  subject?: unknown;
  scope?: unknown;
  detail?: unknown;
  /** A script task's start: what it runs, one command to a line (ADR-0035). */
  body?: unknown;
  [key: string]: unknown;
}

/** The whole of a request's text, its further lines set in under the first: only Ordewell's own lines start at the prompt's margin. */
const asked = (text: unknown): string => inset(visibleRequest(String(text ?? '')));

/** Every character of it is printed, one a terminal would act on as its code: the answer is about exactly this text. */
export function describeApproval(event: ApprovalEvent): string {
  const subject = asked(event.subject);
  const scope = asked(event.scope);
  const detail = event.detail ? asked(event.detail) : '';

  const headline = event.kind === 'shell_command'
    ? `The planner wants to run a command:\n    ${subject}`
    : event.kind === 'url_fetch'
      ? `The planner wants to fetch a URL:\n    ${subject}`
      : event.kind === 'web_search'
        ? `The planner wants to search the web:\n    ${subject}`
        : event.kind === 'mcp_tool'
          ? `The planner wants to use an MCP tool:\n    ${subject}`
          : event.kind === 'mcp_server'
            ? `The planner wants to start an MCP server the repository declares:\n    ${subject}`
            : event.kind === 'task_start'
              ? `The planner wants to start work:\n    ${subject}`
              : `The planner wants to read a path outside the workspace:\n    ${subject}`;

  // `detail` disambiguates the `external_path` case in particular: an
  // auto-tier command like `cat` touching an outside path reads identically
  // to a plain `read_file` without it.
  const detailLine = detail ? `\n  ${detail}` : '';

  // A start is asked every time (ADR-0029), so its answer grants nothing more.
  // A script's body is printed whole: the consent is to what runs (ADR-0035).
  if (event.kind === 'task_start') {
    const body = event.body ? `\n${visibleRequest(String(event.body)).split('\n').map((line) => (line ? `      ${line}` : '')).join('\n')}` : '';
    return `${headline}${detailLine}${body}`;
  }
  // The grant is deliberately wider than the request, so say so rather than
  // letting the user discover it when the next call does not prompt.
  return `${headline}${detailLine}\n  Approving also allows: ${scope}`;
}

/**
 * A decision reached with no round-trip prompt (pre-approved, remembered from
 * earlier this session, or the operator's mode floor) previously printed
 * nothing at all — indistinguishable, in the headless log, from the model
 * never having needed approval in the first place.
 */
export function describeApprovalDecision(event: ApprovalEvent & { granted?: unknown; source?: unknown }): string {
  const subject = asked(event.subject);
  const source = String(event.source ?? '');
  const label = source === 'pre-approved' ? 'pre-approved'
    : source === 'remembered' ? 'remembered'
    : source === 'mode' ? 'policy'
    : source === 'excluded' ? 'excluded'
    : source === 'guard' ? 'blocked address'
    : source === 'secret' ? 'secret check'
    : source === 'budget' ? 'web-read budget'
    : source === 'unsupported' ? 'not usable on this runner version'
    : 'no approval channel';
  return `${event.granted ? 'Auto-approved' : 'Auto-denied'} (${label}): ${subject}`;
}

/**
 * One handler per planning run, each owning its own answered-id memory — a
 * reconnecting socket can replay a request, and answering twice would either
 * double-prompt or 409. Deliberately not module-level state: that leaks
 * between runs in the same process.
 */
export function createApprovalHandler(sessionId: string, deps: ApprovalDeps) {
  const answered = new Set<string>();
  return (event: ApprovalEvent) => handleApprovalEvent(sessionId, event, deps, answered);
}

export async function handleApprovalEvent(
  sessionId: string,
  event: ApprovalEvent,
  deps: ApprovalDeps,
  answered: Set<string> = new Set(),
): Promise<void> {
  if (event.type === 'approval_decided') {
    deps.write(`\n${describeApprovalDecision(event)}\n`);
    return;
  }
  if (event.type !== 'approval_request') return;
  const id = String(event.id ?? '');
  if (!id || answered.has(id)) return;
  answered.add(id);

  const interactive = deps.interactive ?? true;
  deps.write(`\n${describeApproval(event)}\n`);

  let granted: boolean;
  if (deps.autoApprove) {
    granted = true;
    deps.write('  Approved automatically (--yes).\n');
  } else if (!interactive) {
    granted = false;
    // A start is asked every time, so no allowlist settles it: the user's own start is the way through.
    deps.write(event.kind === 'task_start'
      ? '  Not started: there is no terminal here to ask you. Start it yourself with `ordewell run`, or Execute plan in the TUI or VS Code.\n'
      : '  Denied: no interactive terminal. Re-run with --yes, or pre-approve via ORDEWELL_APPROVAL_ALLOW.\n');
  } else {
    const answer = (await deps.ask('  Allow? [y/N] ')).trim().toLowerCase();
    granted = answer === 'y' || answer === 'yes';
  }

  try {
    await deps.respond(sessionId, id, granted);
  } catch {
    // The planner's own timeout will deny this request; failing the whole
    // planning run because one answer could not be delivered would be worse.
    deps.write('  (could not deliver the answer: the planner will treat it as denied)\n');
  }
}
