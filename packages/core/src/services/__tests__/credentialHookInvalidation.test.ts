import { describe, it, expect, vi } from 'vitest';
import { ModelResolver } from '../ModelResolver';
import { vendorsOfEnvKeys } from '../apiProviders';
import type { AcpClientImpl, ExecImpl } from '../ModelDiscovery';
import type { RunnerRegistry } from '../../plugins/RunnerRegistry';
import type { RunnerManifest } from '../../plugins/types';
import { GEMINI_CLI_MANIFEST } from '../../plugins/builtin/gemini-cli.manifest';
import { CLINE_MANIFEST } from '../../plugins/builtin/cline.manifest';
import { fakeConfig } from '../../testing';

/**
 * An agent handed a vendor's key through its `acp.credentials` hook lists only
 * when granted one, so a change to that vendor's key must make its catalog be
 * asked again, as a full invalidate() does (a targeted one must not skip it).
 */

const registryOf = (manifest: RunnerManifest) => ({
  getManifest: (id: string) => (id === manifest.name ? manifest : undefined),
  list: () => [{ id: manifest.name, manifest }],
}) as unknown as RunnerRegistry;

const exec: ExecImpl = async () => { throw new Error('no listing command'); };

/** An agent that lists a model named for the key it was granted, and nothing without one. */
function grantedClient(variable: string) {
  return vi.fn<AcpClientImpl>(async (_command, _args, options) => {
    const key = options?.grant?.[variable];
    return key ? [{ modelId: `via-${key}`, modelLabel: 'M', variants: [] }] : [];
  });
}

function resolverOf(manifest: RunnerManifest, env: Record<string, string>, client: AcpClientImpl) {
  return new ModelResolver(registryOf(manifest), fakeConfig(), { execImpl: exec, env: async () => env, acpClient: client });
}

const ids = async (resolver: ModelResolver, runner: string) => ((await resolver.modelsForRunners([runner]))[runner] ?? []).map((m) => m.modelId);

describe('a key change reaches the agents handed that vendor\'s key by a credential hook', () => {
  it('forgets Gemini CLI\'s keyed list when the Google key is removed', async () => {
    const env: Record<string, string> = { GEMINI_API_KEY: 'g-1' };
    const client = grantedClient('GEMINI_API_KEY');
    const resolver = resolverOf(GEMINI_CLI_MANIFEST, env, client);
    expect(await ids(resolver, 'gemini-cli')).toEqual(['via-g-1']);

    delete env.GEMINI_API_KEY;
    resolver.invalidate({ vendors: vendorsOfEnvKeys(['GEMINI_API_KEY']) });

    expect(await ids(resolver, 'gemini-cli')).toEqual([]);
    expect(client).toHaveBeenCalledTimes(2);
  });

  it('forgets Gemini CLI\'s signed-out miss when a Google key is saved', async () => {
    const env: Record<string, string> = {};
    const resolver = resolverOf(GEMINI_CLI_MANIFEST, env, grantedClient('GEMINI_API_KEY'));
    expect(await ids(resolver, 'gemini-cli')).toEqual([]);

    env.GEMINI_API_KEY = 'g-2';
    resolver.invalidate({ vendors: vendorsOfEnvKeys(['GEMINI_API_KEY']) });

    expect(await ids(resolver, 'gemini-cli')).toEqual(['via-g-2']);
  });

  it('forgets Cline\'s list when the key of a vendor it is handed is replaced', async () => {
    const env: Record<string, string> = { ANTHROPIC_API_KEY: 'sk-ant-1' };
    const resolver = resolverOf(CLINE_MANIFEST, env, grantedClient('CLINE_API_KEY'));
    expect(await ids(resolver, 'cline')).toEqual(['via-sk-ant-1']);

    env.ANTHROPIC_API_KEY = 'sk-ant-2';
    resolver.invalidate({ vendors: vendorsOfEnvKeys(['ANTHROPIC_API_KEY']) });

    expect(await ids(resolver, 'cline')).toEqual(['via-sk-ant-2']);
  });

  it('leaves them held when the vendor changed is not one their hook hands over', async () => {
    const env: Record<string, string> = { GEMINI_API_KEY: 'g-1' };
    const client = grantedClient('GEMINI_API_KEY');
    const resolver = resolverOf(GEMINI_CLI_MANIFEST, env, client);
    await ids(resolver, 'gemini-cli');

    resolver.invalidate({ vendors: ['openrouter'] });
    await ids(resolver, 'gemini-cli');

    expect(client).toHaveBeenCalledTimes(1);
  });
});
