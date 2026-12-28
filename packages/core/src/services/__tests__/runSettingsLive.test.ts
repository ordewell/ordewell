import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegacyPlanState } from '../../models/Task';
import { RUN_SETTINGS_DEFAULTS, type GlobalRunSettings } from '../SettingsService';
import { makeSession, saves, testWorkspace } from './sessionTestKit';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { WAKE_UP_RATE } from '../LoopGuards';
import { breaks, changeSettings, NOW, plan, prose, settled, spin, spinnable, SPINS, supervised, task, until, wokenUp } from './supervisorTestKit';

/** Run settings are the user's, read from their settings and applied at once (ADR-0030). */

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('run settings', () => {
  it('start a run at the user\'s supervisor level, whatever an older plan saved', async () => {
    const env = await supervised([task('t1', 1)], { settings: { supervisorLevel: 'act' }, plan: { supervisorLevel: 'off' } as Partial<LegacyPlanState> });

    expect(env.session.planState!.runSettings).toMatchObject({ supervisorLevel: 'act' });
  });

  it('are not read from an older plan, which drops its own copies when it is saved', () => {
    const session = makeSession({});
    const older = { ...plan([task('t1', 1)]), supervisorLevel: 'act', mergeAtGatesAutomatically: true, supervisorRetryLimit: 5, wakeUpReadBudget: 3 };

    session.loadPlan(older, 'build it', testWorkspace);

    const saved = saves(session).mock.calls.at(-1)![0];
    expect(saved).not.toHaveProperty('supervisorLevel');
    expect(saved).not.toHaveProperty('mergeAtGatesAutomatically');
    expect(saved).not.toHaveProperty('supervisorRetryLimit');
    expect(saved).not.toHaveProperty('wakeUpReadBudget');
  });
});

describe('the session\'s own run settings', () => {
  it('starts a run from the values the session opened with, not a file another session changed', async () => {
    const env = await supervised([task('t1', 1)], { settings: { supervisorLevel: 'act' }, execute: false });

    env.settings.supervisorLevel = 'off';
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });

    expect(env.session.planState!.runSettings).toMatchObject({ supervisorLevel: 'act' });
  });

  it.each([{ kind: 'planner-turn' }, { kind: 'autorun' }] as const)('starts a run the $kind opens at the user\'s level, not the defaults', async (actor) => {
    const env = await supervised([task('t1', 1)], { settings: { supervisorLevel: 'act', supervisorRetryLimit: 4 }, execute: false });

    await env.session.execute({ command: 'run_plan' }, actor);

    expect(env.session.planState!.runSettings).toMatchObject({ supervisorLevel: 'act', supervisorRetryLimit: 4 });
  });

  it('gives the session its own copy when it opens, and only a change made here moves it', () => {
    const saved: GlobalRunSettings = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', autorun: true };
    const session = makeSession({ settings: () => ({ run: saved }) });
    expect(session.runSettings()).toMatchObject({ supervisorLevel: 'act', autorun: true });

    // Another surface changes the file: this session already has its values.
    saved.supervisorLevel = 'off';
    saved.autorun = false;

    expect(session.runSettings()).toMatchObject({ supervisorLevel: 'act', autorun: true });

    session.applyRunSettings({ supervisorLevel: 'watch' });

    expect(session.runSettings()).toMatchObject({ supervisorLevel: 'watch', autorun: true });
  });

  it('reopens a saved session from the file, not the copy the window kept for its previous one', () => {
    // Loading a session from history is reopening it after closing (ADR-0030).
    const saved: GlobalRunSettings = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', autorun: true };
    const session = makeSession({ settings: () => ({ run: saved }) });
    saved.supervisorLevel = 'act';
    saved.autorun = false;

    session.loadPlan(plan([task('t1', 1)]), 'build it', testWorkspace, { sessionId: 'saved-session', persist: false });

    expect(session.runSettings()).toMatchObject({ supervisorLevel: 'act', autorun: false });
  });

  it('reopens a saved run at the level its record holds, and shows that level, whatever the file says', () => {
    // A run a 0.14 wake-up rate guard left at Watch, reopened after a restart
    // with the file at Act: what the session shows is what the supervisor reads.
    const file: GlobalRunSettings = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', supervisorRetryLimit: 4, mergeAtGatesAutomatically: true };
    const session = makeSession({ settings: () => ({ run: file }) });

    session.loadPlan(plan([task('t1', 1)], { runSettings: { supervisorLevel: 'watch', mergeAtGatesAutomatically: true, supervisorRetryLimit: 4, wakeUpReadBudget: 12 } }), 'build it', testWorkspace, { sessionId: 'saved-session', persist: false });

    expect(session.planState!.runSettings).toEqual({ supervisorLevel: 'watch', mergeAtGatesAutomatically: true, supervisorRetryLimit: 4, wakeUpReadBudget: 12 });
    expect(session.runSettings()).toMatchObject({ supervisorLevel: 'watch', supervisorRetryLimit: 4, mergeAtGatesAutomatically: true });
  });

  it('gives the run the level the user sets between runs, so a run that continues it is supervised at it', () => {
    const session = makeSession({ settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch' } }) });
    session.loadPlan(plan([task('t1', 1)], { runSettings: { supervisorLevel: 'watch', mergeAtGatesAutomatically: false } }), 'build it', testWorkspace);

    session.applyRunSettings({ supervisorLevel: 'act' });

    expect(session.planState!.runSettings!.supervisorLevel).toBe('act');
    expect(saves(session).mock.calls.at(-1)![0].runSettings).toMatchObject({ supervisorLevel: 'act' });
    expect(session.runSettings().supervisorLevel).toBe('act');
  });

  it('reopens a saved run at every setting its record holds, and shows them, whatever the file says', () => {
    const file: GlobalRunSettings = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', mergeAtGatesAutomatically: false, supervisorRetryLimit: 2, wakeUpReadBudget: 8 };
    const session = makeSession({ settings: () => ({ run: file }) });

    session.loadPlan(plan([task('t1', 1)], { runSettings: { supervisorLevel: 'watch', mergeAtGatesAutomatically: true, supervisorRetryLimit: 5, wakeUpReadBudget: 12 } }), 'build it', testWorkspace, { sessionId: 'saved-session', persist: false });

    expect(session.runSettings()).toMatchObject({ supervisorLevel: 'watch', mergeAtGatesAutomatically: true, supervisorRetryLimit: 5, wakeUpReadBudget: 12 });
  });

  it('keeps the file\'s value for a setting an older run\'s record does not hold', () => {
    const session = makeSession({ settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorRetryLimit: 2, wakeUpReadBudget: 8 } }) });

    session.loadPlan(plan([task('t1', 1)], { runSettings: { mergeAtGatesAutomatically: true } }), 'build it', testWorkspace, { sessionId: 'saved-session', persist: false });

    expect(session.runSettings()).toMatchObject({ supervisorLevel: 'off', mergeAtGatesAutomatically: true, supervisorRetryLimit: 2, wakeUpReadBudget: 8 });
  });

  it('drops a pause a saved record names and the save remembers nothing of, as an older one does', () => {
    const session = makeSession();

    session.loadPlan(plan([task('t1', 1)], { runSettings: { supervisorLevel: 'act', mergeAtGatesAutomatically: false, pausedUntil: Date.now() + 60_000 } }), 'build it', testWorkspace);

    expect(session.planState!.runSettings).not.toHaveProperty('pausedUntil');
    expect(saves(session).mock.calls.at(-1)![0].runSettings).not.toHaveProperty('pausedUntil');
  });

  it('gives the run every setting the user changes between runs, saved and announced, and leaves its transcript alone', () => {
    // What Settings shows is what the run uses: a run that continues this one
    // (a reset, the supervisor's own start) reads the record.
    const announced = vi.fn();
    const session = makeSession({ broadcast: (m) => { if (m.type === 'plan_generated') announced(structuredClone(m.plan?.runSettings)); } });
    session.loadPlan(plan([task('t1', 1)], { runSettings: {
      supervisorLevel: 'act',
      mergeAtGatesAutomatically: true,
      supervisorRetryLimit: 4,
      wakeUpReadBudget: 7,
    } }), 'build it', testWorkspace);
    const transcript = session.planState!.conversationHistory?.length ?? 0;
    announced.mockClear();

    session.applyRunSettings({ mergeAtGatesAutomatically: false, supervisorRetryLimit: 1, wakeUpReadBudget: 3 });

    const record = { supervisorLevel: 'act', mergeAtGatesAutomatically: false, supervisorRetryLimit: 1, wakeUpReadBudget: 3 };
    expect(session.planState!.runSettings).toEqual(record);
    expect(saves(session).mock.calls.at(-1)![0].runSettings).toEqual(record);
    expect(announced).toHaveBeenLastCalledWith(record);
    expect(session.planState!.conversationHistory).toHaveLength(transcript);
    expect(session.runSettings()).toMatchObject(record);
  });

  it('ignores a field a client sends that is not a run setting', () => {
    const session = makeSession();
    const before = session.runSettings();

    session.applyRunSettings({ notASetting: true } as unknown as Partial<GlobalRunSettings>);

    expect(session.runSettings()).toEqual(before);
  });
});

describe('the Planned-with line', () => {
  it('is on until the user turns it off, and follows their setting as each commit is written, not the run\'s copy', () => {
    const run = { ...RUN_SETTINGS_DEFAULTS };
    const session = makeSession({ settings: () => ({ run }) });
    expect(session.plannedWithTrailer()).toBe(true);

    run.plannedWithTrailer = false;

    expect(session.plannedWithTrailer()).toBe(false);
  });
});

describe('the claude.ai connectors choice', () => {
  it('is shown as the user\'s setting has it now, since each task reads it as it starts', () => {
    const run = { ...RUN_SETTINGS_DEFAULTS };
    const session = makeSession({ settings: () => ({ run }) });
    expect(session.runSettings().tasksUseClaudeAiConnectors).toBe(false);

    run.tasksUseClaudeAiConnectors = true;

    expect(session.runSettings().tasksUseClaudeAiConnectors).toBe(true);
  });
});

/** An Act supervisor woken past the wake-up rate with no task passing: the guard pauses it, the wake-up that tipped it held. */
async function tripWakeUpRate(): Promise<Awaited<ReturnType<typeof supervised>>> {
  const env = await supervised(spinnable(), { settings: SPINS });
  await spin(env, WAKE_UP_RATE.max);
  await breaks(env, 'it broke for good');
  return env;
}

const THIRTY_MINUTES = 30 * 60_000;

describe('the user\'s command after an automatic lowering', () => {
  // The wake-up rate guard pauses an Act supervisor, its level kept, rather than dropping the run to Watch: the user's own command is their answer to the pause.
  it('ends a pause the wake-up rate guard began when the user sets Act, and the held wake-up goes out at once, at Act', async () => {
    const env = await tripWakeUpRate();
    expect(env.planner.calls).toHaveLength(WAKE_UP_RATE.max);
    expect(env.session.planState!.runSettings!.supervisorLevel).toBe('act');
    expect(env.notices).toContainEqual(expect.objectContaining({ level: 'warn', message: expect.stringMatching(/^Loop guard, wake-up rate: .*pausing for 30 minutes/) }));

    changeSettings(env, { supervisorLevel: 'act' });
    await settled();
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
    await until(() => env.planner.calls.length === WAKE_UP_RATE.max + 1);

    // The wake-up the guard held, before the pause would have ended by itself, and at a level that may act.
    expect(env.planner.calls.at(-1)!.message).toMatch(/task #1 "Task t1" failed: .*it broke for good/);
    expect(env.planner.calls.at(-1)!.message).not.toMatch(/At Watch you only suggest/);
    expect(env.session.planState!.runSettings!.supervisorLevel).toBe('act');
    expect(env.session.mandate().grants.has('control')).toBe(true);
  });

  it('puts the pause and its end in the run\'s record and announces it, so Settings shows it, and the user\'s level ends it there too', async () => {
    const env = await tripWakeUpRate();
    const until30 = Date.now() + THIRTY_MINUTES;

    expect(env.session.planState!.runSettings!.pausedUntil).toBe(until30);
    const announced = env.messages.filter((m) => m.type === 'plan_generated').at(-1);
    expect(announced?.type === 'plan_generated' && announced.plan?.runSettings?.pausedUntil).toBe(until30);

    env.messages.length = 0;
    changeSettings(env, { supervisorLevel: 'act' });
    await settled();

    expect(env.session.planState!.runSettings!.pausedUntil).toBeUndefined();
    const after = env.messages.filter((m) => m.type === 'plan_generated').at(-1);
    expect(after?.type === 'plan_generated' && after.plan?.runSettings).not.toHaveProperty('pausedUntil');
  });

  it('ends a pause that outlived its run when the user sets Act, so Settings drops it and the held turn goes at once', async () => {
    const env = await tripWakeUpRate();
    env.run.of('t2').reportComplete({ status: 'done', summary: 'ok' });
    await settled();
    await until(() => env.session.planState!.status !== 'running');
    expect(env.session.planState!.runSettings!.pausedUntil).toBeDefined();
    env.messages.length = 0;

    changeSettings(env, { supervisorLevel: 'act' });
    await settled();
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);

    expect(env.session.planState!.runSettings!.pausedUntil).toBeUndefined();
    const after = env.messages.filter((m) => m.type === 'plan_generated').at(-1);
    expect(after?.type === 'plan_generated' && after.plan?.runSettings).not.toHaveProperty('pausedUntil');
    // Well inside the thirty minutes the pause would have held it.
    await until(() => env.planner.calls.length === WAKE_UP_RATE.max + 1);
  });

  it('drops the pause from the record when it ends by itself', async () => {
    const env = await tripWakeUpRate();
    expect(env.session.planState!.runSettings!.pausedUntil).toBeDefined();

    await vi.advanceTimersByTimeAsync(THIRTY_MINUTES);
    await settled();

    expect(env.session.planState!.runSettings).not.toHaveProperty('pausedUntil');
  });

  it('keeps the pause through a restart: the record of the plan as reopened still names its end', async () => {
    const env = await tripWakeUpRate();
    const saved = structuredClone(saves(env.session).mock.calls.at(-1)![0]);
    const { pausedUntil } = saved.runSettings!;
    expect(pausedUntil).toBeDefined();
    const session = makeSession();

    session.loadPlan(saved, 'build it', testWorkspace);

    expect(session.planState!.runSettings!.pausedUntil).toBe(pausedUntil);
    await vi.advanceTimersByTimeAsync(THIRTY_MINUTES);
    await settled();
    expect(session.planState!.runSettings).not.toHaveProperty('pausedUntil');
  });

  it('tells the planner the supervisor is paused, until when, and how the user resumes it', async () => {
    const env = await tripWakeUpRate();
    const at = new Date(Date.now() + THIRTY_MINUTES).toISOString();

    void env.session.continueConversation('where are we?');
    await until(() => env.planner.calls.length === WAKE_UP_RATE.max + 1);

    expect(env.planner.calls.at(-1)!.message).toContain(`Supervisor: Act, paused by its wake-up rate guard until ${at}; it acts again by itself then, and the user resumes it sooner from Settings`);
  });

  it('brings back a supervisor that failed, and the next event wakes it', async () => {
    const env = await wokenUp();
    env.planner.calls[0].finish({ kind: 'message', text: 'Rate limit exceeded', researchLog: [], failed: true });
    await settled();
    expect(env.session.planState!.runSettings!.unsupervised).toBeDefined();

    changeSettings(env, { supervisorLevel: 'watch' });
    env.run.of('t2').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await settled();
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);

    await until(() => env.planner.calls.length === 2);
    expect(env.session.planState!.runSettings!.unsupervised).toBeUndefined();
    expect(env.planner.calls[1].message).toMatch(/task #2 "Task t2" failed/);
  });

  it('tells the planner the chosen level and why the supervisor stopped, and re-applying that level clears it', async () => {
    const env = await wokenUp();
    env.planner.calls[0].finish({ kind: 'message', text: 'Rate limit exceeded', researchLog: [], failed: true });
    await settled();
    const reason = env.session.planState!.runSettings!.unsupervised!;

    const replied = env.session.continueConversation('where are we?');
    await until(() => env.planner.calls.length === 2);
    expect(env.planner.calls[1].message).toContain(`Supervisor: Watch, stopped for this run (${reason}); the user turns it back on by choosing the level again in Settings`);
    env.planner.calls[1].finish(prose('Noted.'));
    await replied;
    await settled();

    changeSettings(env, { supervisorLevel: 'watch' });
    expect(env.session.planState!.runSettings!.unsupervised).toBeUndefined();
  });

  it('announces the plan when the level is chosen again after the run ended, so surfaces drop the stop', async () => {
    const env = await wokenUp({}, [task('t1', 1)]);
    env.planner.calls[0].finish({ kind: 'message', text: 'Rate limit exceeded', researchLog: [], failed: true });
    await settled();
    env.run.of('t1').reportComplete({ status: 'done', summary: 'ok' });
    await settled();
    await until(() => env.session.planState!.status !== 'running');
    env.messages.length = 0;

    changeSettings(env, { supervisorLevel: 'watch' });
    await settled();

    const announced = env.messages.filter((m) => m.type === 'plan_generated').at(-1);
    expect(announced?.type === 'plan_generated' && announced.plan?.runSettings?.unsupervised).toBeUndefined();
    expect(announced).toBeDefined();
  });
});
