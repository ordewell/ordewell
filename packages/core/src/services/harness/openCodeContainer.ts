import { posix } from 'path';
import type { RunnerContainer } from '../container/containerRunners';
import { ANTHROPIC_API, OPENAI_API } from '../container/modelGateway';
import { COPY_OPENCODE_SIGN_IN, OPENCODE_SIGN_IN_COPY, TASK_ROOT } from '../container/taskWorkspace';

/** Where a person's own sign-in to OpenCode is kept: theirs, made in a container, and never read here (ADR-0059 L7). */
export const OPENCODE_LOGIN_VOLUME = 'ordewell-login-opencode';

/**
 * OpenCode keeps every provider's login in its data directory, so the copy is
 * the directory itself and `XDG_DATA_HOME` names its parent. It signs in to
 * whichever provider a person chose, so the list covers the providers its own
 * login flow offers and the API each one calls; another provider needs its
 * hosts in `containers.allow` (docs/containers.md).
 */
const OPENCODE_HOSTS: readonly string[] = [
  'opencode.ai',
  'api.anthropic.com', 'claude.ai', 'platform.claude.com',
  'api.openai.com', 'auth.openai.com', 'chatgpt.com',
  'api.individual.githubcopilot.com', 'api.githubcopilot.com',
  'generativelanguage.googleapis.com', 'cloudcode-pa.googleapis.com',
  'openrouter.ai',
];

export const OPENCODE_CONTAINER: RunnerContainer = {
  binary: 'opencode',
  // Its own login is for whichever provider a person chose. An Anthropic key stops at the lease's gateway, an OpenAI key is Codex's and stays on this host, and any other is handed over (ADR-0059 L7).
  api: ANTHROPIC_API,
  unbrokered: { openai: OPENAI_API },
  // The copy is the runner's data directory, which `XDG_DATA_HOME` names the parent of.
  signIn: { volume: OPENCODE_LOGIN_VOLUME, hosts: OPENCODE_HOSTS, copy: ['sh', '-c', COPY_OPENCODE_SIGN_IN], path: OPENCODE_SIGN_IN_COPY, env: { XDG_DATA_HOME: posix.join(TASK_ROOT, 'login') } },
  args: (launch) => launch.args,
};
