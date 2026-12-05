import { describe, it, expect } from 'vitest';
import type { HostToWebview } from '@ordewell/ui/protocol';
import { AgentDetection } from '../agentDetection';
import { fakeDaemon, ok } from './fakeDaemon';

const model = (modelId: string) => ({ modelId, modelLabel: modelId, variants: [] });

const catalog = (modelsByRunner: Record<string, unknown[]>, pendingRunners?: string[]) => ok({
  models: [], modelsByRunner, modesByRunner: {}, orchestratorModel: '', providers: [], orchestratorModels: [], runnerErrors: {},
  ...(pendingRunners ? { pendingRunners } : {}),
});

function detection(emitted: HostToWebview[]): AgentDetection {
  return new AgentDetection('/work', (msg) => { emitted.push(msg); }, 5_000, undefined, 1);
}

const states = (emitted: HostToWebview[]) => emitted.flatMap((msg) => (msg.type === 'modelDiscovery' ? [msg.state] : []));
const catalogs = (emitted: HostToWebview[]) => emitted.flatMap((msg) => (msg.type === 'setModelsByRunner' ? [msg.modelsByRunner] : []));

describe('the desktop\'s agent detection', () => {
  it('has the daemon ask every runner again only for a Detect again', async () => {
    const daemon = fakeDaemon({ 'runners.list': ok({ runners: [] }), 'models.list': catalog({}) });
    const agents = detection([]);

    await agents.detect();
    await agents.detect({ refresh: true });

    expect(daemon.calls('models.list').map(([params]) => params)).toEqual([
      { workspace: '/work', partial: '1' },
      { workspace: '/work', partial: '1', refresh: '1' },
    ]);
  });

  it('reads the runners again after a Detect again, whose readiness was read while they were being asked', async () => {
    const readiness = (state: string) => ok({ runners: [{ id: 'codex', name: 'Codex', enabled: true, readiness: { state } }] });
    const answers = [readiness('checking'), readiness('ready')];
    const daemon = fakeDaemon({ 'runners.list': () => answers.shift()!, 'models.list': catalog({ codex: [model('gpt-5')] }) });
    const emitted: HostToWebview[] = [];

    await detection(emitted).detect({ refresh: true });

    await expect.poll(() => daemon.calls('runners.list').map(([params]) => params)).toEqual([
      { workspace: '/work' },
      { workspace: '/work', cached: '1' },
    ]);
    await expect.poll(() => emitted.flatMap((msg) => (msg.type === 'setRunners' ? [msg.runners[0]?.readiness] : [])).at(-1)).toEqual({ state: 'ready' });
  });

  it('shows what has answered while a slow runner is still listing, then its models without a user step', async () => {
    const answers = [
      catalog({ codex: [model('gpt-5')], opencode: [] }, ['opencode']),
      catalog({ codex: [model('gpt-5')], opencode: [] }, ['opencode']),
      catalog({ codex: [model('gpt-5')], opencode: [model('opencode/x')] }),
    ];
    const daemon = fakeDaemon({
      'runners.list': ok({ runners: [{ id: 'opencode', name: 'OpenCode', enabled: true }] }),
      'models.list': () => answers.shift()!,
    });
    const emitted: HostToWebview[] = [];

    await detection(emitted).detect({ refresh: true });

    expect(catalogs(emitted)[0]).toEqual({ codex: [model('gpt-5')], opencode: [] });
    expect(states(emitted).slice(0, 2)).not.toContain('ready');

    await expect.poll(() => states(emitted).at(-1)).toBe('ready');
    expect(catalogs(emitted).at(-1)).toEqual({ codex: [model('gpt-5')], opencode: [model('opencode/x')] });
    // Only the first read is the user's Refresh: asking again would start the slow runner over.
    expect(daemon.calls('models.list').slice(1).map(([params]) => params)).toEqual([
      { workspace: '/work', partial: '1' },
      { workspace: '/work', partial: '1' },
    ]);
    // The runners' readiness was read while one was still being asked.
    await expect.poll(() => daemon.calls('runners.list').map(([params]) => params)).toEqual([
      { workspace: '/work' },
      { workspace: '/work', cached: '1' },
    ]);
  });
});
