import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ChildPlanEntry, ChildPlanView } from '@ordewell/core';
import App from '../../test/ChatApp';
import { api, post } from './webview';

/*
 * What a person reads on opening a subplanner: whose plan it is, how far it
 * is, what each task is doing, and how to get back, in the plan list's words.
 */

const ROOT_GOAL = 'Give Trails a map, search and a dark theme\nKeep the page free of a build step.';
const GOAL = 'Put the walks on a map of the valley.';

function entry(overrides: Partial<ChildPlanEntry> = {}): ChildPlanEntry {
  return { sessionId: 'child', parent: 'root', node: '0/1', taskId: 'd', title: 'Build the trail map', depth: 1, state: 'parked', ...overrides };
}

const task = (id: string, order: number, title: string, over: object = {}) => ({
  id, order, title, type: 'ai', status: 'pending', description: '', dependencies: [], subtasks: [],
  assignedRunner: 'codex', assignedModel: { modelId: 'gpt-5.5', modelLabel: 'GPT-5.5', thinkingEffort: 'medium' }, ...over,
});

const TASKS = [
  task('ground', 1, 'Shade the ground', { status: 'completed', attempted: true }),
  task('routes', 2, 'Draw the routes', { status: 'in_progress', attempted: true }),
  task('page', 3, 'Put the map on the page', { dependencies: ['ground', 'routes'] }),
];

function view(tasks: object[] | null = TASKS, { child = entry(), run = [] as object[], goal = GOAL as string | undefined } = {}): ChildPlanView {
  return {
    child, goal,
    plan: tasks && { tasks, generatedAt: '', lastUpdated: '', status: 'approved', runners: [] },
    run: { tasks: run, runMerge: null, handoff: null, mergeResult: null },
  } as unknown as ChildPlanView;
}

const says = (id: string, role: 'user' | 'agent', text: string) => ({ type: 'message' as const, id, role, text, streaming: false });

const open = (shown: ChildPlanView = view()) => post({ type: 'childView', view: shown });
const rootGoal = (text = ROOT_GOAL) => post({ type: 'conversationPatch', order: ['r1'], changed: [says('r1', 'user', text)] });
const talk = (...blocks: ReturnType<typeof says>[]) => post({ type: 'childConversation', childId: 'child', message: { type: 'conversationPatch', order: blocks.map((b) => b.id), changed: blocks } });
const panel = () => document.querySelector<HTMLElement>('.child-plan-view')!;
const showDone = () => fireEvent.click(screen.getByRole('button', { name: /^[▸ ]*Done/ }));
const row = (title: string) => screen.getByText(title).closest('li')!;
/** Whether `first` is read before `second`. */
const before = (first: Element, second: Element) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('a child plan as it is read', () => {
  beforeEach(() => { api.post.mockClear(); render(<App />); });

  it('says what each task is doing in the plan list\'s words, never a raw status', () => {
    open(view([...TASKS, task('bad', 4, 'Print it', { status: 'failed', verdict: { outcome: 'fail', reason: 'The printer is out of paper. Refill it.', checks: [] } }), task('wait', 5, 'Pick a colour', { status: 'awaiting_user' })]));
    showDone();
    const says = (title: string) => row(title).querySelector('.task-heading')!.getAttribute('aria-label');
    expect(says('Shade the ground')).toBe('#1 Shade the ground, passed');
    expect(says('Draw the routes')).toBe('#2 Draw the routes, running');
    expect(says('Put the map on the page')).toBe('#3 Put the map on the page, waits for #2');
    // Below the root both are its subplanner's, so neither asks the person.
    expect(within(row('Print it')).getByText('Failed, its planner is on it')).toBeTruthy();
    expect(within(row('Pick a colour')).getByText('With its planner')).toBeTruthy();
    expect(panel().textContent).not.toMatch(/in_progress|completed|awaiting_user|pending/);
  });

  it('gives each task its number, runner, model and stage', () => {
    // By stage while nothing has started: after that the headings say what each needs.
    open(view([...TASKS.map((one) => ({ ...one, status: 'pending', attempted: false })), task('sub', 4, 'Add the legend', { subtasks: [task('s1', 1, 'Pick the symbols')] })]));
    const pins = row('Draw the routes');
    expect(within(pins).getByText('Codex')).toBeTruthy();
    expect(within(pins).getByText('GPT-5.5 · medium')).toBeTruthy();
    expect(pins.querySelector('.task-order')!.textContent).toBe('2');
    expect(row('Pick the symbols').querySelector('.task-order')!.textContent).toBe('4.1');
    const [first, second] = [screen.getByRole('heading', { name: 'Stage 1' }), screen.getByRole('heading', { name: 'Stage 2' })];
    expect(before(first, row('Add the legend'))).toBe(true);
    expect(before(row('Add the legend'), second)).toBe(true);
    expect(before(second, row('Put the map on the page'))).toBe(true);
  });

  it('says why a task failed, and how far a nested subplanner is', () => {
    const verdict = { outcome: 'fail', reason: 'The printer is out of paper. Refill it.', checks: [] };
    open(view([task('bad', 1, 'Print it', { status: 'failed', verdict }), task('n', 2, 'Name the places', { type: 'delegated', status: 'in_progress' })], {
      run: [
        { id: 'bad', status: 'failed', verdict, subtasks: [] },
        { id: 'n', status: 'in_progress', subtasks: [], delegation: { tasks: { completed: 1, running: 1, waiting: 0, pending: 0, failed: 0, skipped: 0 }, tokens: { left: 2_600_000, budget: 3_000_000 } } },
      ],
    }));
    expect(within(row('Print it')).getByText('The printer is out of paper.')).toBeTruthy();
    expect(within(row('Name the places')).getByText('1 of 2')).toBeTruthy();
  });

  it('says how far the plan is, and counts its tasks by status', () => {
    open();
    expect(screen.getByText('1 of 3 done')).toBeTruthy();
    expect(screen.getByRole('img', { name: '3 tasks: 1 passed, 1 running, 1 not started' })).toBeTruthy();
  });

  it('follows the run as it moves on, in the same rows', () => {
    open();
    showDone();
    const routes = row('Draw the routes');
    open(view(TASKS, { run: [{ id: 'ground', status: 'completed', subtasks: [] }, { id: 'routes', status: 'completed', subtasks: [] }, { id: 'page', status: 'in_progress', subtasks: [] }] }));
    expect(row('Draw the routes')).toBe(routes);
    expect(routes.querySelector('.task-heading')!.getAttribute('aria-label')).toBe('#2 Draw the routes, passed');
    expect(screen.getByText('2 of 3 done')).toBeTruthy();
  });

  it('puts the plan before the conversation, and the message box last', () => {
    open();
    showDone();
    talk(says('m1', 'user', GOAL), says('m2', 'agent', 'Two parts at once, then one joins them.'));
    const said = screen.getByText('Two parts at once, then one joins them.');
    expect(before(screen.getByRole('heading', { name: 'Build the trail map' }), row('Shade the ground'))).toBe(true);
    expect(before(row('Put the map on the page'), said)).toBe(true);
    expect(before(said, screen.getByLabelText('Message subplanner'))).toBe(true);
  });

  it('says the goal once, before and after its conversation arrives', () => {
    open();
    expect(screen.getAllByText(GOAL)).toHaveLength(1);
    talk(says('m1', 'user', `${GOAL}\n`));
    expect(screen.getAllByText(GOAL)).toHaveLength(1);
  });

  it('still says the goal where the conversation opens on something else', () => {
    open();
    talk(says('m1', 'user', 'Carry on from the pins.'));
    expect(screen.getAllByText(GOAL)).toHaveLength(1);
    expect(before(screen.getByText(GOAL), screen.getByText('Carry on from the pins.'))).toBe(true);
  });

  it('says a plan is on its way while its subplanner drafts it', () => {
    open(view(null, { child: entry({ state: 'working' }) }));
    expect(screen.getByText('The planner is drafting the plan.')).toBeTruthy();
    open(view(null));
    expect(screen.getByText('No plan yet.')).toBeTruthy();
  });

  describe('the way back', () => {
    const nested = entry({ sessionId: 'nested', parent: 'child', taskId: 'n', title: 'Name the places', depth: 2 });
    const crumbs = () => within(screen.getByRole('navigation', { name: 'Subplanner navigation' })).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);

    it('names the session\'s goal, by its first line, as the parent of a first-level child', () => {
      rootGoal();
      open();
      fireEvent.click(screen.getByRole('button', { name: 'Back to Give Trails a map, search and a dark theme' }));
      expect(api.post).toHaveBeenLastCalledWith({ type: 'closeChild' });
    });

    it('names every plan above a nested child, the outermost first, each one a way there', () => {
      rootGoal();
      post({ type: 'children', rootId: 'root', children: [entry(), nested] });
      open(view(TASKS, { child: nested }));
      expect(crumbs()).toEqual(['Back to Build the trail map', 'Give Trails a map, search and a dark theme', 'Build the trail map']);
      fireEvent.click(screen.getByRole('button', { name: 'Build the trail map' }));
      expect(api.post).toHaveBeenLastCalledWith({ type: 'openChild', childId: 'child' });
      fireEvent.click(screen.getByRole('button', { name: 'Give Trails a map, search and a dark theme' }));
      expect(api.post).toHaveBeenLastCalledWith({ type: 'closeChild' });
    });
  });

  describe('the message box', () => {
    const box = () => screen.getByLabelText<HTMLTextAreaElement>('Message subplanner');

    it('sends with Enter, as the planner\'s does, and takes a new line with Shift', () => {
      open();
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
      fireEvent.change(box(), { target: { value: 'Use one pin' } });
      fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
      fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
      expect(api.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'messageChild' }));
      fireEvent.keyDown(box(), { key: 'Enter' });
      expect(api.post).toHaveBeenCalledWith({ type: 'messageChild', childId: 'child', text: 'Use one pin' });
    });

    it('keeps its element, its words and its focus while the plan moves', () => {
      open();
      const element = box();
      element.focus();
      fireEvent.change(element, { target: { value: 'Half a thought' } });
      open(view(TASKS, { child: entry({ state: 'working' }) }));
      talk(says('m1', 'user', GOAL));
      expect(box()).toBe(element);
      expect(element).toHaveFocus();
      expect(element).toHaveValue('Half a thought');
    });
  });
});
