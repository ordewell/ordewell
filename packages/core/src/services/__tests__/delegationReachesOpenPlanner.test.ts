import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationRequest } from '../AiService';
import type { GlobalRunSettings } from '../SettingsService';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { changeSettings, NOW, prose, settled, supervised, task, until, waitForInput, wokenUp, type Env, type Options } from './supervisorTestKit';

/**
 * A change of the Subplanners setting reaches a planner that is already open
 * (ADR-0055 D21): its prompt and tools are fixed as its conversation opens, so
 * the user's next message opens it again, as a change of the planner's model
 * does, and nothing else does.
 */

const ON: Partial<GlobalRunSettings> = { delegationTokens: 50_000_000 };
const delegated = (id: string, order: number) => task(id, order, { type: 'delegated', goal: 'Reach it', prompt: '', budget: { tokens: 5_000_000 }, protectedPaths: ['tests/'] });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => { vi.useRealTimers(); });

/** An open planner conversation, one answered message in, with nothing running. */
async function open(options: Options = {}, tasks = [task('t1', 1)]): Promise<Env> {
  const env = await supervised(tasks, { execute: false, ...options, settings: { supervisorLevel: 'off', delegationTokens: 0, ...options.settings } });
  await say(env, 'Hello');
  return env;
}

/** The user sends `text` and the planner answers it. */
async function say(env: Env, text: string): Promise<void> {
  const at = env.planner.calls.length;
  const replied = env.session.continueConversation(text);
  await until(() => env.planner.calls.length === at + 1);
  env.planner.calls[at].finish(prose('Noted.'));
  await replied;
  await settled();
}

const openings = (env: Env): ConversationRequest[] => env.planner.aiService.startConversation.mock.calls.map(([request]) => request);
const offered = (request: ConversationRequest | undefined) => ({ tool: request?.plannerTools?.delegates === true, taught: request?.delegation !== undefined });

describe('a change of the Subplanners setting in an open session', () => {
  it('reaches the planner with the next message once it is turned on, with the conversation so far', async () => {
    const env = await open();
    expect(openings(env).map(offered)).toEqual([{ tool: false, taught: false }]);

    changeSettings(env, ON);
    await say(env, 'Split it');

    expect(openings(env).map(offered)).toEqual([{ tool: false, taught: false }, { tool: true, taught: true }]);
    expect(openings(env)[1].initialMessage).toContain('Split it');
    expect(openings(env)[1].priorHistory?.map(({ content }) => content)).toContain('Hello');
    env.session.destroy();
  });

  it('opens the conversation again once, not at every message after', async () => {
    const env = await open();
    changeSettings(env, ON);
    await say(env, 'Split it');
    await say(env, 'Go on');
    expect(openings(env)).toHaveLength(2);
    env.session.destroy();
  });

  it('takes delegation away with the next message once it is turned off', async () => {
    const env = await open({ settings: ON });
    changeSettings(env, { delegationTokens: 0 });
    await say(env, 'Go on');
    expect(openings(env).map(offered)).toEqual([{ tool: true, taught: true }, { tool: false, taught: false }]);
    env.session.destroy();
  });

  it('tells the planner a new depth, which its prompt states, and opens nothing again for a new limit, which it does not', async () => {
    const env = await open({ settings: ON });
    changeSettings(env, { delegationTokens: 80_000_000 });
    await say(env, 'Go on');
    changeSettings(env, { delegationUnlimited: true });
    await say(env, 'Go on');
    expect(openings(env)).toHaveLength(1);
    changeSettings(env, { delegationDepth: 1 });
    await say(env, 'Go on');
    expect(openings(env).map(({ delegation }) => delegation?.depth)).toEqual([2, 1]);
    env.session.destroy();
  });

  it('leaves the conversation open for a change taken back before the next message, or of another setting', async () => {
    const env = await open();
    changeSettings(env, ON);
    changeSettings(env, { delegationTokens: 0 });
    changeSettings(env, { mergeAtGatesAutomatically: true, delegationDepth: 3 });
    await say(env, 'Go on');
    expect(openings(env)).toHaveLength(1);
    env.session.destroy();
  });

  it('leaves the turn under way alone, and reaches the message after it', async () => {
    const env = await open();
    const resets = env.planner.aiService.reset.mock.calls.length;
    const replied = env.session.continueConversation('First');
    await until(() => env.planner.calls.length === 2);
    changeSettings(env, ON);
    await settled();
    expect(env.planner.calls[1].signal?.aborted).toBeFalsy();
    expect(env.planner.aiService.reset).toHaveBeenCalledTimes(resets);
    env.planner.calls[1].finish(prose('Noted.'));
    await replied;
    await settled();
    expect(openings(env)).toHaveLength(1);

    await say(env, 'Second');
    expect(openings(env).map(offered).at(-1)).toEqual({ tool: true, taught: true });
    env.session.destroy();
  });

  it('is left to the user\'s next message by a wake-up turn', async () => {
    const env = await wokenUp({ settings: { supervisorLevel: 'watch', delegationTokens: 0 } });
    env.planner.calls[0].finish(prose('Looks fine.'));
    await settled();
    expect(openings(env)).toHaveLength(1);

    changeSettings(env, ON);
    waitForInput(env.run.of('t2'));
    await settled();
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS * 20);
    await until(() => env.planner.calls.length === 2);
    env.planner.calls[1].finish(prose('Still fine.'));
    await settled();
    expect(openings(env)).toHaveLength(1);

    await say(env, 'Split it');
    expect(openings(env).map(offered)).toEqual([{ tool: false, taught: false }, { tool: true, taught: true }]);
    env.session.destroy();
  });
});

describe('a session says whether the change has reached its planner', () => {
  it('from the change until the message that takes it, and tells its host then', async () => {
    const told = vi.fn();
    const env = await open({ onDelegationTold: told });
    expect(env.session.delegationPending).toBe(false);
    changeSettings(env, ON);
    expect(env.session.delegationPending).toBe(true);
    expect(told).not.toHaveBeenCalled();
    await say(env, 'Split it');
    expect(env.session.delegationPending).toBe(false);
    expect(told).toHaveBeenCalledTimes(1);
    env.session.destroy();
  });

  it('no longer after a compaction, whose next conversation opens with it', async () => {
    const told = vi.fn();
    const env = await open({ onDelegationTold: told });
    await say(env, 'And more');
    changeSettings(env, ON);
    const at = env.planner.calls.length;
    const compacted = env.session.compactConversation();
    await until(() => env.planner.calls.length === at + 1);
    env.planner.calls[at].finish(prose('<conversation_summary>They said hello.</conversation_summary>'));
    await compacted;
    expect(env.session.delegationPending).toBe(false);
    expect(told).toHaveBeenCalledTimes(1);
    await say(env, 'Split it');
    expect(openings(env).map(offered).at(-1)).toEqual({ tool: true, taught: true });
    env.session.destroy();
  });

  it('never for a session with no conversation open, whose next one opens with the setting', async () => {
    const env = await supervised([task('t1', 1)], { execute: false, settings: { supervisorLevel: 'off' } });
    changeSettings(env, ON);
    expect(env.session.delegationPending).toBe(false);
    env.session.destroy();
  });

  it('never where the kill switch is set, since no setting reaches a planner there', async () => {
    const env = await open({ delegationOffered: false });
    changeSettings(env, ON);
    expect(env.session.delegationPending).toBe(false);
    await say(env, 'Go on');
    expect(openings(env)).toHaveLength(1);
    env.session.destroy();
  });
});

describe('turned off with a delegated task in the plan', () => {
  it('leaves the planner the tools that task needs, without teaching it to write another', async () => {
    const env = await open({ settings: ON }, [delegated('d', 1), task('t2', 2)]);
    changeSettings(env, { delegationTokens: 0 });
    await say(env, 'Go on');
    expect(offered(openings(env)[1])).toEqual({ tool: true, taught: false });
    expect(env.planner.calls.at(-1)!.message).toContain('Subplanners: off. Add no delegated task. The ones already in the plan stay: change the plan with edits, never with a whole new one.');
    env.session.destroy();
  });

  it('keeps the plan, and lets the rest of it be edited', async () => {
    const env = await open({ settings: ON }, [delegated('d', 1), task('t2', 2)]);
    changeSettings(env, { delegationTokens: 0 });
    await say(env, 'Go on');
    const at = env.planner.calls.length;
    const replied = env.session.continueConversation('Rename it');
    await until(() => env.planner.calls.length === at + 1);
    const reply = await env.planner.tools().editPlan!({ ops: [{ op: 'update', taskId: 't2', changes: { title: 'Renamed' } }] } as never, { signal: new AbortController().signal });
    env.planner.calls[at].finish(prose('Renamed.'));
    await replied;
    expect(reply.isError).toBeFalsy();
    expect(env.session.planTasks.map(({ type, title }) => [type, title])).toEqual([['delegated', 'Task d'], ['ai', 'Renamed']]);
    env.session.destroy();
  });

  it('says nothing of it in a plan that holds none', async () => {
    const env = await open();
    expect(env.planner.calls[0].message).not.toContain('Subplanners');
    env.session.destroy();
  });
});
