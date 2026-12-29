import type { UsageLimitField } from './AgentAdapter';
import { limitUntil, resetAfter, type LimitMessages } from './limitMessages';
import type { V2Error } from './openCodeTransport';

/**
 * OpenCode's own limits: its free models, its Go plan and a ChatGPT login.
 * Any other provider's words it passes through, and the shared ones read them.
 */
export const OPENCODE_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'usage-limit',
      example: 'OpenCode Go usage limit reached (weekly, resets in 1d 21h). To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/console/wrk_1/go.',
      says: /\bOpenCode Go (?:[\w -]+ )?usage limit reached\b/,
      source: 'https://github.com/anomalyco/opencode/issues/66699',
    },
    {
      means: 'usage-limit',
      example: 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models. (HTTP 429)',
      says: /\bFree usage limit reached\b/,
      source: 'the opencode binary, 2.5.1, and https://github.com/anomalyco/opencode/issues/68181',
    },
    {
      means: 'usage-limit',
      example: 'Workspace usage limit reached. Model use is paused until the limit resets.',
      says: /\bWorkspace usage limit reached\b/,
      source: 'the opencode binary, 2.5.1',
    },
    {
      means: 'usage-limit',
      example: "You've reached the usage limit your ChatGPT workspace admin set for you. Ask them to raise it in the OpenAI Admin Console.",
      says: /\breached the usage limit your ChatGPT workspace admin set\b/,
      source: 'the opencode binary, 2.5.1',
    },
  ],
};

export const openCodeUsageLimitReset = resetAfter(/usage limit reached \([^)\n]*\bresets in ([^)\n]+)\)/g);

/**
 * The error types OpenCode 2.x gives a used-up allowance that comes back (read
 * in the 2.6.7 binary). `provider.rate-limit` is a throttle, and
 * `provider.quota` can be an empty balance, so their words decide.
 */
const LIMIT_TYPES: ReadonlySet<string> = new Set([
  'provider.free-limit', 'provider.go-limit', 'provider.budget-limit', 'provider.model-budget-limit', 'provider.chatgpt-limit', 'provider.chatgpt-workspace-limit',
]);

/** What a 2.x error's own fields say of a limit, and when it ends; undefined where its type names none. */
export function openCodeLimitField(error: V2Error | undefined, now: Date = new Date()): UsageLimitField | undefined {
  if (!error?.type || !LIMIT_TYPES.has(error.type)) return undefined;
  const reset = typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0 ? new Date(now.getTime() + error.retryAfterMs) : undefined;
  return reset && !Number.isNaN(reset.getTime()) ? limitUntil(reset, now) : {};
}
