import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createTask, RUN_SETTINGS_DEFAULTS, type ChildPlanEntry, type RunView } from '@ordewell/core';
import type { PhoneBridge, PhoneCallAnswer, PhoneSessionStart } from '../bridge';
import { NOT_ON_PHONE, OPENS_ON_PHONE, WORKS_ON_PHONE } from '../commands';
import { PhoneNavigation } from '../navigation';
import { PhoneRoot } from '../PhoneRoot';
import { PhoneTransport } from '../phoneTransport';
import { SLASH_COMMANDS } from '../../shared/slashCommands';

/*
 * Typing `/` on the phone, in each place words go to a planner or an agent,
 * over the bridge the app answers.
 */

const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });
const LOST: PhoneCallAnswer = { lost: 'not-made', error: 'The computer is not connected.' };
const skill = (name: string, description: string, over: object = {}) => ({ name, description, appliesTo: 'planner', userInvocable: true, source: 'workspace', path: `/p/${name}`, content: '', ...over });
const SITE = [skill('release-notes', 'Write what changed for the people who use it'), skill('grilling', 'Ask hard questions about a plan')];
const TASK = { ...createTask({ id: 't1', order: 1, title: 'Parse the config', assignedRunner: 'claude-code' }), status: 'in_progress', subtasks: [] };
const CHILD: ChildPlanEntry = { sessionId: 'c1', parent: 's1', taskId: 'd1', depth: 1, title: 'Rework the import', node: '1', state: 'parked' };
const DELEGATED = { ...createTask({ id: 'd1', order: 2, title: 'Rework the import' }), type: 'delegated', goal: 'Rework the import', status: 'in_progress', subtasks: [] };
const LOADED = { type: 'runner_loaded', mcpServers: [], commands: [
  { name: 'compact', kind: 'builtin', description: 'Condense what the agent holds', argumentHint: '[what to keep]' },
  { name: 'review', kind: 'skill', description: 'Review the changes' },
] };

function computer({ fresh = false, connected = true }: { fresh?: boolean; connected?: boolean } = {}) {
  const asked: { route: string; params?: Record<string, string>; body?: Record<string, unknown> }[] = [];
  const answers = new Map<string, PhoneCallAnswer>();
  const skills: Record<string, object[]> = { '/p/site': SITE, '/p/app': [skill('deploy', 'Put the app out')] };
  const plan = () => ({ tasks: fresh ? [] : [TASK, DELEGATED], generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'], conversationHistory: [] });
  const run = () => ({ tasks: fresh ? [] : [TASK, DELEGATED], runMerge: null, handoff: null, mergeResult: null, escalations: [] }) as unknown as RunView;
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route, params, body) => {
      asked.push({ route, params, ...(body !== undefined ? { body: JSON.parse(body) as Record<string, unknown> } : {}) });
      const said = answers.get(route);
      if (said) return said;
      if (!transport.connected) return LOST;
      switch (route) {
        case 'sessions.load': return ok({ ok: true, goal: 'Ship it', plan: plan(), run: run() });
        case 'settings.get': return ok({ aiProvider: 'claude-code', orchestratorModel: 'opus', plannerThinkingEffort: '', delegationOffered: true, autonomousMode: false, maxParallel: 3, run: RUN_SETTINGS_DEFAULTS });
        case 'runners.list': return ok({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true, auth: { state: 'signed-in' }, readiness: { kind: 'ready' } }] });
        case 'models.list': return ok({ models: [], modelsByRunner: { 'claude-code': [{ modelId: 'opus', modelLabel: 'Opus', variants: [] }] }, orchestratorModels: [], orchestratorModel: 'opus', providers: [] });
        case 'skills.list': return ok({ skills: skills[params?.workspace ?? ''] ?? [] });
        case 'plans.converseMessage': case 'plans.converseStart': case 'plans.compact': return ok({ plan: plan() });
        case 'sessions.taskLog': return ok({ attempts: [1] });
        case 'sessions.taskLogAttempt': return ok({ attempt: 1, events: [LOADED] });
        case 'children.list': return ok({ children: [CHILD] });
        case 'children.get': return ok({ child: CHILD, goal: 'Rework the import', plan: { ...plan(), tasks: [] }, run: { ...run(), tasks: [] }, position: { stream: 'c', seq: 0 } });
        case 'children.message': return ok({ status: 'queued' });
        default: return ok({ ok: true });
      }
    }),
    follow: vi.fn<PhoneBridge['follow']>(async (stream, child) => {
      const frame = (body: object) => transport.events.frame(stream, JSON.stringify(body));
      frame({ type: 'connected', sessionId: child ?? 's1' });
      if (child !== undefined || fresh) return;
      frame({ type: 'run_snapshot', sessionId: 's1', view: run(), stream: 'd1', seq: 0 });
      frame({ type: 'child_tree', sessionId: 's1', children: [CHILD] });
    }),
    unfollow: vi.fn<PhoneBridge['unfollow']>(async () => undefined),
    ask: vi.fn<PhoneBridge['ask']>(async () => null),
    openLink: vi.fn<PhoneBridge['openLink']>(async () => undefined),
    screen: vi.fn<PhoneBridge['screen']>(async () => undefined),
    goTo: vi.fn<PhoneBridge['goTo']>(async () => undefined),
    project: vi.fn<PhoneBridge['project']>(async () => undefined),
    started: vi.fn<PhoneBridge['started']>(async () => undefined),
    drafts: vi.fn<PhoneBridge['drafts']>(async () => undefined),
    pickFiles: vi.fn<PhoneBridge['pickFiles']>(async () => []),
    pasteFile: vi.fn<PhoneBridge['pasteFile']>(),
    takeFile: vi.fn<PhoneBridge['takeFile']>(),
    uploadFile: vi.fn<PhoneBridge['uploadFile']>(),
    stopFile: vi.fn<PhoneBridge['stopFile']>(async () => undefined),
    dropFile: vi.fn<PhoneBridge['dropFile']>(async () => undefined),
    keepFiles: vi.fn<PhoneBridge['keepFiles']>(async () => undefined),
    lookAtFile: vi.fn(async () => null), showFile: vi.fn(async () => undefined),
  } satisfies PhoneBridge;
  const start: PhoneSessionStart = { sessionId: 's1', workspace: '/p/site', connected, scale: 1, ...(fresh ? { start: { projects: ['/p/site', '/p/app'], begun: false } } : {}) };
  const transport: PhoneTransport = new PhoneTransport(bridge, start);
  const of = (route: string) => asked.filter((a) => a.route === route);
  return { asked, answers, skills, bridge, start, transport, of, navigation: new PhoneNavigation(bridge) };
}
type Computer = ReturnType<typeof computer>;

const settle = (ms = 5) => act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
async function show(pc: Computer = computer()): Promise<Computer> {
  render(<PhoneRoot start={pc.start} bridge={pc.bridge} transport={pc.transport} navigation={pc.navigation} />);
  await settle();
  return pc;
}
const shown = <T extends HTMLElement>(all: T[]): T => all.find((one) => !one.closest('[hidden]'))!;
const box = (name: RegExp) => shown(screen.getAllByRole<HTMLTextAreaElement>('textbox', { name }));
const chat = () => box(/^Message the planner/);
const tap = async (element: HTMLElement) => { await act(async () => { fireEvent.click(element); }); await settle(); };
const type = (field: HTMLTextAreaElement, text: string) => fireEvent.change(field, { target: { value: text } });
const offered = () => { const list = screen.queryAllByRole('list', { name: 'Commands' }).find((one) => !one.closest('[hidden]')); return list ? within(list).getAllByRole('button') : []; };
const names = () => offered().map((row) => row.querySelector('.command-name')?.textContent);
const row = (name: string) => offered().find((one) => one.querySelector('.command-name')?.textContent === name)!;
const send = () => tap(shown(screen.getAllByRole('button', { name: /^(Send|Queue)/ })));
const tab = (name: RegExp) => shown(screen.getAllByRole('tab', { name }));
const planRow = (name: RegExp) => shown(screen.getAllByRole('button', { name }).filter((one) => one.classList.contains('task-heading')));

beforeEach(() => { window.HTMLElement.prototype.scrollIntoView = vi.fn(); });
afterEach(() => { cleanup(); });

describe('the commands of the computer, on the phone', () => {
  it('puts every command into one of three groups, and into one only', () => {
    const here = [WORKS_ON_PHONE, OPENS_ON_PHONE, NOT_ON_PHONE].flatMap((group) => Object.keys(group));
    expect([...here].sort()).toEqual(SLASH_COMMANDS.map(({ label }) => label.trim().slice(1)).sort());
  });

  it('keeps what a phone may never do out of the two it is offered from', () => {
    expect(Object.keys(NOT_ON_PHONE)).toEqual(expect.arrayContaining(['login', 'key-set']));
  });
});

describe('the chat', () => {
  it('offers what works here and the project\'s skills, and nothing else', async () => {
    await show();
    type(chat(), '/');
    expect(names()).toEqual(['/planner', '/sessions', '/new', '/compact', '/refresh', '/settings', '/inbox', '/help', '/release-notes', '/grilling']);
    type(chat(), '/mod');
    expect(names()).toEqual(['/model']);
    type(chat(), '/key');
    expect(names()).toEqual([]);
  });

  it('puts a skill into the field, ready for more words, and sends nothing yet', async () => {
    const pc = await show();
    type(chat(), '/gri');
    await tap(row('/grilling'));
    expect(chat().value).toBe('/grilling ');
    expect(names()).toEqual([]);
    expect(pc.of('plans.converseMessage')).toEqual([]);
    type(chat(), '/grilling the import');
    await send();
    expect(pc.of('plans.converseMessage')[0]?.body).toMatchObject({ message: '/grilling the import' });
  });

  it('offers a skill in the middle of a message too', async () => {
    await show();
    type(chat(), 'then /rel');
    expect(names()).toEqual(['/release-notes']);
    await tap(row('/release-notes'));
    expect(chat().value).toBe('then /release-notes ');
  });

  it('runs a command that needs nothing more at the tap', async () => {
    const pc = await show();
    type(chat(), '/comp');
    await tap(row('/compact'));
    expect(pc.of('plans.compact')).toHaveLength(1);
    expect(chat().value).toBe('');
  });

  it.each(['/settings', '/planner'])('opens the session\'s settings for %s', async (command) => {
    const pc = await show();
    type(chat(), command);
    await tap(row(command));
    expect(screen.getByRole('heading', { name: 'Session settings' })).toBeTruthy();
    act(() => pc.navigation.goBack());
    expect(chat()).toBeTruthy();
    expect(pc.of('plans.converseMessage')).toEqual([]);
  });

  it('opens Needs you for /inbox', async () => {
    await show();
    type(chat(), '/inbox');
    await tap(row('/inbox'));
    expect(tab(/^Needs you/).getAttribute('aria-selected')).toBe('true');
  });

  it.each([['/sessions', 'sessions'], ['/resume', 'sessions'], ['/new', 'newSession']] as const)('has the app open its own screen for %s, and stops nothing', async (command, to) => {
    const pc = await show();
    type(chat(), command);
    await send();
    expect(pc.bridge.goTo.mock.calls).toEqual([[to]]);
    expect(pc.of('plans.stopPlanning')).toEqual([]);
    expect(pc.of('plans.executeCommand')).toEqual([]);
  });

  it.each(['/new website for the club', '/sessions from last week', '/resume where we stopped', '/settings page: add a dark mode switch', '/inbox is empty, why?'])('keeps %j in the field, and goes nowhere', async (words) => {
    const pc = await show();
    type(chat(), words);
    await send();
    expect(chat().value).toBe(words);
    expect(await screen.findByText(`${words.split(' ')[0]} is a command only when it is typed alone, so nothing was sent.`)).toBeTruthy();
    expect(pc.bridge.goTo).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Session settings' })).toBeNull();
    expect(tab(/^Needs you/).getAttribute('aria-selected')).toBe('false');
    expect(pc.of('plans.converseMessage')).toEqual([]);
  });

  it.each(['/fork this into a new plan', '/rewind to where we started', '/login codex'])('keeps %j in the field, with the sentence that answers it', async (words) => {
    const pc = await show();
    type(chat(), words);
    await send();
    expect(chat().value).toBe(words);
    expect(await screen.findByText(NOT_ON_PHONE[words.slice(1).split(' ')[0]!]!)).toBeTruthy();
    expect(pc.of('plans.converseMessage')).toEqual([]);
  });

  it.each(['/planner some words', '/model the big one please'])('keeps %j in the field, and picks no planner', async (words) => {
    const pc = await show();
    type(chat(), words);
    await send();
    expect(chat().value).toBe(words);
    expect(await screen.findByText(`${words.split(' ')[0]} takes one planner's name, so nothing was sent.`)).toBeTruthy();
    expect(screen.queryByText(/Unknown planner/)).toBeNull();
    expect(pc.of('plans.converseMessage')).toEqual([]);
  });

  it('lists in /help what is offered here, and only that', async () => {
    await show();
    type(chat(), '/help');
    await tap(row('/help'));
    const said = (await screen.findByText(/\/compact:/)).textContent!;
    expect(said).toContain('/settings:');
    expect(said).not.toMatch(/\/login|\/key|\/fork|\/rewind|\/allowlist/);
  });

  it.each(['/login', '/login codex', '/key-set openai', '/key', '/allowlist', '/fork', '/rewind 2'])('answers %s with one plain sentence', async (command) => {
    const pc = await show();
    const before = pc.asked.length;
    type(chat(), command);
    expect(offered()).toEqual([]);
    await send();
    const said = NOT_ON_PHONE[({ key: 'key-set' } as Record<string, string>)[command.slice(1).split(' ')[0]!] ?? command.slice(1).split(' ')[0]!]!;
    expect(await screen.findByText(said)).toBeTruthy();
    expect(said.match(/[.](\s|$)/g)).toHaveLength(1);
    expect(pc.asked.length).toBe(before);
  });

  it.each([['/Compact'], ['/COMPACT '], ['/Compact. '], ['／compact']])('takes %j as the keyboard may have written it', async (typed) => {
    const pc = await show();
    type(chat(), typed);
    await send();
    expect(pc.of('plans.compact')).toHaveLength(1);
    expect(pc.of('plans.converseMessage')).toEqual([]);
  });

  it('offers a skill whose first letter the keyboard made a capital', async () => {
    await show();
    type(chat(), '/Gril');
    expect(names()).toEqual(['/grilling']);
  });

  it('says how many there are to someone who cannot see the list, and keeps the keyboard up at a tap', async () => {
    await show();
    type(chat(), '/re');
    expect(names()).toEqual(['/resume', '/refresh', '/release-notes']);
    expect(document.querySelector('.command-count')?.textContent).toBe('3 commands above the field');
    expect(fireEvent.mouseDown(row('/refresh'))).toBe(false);
  });

  it('says in the empty field that there are commands', async () => {
    await show();
    expect(chat().placeholder).toBe('Message, or / for commands');
  });

  it('says less where that does not fit on a line', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
    const drawn = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 160 } as DOMRect);
    try {
      await show();
      expect(chat().placeholder).toBe('Message');
    } finally {
      width.mockRestore();
      drawn.mockRestore();
    }
  });
});

describe('the project\'s skills', () => {
  it('are read again once the computer is back', async () => {
    const pc = computer({ connected: false });
    await show(pc);
    expect(pc.of('skills.list').length).toBeLessThanOrEqual(1);
    await act(async () => { pc.transport.events.status(true); });
    await settle(30);
    type(chat(), '/gri');
    expect(names()).toEqual(['/grilling']);
  });

  it('are read again when the computer came back before the failed read was told', async () => {
    const pc = computer();
    let fail!: () => void;
    const answer = pc.bridge.call.getMockImplementation()!;
    let first = true;
    pc.bridge.call.mockImplementation(async (route, params, body) => {
      if (route !== 'skills.list' || !first) return answer(route, params, body);
      first = false;
      await new Promise<void>((resolve) => { fail = resolve; });
      return LOST;
    });
    await show(pc);
    act(() => { pc.transport.events.status(false); pc.transport.events.status(true); });
    await act(async () => { fail(); });
    await settle(30);
    type(chat(), '/gri');
    expect(names()).toEqual(['/grilling']);
  });

  it('are those of the project a new session is to start in', async () => {
    const pc = await show(computer({ fresh: true }));
    const goal = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Goal' });
    type(goal(), '/');
    expect(names()).toEqual(['/planner', '/settings', '/release-notes', '/grilling']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Project' }), { target: { value: '/p/app' } });
    await settle(30);
    expect(names()).toEqual(['/planner', '/settings', '/deploy']);
    await tap(row('/deploy'));
    expect(goal().value).toBe('/deploy ');
    type(goal(), '/Deploy the site');
    await tap(screen.getByRole('button', { name: 'Start' }));
    expect(pc.of('plans.converseStart')[0]?.body).toMatchObject({ goal: '/Deploy the site' });
  });

  it('leave with the project: one that was left is not read again', async () => {
    const pc = await show(computer({ fresh: true, connected: false }));
    await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: 'Project' }), { target: { value: '/p/app' } }); });
    await settle(30);
    pc.asked.length = 0;
    await act(async () => { pc.transport.events.status(true); });
    await settle(30);
    expect(new Set(pc.of('skills.list').map(({ params }) => params?.workspace))).toEqual(new Set(['/p/app']));
  });
});

describe('a new session\'s goal', () => {
  const goal = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Goal' });

  it('opens the choice of planner and runners for /planner', async () => {
    const pc = await show(computer({ fresh: true }));
    type(goal(), '/pla');
    await tap(row('/planner'));
    expect(screen.getByRole('heading', { name: 'Planner and runners' })).toBeTruthy();
    act(() => pc.navigation.goBack());
    expect(goal().value).toBe('');
  });

  it.each(['/settings page: add a dark mode switch', '/planner for the garden', '/model the data of the shop'])('starts a session with %j, which only begins like a command', async (words) => {
    const pc = await show(computer({ fresh: true }));
    type(goal(), words);
    await tap(screen.getByRole('button', { name: 'Start' }));
    expect(screen.queryByRole('heading', { name: 'Planner and runners' })).toBeNull();
    expect(pc.of('plans.converseStart').map(({ body }) => body?.goal)).toEqual([words]);
  });

  it.each(['/compact', '/Login', '/fork'])('starts nothing for %s, and says why', async (command) => {
    const pc = await show(computer({ fresh: true }));
    type(goal(), command);
    await tap(screen.getByRole('button', { name: 'Start' }));
    expect(pc.of('plans.converseStart')).toEqual([]);
    expect(screen.getByRole('alert').textContent).toBe(command === '/compact' ? '/compact works once the session has started.' : NOT_ON_PHONE[command.slice(1).toLowerCase()]);
    expect(goal().value).toBe(command);
  });
});

describe('a subplanner\'s chat', () => {
  async function toChild() {
    const pc = await show();
    await tap(tab(/^Plan/));
    await tap(planRow(/Rework the import/));
    return pc;
  }
  const field = () => box(/^Message subplanner/);

  it('offers the project\'s skills, and puts one into the field', async () => {
    const pc = await toChild();
    expect(field().placeholder).toBe('Message, or / for commands');
    type(field(), '/');
    expect(names()).toEqual(['/release-notes', '/grilling']);
    await tap(row('/grilling'));
    expect(field().value).toBe('/grilling ');
    type(field(), '/grilling the form');
    await send();
    expect(pc.of('children.message')[0]?.body).toMatchObject({ message: '/grilling the form' });
  });

  it('leaves out a skill that only a person may load, which nobody would load there', async () => {
    const pc = computer();
    pc.skills['/p/site'] = [...SITE, skill('ship', 'Put it out', { userOnly: true })];
    await show(pc);
    type(chat(), '/sh');
    expect(names()).toEqual(['/ship']);
    type(chat(), '');
    await tap(tab(/^Plan/));
    await tap(planRow(/Rework the import/));
    type(field(), '/');
    expect(names()).toEqual(['/release-notes', '/grilling']);
  });

  it('answers a command of the main chat with one sentence, and sends it to nobody', async () => {
    const pc = await toChild();
    type(field(), '/Compact');
    await send();
    expect(shown(screen.getAllByRole('alert')).textContent).toBe('/compact works in the main planner\'s chat.');
    expect(pc.of('children.message')).toEqual([]);
    expect(field().value).toBe('/Compact');
    type(field(), 'go on');
    expect(screen.queryAllByRole('alert')).toEqual([]);
  });
});

describe('a running task\'s composer', () => {
  async function toTask() {
    const pc = await show();
    await tap(tab(/^Plan/));
    await tap(planRow(/Parse the config/));
    await settle(30);
    return pc;
  }
  const field = () => box(/^Message #1/);

  it('offers what the agent itself offers', async () => {
    const pc = await toTask();
    expect(field().placeholder).toBe('Message, or / for commands');
    type(field(), '/');
    expect(names()).toEqual(['/compact [what to keep]', '/review']);
    type(field(), '/Comp');
    await tap(offered()[0]!);
    expect(field().value).toBe('/compact ');
    type(field(), '/Compact the “plan” —all');
    await send();
    expect(pc.of('plans.taskCommands').at(-1)?.body ?? pc.asked.at(-1)?.body).toMatchObject({ name: 'compact', args: 'the "plan" --all' });
  });

  it('says so of one the agent does not offer', async () => {
    const pc = await toTask();
    type(field(), '/deploy');
    await send();
    expect(screen.getByText('The runner does not offer that command. Type / to see its commands.')).toBeTruthy();
    expect(pc.of('plans.taskMessage')).toEqual([]);
  });
});
