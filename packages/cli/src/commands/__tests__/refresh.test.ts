import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'http';
import { ApiClient } from '../../apiClient';
import { handleRefresh } from '../runners';
import { handleTaskModel } from '../task-assign';

const REASON = 'Codex did not answer when asked for its models. Check that it starts in a terminal, then refresh the models.';

const PLAN = {
  tasks: [{ id: 'task-1', order: 1, title: 'Research', type: 'ai', status: 'pending', dependencies: [], assignedRunner: 'codex', taskMode: 'plan', assignedModel: null }],
};

let server: http.Server | undefined;
afterEach(() => {
  server?.close();
  vi.restoreAllMocks();
});

async function fakeDaemon(asked: string[]): Promise<ApiClient> {
  server = http.createServer((req, res) => {
    asked.push(req.url ?? '');
    const json = (data: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.url?.startsWith('/api/models')) return json({ models: [], modelsByRunner: { codex: [] }, providers: [], orchestratorModels: [], runnerErrors: { codex: REASON, cursor: 'Cursor says nothing here.' } });
    if (req.url?.startsWith('/api/runners')) return json({ runners: [{ id: 'codex', name: 'Codex', enabled: true }], orchestratorModel: '' });
    if (req.url?.includes('/api/sessions/')) return json({ meta: { id: 'session-1', goal: 'g', runners: [], taskCount: 1, status: 'planned', createdAt: '', updatedAt: '' }, plan: PLAN });
    return json({ ok: true });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return new ApiClient(typeof address === 'object' && address ? address.port : 0);
}

function captured(): { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: string) => { err.push(String(line)); });
  return { out, err };
}

describe('ordewell refresh', () => {
  it('has the daemon ask every runner for its models again, and says why an installed one lists none', async () => {
    const asked: string[] = [];
    const api = await fakeDaemon(asked);
    const said = captured();

    await handleRefresh([], api);

    expect(asked.filter((url) => url.startsWith('/api/models'))).toEqual([expect.stringContaining('refresh=1')]);
    expect(said.err).toContain(`⚠ codex: ${REASON}`);
    expect(said.err.join('\n')).not.toContain('Cursor says nothing here.');
  });
});

describe('ordewell task-model on a runner that lists no models', () => {
  it('says why in place of a bare "none"', async () => {
    const api = await fakeDaemon([]);
    const said = captured();

    await handleTaskModel(['--session-id', 'session-1', '1'], api);

    expect(said.out).toContain(`  No models discovered for this runner: ${REASON}`);
  });
});
