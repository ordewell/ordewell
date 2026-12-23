import type { RunnerContainer } from '../container/containerRunners';
import { SIGN_IN_HOSTS } from '../container/credentialBroker';
import { ANTHROPIC_API } from '../container/modelGateway';
import { ASK_SIGN_IN, COPY_SIGN_IN, SIGN_IN_COPY } from '../container/taskWorkspace';

/** Where a person's own sign-in to Claude Code is kept: theirs, made in a container, and never read here (ADR-0059 L7). */
export const LOGIN_VOLUME = 'ordewell-login-claude-code';

export const CLAUDE_CONTAINER: RunnerContainer = {
  binary: 'claude',
  api: ANTHROPIC_API,
  signIn: { volume: LOGIN_VOLUME, hosts: SIGN_IN_HOSTS, copy: ['sh', '-c', COPY_SIGN_IN], ask: ['sh', '-c', ASK_SIGN_IN], path: SIGN_IN_COPY, env: { CLAUDE_CONFIG_DIR: SIGN_IN_COPY } },
  args: (launch) => launch.args,
};
