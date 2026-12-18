import { PROVIDER_PRIORITY, endpointUrlProblem, getProviderMeta, isApiProvider, type AiProvider } from '@ordewell/core';
import type { ApiClient } from '../apiClient';
import { positionals } from '../utils';
import { askHidden, connect, fail, fetchCatalog, persistEnv, readAll } from './shared';

/** The provider whose endpoint, not a key, is what sets it up: a local server takes no key. */
const CUSTOM = 'openai_compatible' satisfies AiProvider;

/** Given as the key, has it read from stdin. */
const FROM_STDIN = '-';

const CUSTOM_USAGE = `Usage: ordewell key set ${CUSTOM} <base-url> [${FROM_STDIN}]  (${FROM_STDIN} reads a key from stdin)`;
const USAGE = `Usage: ordewell key [list | set <provider> | set ${CUSTOM} <base-url> [${FROM_STDIN}]]`;

/** Far longer than any key, so a file piped in by mistake is not read whole. */
const MAX_KEY_BYTES = 64 * 1024;

/**
 * The key left off the command line, where it would stay in the shell's
 * history and show in the process list: typed at a prompt that does not echo
 * it, or piped in (`printenv OPENROUTER_API_KEY | ordewell key set openrouter`).
 * Null when the prompt was ended with Ctrl+D.
 */
async function keyFromStdin(prompt: string, usage: string): Promise<string | null> {
  const input = process.stdin;
  if (input.isTTY) return (await askHidden(prompt, input))?.trim() ?? null;
  // A pipe nobody closes is waited on, so say what for.
  console.error('Reading key from stdin...');
  const piped = await readAll(input, MAX_KEY_BYTES);
  if (piped === null) fail('That is too long to be a key. Nothing was saved.', usage);
  return piped.trim();
}

/** Refused before the daemon is sent it: `writeEnv` would refuse it only afterwards, and leave the daemon holding it. */
function refuseLineBreak(key: string, usage: string): void {
  if (/[\r\n]/.test(key)) fail('A key is a single line, and this one has a line break in it. Nothing was saved.', usage);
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
    let key = customKey.join(' ').trim();
    if (key === FROM_STDIN) {
      key = await keyFromStdin(`${meta.label} key: `, CUSTOM_USAGE) ?? '';
      // Asked for and not there (an unset variable, say): going on would clear the key saved before.
      if (!key) fail(`No ${meta.label} key given. Nothing was saved.`, CUSTOM_USAGE);
    } else if (!key && process.stdin.isTTY) {
      const answer = await keyFromStdin(`${meta.label} key (Enter for none): `, CUSTOM_USAGE);
      if (answer === null) fail('Cancelled. Nothing was saved.');
      key = answer;
    }
    // Otherwise no key was given and none is asked for: a pipe is not read
    // unless `-` says to, since a script may hold stdin open and never end it.
    refuseLineBreak(key, CUSTOM_USAGE);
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
  const usage = `Usage: ordewell key set ${id}`;
  const given = keyParts.join(' ').trim();
  const key = given && given !== FROM_STDIN ? given : await keyFromStdin(`${meta.label} key: `, usage);
  if (!key) fail(`No ${meta.label} key given: type it at the prompt or pipe it in.`, usage);
  refuseLineBreak(key, usage);

  await persistEnv(api, { [meta.apiKeyEnvVar]: key });
  // Deliberately reports the provider and the variable, never the key itself —
  // this line ends up in scrollback and in CI logs.
  console.log(`${meta.label} key saved to ${meta.apiKeyEnvVar}.`);
}
