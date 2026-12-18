import { PROVIDER_PRIORITY, endpointUrlProblem, getProviderMeta, isApiProvider, type AiProvider } from '@ordewell/core';
import type { ApiClient } from '../apiClient';
import { positionals } from '../utils';
import { askHidden, connect, fail, fetchCatalog, persistEnv, readAll } from './shared';

/** The provider whose endpoint, not a key, is what sets it up: a local server takes no key. */
const CUSTOM = 'openai_compatible' satisfies AiProvider;

const CUSTOM_USAGE = `Usage: ordewell key set ${CUSTOM} <base-url>`;
const USAGE = `Usage: ordewell key [list | set <provider> | set ${CUSTOM} <base-url>]`;

/**
 * The key left off the command line, where it would stay in the shell's
 * history and show in the process list: typed at a prompt that does not echo
 * it, or piped in (`printenv OPENROUTER_API_KEY | ordewell key set openrouter`).
 */
async function keyFromStdin(prompt: string): Promise<string> {
  const input = process.stdin;
  return (input.isTTY ? await askHidden(prompt, input) : await readAll(input)).trim();
}

export async function handleKey(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [action, provider, ...keyParts] = positionals(subArgs);

  if (action && action !== 'list' && action !== 'set') {
    fail(`Unknown key action: "${action}"`, USAGE);
  }

  const api = await connect(subArgs, injectedApi);

  if (action !== 'set') {
    const catalog = await fetchCatalog(api);
    console.log('\nAPI provider keys\n');
    for (const id of PROVIDER_PRIORITY) {
      const meta = getProviderMeta(id);
      const configured = catalog.providers.includes(id);
      // Custom is named by its endpoint, which is what configures it.
      const variable = (id === CUSTOM ? meta.baseUrlEnvVar : undefined) ?? meta.apiKeyEnvVar;
      console.log(`  ${configured ? '✓' : ' '} ${id.padEnd(14)} ${variable.padEnd(28)} ${meta.label}`);
    }
    console.log(`\n  ✓ = a working key was found. ${USAGE}`);
    return;
  }

  if (!provider) fail(USAGE);
  const id = provider.toLowerCase();
  if (!isApiProvider(id)) {
    fail(`Unknown provider: ${provider}`, 'Run `ordewell key` to see the list.');
  }
  const meta = getProviderMeta(id);

  if (id === CUSTOM && meta.baseUrlEnvVar) {
    const [baseUrl = '', ...customKey] = keyParts;
    const problem = endpointUrlProblem(baseUrl);
    if (problem) fail(problem, CUSTOM_USAGE);
    // Enter at the prompt, or an empty pipe, is the keyless local server.
    const key = customKey.join(' ').trim() || await keyFromStdin(`${meta.label} key (Enter for none): `);
    // Its key is optional, and none given takes away the one saved before
    // (`removesCredential`): kept, it would be sent to the new endpoint.
    await persistEnv(api, { [meta.baseUrlEnvVar]: baseUrl.trim(), [meta.apiKeyEnvVar]: key });
    console.log(key
      ? `${meta.label} endpoint and key saved to ${meta.baseUrlEnvVar} and ${meta.apiKeyEnvVar}.`
      : `${meta.label} endpoint saved to ${meta.baseUrlEnvVar}, with no key: the ${meta.apiKeyEnvVar} Ordewell saved is cleared (one set in your shell or the workspace's env still applies).`);
    return;
  }

  // Joined rather than taken as one token so an unquoted key with spaces still
  // arrives whole; a truncated key fails at the provider, not here. The
  // argument form stays so scripts that pass one keep working.
  const key = keyParts.join(' ').trim() || await keyFromStdin(`${meta.label} key: `);
  if (!key) fail(`No ${meta.label} key given: type it at the prompt or pipe it in.`, `Usage: ordewell key set ${id}`);

  await persistEnv(api, { [meta.apiKeyEnvVar]: key });
  // Deliberately reports the provider and the variable, never the key itself —
  // this line ends up in scrollback and in CI logs.
  console.log(`${meta.label} key saved to ${meta.apiKeyEnvVar}.`);
}
