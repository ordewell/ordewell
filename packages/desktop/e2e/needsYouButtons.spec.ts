/**
 * Every button of a Needs you card shows its whole name, at the sidebar's
 * narrowest and at the width each size of window opens it with. jsdom lays
 * nothing out, so only a drawn window can say so: seen on Desktop, a mark
 * beside the name kept its width and left "Retry" one letter, "R…".
 *
 * The cards are the renderer's own. The waits are handed to the window as the
 * stream would bring them, since a run makes one kind at a time.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { Escalation, EscalationOption } from '@ordewell/core';
import { escapeRegExp, sessionsSidebar, startFirstRun, type FirstRun } from './firstRunHarness';

const GOAL = 'Ship the release';
const FAILURE = 'needsYouButtons: the planner refused this turn on purpose';
/** The sidebar's own minimum, and what it opens at in a window up to 1400, up to 1700 and wider (`frame/layout.ts`). */
const WIDTHS = [200, 240, 260, 280];

let run: FirstRun | undefined;

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await run?.finish(testInfo);
  run = undefined;
});

const card = (order: number, kind: Escalation['kind'], advised: EscalationOption['id'] | null, options: EscalationOption[]): Escalation => ({
  id: `${kind}:t${order}:1`,
  kind,
  task: { id: `t${order}`, ref: `#${order}`, title: 'Follow every pull request that enters the merge queue' },
  reason: 'The script failed: it exited with code 1.',
  options,
  guide: { why: 'The script failed: it exited with code 1.', recommended: { option: advised, reason: 'It keeps the work.' }, effects: {}, afterwards: { byItself: true, text: 'The run then carries on by itself.' } },
});

/** Every option a card offers, under the longest labels each comes with, advised or not. */
const CARDS: Escalation[] = [
  card(1, 'on-hold', 'retry', [{ id: 'retry', label: 'Retry' }, { id: 'force-start', label: 'Force start' }]),
  card(2, 'conflict', 'resolve-conflict', [{ id: 'resolve-conflict', label: 'Add a resolver task' }, { id: 'retry', label: 'Retry' }, { id: 'skip', label: 'Skip' }, { id: 'complete', label: 'Mark complete' }]),
  card(3, 'failed', 'switch-mode', [{ id: 'switch-mode', label: 'Use Accept edits for all 12 and retry' }, { id: 'retry', label: 'Retry' }, { id: 'continue', label: 'Continue' }, { id: 'skip', label: 'Skip' }]),
  card(4, 'approval', null, [{ id: 'allow', label: 'Allow' }, { id: 'allow-for-task', label: 'Allow for this task' }, { id: 'deny', label: 'Deny' }]),
  card(5, 'files-changed', 'move-change', [{ id: 'move-change', label: 'Move the change into a change task' }, { id: 'skip', label: 'Skip' }]),
  card(6, 'blocked-run', 'stash', [{ id: 'stash', label: 'Stash and continue' }, { id: 'from-last-commit', label: 'Start from my last commit' }, { id: 'run-without-isolation', label: 'Run without isolation' }]),
];

test('every button of a Needs you card shows its whole name at every width the sidebar opens at', async () => {
  run = await startFirstRun('ordewell-needs-you-', { planner: { held: false, failWith: FAILURE } });
  const { app, win, composer, editor, workspace } = run;
  await composer.fill(GOAL);
  await composer.press('Enter');
  await expect(editor).toContainText('on purpose', { timeout: 60_000 });
  const sidebar = await sessionsSidebar(win);
  await expect(sidebar.getByRole('button', { name: new RegExp(escapeRegExp(GOAL)) })).toBeVisible();

  const sessionId = fs.readdirSync(path.join(workspace, '.ordewell', 'sessions')).filter((name) => name.endsWith('.json'))[0].replace(/\.json$/, '');
  await app.evaluate(({ BrowserWindow }, { sessionId: id, escalations }) => {
    const frame = { type: 'run_snapshot', sessionId: id, view: { tasks: [], runMerge: null, handoff: null, mergeResult: null, activity: { starting: false, running: false, scheduled: false, resumable: false, advancesOnItsOwn: false }, escalations } };
    // Which number main gave the session's stream is not known here, and a window drops one it does not listen on.
    for (const window of BrowserWindow.getAllWindows()) {
      for (let subscription = 0; subscription < 50; subscription++) window.webContents.send('ordewell:event.stream', { subscription, event: { kind: 'frame', frame } });
    }
  }, { sessionId, escalations: CARDS });

  const buttons = sidebar.locator('.needs-actions > button');
  await expect(buttons).toHaveCount(CARDS.flatMap((c) => c.options).length);
  const sash = win.getByRole('separator', { name: /sidebar/i });
  await sash.focus();
  await sash.press('Home');

  for (const width of WIDTHS) {
    const reached = async (): Promise<number> => Number(await sash.getAttribute('aria-valuenow'));
    while (await reached() < width) await sash.press('ArrowRight');
    const cut = await buttons.evaluateAll((all) => all.flatMap((button) => {
      const card = button.closest('.needs-item')!;
      const texts = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
      const lost: string[] = [];
      while (texts.nextNode()) {
        const text = document.createRange();
        text.selectNodeContents(texts.currentNode);
        const drawn = text.getBoundingClientRect();
        // Text runs on under the box that clips it, so it is held to each one up to the card.
        for (let box = texts.currentNode.parentElement; box; box = box === card ? null : box.parentElement) {
          const { left, right, top, bottom, width } = box.getBoundingClientRect();
          if (drawn.width > 0 && drawn.left >= left - 0.5 && drawn.right <= right + 0.5 && drawn.top >= top - 0.5 && drawn.bottom <= bottom + 0.5) continue;
          lost.push(`${texts.currentNode.textContent}: ${Math.round(drawn.width)} px of it in ${Math.round(width)} px`);
          break;
        }
      }
      return lost;
    }));
    expect(cut, `names cut in a sidebar of ${await reached()} px`).toEqual([]);
  }
});
