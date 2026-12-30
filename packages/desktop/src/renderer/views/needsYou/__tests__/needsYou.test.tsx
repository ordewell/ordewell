import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Escalation, IsolationMergeBlock, MergePreflightResponse, RunView } from '@ordewell/core';
import { registerFrameCommands } from '../../../frame/commands';
import { Frame } from '../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../frame/store';
import { daemonHost, resetDaemonHosts } from '../../../session/DaemonHost';
import { selectedTask } from '../../../session/selection';
import { registerViews } from '../../index';
import { resetTaskViews } from '../../task/taskView';
import { kindTone } from '../NeedsYou';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { runTask } from '../../changes/__tests__/fixtures';

// Monaco needs a browser; these views never open a file.
vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

const WORKSPACE = '/work/acme';
const PLAN = surfacePlan([
  surfaceTask({ id: 't1', order: 1, title: 'Read the auth module', assignedRunner: 'claude-code' }),
  surfaceTask({ id: 't2', order: 2, title: 'Add SAML callback route', dependencies: ['t1'] }),
], 'running');

const APPROVAL: Escalation = {
  id: 'approval:t2:1:a1',
  kind: 'approval',
  task: { id: 't2', ref: '#2', title: 'Add SAML callback route' },
  attempt: 1,
  approval: 'a1',
  reason: 'Its runner asks: npm i saml2-js',
  options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny', note: 'optional' }],
};

const FAILED: Escalation = {
  id: 'failed:t1:1',
  kind: 'failed',
  task: { id: 't1', ref: '#1', title: 'Read the auth module' },
  attempt: 1,
  reason: 'Tests failed (exit 1).',
  options: [
    { id: 'retry', label: 'Retry' },
    { id: 'complete', label: 'Mark complete', confirm: 'Mark #1 complete by hand?' },
  ],
};

const RUN = {
  tasks: PLAN.tasks,
  runMerge: null,
  handoff: null,
  mergeResult: null,
  escalations: [APPROVAL, FAILED],
};

const REFUSED = { ok: false as const, status: 409, error: 'Wait for the planner to finish.', data: { error: 'Wait for the planner to finish.', code: 'refused' } };

let offs: Array<() => void> = [];
afterEach(() => {
  for (const off of offs) off();
  offs = [];
  resetDaemonHosts();
  resetTaskViews();
});

async function mount(answers: Parameters<typeof fakeDaemon>[0] = {}, view: RunView | typeof RUN = RUN): Promise<{ store: FrameStore; host: ReturnType<typeof daemonHost>; daemon: ReturnType<typeof fakeDaemon> }> {
  const daemon = fakeDaemon({
    'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Add SSO login' }),
    ...answers,
  });
  const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
  offs.push(registerFrameCommands(store), registerViews(store.api));
  const host = daemonHost(WORKSPACE);
  render(<FrameProvider value={store}><Frame daemon={{ state: 'connected', port: 3700, owned: true, daemon: { version: '0.12.3', contract: 1 } }} /></FrameProvider>);
  await act(() => host.open('s1'));
  await act(async () => {
    daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'run_snapshot', sessionId: 's1', view, stream: 'd1', seq: 0 });
  });
  return { store, host, daemon };
}

describe('the Needs you list', () => {
  it('counts what waits, names each wait, opens a question\'s chat and shows a failure on its card', async () => {
    const { store, host, daemon } = await mount();
    const navigator = { openTask: vi.fn(), openFile: vi.fn(), showPlan: vi.fn() };
    host.setNavigator(navigator);
    act(() => store.api.setNeedsYouCount(2));

    expect(within(screen.getByRole('banner')).getByRole('button', { name: 'Needs you, 2' })).toBeInTheDocument();
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    expect(within(sidebar).getByText('#2 Add SAML callback route')).toBeInTheDocument();
    expect(within(sidebar).getByText('Its runner asks: npm i saml2-js')).toBeInTheDocument();
    expect(within(sidebar).getByText('Tests failed (exit 1).')).toBeInTheDocument();

    const second = within(sidebar).getByText('#2 Add SAML callback route').closest('li');
    expect(second).not.toBeNull();
    fireEvent.click(within(second as HTMLElement).getByRole('button', { name: 'Open #2 Add SAML callback route' }));
    expect(navigator.openTask).toHaveBeenCalledWith('t2', 'chat');

    // A failure is read on the task's card, in the plan panel, not in a tab.
    const first = within(sidebar).getByText('#1 Read the auth module').closest('li');
    fireEvent.click(within(first as HTMLElement).getByRole('button', { name: 'Open #1 Read the auth module' }));
    expect(navigator.showPlan).toHaveBeenCalledTimes(1);
    expect(selectedTask(host)).toBe('t1');
    expect(navigator.openTask).toHaveBeenCalledTimes(1);

    // The popover draws the same list.
    fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'Needs you, 2' }));
    const popover = screen.getByRole('dialog', { name: 'Needs you' });
    expect(within(popover).getByText('#2 Add SAML callback route')).toBeInTheDocument();

    expect(daemon.calls('plans.answerEscalation')).toEqual([]);
  });

  it('shows what a runner asks, or the first step of a task that is theirs, in place of the sentence that says it waits', async () => {
    const asks: Escalation = { id: 'input:t2:1', kind: 'input', task: { id: 't2', ref: '#2', title: 'Add SAML callback route' }, reason: 'Waiting for your input.', question: { ask: 'Okta or Entra?\n<b>Both</b> work.' }, options: [{ id: 'reply', label: 'Reply', note: 'required' }] };
    const step: Escalation = { id: 'by-hand:t1:0', kind: 'by-hand', task: { id: 't1', ref: '#1', title: 'Register the app' }, reason: 'A manual task: it is yours to do, and to mark complete.', question: { ask: 'Open the console' }, options: [{ id: 'complete', label: 'Mark complete' }] };
    await mount({}, { ...RUN, escalations: [asks, step] });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    expect([...sidebar.querySelectorAll('.escalation-question')].map((one) => one.textContent)).toEqual(['Okta or Entra?\n<b>Both</b> work.', 'Open the console']);
    expect(sidebar.querySelector('.needs-item b')).toBeNull();
    expect(sidebar.textContent).not.toMatch(/Waiting for your input|A manual task/);
  });

  it('keeps the rest of a question readable while its answer is written', async () => {
    const guide: Escalation['guide'] = { why: 'It waits for your reply.', brief: true, recommended: { option: 'reply', reason: 'x' }, effects: { reply: 'Sends your message.' }, afterwards: { byItself: true, text: 'The run goes on.' } };
    await mount({}, { ...RUN, escalations: [{ id: 'input:t2:1', kind: 'input', task: { id: 't2', ref: '#2', title: 'Add SAML callback route' }, reason: 'Waiting for your input.', question: { ask: 'A or B?', whole: 'B drops the table.\nA or B?' }, options: [{ id: 'reply', label: 'Reply', note: 'required' }], guide }] });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    fireEvent.click(within(sidebar).getByRole('button', { name: /^Reply:/ }));
    expect(within(sidebar).getByRole('textbox')).toBeInTheDocument();
    expect(sidebar.querySelector('details .escalation-guide-more')?.textContent).toBe('B drops the table.\nA or B?');
  });

  it('says where a wait below the root comes from, and opens it in the plan that holds it', async () => {
    // Its task shares an id with one of the root's own.
    const below: Escalation = { id: 'checkpoint:below:1', kind: 'checkpoint', task: { id: 't1', ref: '1/2:#3', title: 'Quote the values' }, plan: { sessionId: 'nested', node: '1/2', titles: ['Reports', 'CSV writer'] }, reason: 'Checkpoint: Which separator?', options: [{ id: 'approve', label: 'Approve' }] };
    const { store, host, daemon } = await mount({ 'plans.answerEscalation': ok({ ok: true }) }, { ...RUN, escalations: [below] });
    const handle = vi.spyOn(host, 'handle').mockResolvedValueOnce(undefined);
    const item = within(within(screen.getByRole('navigation', { name: 'Sessions' })).getByText('1/2:#3 Quote the values').closest('li') as HTMLElement);
    expect(item.getByText('In plan 1/2: Reports › CSV writer')).toBeInTheDocument();
    fireEvent.click(item.getByRole('button', { name: 'Open 1/2:#3 Quote the values' }));
    expect(handle).toHaveBeenCalledWith({ type: 'openChild', childId: 'nested', taskId: 't1' });
    // Left open, the popover would lie over the plan it opened, out of the keyboard's reach.
    act(() => store.setOverlay('needsYou'));
    handle.mockResolvedValueOnce(undefined);
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Needs you' })).getByRole('button', { name: /^Open 1\/2:#3/ }));
    expect(screen.queryByRole('dialog', { name: 'Needs you' })).toBeNull();
    expect(selectedTask(host)).toBeNull();
    fireEvent.click(item.getByRole('button', { name: /^Approve/ }));
    await waitFor(() => expect(daemon.calls('plans.answerEscalation')).toHaveLength(1));
    expect(JSON.stringify(daemon.calls('plans.answerEscalation'))).toContain('checkpoint:below:1');
  });

  it('asks at the token limit the person set with Continue and Stop here, each one press', async () => {
    const limit: Escalation = { id: 'checkpoint:t2:9', kind: 'checkpoint', atLimit: true, task: { id: 't2', ref: '#2', title: 'Add SAML callback route' }, reason: '"Add SAML callback route" reached your limit of 2 million tokens for one subplanner.', options: [{ id: 'approve', label: 'Continue' }, { id: 'reject', label: 'Stop here' }] };
    const { daemon } = await mount({ 'plans.answerEscalation': ok({ ok: true }) }, { ...RUN, escalations: [limit] });
    const sidebar = within(screen.getByRole('navigation', { name: 'Sessions' }));
    expect(sidebar.getByRole('button', { name: /^Continue/ })).toBeInTheDocument();
    fireEvent.click(sidebar.getByRole('button', { name: /^Stop here/ }));
    await waitFor(() => expect(daemon.calls('plans.answerEscalation')).toHaveLength(1));
    expect(JSON.stringify(daemon.calls('plans.answerEscalation'))).toContain('reject');
  });

  it('leads each item with its task title and gives the kind a status word in the colour of its status', async () => {
    await mount();
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });

    const title = within(sidebar).getByText('#2 Add SAML callback route');
    expect(title).toHaveAttribute('title', '#2 Add SAML callback route');
    expect(within(title.closest('li') as HTMLElement).getByText('approval')).toHaveAttribute('data-tone', 'attention');
    expect(within(within(sidebar).getByText('#1 Read the auth module').closest('li') as HTMLElement).getByText('failed')).toHaveAttribute('data-tone', 'failed');
  });

  describe('the plain-words guide (#505)', () => {
    const GUIDE: NonNullable<Escalation['guide']> = {
      why: '#2 "Add SAML callback route" is paused: its runner wants to do something that needs your permission first.',
      recommended: { option: 'deny', reason: 'Only you can tell whether installing it is safe.' },
      effects: { allow: 'Lets the runner install the package, this once.', deny: 'Refuses it. The runner carries on without it.' },
      afterwards: { byItself: true, text: 'The run carries on by itself once you answer.' },
    };
    const guided = { ...RUN, escalations: [{ ...APPROVAL, guide: GUIDE }, FAILED] };

    it('shows the request and the buttons by name, the rest under a Details that is closed until opened, on the item that has a guide only', async () => {
      await mount({}, guided);
      const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
      const item = within(sidebar).getByText('#2 Add SAML callback route').closest('li') as HTMLElement;
      const details = within(item).getByText('Details').closest('details') as HTMLDetailsElement;
      expect(details.open).toBe(false);
      for (const text of [GUIDE.effects.allow, GUIDE.effects.deny, GUIDE.afterwards.text]) expect(details).toHaveTextContent(text as string);
      expect(within(item).getByText(APPROVAL.reason).closest('details')).toBeNull();

      // An older daemon sends none for the other item, and it renders as it did.
      const other = within(sidebar).getByText('#1 Read the auth module').closest('li') as HTMLElement;
      expect(other.querySelector('details')).toBeNull();
      expect(within(other).getByRole('button', { name: 'Retry: #1 Read the auth module' }).textContent).toBe('Retry');
    });

    it('fills the advised button, describes it by the reason and keeps its name alone on it', async () => {
      await mount({}, guided);
      const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
      const deny = within(sidebar).getByRole('button', { name: 'Deny: #2 Add SAML callback route' });
      const allow = within(sidebar).getByRole('button', { name: 'Allow: #2 Add SAML callback route' });
      expect(deny.textContent).toBe('Deny');
      expect(deny).toHaveClass('needs-primary');
      expect(allow).not.toHaveClass('needs-primary');
      const advice = document.getElementById(deny.getAttribute('aria-describedby') as string) as HTMLElement;
      expect(advice).toHaveTextContent(`Advised: ${GUIDE.recommended.reason}`);
      // A browser reads nothing out of a closed disclosure.
      expect(advice.closest('details')).toBeNull();
      expect(allow).toHaveAttribute('title', GUIDE.effects.allow);
    });

    it('fills none where no option is better than another', async () => {
      await mount({}, { ...RUN, escalations: [{ ...APPROVAL, guide: { ...GUIDE, recommended: { option: null, reason: 'Only you can tell.' } } }] });
      expect(screen.getByRole('navigation', { name: 'Sessions' }).querySelector('.needs-primary')).toBeNull();
    });

    it('asks for nothing while the planner is on a failure, counts it for nobody, and still takes an answer under Details', async () => {
      const { daemon } = await mount({}, { ...RUN, escalations: [{ ...FAILED, withPlanner: true, guide: GUIDE }] });
      const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
      expect(within(sidebar).getByText('The planner is on it.')).toBeInTheDocument();
      expect(within(sidebar).queryByText(/waiting$/)).toBeNull();
      const retry = within(sidebar).getByRole('button', { name: 'Retry: #1 Read the auth module' });
      expect(retry.closest('details')).not.toBeNull();
      fireEvent.click(retry);
      await waitFor(() => expect(daemon.calls('plans.answerEscalation')).toHaveLength(1));
    });

    it('answers with the same option as before when the recommended one is pressed', async () => {
      const { daemon } = await mount({}, guided);
      const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
      fireEvent.click(within(sidebar).getByRole('button', { name: 'Allow: #2 Add SAML callback route' }));
      await waitFor(() => expect(daemon.calls('plans.answerEscalation')).toHaveLength(1));
      expect(daemon.calls('plans.answerEscalation')[0]?.[1]).toMatchObject({ id: APPROVAL.id, option: 'allow' });
    });
  });

  it('shows what a held script runs above its Start, which is not the filled button', async () => {
    await mount({}, { ...RUN, escalations: [{ id: 'unapproved:t1:0', kind: 'unapproved', task: FAILED.task, reason: 'Your planner allowlist excludes a command in it ("!git push").', script: 'git push origin main', options: [{ id: 'run', label: 'Start' }] }] });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    const start = within(sidebar).getByRole('button', { name: 'Start: #1 Read the auth module' });
    const script = within(sidebar).getByLabelText('What it runs');
    expect(script.textContent).toBe('git push origin main');
    expect(script.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(start.className).toBe('');
  });

  it('maps every kind to a tone, so a failure never borrows the amber that means a question', () => {
    const kinds: Array<Escalation['kind']> = ['approval', 'checkpoint', 'input', 'conflict', 'landing-failed', 'files-changed', 'usage-limit', 'failed', 'out-of-rounds', 'merge-gate', 'unapproved', 'on-hold', 'no-prompt', 'by-hand', 'merge-all', 'blocked-run'];
    const tones = Object.fromEntries(kinds.map((kind) => [kind, kindTone(kind)]));
    expect(tones).toMatchObject({ failed: 'failed', 'out-of-rounds': 'failed', conflict: 'failed', 'landing-failed': 'failed', 'blocked-run': 'blocked', 'merge-gate': 'merge', 'merge-all': 'merge', approval: 'attention', input: 'attention' });
  });

  it('answers inline, asking first for an option that carries a note', async () => {
    const { daemon } = await mount();
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });

    fireEvent.click(within(sidebar).getByRole('button', { name: 'Deny: #2 Add SAML callback route' }));
    const form = within(sidebar).getByText('Note (optional)').closest('form');
    expect(form).not.toBeNull();
    fireEvent.change(within(form as HTMLElement).getByRole('textbox'), { target: { value: 'use the config file' } });
    fireEvent.submit(form as HTMLElement);

    await waitFor(() => expect(daemon.calls('plans.answerEscalation')).toHaveLength(1));
    expect(daemon.calls('plans.answerEscalation')[0]?.[1]).toMatchObject({ id: APPROVAL.id, option: 'deny', note: 'use the config file' });
  });

  it('stops every answer while the daemon is away, in the title bar\'s popover too (W15)', async () => {
    const { store, daemon } = await mount();
    act(() => store.api.setNeedsYouCount(2));
    act(() => store.api.setReadOnly(true));

    // The chip may still say how many wait, but the popover is drawn outside the inert body.
    fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'Needs you, 2' }));
    const popover = screen.getByRole('dialog', { name: 'Needs you' });
    const allow = within(popover).getByRole('button', { name: 'Allow: #2 Add SAML callback route' });
    expect(allow).toBeDisabled();
    expect(within(popover).getByRole('button', { name: 'Retry: #1 Read the auth module' })).toBeDisabled();
    fireEvent.click(allow);
    expect(daemon.calls('plans.answerEscalation')).toEqual([]);
  });

  it('asks for the confirmation an option carries before answering it', async () => {
    const { daemon } = await mount();
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });

    fireEvent.click(within(sidebar).getByRole('button', { name: 'Mark complete: #1 Read the auth module' }));
    expect(within(sidebar).getByText('Mark #1 complete by hand?')).toBeInTheDocument();
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Yes, Mark complete' }));

    await waitFor(() => expect(daemon.calls('plans.answerEscalation')).toHaveLength(1));
    expect(daemon.calls('plans.answerEscalation')[0]?.[1]).toMatchObject({ id: FAILED.id, option: 'complete', confirmed: true });
  });

  // Above the list, the refusal of a card far down is out of sight, and the answer looks sent.
  it('draws a refused answer on the card it was given on, and brings it into sight', async () => {
    const brought: Element[] = [];
    const own = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) { brought.push(this); };
    offs.push(() => { Element.prototype.scrollIntoView = own; });
    await mount({
      'plans.answerEscalation': { ok: false, status: 409, error: 'That wait has moved on.', data: { error: 'That wait has moved on.', code: 'refused' } },
    });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    const card = within(sidebar).getByRole('button', { name: 'Allow: #2 Add SAML callback route' }).closest('li')!;

    fireEvent.click(within(sidebar).getByRole('button', { name: 'Allow: #2 Add SAML callback route' }));
    const refusal = await within(card).findByRole('alert');
    expect(refusal).toHaveTextContent('Not done — Allow. That wait has moved on.');
    expect(brought).toContain(refusal);
    fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }));
    expect(within(sidebar).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the note of a refused answer in its form, until the person cancels it', async () => {
    await mount({
      'plans.answerEscalation': { ok: false, status: 409, error: 'Wait for the planner to finish.', data: { error: 'Wait for the planner to finish.', code: 'refused' } },
    });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    const deny = () => within(sidebar).getByRole('button', { name: 'Deny: #2 Add SAML callback route' });
    const card = deny().closest('li')!;
    const box = () => within(card).getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.click(deny());
    fireEvent.change(box(), { target: { value: 'use the config file' } });
    fireEvent.submit(box().closest('form')!);

    await within(card).findByRole('alert');
    await waitFor(() => expect(box().value).toBe('use the config file'));
    fireEvent.click(within(card).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(deny());
    expect(box().value).toBe('');
  });

  it('names the wait in a refusal whose card has gone, above the list', async () => {
    const { daemon } = await mount({
      'plans.answerEscalation': { ok: false, status: 409, error: 'That wait has moved on.', data: { error: 'That wait has moved on.', code: 'refused' } },
    });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Allow: #2 Add SAML callback route' }));
    await within(sidebar).findByRole('alert');

    await act(async () => { daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view: { ...RUN, escalations: [FAILED] }, stream: 'd1', seq: 1 }); });
    const moved = await within(sidebar).findByText(/That wait has moved on/);
    expect(moved.closest('li')).toBeNull();
    expect(moved.closest('.needs-refusal')).toHaveTextContent('Not done — Allow: #2 Add SAML callback route.');
    // Said already, when its card was there.
    expect(within(sidebar).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('sends a note without a yes nobody was asked for, and lets go of it once it is taken', async () => {
    const { daemon } = await mount({ 'plans.answerEscalation': ok({ ok: true }) });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    const deny = () => within(sidebar).findByRole('button', { name: 'Deny: #2 Add SAML callback route' });
    fireEvent.click(await deny());
    fireEvent.change(within(sidebar).getByRole('textbox'), { target: { value: 'use the config file' } });
    fireEvent.submit(within(sidebar).getByRole('textbox').closest('form')!);
    await waitFor(() => expect(daemon.calls('plans.answerEscalation')).toHaveLength(1));
    expect(daemon.calls('plans.answerEscalation')[0]?.[1]).toMatchObject({ id: APPROVAL.id, option: 'deny', note: 'use the config file' });
    expect(daemon.calls('plans.answerEscalation')[0]?.[1]).not.toHaveProperty('confirmed', true);
    fireEvent.click(await deny());
    expect(within(sidebar).getByRole('textbox')).toHaveValue('');
  });

  it('takes a refusal away once the same wait is answered again', async () => {
    const replies = [REFUSED, ok({ ok: true })];
    const { daemon } = await mount({ 'plans.answerEscalation': () => replies.shift()! });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    const allow = () => within(sidebar).getByRole('button', { name: 'Allow: #2 Add SAML callback route' });
    fireEvent.click(allow());
    await within(sidebar).findByText(/Wait for the planner to finish/);
    fireEvent.click(allow());
    await waitFor(() => expect(daemon.calls('plans.answerEscalation')).toHaveLength(2));
    await act(async () => { daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view: { ...RUN, escalations: [FAILED] }, stream: 'd1', seq: 1 }); });
    expect(within(sidebar).queryByText(/Not done/)).not.toBeInTheDocument();
  });

  it('keeps a half-written note while the form of another card is open', async () => {
    const skippable: Escalation = { ...FAILED, options: [{ id: 'skip', label: 'Skip', note: 'optional' }] };
    await mount({}, { ...RUN, escalations: [APPROVAL, skippable] });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    const deny = () => within(sidebar).getByRole('button', { name: 'Deny: #2 Add SAML callback route' });
    fireEvent.click(deny());
    fireEvent.change(within(sidebar).getByRole('textbox'), { target: { value: 'use the config file' } });
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Skip: #1 Read the auth module' }));
    expect(within(sidebar).getByRole('textbox')).toHaveValue('');
    fireEvent.click(deny());
    expect(within(sidebar).getByRole('textbox')).toHaveValue('use the config file');
  });

  it('keeps a refusal and a note with the session they belong to', async () => {
    const { host, daemon } = await mount({ 'plans.answerEscalation': REFUSED });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    const show = async (id: string) => {
      await act(() => host.open(id));
      await act(async () => { daemon.push(id, { type: 'connected', sessionId: id }, { type: 'run_snapshot', sessionId: id, view: RUN, stream: 'd1', seq: 0 }); });
    };
    const deny = () => fireEvent.click(within(sidebar).getByRole('button', { name: 'Deny: #2 Add SAML callback route' }));
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Retry: #1 Read the auth module' }));
    await within(sidebar).findByText(/Not done/);
    deny();
    fireEvent.change(within(sidebar).getByRole('textbox'), { target: { value: 'for s1 alone' } });

    await show('s2');
    expect(within(sidebar).queryByText(/Not done/)).not.toBeInTheDocument();
    deny();
    expect(within(sidebar).getByRole('textbox')).toHaveValue('');

    await show('s1');
    expect(within(sidebar).getByText(/Not done/)).toBeInTheDocument();
    if (!within(sidebar).queryByRole('textbox')) deny();
    expect(within(sidebar).getByRole('textbox')).toHaveValue('for s1 alone');
  });

  it('opens no other form when a refused answer is sent again, or its refusal dismissed', async () => {
    const skippable: Escalation = { ...FAILED, options: [{ id: 'skip', label: 'Skip', note: 'optional' }] };
    let answer!: (reply: typeof REFUSED) => void;
    const replies = [REFUSED, REFUSED, new Promise<typeof REFUSED>((resolve) => { answer = resolve; })];
    const { daemon } = await mount({ 'plans.answerEscalation': () => replies.shift()! }, { ...RUN, escalations: [APPROVAL, skippable] });
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    const box = () => within(sidebar).getByRole('textbox');
    const refuse = async (button: string, note: string, count: number) => {
      fireEvent.click(within(sidebar).getByRole('button', { name: button }));
      fireEvent.change(box(), { target: { value: note } });
      fireEvent.submit(box().closest('form')!);
      await waitFor(() => expect(within(sidebar).getAllByText(/Not done/)).toHaveLength(count));
    };
    await refuse('Deny: #2 Add SAML callback route', 'note A', 1);
    await refuse('Skip: #1 Read the auth module', 'note B', 2);

    fireEvent.submit(box().closest('form')!);
    await waitFor(() => expect(daemon.calls('plans.answerEscalation')).toHaveLength(3));
    expect(within(sidebar).queryByRole('textbox')).not.toBeInTheDocument();

    // Refused once more, its own note is back.
    await act(async () => { answer(REFUSED); });
    expect(box()).toHaveValue('note B');
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(sidebar).getAllByRole('button', { name: 'Dismiss' })[1]!);
    expect(within(sidebar).getAllByText(/Not done/)).toHaveLength(1);
    expect(within(sidebar).queryByRole('textbox')).not.toBeInTheDocument();
  });

  describe('in the title bar\'s popover', () => {
    const popover = () => screen.getByRole('dialog', { name: 'Needs you' });
    const deny = () => within(popover()).getByRole('button', { name: 'Deny: #2 Add SAML callback route' });
    const leave = () => {
      fireEvent.mouseDown(document.body);
      expect(screen.queryByRole('dialog', { name: 'Needs you' })).not.toBeInTheDocument();
    };

    it('keeps an answer being written across a click outside', async () => {
      const { store } = await mount();
      act(() => store.setOverlay('needsYou'));
      fireEvent.click(deny());
      fireEvent.change(within(popover()).getByRole('textbox'), { target: { value: 'use the one we vendor' } });
      leave();
      act(() => store.setOverlay('needsYou'));
      // Its form may be open still, or a click away.
      if (!within(popover()).queryByRole('textbox')) fireEvent.click(deny());
      expect(within(popover()).getByRole('textbox')).toHaveValue('use the one we vendor');
    });

    it('announces a refusal once, in the list it was answered in', async () => {
      const { store } = await mount({ 'plans.answerEscalation': REFUSED });
      const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
      const alerts = () => [...document.querySelectorAll('.needs-refusal[role=alert]')];
      act(() => store.setOverlay('needsYou'));
      fireEvent.click(within(popover()).getByRole('button', { name: 'Retry: #1 Read the auth module' }));
      await within(popover()).findByText(/Not done/);
      expect(alerts()).toEqual([within(popover()).getByRole('alert')]);
      expect(within(sidebar).getByText(/Not done/)).toBeInTheDocument();

      // Said already: neither the list left behind nor the popover opened again says it once more.
      leave();
      expect(alerts()).toEqual([]);
      act(() => store.setOverlay('needsYou'));
      expect(within(popover()).getByText(/Not done/)).toBeInTheDocument();
      expect(alerts()).toEqual([]);

      fireEvent.click(within(sidebar).getByRole('button', { name: 'Retry: #1 Read the auth module' }));
      await waitFor(() => expect(alerts()).toHaveLength(1));
      expect(sidebar).toContainElement(alerts()[0] as HTMLElement);
    });

    it('shows a refusal that came while no list was drawn', async () => {
      let answer!: (reply: typeof REFUSED) => void;
      const { store, daemon } = await mount({ 'plans.answerEscalation': () => new Promise((resolve) => { answer = resolve; }) });
      act(() => store.dispatch({ type: 'toggleSidebar' }));
      act(() => store.setOverlay('needsYou'));
      fireEvent.click(deny());
      fireEvent.change(within(popover()).getByRole('textbox'), { target: { value: 'use the one we vendor' } });
      fireEvent.submit(within(popover()).getByRole('textbox').closest('form')!);
      await waitFor(() => expect(daemon.calls('plans.answerEscalation')).toHaveLength(1));
      leave();
      expect(document.querySelector('.needs-list')).toBeNull();
      await act(async () => { answer(REFUSED); });
      act(() => store.setOverlay('needsYou'));
      expect(within(popover()).getByRole('alert')).toHaveTextContent('Not done — Deny. Wait for the planner to finish.');
      expect(within(popover()).getByRole('textbox')).toHaveValue('use the one we vendor');
    });
  });
});

describe('Stash and merge in Needs you', () => {
  const SHA = '9c1e5b7d2a4f60318e5d7c9b1a2f3e4d5c6b7a80';
  const CHANGES: IsolationMergeBlock[] = [{ repo: '.', reason: 'uncommitted-changes', files: ['src/login.tsx'] }];
  const OVERLAP: MergePreflightResponse = { runId: 'r1', stashMessage: 'ordewell: before Merge all of r1', repos: [{ repo: '.', branch: 'main', overlap: ['src/login.tsx'], otherDirty: false }] };
  const CLEAR: MergePreflightResponse = { ...OVERLAP, repos: [{ repo: '.', branch: 'main', overlap: [], otherDirty: false }] };
  const gate = (heldBy?: IsolationMergeBlock[]): Escalation => ({
    id: 'merge-gate:t2:0:abc',
    kind: 'merge-gate',
    task: { id: 't2', ref: '#2', title: 'Add SAML callback route' },
    ...(heldBy ? { heldBy } : {}),
    reason: 'Waits for Merge all: the work of #1 is not merged into your branch yet. It is held back because your checkout has uncommitted changes to src/login.tsx; Ordewell looks again by itself and merges once that clears.',
    options: [{ id: 'merge-all', label: 'Merge all' }, { id: 'force-start', label: 'Force start', confirm: 'Start it anyway?' }],
  });
  /** Its card asks first, so the answer goes to the wait itself, and so does a refusal. */
  const UNCHECKED: Escalation = { ...gate(), options: [{ id: 'merge-all', label: 'Merge all', confirm: 'No check has passed.' }] };
  const viewWith = (escalation: Escalation, tasks = PLAN.tasks.map((t) => runTask({ id: t.id, order: t.order, title: t.title }))): RunView => ({ ...RUN, tasks, escalations: [escalation] });
  const daemonFor = (preflight: MergePreflightResponse = OVERLAP): Parameters<typeof fakeDaemon>[0] => ({
    'plans.mergePreflight': ok(preflight),
    'git.stash': (_params, body) => ok({ repo: { repo: '.', branch: 'main' }, stash: { sha: SHA, message: (body as { message: string }).message } }),
    'git.stashPop': ok({ repo: { repo: '.', branch: 'main' } }),
    'plans.isolationMerge': ok({ ok: true }),
  });
  const itemOf = (sidebar: HTMLElement) => within(sidebar).getByText('#2 Add SAML callback route').closest('li') as HTMLElement;

  it('offers Stash and merge beside a gate held by uncommitted changes, and the click stashes, merges and offers Restore my changes', async () => {
    const { store, daemon } = await mount(daemonFor(), viewWith(gate(CHANGES)));
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });

    const button = await within(itemOf(sidebar)).findByRole('button', { name: 'Stash and merge: #2 Add SAML callback route' });
    fireEvent.click(button);

    await waitFor(() => expect(daemon.calls('plans.isolationMerge')).toHaveLength(1));
    expect(daemon.calls('git.stash')).toEqual([[{}, { workspace: WORKSPACE, repo: '.', paths: ['src/login.tsx'], message: 'ordewell: before Merge all of r1' }]]);
    await waitFor(() => expect(store.getSnapshot().banners.find((b) => b.id === 'changes.restoreStash')?.actions?.[0]?.label).toBe('Restore my changes'));
    expect(daemon.calls('plans.answerEscalation')).toEqual([]);
  });

  it('offers the same in the planner conversation\'s inbox', async () => {
    const { daemon } = await mount(daemonFor(), viewWith(gate(CHANGES)));
    const inbox = await screen.findByRole('region', { name: 'Waiting on you' });
    const bar = within(inbox).getByRole('button', { name: /waiting on you/ });
    if (bar.getAttribute('aria-expanded') === 'false') fireEvent.click(bar);

    fireEvent.click(await within(inbox).findByRole('button', { name: 'Stash and merge: #2 Add SAML callback route' }));

    await waitFor(() => expect(daemon.calls('plans.isolationMerge')).toHaveLength(1));
    expect(daemon.calls('git.stash')).toHaveLength(1);
  });

  it('offers nothing more for a gate no uncommitted change holds', async () => {
    const { daemon } = await mount(daemonFor(), viewWith(gate([{ repo: '.', reason: 'index-locked', files: [] }])));
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    expect(within(itemOf(sidebar)).queryByRole('button', { name: /Stash and merge/ })).not.toBeInTheDocument();
    expect(within(itemOf(sidebar)).queryByText(/Stash and merge is not offered/)).not.toBeInTheDocument();
    expect(daemon.calls('plans.mergePreflight')).toEqual([]);
  });

  it('says why instead of the button while an ops task runs in the checkout', async () => {
    const tasks = [runTask({ id: 't1', order: 1, title: 'Read the auth module' }), runTask({ id: 't3', order: 3, title: 'Deploy', status: 'in_progress', ops: true }), runTask({ id: 't2', order: 2, title: 'Add SAML callback route' })];
    await mount(daemonFor(), viewWith(gate(CHANGES), tasks));
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    expect(await within(itemOf(sidebar)).findByText(/Stash and merge is not offered while ops task #3 "Deploy" is running in your checkout/)).toBeInTheDocument();
    expect(within(itemOf(sidebar)).queryByRole('button', { name: /Stash and merge/ })).not.toBeInTheDocument();
  });

  it('says why instead of the button when the preflight would not set aside a file in the way', async () => {
    const { daemon } = await mount(daemonFor({ ...OVERLAP, repos: [{ repo: '.', branch: 'main', overlap: [], otherDirty: true }] }), viewWith(gate([{ repo: '.', reason: 'uncommitted-changes', files: ['staged.ts'] }])));
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    expect(await within(itemOf(sidebar)).findByText('Stash and merge is not offered: staged.ts is in the merge\'s way, and it would not set that file aside. Commit, move or unstage it yourself.')).toBeInTheDocument();
    expect(within(itemOf(sidebar)).queryByRole('button', { name: /Stash and merge/ })).not.toBeInTheDocument();
    expect(daemon.calls('git.stash')).toEqual([]);
  });

  it('offers it on a Merge all that stopped for uncommitted changes, naming the files', async () => {
    const error = 'Merge all stopped: the user\'s checkout has changes that overlap what it would merge. Nothing was merged.';
    const { daemon } = await mount({
      ...daemonFor(),
      'plans.answerEscalation': { ok: false, status: 400, error, data: { error, code: 'refused', payload: { kind: 'merge', result: { outcome: 'blocked', blocked: CHANGES } } } },
    }, viewWith(UNCHECKED));
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    expect(within(itemOf(sidebar)).queryByRole('button', { name: /Stash and merge/ })).not.toBeInTheDocument();

    fireEvent.click(within(sidebar).getByRole('button', { name: 'Merge all: #2 Add SAML callback route' }));
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Yes, Merge all' }));
    const notice = await within(sidebar).findByRole('alert');
    expect(notice).toHaveTextContent(error);
    expect(within(notice).getByRole('list', { name: 'Your uncommitted files the merge also changes' })).toHaveTextContent('src/login.tsx');
    fireEvent.click(await within(notice).findByRole('button', { name: 'Stash and merge' }));

    await waitFor(() => expect(daemon.calls('plans.isolationMerge')).toHaveLength(1));
    expect(daemon.calls('git.stash')).toHaveLength(1);
    await waitFor(() => expect(within(sidebar).queryByRole('alert')).not.toBeInTheDocument());
  });

  it.each([['the run is over', { ...gate(), id: 'merge-all:r1:abc', kind: 'merge-all', task: undefined }], ['a task waits for it', gate()]] as const)('asks before it merges, as every Merge all does, where %s', async (_when, wait) => {
    const { daemon } = await mount(daemonFor(CLEAR), viewWith(wait as Escalation));
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    await act(async () => { fireEvent.click(within(sidebar).getByRole('button', { name: /^Merge all: / })); });
    const dialog = await screen.findByRole('dialog', { name: /^Merge / });
    expect(daemon.calls('plans.answerEscalation')).toEqual([]);
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' })); });
    await waitFor(() => expect(daemon.calls('plans.isolationMerge')).toHaveLength(1));
    expect(daemon.calls('plans.answerEscalation')).toEqual([]);
  });

  it('offers no button on a refusal for anything else', async () => {
    await mount({
      ...daemonFor(),
      'plans.answerEscalation': { ok: false, status: 400, error: 'Merge all stopped: x has a merge in progress.', data: { error: 'Merge all stopped: x has a merge in progress.', code: 'refused', payload: { kind: 'merge', result: { outcome: 'blocked', blocked: [{ repo: 'x', reason: 'merge-in-progress', files: [] }] } } } },
    }, viewWith(UNCHECKED));
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Merge all: #2 Add SAML callback route' }));
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Yes, Merge all' }));
    const notice = await within(sidebar).findByRole('alert');
    expect(within(notice).queryByRole('button', { name: 'Stash and merge' })).not.toBeInTheDocument();
    expect(within(notice).getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('runs one at a time: while one merges, every Stash and merge and the gate\'s Merge all wait for it', async () => {
    // As the daemon behaves: once stashed, the file is out of the way, and a second stash finds nothing to take.
    let stashed = false;
    const merges: Array<() => void> = [];
    const { daemon } = await mount({
      ...daemonFor(),
      'plans.mergePreflight': () => ok(stashed ? { ...OVERLAP, repos: [{ repo: '.', branch: 'main', overlap: [], otherDirty: false }] } : OVERLAP),
      'git.stash': (_params, body) => {
        if (stashed) return { ok: false, status: 400, error: 'Nothing to stash.' };
        stashed = true;
        return ok({ repo: { repo: '.', branch: 'main' }, stash: { sha: SHA, message: (body as { message: string }).message } });
      },
      'plans.isolationMerge': () => new Promise((resolve) => { merges.push(() => resolve(ok({ ok: true }))); }),
    }, viewWith(gate(CHANGES)));
    const sidebar = screen.getByRole('navigation', { name: 'Sessions' });
    const inbox = await screen.findByRole('region', { name: 'Waiting on you' });
    const bar = within(inbox).getByRole('button', { name: /waiting on you/ });
    if (bar.getAttribute('aria-expanded') === 'false') fireEvent.click(bar);
    const name = 'Stash and merge: #2 Add SAML callback route';
    const inboxButton = await within(inbox).findByRole('button', { name });

    fireEvent.click(await within(itemOf(sidebar)).findByRole('button', { name }));
    await waitFor(() => expect(daemon.calls('plans.isolationMerge')).toHaveLength(1));

    expect(inboxButton).toBeDisabled();
    expect(within(itemOf(sidebar)).getByRole('button', { name })).toBeDisabled();
    expect(within(itemOf(sidebar)).getByRole('button', { name: 'Merge all: #2 Add SAML callback route' })).toBeDisabled();
    expect(within(inbox).getByRole('button', { name: 'Merge all: #2 Add SAML callback route' })).toBeDisabled();
    fireEvent.click(inboxButton);
    await act(async () => { await Promise.resolve(); });
    expect(daemon.calls('plans.isolationMerge')).toHaveLength(1);
    expect(daemon.calls('git.stash')).toHaveLength(1);

    await act(async () => { for (const merged of merges) merged(); });
    await waitFor(() => expect(within(inbox).getByRole('button', { name })).toBeEnabled());
    expect(within(itemOf(sidebar)).getByRole('button', { name: 'Merge all: #2 Add SAML callback route' })).toBeEnabled();
    expect(daemon.calls('plans.isolationMerge')).toHaveLength(1);
  });
});

describe('work an earlier session left unmerged', () => {
  const PREFLIGHT: MergePreflightResponse = { runId: 'r0', stashMessage: 'ordewell: before Merge all of r0', repos: [{ repo: '.', branch: 'main', overlap: [], otherDirty: false }] };
  const LANDED = {
    tasks: PLAN.tasks, runMerge: null, mergeResult: null, escalations: [],
    handoff: { repos: [{ path: '.', integrationBranch: 'ordewell/r0/integration', baseRef: '4f2a91c0', baseBranch: 'main', landed: [] }], landed: [{ taskId: 't1', order: 1, title: 'Read the auth module' }] },
  } as unknown as RunView;
  const row = (id: string, goal: string, more = {}) => ({ id, goal, status: 'completed', taskCount: 1, runners: [], createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', ...more });
  const answers = (more: Parameters<typeof fakeDaemon>[0] = {}): Parameters<typeof fakeDaemon>[0] => ({
    'sessions.list': ok([row('s1', 'Add SSO login'), row('s0', 'Add discount codes', { unmerged: true, needsYou: { count: 1 } })]),
    'sessions.load': (params) => ok({ ok: true, plan: { ...PLAN, status: 'completed' }, goal: params?.id === 's0' ? 'Add discount codes' : 'Add SSO login' }),
    'plans.mergePreflight': ok(PREFLIGHT),
    'plans.isolationMerge': ok({ ok: true }),
    ...more,
  });
  const quiet = { ...RUN, escalations: [] };
  const sidebar = () => within(screen.getByRole('navigation', { name: 'Sessions' }));

  it('is counted and listed under Needs you, and its session says so', async () => {
    await mount(answers(), quiet);
    expect(await sidebar().findByRole('button', { name: 'Merge all: Add discount codes' })).toBeInTheDocument();
    expect(sidebar().getByRole('button', { name: /^Needs you \(1\)/ })).toBeInTheDocument();
    expect(within(screen.getByRole('banner')).getByRole('button', { name: 'Needs you, 1' })).toBeInTheDocument();
    expect(sidebar().getByRole('button', { name: /Add discount codes.*Needs you/ })).toBeInTheDocument();
    expect(sidebar().queryByText('Nothing needs you.')).not.toBeInTheDocument();
  });

  it('says that its run was cut off, and how far it came', async () => {
    await mount(answers({ 'sessions.list': ok([row('s1', 'Add SSO login'), row('s0', 'Add discount codes', { unmerged: true, interrupted: '1 of 2 passed, interrupted', needsYou: { count: 1 } })]) }), quiet);
    expect(await sidebar().findByText(/Not finished: 1 of 2 passed, interrupted\. What is done is not in your branch yet\./)).toBeInTheDocument();
  });

  it('is merged only past the question every Merge all asks, in its own session', async () => {
    const { host, daemon } = await mount(answers(), quiet);
    { const button = await sidebar().findByRole('button', { name: 'Merge all: Add discount codes' }); await act(async () => { fireEvent.click(button); }); }
    expect(host.sessionId).toBe('s0');
    // Its branch is not known before its run is: nothing is asked yet.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await act(async () => { daemon.push('s0', { type: 'connected', sessionId: 's0' }, { type: 'run_snapshot', sessionId: 's0', view: LANDED, stream: 'd1', seq: 0 }); });
    const dialog = await screen.findByRole('dialog', { name: /^Merge the isolated run into main/ });
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);

    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' })); });
    expect(daemon.calls('plans.isolationMerge')).toEqual([[{ sessionId: 's0' }, {}]]);
    expect(daemon.calls('workspaces.leftoverMerge')).toEqual([]);
  });

  it('opens its session, where its changes and Discard are', async () => {
    const { host } = await mount(answers(), quiet);
    { const button = await sidebar().findByRole('button', { name: 'Open Add discount codes' }); await act(async () => { fireEvent.click(button); }); }
    await waitFor(() => expect(host.sessionId).toBe('s0'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('merges nothing where the session does not open', async () => {
    const { daemon } = await mount(answers({ 'sessions.load': (params) => (params?.id === 's0' ? { ok: false, status: 500, error: 'It could not be read.' } : ok({ ok: true, plan: PLAN, goal: 'Add SSO login' })) }), quiet);
    { const button = await sidebar().findByRole('button', { name: 'Merge all: Add discount codes' }); await act(async () => { fireEvent.click(button); }); }
    expect(daemon.calls('plans.mergePreflight')).toEqual([]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
