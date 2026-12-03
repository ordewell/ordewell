import { getProviderMeta, splitRunnerId, type RunnerAccountEntry } from '@ordewell/core';

/** One runner account's sign-in in a few words, as `ordewell accounts` and `/accounts` list it. */
export function signInWord(account: RunnerAccountEntry): string {
  if (account.reason) return account.reason;
  switch (account.auth?.state) {
    case 'signed-in': return 'signed in';
    case 'signed-out': return 'not signed in';
    default: return 'sign-in not checked';
  }
}

/** What a runner id naming no account here gets, in the words a start is refused with (ADR-0082 A6); null for any other id. */
export function missingAccount(runnerId: string): string | null {
  const { runner, account } = splitRunnerId(runnerId);
  return account === undefined ? null : `No account "${account}" for ${getProviderMeta(runner)?.label ?? runner} on this machine.`;
}
