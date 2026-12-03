/**
 * How a runner account is named (ADR-0082): `<runner>:<account>`, such as
 * `claude-code:work`, beside the plain `claude-code`, which stays the agent's
 * default sign-in. Browser-safe, so a surface can tell an account's runner from
 * its agent and label it without the Node-only store.
 */

/** The account part of an account runner id: a lowercase name, digits and inner dashes, at most 32 characters. */
export const ACCOUNT_ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** What every surface shows of one account. */
export interface RunnerAccountRef {
  /** The agent's own runner id, such as `claude-code`. */
  runner: string;
  /** The account's id within that agent, such as `work`. */
  id: string;
  /** `<runner>:<id>`: what a plan, a setting and the planner picker name it by. */
  runnerId: string;
  /** The name the user gave it, such as `Work`. */
  label: string;
}

export function accountRunnerId(runner: string, account: string): string {
  return `${runner}:${account}`;
}

/** A runner id split into its agent and, for an account's runner, the account; no other runner id holds a `:`. */
export function splitRunnerId(runnerId: string): { runner: string; account?: string } {
  const at = runnerId.indexOf(':');
  if (at <= 0) return { runner: runnerId };
  const account = runnerId.slice(at + 1);
  return ACCOUNT_ID.test(account) ? { runner: runnerId.slice(0, at), account } : { runner: runnerId };
}

/** The agent an account's runner signs in to; any other runner id unchanged. */
export function baseRunnerOf(runnerId: string): string {
  return splitRunnerId(runnerId).runner;
}

export function isAccountRunnerId(runnerId: string): boolean {
  return splitRunnerId(runnerId).account !== undefined;
}

/** `Claude Code · Work`: how a runner list and the planner picker name an account's runner. */
export function accountRunnerLabel(agentLabel: string, accountLabel: string): string {
  return `${agentLabel} · ${accountLabel}`;
}

/** The id a label suggests: lowercase, words joined by dashes; `account` when nothing of it is left. */
export function accountIdFor(label: string): string {
  const id = label.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
  return id || 'account';
}
