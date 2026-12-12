/**
 * Pinning a session in the Sessions sidebar: the pinned row leads the list,
 * from the keyboard as from the pointer, and stays first after the window
 * reloads, since the workspace's daemon keeps them (`.ordewell/pins.json`),
 * one list every surface shares, not the session or this computer's prefs.
 *
 * The sessions are real ones, made by first messages. The planner fails each
 * first turn on purpose (firstRunHarness.ts), which keeps its session as a row
 * at once without waiting on a plan.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { escapeRegExp, sessionsSidebar, startFirstRun, type FirstRun } from './firstRunHarness';

const OLDER = 'Write the release notes';
const NEWER = 'Tidy the docs folder';
const FAILURE = 'sessionPins: the planner refused this turn on purpose';

let run: FirstRun | undefined;

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await run?.finish(testInfo);
  run = undefined;
});

/** The goals of the sidebar's rows, top to bottom. */
async function goals(sidebar: Locator): Promise<string[]> {
  return sidebar.locator('.sessions > li .session-goal').allTextContents();
}

async function startSession(win: Page, composer: Locator, editor: Locator, goal: string): Promise<void> {
  await composer.fill(goal);
  await composer.press('Enter');
  await expect(editor).toContainText('on purpose', { timeout: 60_000 });
  const sidebar = await sessionsSidebar(win);
  await expect(sidebar.getByRole('button', { name: new RegExp(escapeRegExp(goal)) })).toBeVisible({ timeout: 30_000 });
}

test('a pinned session leads the list, and still does after the window reloads', async () => {
  run = await startFirstRun('ordewell-session-pins-', { planner: { held: false, failWith: FAILURE } });
  const { win, editor, composer, sandbox, workspace } = run;

  await test.step('two sessions, the newer first', async () => {
    await startSession(win, composer, editor, OLDER);
    await win.getByRole('button', { name: 'New session' }).first().click();
    await expect(editor).not.toContainText('on purpose');
    await startSession(win, composer, editor, NEWER);
    const sidebar = await sessionsSidebar(win);
    await expect.poll(() => goals(sidebar)).toEqual([NEWER, OLDER]);
  });

  await test.step('the older one pinned from the keyboard moves to the top, marked', async () => {
    const sidebar = await sessionsSidebar(win);
    const older = sidebar.locator('.sessions > li').filter({ hasText: OLDER });
    await older.getByRole('button', { name: new RegExp(escapeRegExp(OLDER)) }).focus();
    await win.keyboard.press('Tab');
    const pin = older.getByRole('button', { name: 'Pin', exact: true });
    await expect(pin).toBeFocused();
    const box = await pin.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(24);
    expect(box?.height).toBeGreaterThanOrEqual(24);
    await win.keyboard.press('Enter');
    await expect.poll(() => goals(sidebar)).toEqual([OLDER, NEWER]);
    await expect(older.getByRole('button', { name: 'Unpin', exact: true })).toBeVisible();
    await expect(older.getByRole('button', { name: 'Unpin', exact: true })).toBeFocused();
  });

  await test.step('the pin is kept by the daemon in the workspace\'s state folder, which every surface reads, not in this computer\'s prefs', async () => {
    await expect.poll(() => {
      try {
        const pins = JSON.parse(fs.readFileSync(path.join(workspace, '.ordewell', 'pins.json'), 'utf8')) as { pins?: string[] };
        return pins.pins?.length ?? 0;
      } catch {
        return 0;
      }
    }).toBe(1);
    const prefsFile = path.join(sandbox.userData, 'prefs.json');
    const prefs = (fs.existsSync(prefsFile) ? JSON.parse(fs.readFileSync(prefsFile, 'utf8')) : {}) as { sessionPins?: Record<string, string[]> };
    expect(Object.values(prefs.sessionPins ?? {}).flat()).toEqual([]);
  });

  await test.step('after a reload the pinned session still leads', async () => {
    await win.reload();
    const sidebar = await sessionsSidebar(win);
    await expect.poll(() => goals(sidebar), { timeout: 60_000 }).toEqual([OLDER, NEWER]);
    await expect(sidebar.locator('.sessions > li').filter({ hasText: OLDER }).getByRole('button', { name: 'Unpin', exact: true })).toBeVisible();
  });

  await test.step('unpinned, it goes back to its place', async () => {
    const sidebar = await sessionsSidebar(win);
    const older = sidebar.locator('.sessions > li').filter({ hasText: OLDER });
    await older.hover();
    await older.getByRole('button', { name: 'Unpin', exact: true }).click();
    await expect.poll(() => goals(sidebar)).toEqual([NEWER, OLDER]);
  });
});
