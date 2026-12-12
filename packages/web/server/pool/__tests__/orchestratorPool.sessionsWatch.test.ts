import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { WebSocket } from 'ws';
import { pinSession, saveSession, type LegacyPlanState } from '@ordewell/core';
import { OrchestratorPool } from '../orchestratorPool';

/*
 * VS Code pins in its own process, writing the workspace's pin list with no
 * daemon route to say so: the daemon hears the file change and tells every
 * socket on that workspace, so the desktop's sidebar and the TUI's picker
 * move the row as they do for a pin made through the daemon.
 */

const roots: string[] = [];
const pools: OrchestratorPool[] = [];
afterEach(() => {
  for (const pool of pools.splice(0)) pool.destroyAll();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'ordewell-pins-pool-'));
  mkdirSync(join(root, '.git'));
  roots.push(root);
  const plan: LegacyPlanState = { status: 'draft', tasks: [], runners: ['codex'], generatedAt: '', lastUpdated: '' };
  saveSession(plan, 'Goal', root, 's1');
  return root;
}

function socket() {
  const frames: Array<Record<string, unknown>> = [];
  const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (payload: string) => frames.push(JSON.parse(payload) as Record<string, unknown>) };
  return { ws: ws as unknown as WebSocket, changes: () => frames.filter((f) => f.type === 'sessions_changed') };
}

describe('a pin written by another process', () => {
  it('reaches every socket on the workspace as sessions_changed', async () => {
    const root = workspace();
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
    pools.push(pool);
    const listening = socket();
    pool.subscribe('s1', listening.ws, root);

    pinSession(root, 's1');

    await vi.waitFor(() => expect(listening.changes()).toEqual([{ type: 'sessions_changed', workspace: root, change: 'pins' }]));
  });

  // A picker opened in a fresh folder makes no state folder; VS Code or another daemon may make it with the first pin.
  it('is heard when it is the first thing written, making the state folder after the socket subscribed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ordewell-pins-pool-'));
    mkdirSync(join(root, '.git'));
    roots.push(root);
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
    pools.push(pool);
    const listening = socket();
    pool.subscribe('s1', listening.ws, root);
    expect(existsSync(join(root, '.ordewell'))).toBe(false);

    pinSession(root, 's1');

    await vi.waitFor(() => expect(listening.changes()).toEqual([{ type: 'sessions_changed', workspace: root, change: 'pins' }]));
  });

  it('is heard no more once no socket is on the workspace', async () => {
    const root = workspace();
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
    pools.push(pool);
    const gone = socket();
    pool.subscribe('s1', gone.ws, root);
    pool.unsubscribe('s1', gone.ws);

    pinSession(root, 's1');
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(gone.changes()).toEqual([]);
  });
});
