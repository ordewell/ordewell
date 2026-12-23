import type { RunnerLaunch } from '../executionLease';
import type { PlacedRunner, RunnerContainer } from '../container/containerRunners';
import { OPENAI_API } from '../container/modelGateway';
import { CODEX_SIGN_IN_FILE, COPY_CODEX_SIGN_IN } from '../container/taskWorkspace';

/** Where a person's own sign-in to Codex is kept: theirs, made in a container, and never read here (ADR-0059 L7). */
export const CODEX_LOGIN_VOLUME = 'ordewell-login-codex';

/*
 * `app-server` reads neither OPENAI_API_KEY nor OPENAI_BASE_URL: only a provider
 * of its own in `-c` reaches a base URL with a key, and it names the variable
 * that holds the key, which is the gateway's token here. Not over WebSockets,
 * which the gateway does not carry.
 */
function codexArgs(launch: RunnerLaunch, { gatewayPort, signedIn }: PlacedRunner): readonly string[] {
  if (launch.args[0] !== 'app-server') return launch.args;
  const { keyVariable, basePath } = OPENAI_API;
  const gateway = gatewayPort === null ? [] : [
    '-c', `model_providers.gateway={name="gateway",base_url="http://127.0.0.1:${gatewayPort}${basePath}",env_key="${keyVariable}",wire_api="responses",supports_websockets=false}`,
    '-c', 'model_provider="gateway"',
  ];
  // No keyring in a container, and a task's copy is the file a helper wrote.
  const store = signedIn ? ['-c', 'cli_auth_credentials_store="file"'] : [];
  return [...launch.args, ...gateway, ...store];
}

export const CODEX_CONTAINER: RunnerContainer = {
  binary: 'codex',
  api: OPENAI_API,
  // Without auth.openai.com: no task's copy holds a refresh token to spend there (ADR-0059 L7).
  signIn: { volume: CODEX_LOGIN_VOLUME, hosts: ['chatgpt.com'], copy: ['node', '-e', COPY_CODEX_SIGN_IN], path: CODEX_SIGN_IN_FILE, env: {} },
  args: codexArgs,
};
