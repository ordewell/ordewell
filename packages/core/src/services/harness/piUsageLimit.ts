import { resetAfter, type LimitMessages } from './limitMessages';

/** Pi's own words for a ChatGPT login; any other provider's it passes through, and the shared ones read them. */
export const PI_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'usage-limit',
      example: 'You have hit your ChatGPT usage limit (plus plan). Try again in ~42 min.',
      says: /\bYou have hit your ChatGPT usage limit\b/,
      source: '@earendil-works/pi-ai 1.12.0, openai-codex-responses.js',
    },
    {
      means: 'usage-limit',
      example: "You've reached your ChatGPT workspace's usage limit. Ask your workspace admin to increase it at admin.openai.com → Workspace → Usage limits.",
      says: /\breached your ChatGPT workspace['’]s usage limit\b/,
      source: '@earendil-works/pi-ai 1.12.0, openai-responses.js',
    },
  ],
};

export const piUsageLimitReset = resetAfter(/ChatGPT usage limit[^.\n]*\. Try again in ~([^.\n]+)/g);
