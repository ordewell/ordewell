import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpContext } from '../mcp';

/** ADR-0083: `ordewell mcp` starts the daemon on its first call, and a start that fails is the call's error, never the server's exit. */

const daemon = vi.hoisted(() => ({ ensureDaemonOwned: vi.fn() }));
vi.mock('../../daemon', async (actual) => ({ ...(await actual<typeof import('../../daemon')>()), ensureDaemonOwned: daemon.ensureDaemonOwned }));


afterEach(() => { daemon.ensureDaemonOwned.mockReset(); });

describe('the daemon an `ordewell mcp` call needs', () => {
  it('is started so that a start nobody answers throws, and is tried again on the next call', async () => {
    daemon.ensureDaemonOwned.mockRejectedValueOnce(new Error('Server did not respond within 15s.')).mockResolvedValueOnce({ port: 4123, owned: true });
    const context = mcpContext(4123);
    await expect(context.api()).rejects.toThrow('Server did not respond within 15s.');
    await expect(context.api()).resolves.toBeDefined();
    expect(daemon.ensureDaemonOwned.mock.calls).toEqual([[4123, { quiet: true }], [4123, { quiet: true }]]);
  });
});
