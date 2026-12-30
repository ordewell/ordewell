/**
 * The first screen's example goals in the real window, where the undo is the
 * browser's own and the layout is real: they stay while a goal is typed,
 * nothing on the page moves as the composer grows, and choosing one over words
 * of the user's own is one undo away from having them back.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startFirstRun, type FirstRun } from './firstRunHarness';

let run: FirstRun | undefined;

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await run?.finish(testInfo);
  run = undefined;
});

const OWN = 'Move the settings page onto the new layout and keep every link it has today working as before, then check each one. '.repeat(4).trim();

test('the examples stay and hold still under a growing goal, and undo brings that goal back after one is chosen', async () => {
  run = await startFirstRun('ordewell-firstrun-examples-');
  const { editor, composer } = run;
  const example = editor.locator('.empty-state-example').first();
  await expect(example).toBeVisible();
  const places = (): Promise<number[]> => editor.locator('.empty-state').evaluate((page) =>
    [...page.querySelectorAll('h2, .empty-state-planner, .empty-state-examples > *')].map((el) => el.getBoundingClientRect().top));
  // One line each at the page's normal width: the lead above them is one.
  const heights = await editor.locator('.empty-state-example').evaluateAll((all) => all.map((el) => el.getBoundingClientRect().height));
  expect(Math.max(...heights)).toBeLessThan(40);
  const before = await places();
  const height = (await composer.boundingBox())!.height;

  await composer.click();
  await composer.pressSequentially(OWN.slice(0, 40));
  await composer.fill(OWN);
  await expect.poll(async () => (await composer.boundingBox())!.height).toBeGreaterThan(height + 20);
  await expect(example).toBeVisible();
  expect(await places()).toEqual(before);

  const goal = (await example.textContent())!;
  await example.click();
  await expect(composer).toHaveValue(goal);
  await expect(composer).toBeFocused();
  await composer.press('ControlOrMeta+z');
  await expect(composer).toHaveValue(OWN);
  await composer.press('ControlOrMeta+Shift+z');
  await expect(composer).toHaveValue(goal);
});

test('in the smallest window the warning is in view, before a goal is typed and when the window shrinks around one', async () => {
  run = await startFirstRun('ordewell-firstrun-smallest-', {
    workspace: (sandbox) => {
      const file = path.join(sandbox.home, '.ordewell', 'settings.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const had = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> : {};
      fs.writeFileSync(file, JSON.stringify({ ...had, autorun: true, autonomousMode: true }));
      return sandbox.repo;
    },
  });
  const { win, editor, composer } = run;
  const cdp = await win.context().newCDPSession(win);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 520, deviceScaleFactor: 1, mobile: false });
  await expect(editor.locator('.empty-state-example').first()).toBeVisible();
  const warning = editor.getByText('Autorun and Full autonomy are on');
  await expect(warning).toBeInViewport({ ratio: 1 });

  // Under the 900 px from which Settings opens by itself and takes the room.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 880, deviceScaleFactor: 1, mobile: false });
  await expect(editor.locator('.empty-state.short')).toHaveCount(0);
  await composer.fill('Move the settings page');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 520, deviceScaleFactor: 1, mobile: false });
  await expect(warning).toBeInViewport({ ratio: 1 });
});
