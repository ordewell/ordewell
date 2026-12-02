/**
 * The planner tab's motion, as a first-run person meets it:
 *
 * - asked for less motion (prefers-reduced-motion: reduce), nothing on the
 *   page loops, while the planner works and its indicators are on screen;
 * - in a laptop window and a short one, the empty conversation's heading is
 *   on screen and clear of the composer: the setup panel starts closed where
 *   both would not fit;
 * - the first message closes an open setup in one frame, with no emptied
 *   panel standing over the conversation while it shrinks;
 * - /settings with the setup closed opens it and moves focus to Run settings;
 * - a card revealed from the plan graph grows open, ends in view, and is cut
 *   off at neither edge.
 */
import { expect, test, type Page } from '@playwright/test';
import { startFirstRun, type FirstRun } from './firstRunHarness';

let run: FirstRun | undefined;

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await run?.finish(testInfo);
  run = undefined;
});

/** Sizes the page's viewport as the window would be, the way the UI audit did. */
async function viewport(win: Page, size: { width: number; height: number }): Promise<void> {
  const cdp = await win.context().newCDPSession(win);
  await cdp.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile: false });
  await win.waitForFunction(({ width, height }) => window.innerWidth === width && window.innerHeight === height, size);
}

/** The endless animations playing on the page, each named by its animation and its element. */
const looping = (win: Page): Promise<string[]> => win.evaluate(() => document.getAnimations()
  .filter((animation) => animation.playState === 'running' && animation.effect?.getComputedTiming().iterations === Infinity)
  .map((animation) => {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    return `${(animation as CSSAnimation).animationName ?? 'script'} on ${target?.tagName.toLowerCase() ?? '?'}.${String(target?.getAttribute('class') ?? '').split(/\s+/).join('.')}`;
  }));

test('asked for less motion, nothing loops while the planner works', async () => {
  run = await startFirstRun('ordewell-firstrun-motion-', { planner: { held: true } });
  const { win, editor, composer } = run;
  await composer.fill('Add a greeting module');
  await composer.press('Enter');
  // Held, the turn stays at work: the working row's spinner is up.
  await expect(editor.locator('.chat-msg-working .chat-msg-spinner')).toBeVisible();

  // Without the preference the indicators do move: else the check below would prove nothing.
  await expect.poll(() => looping(win)).not.toEqual([]);

  await win.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => looping(win)).toEqual([]);
  // Still, it reads as working: the ring and the words stay.
  await expect(editor.locator('.chat-msg-working .chat-msg-spinner')).toBeVisible();
  await expect(editor.locator('.chat-msg-working')).toContainText('Working');
  run.planner?.release();
});

for (const size of [{ width: 1280, height: 800 }, { width: 900, height: 700 }]) {
  test(`at ${size.width}×${size.height} the empty planner tab shows what to do, clear of the composer`, async () => {
    run = await startFirstRun(`ordewell-firstrun-heading-${size.height}-`);
    const { win, editor } = run;
    await viewport(win, size);
    await expect(editor.locator('.chat-input')).toBeVisible();

    for (const text of [/What would you like to build\?/, /Describe your goal/]) {
      const line = editor.getByText(text);
      await expect(line).toBeInViewport({ ratio: 1 });
      const box = (await line.boundingBox())!;
      const composer = (await editor.locator('.chat-input').boundingBox())!;
      expect(box.y + box.height, `${String(text)} ends above the composer`).toBeLessThanOrEqual(composer.y);
      // Nothing (the setup panel, the composer) is drawn over it.
      const hit = await win.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.textContent ?? '', { x: box.x + box.width / 2, y: box.y + box.height / 2 });
      expect(hit).toMatch(text);
    }
  });
}

test('the first message closes an open setup in one frame', async () => {
  run = await startFirstRun('ordewell-firstrun-collapse-', { planner: { held: true } });
  const { win, editor, composer } = run;
  // Tall enough that the setup starts open.
  await viewport(win, { width: 1280, height: 1000 });
  const toggle = editor.getByRole('button', { name: /^Settings/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const open = await editor.locator('.setup-panel').evaluate((panel) => panel.getBoundingClientRect().height);

  await composer.fill('Add a greeting module');
  const heights = editor.locator('.setup-panel').evaluate((panel) => new Promise<number[]>((resolve) => {
    const seen: number[] = [];
    const until = performance.now() + 2_000;
    const frame = (): void => {
      seen.push(Math.round(panel.getBoundingClientRect().height));
      if (performance.now() < until) requestAnimationFrame(frame); else resolve(seen);
    };
    requestAnimationFrame(frame);
  }));
  await composer.press('Enter');
  const seen = await heights;
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const closed = await editor.locator('.setup-panel').evaluate((panel) => Math.round(panel.getBoundingClientRect().height));

  expect(open, 'the setup was open, taller than its closed toggle row').toBeGreaterThan(closed + 100);
  expect(seen.at(-1)).toBe(closed);
  // Every frame shows the panel open or closed, never part-way with its content faded out.
  expect(seen.filter((height) => height !== Math.round(open) && height !== closed)).toEqual([]);
  run.planner?.release();
});

test('/settings with the setup closed opens it and focuses Run settings', async () => {
  run = await startFirstRun('ordewell-firstrun-settings-');
  const { win, editor, composer } = run;
  // Under 900px tall the setup starts closed.
  await viewport(win, { width: 1280, height: 800 });
  const toggle = editor.getByRole('button', { name: /^Settings/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  await composer.fill('/settings');
  await composer.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(editor.locator('section.setup-block.run-settings')).toBeFocused();
  await expect(editor.locator('section.setup-block.run-settings')).toBeInViewport();
});

test('a card revealed from the plan graph ends in view, cut off at neither edge', async () => {
  run = await startFirstRun('ordewell-firstrun-reveal-', { persona: 'desktop-tour' });
  const { win, editor, composer } = run;
  await viewport(win, { width: 1280, height: 800 });
  await composer.fill('Add greeting and farewell modules');
  await composer.press('Enter');
  const panel = win.getByRole('complementary', { name: 'Plan', exact: true });
  await expect(panel.getByRole('button', { name: 'Open the plan graph' })).toBeVisible({ timeout: 90_000 });
  await panel.getByRole('button', { name: 'Open the plan graph' }).click();
  const graph = editor.getByRole('grid', { name: 'Plan graph' });

  // The later tasks sit low in the list: their opened cards are the ones that could end below the fold.
  // Asked for less motion, the card opens at once, and the scroll must not wait on a growth that never plays.
  for (const [n, motion] of [[4, 'no-preference'], [6, 'no-preference'], [6, 'reduce']] as const) {
    await win.emulateMedia({ reducedMotion: motion });
    await panel.locator('.frame-plan-body').first().evaluate((scroller) => { scroller.scrollTop = 0; });
    await graph.getByRole('button', { name: new RegExp(`^#${n} `) }).first().click();
    const card = panel.locator('.task-card.expanded').first();
    await expect(card.locator('.task-card-body')).toBeVisible();
    // The open body and all it draws end inside the card, which clips the rest.
    const past = await card.evaluate((el) => {
      const edge = el.getBoundingClientRect().right;
      const body = el.querySelector('.task-card-body')!;
      return Math.max(0, ...[body, ...body.querySelectorAll('*')].map((part) => Math.round(part.getBoundingClientRect().right - edge)));
    });
    expect(past, `#${n}'s opened card cuts off nothing at its right edge`).toBe(0);
    // Past the reveal's growth, the opened card is within the plan's scroller.
    await expect.poll(() => card.evaluate((el) => {
      const scroller = el.closest('.frame-plan-body')!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return Math.max(0, Math.round(box.bottom - scroller.bottom));
    }), { message: `#${n}'s opened card ends above the scroller's bottom` }).toBe(0);
    await card.locator('.task-card-header').first().click();
    await expect(panel.locator('.task-card.expanded')).toHaveCount(0);
  }
});
