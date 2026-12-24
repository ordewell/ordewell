import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  addRunnerAccount, detectInstalledPlanner, ModelResolver, OpenAiService, resetInstalledPlanner, SettingsService, saveSession, type IConfig, type ConversationTurn, type LegacyPlanState,
} from '@ordewell/core';
import { homeEnv, removeDir, setEnv } from '@ordewell/core/testing';
import { OrchestratorPool } from '../orchestratorPool';

// The enabled-runner list belongs to the session (ADR-0086): a toggle in one
// session never changes another, a new session starts with the list of the
// session used last, and a reopened session comes back with its own.

function inertResolver(): ModelResolver {
  const registry = { getManifest: () => undefined } as unknown as ConstructorParameters<typeof ModelResolver>[0];
  return new ModelResolver(registry, {} as IConfig);
}

const turn: ConversationTurn = { kind: 'message', text: 'hi', researchLog: [] };

/** A daemon whose runners are all installed and ready, so switching one on asks no agent's CLI. */
function daemon(): OrchestratorPool {
  return new OrchestratorPool({
    modelResolver: inertResolver(),
    runnerInstallation: { filterInstalled: async (ids: string[]) => ids, plannerUsability: async () => ({ usable: true }), runnerUsability: async () => ({ usable: true }) },
  });
}
const ENV = ['ORDEWELL_SETTINGS_PATH', 'ORDEWELL_ENABLED_RUNNERS', 'AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT', 'OPENROUTER_API_KEY'];

describe('OrchestratorPool enabled runners per session', () => {
  let dir: string;
  let workspace: string;
  let pool: OrchestratorPool;
  let restoreHome: () => void;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.spyOn(OpenAiService.prototype, 'startConversation').mockResolvedValue(turn);
    dir = mkdtempSync(join(tmpdir(), 'ordewell-pool-session-runners-'));
    restoreHome = setEnv(homeEnv(join(dir, 'home')));
    workspace = join(dir, 'ws');
    mkdirSync(workspace);
    mkdirSync(join(workspace, '.git'));
    for (const key of ENV) savedEnv[key] = process.env[key];
    process.env.ORDEWELL_SETTINGS_PATH = join(dir, 'settings.json');
    // The live default with nothing saved: what a fresh install computes from what is installed.
    process.env.ORDEWELL_ENABLED_RUNNERS = 'claude-code,codex';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    process.env.AI_PROVIDER = 'openrouter';
    process.env.ORCHESTRATOR_MODEL = 'openrouter/auto';
    delete process.env.ORDEWELL_PLANNER_EFFORT;
    pool = daemon();
  });

  afterEach(async () => {
    pool.destroyAll();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    restoreHome();
    // destroyAll does not wait for what its sessions had started, which may still write here.
    await removeDir(dir);
    vi.restoreAllMocks();
  });

  const offered = async (sessionId: string) => (await pool.session(sessionId, undefined).liveCatalog()).runners;
  const savedDefault = (): unknown => (JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { enabledRunners?: unknown }).enabledRunners;
  const listOf = (sessionId: string) => pool.session(sessionId, undefined).enabledRunnerList();

  it('a toggle in one session leaves another session\'s list as it was', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);

    await pool.enableRunner('codex', false, workspace, 'session-a');

    expect(await offered('session-a')).toEqual(['claude-code']);
    expect(await offered('session-b')).toEqual(['claude-code', 'codex']);
    expect(pool.runnerListOf('session-a', workspace)).toEqual(['claude-code']);
    expect(pool.runnerListOf('session-b', workspace)).toEqual(['claude-code', 'codex']);
  });

  it('the default follows a toggle and a message the user sent, and not a turn the user did not send', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);

    await pool.enableRunner('codex', false, workspace, 'session-a');
    expect(savedDefault()).toEqual(['claude-code']);

    await pool.continuePlanning('session-b', 'Use an LRU', undefined);
    expect(savedDefault()).toEqual(['claude-code', 'codex']);

    await pool.session('session-a', undefined).continueConversation('Run update: task #1 passed');
    expect(savedDefault()).toEqual(['claude-code', 'codex']);

    await pool.forceSendPrompt('session-a', 'Use a token bucket', undefined);
    expect(savedDefault()).toEqual(['claude-code']);
  });

  it('a new session starts with the list of the session used last, and keeps it when that one changes again', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.enableRunner('codex', false, workspace, 'session-a');

    await pool.startPlanning('session-c', 'Add a queue', undefined, workspace);
    expect(listOf('session-c')).toEqual(['claude-code']);
    expect(pool.session('session-c', undefined).planState?.runners).toEqual(['claude-code']);

    await pool.enableRunner('codex', true, workspace, 'session-a');
    expect(await offered('session-c')).toEqual(['claude-code']);
  });

  it('a session reopened by a restarted daemon comes back with its own list, not the default', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);
    await pool.enableRunner('codex', false, workspace, 'session-a');
    await pool.enableRunner('codex', true, workspace, 'session-b');
    expect(savedDefault()).toEqual(['claude-code', 'codex']);

    pool.destroyAll();
    pool = daemon();
    pool.adoptSavedSession('session-a', workspace);

    expect(listOf('session-a')).toEqual(['claude-code']);
    expect(await offered('session-a')).toEqual(['claude-code']);
    expect(pool.runnerListOf(undefined, workspace)).toEqual(['claude-code', 'codex']);
  });

  it('a session saved before sessions held a list takes the default when it is opened', async () => {
    const plan: LegacyPlanState = { status: 'draft', runners: ['claude-code'], generatedAt: '2026-12-01T10:00:00.000Z', lastUpdated: '2026-12-01T10:00:00.000Z', tasks: [] };
    saveSession(plan, 'Old goal', workspace, 'session-old');
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.enableRunner('codex', false, workspace, 'session-a');

    pool.adoptSavedSession('session-old', workspace);

    expect(listOf('session-old')).toEqual(['claude-code']);
    await pool.enableRunner('codex', true, workspace, 'session-a');
    expect(listOf('session-old')).toEqual(['claude-code']);
  });

  it('with nothing saved a session follows the live default, and is pinned to what it showed before the default is first written', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    expect(listOf('session-a')).toBeUndefined();

    // An agent installed later joins the default, and a session that holds no list.
    process.env.ORDEWELL_ENABLED_RUNNERS = 'claude-code,codex,opencode';
    expect(await offered('session-a')).toEqual(['claude-code', 'codex', 'opencode']);

    await pool.enableRunner('opencode', false, workspace);

    expect(savedDefault()).toEqual(['claude-code', 'codex']);
    expect(listOf('session-a')).toEqual(['claude-code', 'codex', 'opencode']);
    expect(await offered('session-a')).toEqual(['claude-code', 'codex', 'opencode']);
  });

  // VS Code, or an older daemon, writes the file without pinning this daemon's sessions first.
  it('with nothing saved a session keeps what it showed when another process writes the first default', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    expect(listOf('session-a')).toBeUndefined();

    new SettingsService(join(dir, 'settings.json')).setEnabledRunners(['claude-code']);

    expect(await offered('session-a')).toEqual(['claude-code', 'codex']);
    expect(pool.runnerListOf('session-a', workspace)).toEqual(['claude-code', 'codex']);
    expect(listOf('session-a')).toEqual(['claude-code', 'codex']);
    // A session opened since starts with the default as saved.
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);
    expect(listOf('session-b')).toEqual(['claude-code']);
  });

  it('a toggle naming no session, or one this daemon does not hold, changes the default alone', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.enableRunner('codex', false, workspace, 'session-a');

    await pool.enableRunner('codex', true, workspace, 'session-elsewhere');

    expect(savedDefault()).toEqual(['claude-code', 'codex']);
    expect(listOf('session-a')).toEqual(['claude-code']);
  });

  it('a new session takes the list its creating request carries, and the default follows it', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', undefined, workspace, undefined, { enabledRunners: ['codex'] });

    expect(listOf('session-a')).toEqual(['codex']);
    expect(pool.session('session-a', undefined).planState?.runners).toEqual(['codex']);
    expect(savedDefault()).toEqual(['codex']);
  });

  it('an account added from a session switches its runner on there and in the default, and a removal changes the default alone', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);
    await pool.enableRunner('codex', false, workspace, 'session-b');

    const { account } = await pool.addAccount({ runner: 'claude-code', label: 'Work', sessionId: 'session-a' }, workspace);

    expect(listOf('session-a')).toEqual(['claude-code', 'codex', account.runnerId]);
    expect(listOf('session-b')).toEqual(['claude-code']);
    expect(savedDefault()).toEqual(['claude-code', 'codex', account.runnerId]);

    await pool.removeAccount(account.runnerId, workspace);

    expect(savedDefault()).toEqual(['claude-code', 'codex']);
    expect(await offered('session-a')).toEqual(['claude-code', 'codex']);
  });

  describe('with nothing saved and the installed-agent probe still out', () => {
    /** A startup probe that answers when the returned function is called. */
    function probeOut(): () => Promise<void> {
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => { answer = resolve; });
      const probing = detectInstalledPlanner({ plannerUsability: async () => { await answered; return { usable: false, reason: 'not installed' }; } } as never);
      return async () => { answer(); await probing; };
    }
    const defaultOnFile = (): unknown => (existsSync(join(dir, 'settings.json')) ? savedDefault() : undefined);
    const settled = <T>(promise: Promise<T>) => {
      const state = { done: false };
      void promise.then(() => { state.done = true; }, () => { state.done = true; });
      return state;
    };
    afterEach(() => { resetInstalledPlanner(); });

    it('an account added from no session writes the first default, and pins open sessions, only once the probe answers', async () => {
      await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
      const answer = probeOut();

      const adding = pool.addAccount({ runner: 'claude-code', label: 'Work' }, workspace);
      const state = settled(adding);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(state.done).toBe(false);
      expect(defaultOnFile()).toBeUndefined();
      expect(listOf('session-a')).toBeUndefined();

      await answer();
      const { account } = await adding;
      expect(savedDefault()).toEqual(['claude-code', 'codex', account.runnerId]);
      expect(listOf('session-a')).toEqual(['claude-code', 'codex']);
    });

    it('an account removed writes the first default only once the probe answers', async () => {
      await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
      const account = addRunnerAccount({ runner: 'claude-code', label: 'Work' });
      const answer = probeOut();

      const removing = pool.removeAccount(account.runnerId, workspace);
      const state = settled(removing);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(state.done).toBe(false);
      expect(defaultOnFile()).toBeUndefined();
      expect(listOf('session-a')).toBeUndefined();

      await answer();
      await removing;
      expect(savedDefault()).toEqual(['claude-code', 'codex']);
      expect(listOf('session-a')).toEqual(['claude-code', 'codex']);
    });
  });

  // A switch-on is instant: a probe still out after a second is judged from the
  // held verdict, and an answer that comes late and says no undoes the pick.
  describe('a runner switched on while its probe is slow, judged when it answers', () => {
    type Usability = { usable: boolean; reason?: string; auth?: { state: 'signed-in' | 'signed-out' | 'unknown' } };
    const LATE_MS = 1600;
    const answersAfter = (ms: number, usability: Usability) => new Promise<Usability>((resolve) => setTimeout(() => resolve(usability), ms));

    /** A probe out until the test gives its answer: on a clock of its own, a slow machine would hear it before the test had counted what came earlier. */
    const heldAnswer = () => {
      let give!: (usability: Usability) => void;
      const answer = new Promise<Usability>((resolve) => { give = resolve; });
      return { answer, give };
    };

    /** A daemon whose codex probe answers as `codexProbe` says, one call at a time; and a socket on session-a that records what it hears. */
    async function watched(codexProbe: (call: number) => Promise<Usability>) {
      let calls = 0;
      pool.destroyAll();
      pool = new OrchestratorPool({
        modelResolver: inertResolver(),
        runnerInstallation: {
          filterInstalled: async (ids: string[]) => ids,
          plannerUsability: async () => ({ usable: true }),
          runnerUsability: (id: string) => (id === 'codex' ? codexProbe(++calls) : Promise.resolve({ usable: true, auth: { state: 'signed-in' as const } })),
        },
      });
      await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
      await pool.enableRunner('codex', false, workspace, 'session-a');
      const frames: Array<{ type: string; message?: string; text?: string; changedKeys?: string[] }> = [];
      const ws = { OPEN: 1, readyState: 1, send: (payload: string) => frames.push(JSON.parse(payload)) } as unknown as import('ws').WebSocket;
      pool.subscribe('session-a', ws, workspace);
      return {
        ws,
        frames,
        notices: () => frames.filter((frame) => frame.type === 'notice').map((frame) => frame.message ?? ''),
        settingsChanges: () => frames.filter((frame) => frame.type === 'settings_changed' && frame.changedKeys?.includes('enabledRunners')),
      };
    }

    it('undoes the pick, persists it and tells the clients, when a signed-out status comes after the grace', async () => {
      const probe = heldAnswer();
      const heard = await watched(() => probe.answer);

      await pool.enableRunner('codex', true, workspace, 'session-a');
      expect(pool.runnerListOf('session-a', workspace)).toEqual(['claude-code', 'codex']);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const before = heard.settingsChanges().length;
      expect(before).toBeGreaterThan(0);
      probe.give({ usable: true, auth: { state: 'signed-out' } });

      await vi.waitFor(() => expect(pool.runnerListOf('session-a', workspace)).toEqual(['claude-code']), { timeout: 3000 });
      expect(heard.notices().join('\n')).toMatch(/Codex was switched back off\. .*not signed in|Codex was switched back off\..*sign/i);
      expect(savedDefault()).toEqual(['claude-code']);
      await vi.waitFor(() => expect(heard.settingsChanges().length).toBeGreaterThan(before), { timeout: 3000 });
    });

    it('says so after the text that is held for a phone, and not before it', async () => {
      const probe = heldAnswer();
      const heard = await watched(() => probe.answer);
      pool.meter(heard.ws);
      await pool.enableRunner('codex', true, workspace, 'session-a');
      const door = pool as unknown as { broadcast(id: string, workspace: string, message: { type: string; turnId: string; segmentId: string; text: string }): void };

      for (const text of ['One', ' two']) door.broadcast('session-a', workspace, { type: 'planner_text_delta', turnId: 't', segmentId: 's', text });
      probe.give({ usable: true, auth: { state: 'signed-out' } });

      await vi.waitFor(() => expect(heard.notices()).toHaveLength(1));
      await vi.waitFor(() => expect(heard.frames.filter(({ type }) => type === 'planner_text_delta')).toHaveLength(2));
      expect(heard.frames.filter(({ type }) => type === 'planner_text_delta' || type === 'notice').map(({ type, text }) => text ?? type)).toEqual(['One', ' two', 'notice']);
    });

    it('undoes the pick the same way when the install probe fails after the grace', async () => {
      const probe = heldAnswer();
      const heard = await watched(() => probe.answer);

      await pool.enableRunner('codex', true, workspace, 'session-a');
      expect(pool.runnerListOf('session-a', workspace)).toEqual(['claude-code', 'codex']);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const before = heard.settingsChanges().length;
      probe.give({ usable: false, reason: 'codex is not installed or is not on PATH.' });

      await vi.waitFor(() => expect(pool.runnerListOf('session-a', workspace)).toEqual(['claude-code']), { timeout: 3000 });
      expect(heard.notices().join('\n')).toContain('Codex was switched back off. codex is not installed or is not on PATH.');
      expect(savedDefault()).toEqual(['claude-code']);
      await vi.waitFor(() => expect(heard.settingsChanges().length).toBeGreaterThan(before), { timeout: 3000 });
    });

    it('ignores a late answer for a pick the user has since replaced', async () => {
      const heard = await watched((call) => (call === 1 ? answersAfter(LATE_MS, { usable: true, auth: { state: 'signed-out' } }) : Promise.resolve({ usable: true, auth: { state: 'signed-in' } })));

      await pool.enableRunner('codex', true, workspace, 'session-a');
      await pool.enableRunner('codex', false, workspace, 'session-a');
      await pool.enableRunner('codex', true, workspace, 'session-a');
      await new Promise((resolve) => setTimeout(resolve, LATE_MS));

      expect(pool.runnerListOf('session-a', workspace)).toEqual(['claude-code', 'codex']);
      expect(heard.notices()).toEqual([]);
    });

    it('leaves a runner switched off since alone when the late answer comes', async () => {
      const heard = await watched(() => answersAfter(LATE_MS, { usable: true, auth: { state: 'signed-out' } }));

      await pool.enableRunner('codex', true, workspace, 'session-a');
      await pool.enableRunner('codex', false, workspace, 'session-a');
      await new Promise((resolve) => setTimeout(resolve, LATE_MS));

      expect(pool.runnerListOf('session-a', workspace)).toEqual(['claude-code']);
      expect(heard.notices()).toEqual([]);
    });

    it('still refuses a negative known at once, and never switches the runner on', async () => {
      const heard = await watched(async () => ({ usable: false, reason: 'codex is not installed or is not on PATH.' }));

      await expect(pool.enableRunner('codex', true, workspace, 'session-a')).rejects.toThrow('not installed');
      await new Promise((resolve) => setTimeout(resolve, LATE_MS));

      expect(pool.runnerListOf('session-a', workspace)).toEqual(['claude-code']);
      expect(heard.notices()).toEqual([]);
    });
  });
});
