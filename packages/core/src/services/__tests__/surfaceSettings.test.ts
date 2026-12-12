import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RUN_SETTINGS_DEFAULTS, type GlobalRunSettings } from '../SettingsService';
import { LeaseHost } from '../sessionLease';
import type { LeaseHostKind } from '../../utils/leaseRecord';
import { fakeConfig, makeSession } from './sessionTestKit';
import type { ClientSurface } from '../surfaceControls';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { heldPlanner, NOW, prose, settled, supervised, task, until, waitForInput } from './supervisorTestKit';

/**
 * The planner is told where its user is and how the run is set, in a block
 * of its turn rather than its system prompt, so it names the controls the
 * user has and never asks for a merge that happens by itself (ADR-0030).
 */

const HEADER = 'SURFACE AND SETTINGS:';
const workspaces: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function planning(options: { run?: Partial<GlobalRunSettings>; host?: LeaseHostKind; parallel?: number } = {}) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-surface-')));
  workspaces.push(workspace);
  const leaseHost = new LeaseHost();
  leaseHost.describe(options.host ?? { kind: 'daemon', port: 3742, ownerPid: 4242 });
  const planner = heldPlanner();
  let run: GlobalRunSettings = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', ...options.run };
  const session = makeSession({
    config: fakeConfig({ maxParallelSessions: options.parallel ?? 3 }),
    aiService: planner.aiService,
    settings: () => ({ run: { ...run } }),
    leaseHost,
    workspaceRoot: () => workspace,
  });
  return {
    session,
    planner,
    setRun: (over: Partial<GlobalRunSettings>) => { run = { ...run, ...over }; },
    sent: (i: number) => planner.calls[i].message,
    cleanup: () => { session.destroy(); leaseHost.releaseAll(); },
  };
}

type Env = ReturnType<typeof planning>;

async function opened(env: Env, surface?: ClientSurface): Promise<void> {
  const started = env.session.startPlanning('build it', ['claude-code'], { surface });
  await until(() => env.planner.calls.length === 1);
  env.planner.calls[0].finish(prose('Which database?'));
  await started;
  await settled();
}

async function reply(env: Env, text: string, surface?: ClientSurface): Promise<string> {
  const at = env.planner.calls.length;
  const replied = env.session.continueConversation(text, { surface });
  await until(() => env.planner.calls.length === at + 1);
  env.planner.calls[at].finish(prose('Noted.'));
  await replied;
  await settled();
  return env.sent(at);
}

describe('the SURFACE AND SETTINGS block', () => {
  it('reaches the first turn of a conversation, naming the terminal UI\'s controls', async () => {
    const env = planning({ parallel: 3 });
    try {
      await opened(env);
      const first = env.sent(0);
      expect(first).toContain(HEADER);
      expect(first).toContain('The user is on the terminal UI');
      expect(first).toContain('Merge the run\'s landed work: /merge');
      expect(first).toContain('Parallel limit: 3 tasks at once.');
    } finally {
      env.cleanup();
    }
  });

  it('is not sent again in a turn where nothing it states has changed', async () => {
    const env = planning();
    try {
      await opened(env);
      expect(await reply(env, 'Postgres')).not.toContain(HEADER);
    } finally {
      env.cleanup();
    }
  });

  it('is sent again, as it now stands, in the turn after a setting changes', async () => {
    const env = planning({ run: { mergeAtGatesAutomatically: false, supervisorLevel: 'off' } });
    try {
      await opened(env);
      expect(env.sent(0)).toContain('Supervisor: Off.');
      env.setRun({ supervisorLevel: 'watch' });
      env.session.applyRunSettings({ supervisorLevel: 'watch' });
      const next = await reply(env, 'Postgres');
      expect(next).toContain(HEADER);
      expect(next).toContain('Supervisor: Watch.');
    } finally {
      env.cleanup();
    }
  });

  it('tells a planner with automatic merging on that merges happen by themselves', async () => {
    const env = planning({ run: { mergeAtGatesAutomatically: true } });
    try {
      await opened(env);
      expect(env.sent(0)).toContain('Automatic merging: on. Merges at the merge gates of approved tasks and at the end of a run happen by themselves, so never ask the user to merge; a task added since the user ran the plan waits for them to start it, and its gate merges then.');
    } finally {
      env.cleanup();
    }
  });

  it('tells a planner with automatic merging off that landed work waits for the user\'s merge', async () => {
    const env = planning({ run: { mergeAtGatesAutomatically: false } });
    try {
      await opened(env);
      expect(env.sent(0)).toContain('Automatic merging: off. Landed work waits for the user\'s merge (/merge).');
    } finally {
      env.cleanup();
    }
  });

  it('names the controls of the surface the lease\'s host serves', async () => {
    const env = planning({ host: { kind: 'vscode' } });
    try {
      await opened(env);
      expect(env.sent(0)).toContain('The user is on VS Code.');
      expect(env.sent(0)).toContain('Merge the run\'s landed work: the Merge button on the run\'s handoff card (Merge all when the run spans several repositories)');
    } finally {
      env.cleanup();
    }
  });

  it('is sent again once a compaction may have taken it out of the live context', async () => {
    const env = planning();
    let compactions = 0;
    Object.assign(env.planner.aiService, { compactions: () => compactions });
    try {
      await opened(env);
      compactions = 1;
      expect(await reply(env, 'Postgres')).toContain(HEADER);
      expect(await reply(env, 'and Redis')).not.toContain(HEADER);
    } finally {
      env.cleanup();
    }
  });

  it('reaches a new live context opened from the transcript', async () => {
    const env = planning();
    try {
      await opened(env);
      env.planner.state.live = false;
      expect(await reply(env, 'Postgres')).toContain(HEADER);
    } finally {
      env.cleanup();
    }
  });

  it('stays out of the system prompt', async () => {
    const env = planning();
    try {
      await opened(env);
      const [request] = env.planner.aiService.startConversation.mock.calls[0];
      expect(JSON.stringify({ ...request, initialMessage: undefined })).not.toContain(HEADER);
    } finally {
      env.cleanup();
    }
  });
});

/**
 * A detached daemon serves whichever client reaches it, so the surface is the
 * one the user's message says it came from (ADR-0030), not the daemon's.
 */
describe('the surface the user is on', () => {
  const detached: LeaseHostKind = { kind: 'daemon', port: 3742 };

  it('is the command line for a turn the CLI sends, which names ordewell commands', async () => {
    const env = planning({ host: detached });
    try {
      await opened(env, 'cli');
      expect(env.sent(0)).toContain('The user is on the ordewell command line');
      expect(env.sent(0)).toContain('Merge the run\'s landed work: ordewell merge');
      expect(env.sent(0)).toContain('Skip a task: ordewell skip <id>');
      expect(env.sent(0)).not.toContain('/merge');
    } finally {
      env.cleanup();
    }
  });

  it('is the terminal UI for a TUI that joined a detached daemon, which names slash commands', async () => {
    const env = planning({ host: detached });
    try {
      await opened(env, 'tui');
      expect(env.sent(0)).toContain('The user is on the terminal UI');
      expect(env.sent(0)).toContain('Merge the run\'s landed work: /merge\n');
      expect(env.sent(0)).not.toContain('ordewell merge');
    } finally {
      env.cleanup();
    }
  });

  it('is the host\'s, as before, for a client that states none, unknown on a detached daemon', async () => {
    const env = planning({ host: detached });
    try {
      await opened(env);
      expect(env.sent(0)).toContain('The user is on a surface Ordewell cannot tell.');
      expect(env.sent(0)).toContain('Merge the run\'s landed work: /merge in the terminal UI, ordewell merge on the command line,');
    } finally {
      env.cleanup();
    }
  });

  it('follows the user to another client on the next turn', async () => {
    const env = planning({ host: detached });
    try {
      await opened(env, 'cli');
      const next = await reply(env, 'Postgres', 'desktop');
      expect(next).toContain('The user is on the Ordewell desktop app.');
      expect(next).toContain('Merge the run\'s landed work: Review & Merge all in the title bar');
    } finally {
      env.cleanup();
    }
  });

  it('is, in a wake turn no one sent, the surface of the user\'s last message', async () => {
    const leaseHost = new LeaseHost();
    leaseHost.describe(detached);
    const env = await supervised([task('t1', 1), task('t2', 2)], { leaseHost, settings: { supervisorLevel: 'watch' } });
    try {
      const replied = env.session.continueConversation('how is it going?', { surface: 'vscode' });
      await until(() => env.planner.calls.length === 1);
      env.planner.calls[0].finish(prose('Running.'));
      await replied;
      await settled();
      // A new live context sends the block again, so the wake turn shows which surface it names.
      env.planner.state.live = false;
      waitForInput(env.run.of('t1'));
      await settled();
      await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
      await until(() => env.planner.calls.length === 2);
      const wake = env.planner.calls[1].message;
      expect(wake).toContain(HEADER);
      expect(wake).toContain('The user is on VS Code.');
      expect(wake).toContain('Skip a task: the task card\'s Skip button');
    } finally {
      env.session.destroy();
      leaseHost.releaseAll();
    }
  });
});
