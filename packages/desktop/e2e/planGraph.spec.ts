/**
 * The plan graph keeps still while somebody looks, and puts itself in order in
 * one step at a calm moment (docs/desktop/design.md, W5, checklist G2). Drawn
 * frame by frame in the app itself: a card that moves without its line, or a
 * line that jumps ahead of its card, shows only there.
 */
import { expect, test, type Page } from '@playwright/test';
import { sessionsSidebar, startFirstRun, type FirstRun } from './firstRunHarness';

let run: FirstRun | undefined;

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await run?.finish(testInfo);
  run = undefined;
});

interface Frame { places: string; opacity: number; loose: string[] }

/** Every frame the window draws from now until its picture has changed and rested for half a second, or for twenty where it never does. */
const frames = (win: Page): Promise<Frame[]> => win.evaluate(() => new Promise<Frame[]>((resolve) => {
  const canvas = document.querySelector<HTMLElement>('.graph-canvas')!;
  const seen: Frame[] = [];
  let changed = 0;
  const look = (now: number): void => {
    const origin = canvas.getBoundingClientRect();
    const boxes = [...canvas.querySelectorAll('.graph-card, .graph-piece')].map((el) => {
      const { left, right, top, height } = el.getBoundingClientRect();
      return { left: left - origin.left, right: right - origin.left, middle: top - origin.top + height / 2 };
    });
    const lines = [...canvas.querySelectorAll('.graph-edge')].map((el) => el.getAttribute('d') ?? '');
    // A line starts at the right side of one box and ends at the left side of another.
    const loose = lines.filter((d) => {
      const n = (d.match(/-?[\d.]+/g) ?? []).map(Number);
      const [x1, y1, x2, y2] = [n[0]!, n[1]!, n.at(-2)!, n.at(-1)!];
      const near = (a: number, b: number): boolean => Math.abs(a - b) < 1;
      return !(boxes.some((box) => near(box.right, x1) && near(box.middle, y1)) && boxes.some((box) => near(box.left, x2) && near(box.middle, y2)));
    });
    seen.push({ places: JSON.stringify([boxes, lines]), opacity: Number(getComputedStyle(canvas).opacity), loose });
    if (!changed && seen.at(-1)!.places !== seen[0]!.places) changed = now;
    if (changed && now - changed > 500) resolve(seen); else requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
  setTimeout(() => resolve(seen), 20_000);
  // A minute goes by each second, by the clock the graph goes by: what else a run still does would start one minute's wait anew.
  const clock = window as unknown as { later: number };
  const passing = setInterval(() => { if (changed) clearInterval(passing); else clock.later += 61_000; }, 1_000);
}));

test('a finished task keeps its place, and at a calm moment cards and lines change together', async () => {
  run = await startFirstRun('ordewell-plan-graph-', { persona: 'desktop-tour' });
  const { win, editor, composer } = run;
  await composer.fill('Add greeting and farewell modules');
  await composer.press('Enter');
  const panel = win.getByRole('complementary', { name: 'Plan', exact: true });
  await expect(editor.getByRole('tab', { name: 'Graph', exact: true })).toBeVisible({ timeout: 90_000 });
  // A test's window is never shown, and a hidden one is calm at once: this one is looked at.
  await win.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    const now = Date.now.bind(Date);
    const slot = window as unknown as { later: number };
    slot.later = 0;
    Date.now = () => now() + slot.later;
  });
  await editor.getByRole('tab', { name: 'Graph', exact: true }).click();
  const graph = editor.getByRole('grid', { name: 'Plan graph' });
  await expect(graph.getByRole('button', { name: /^#1 / })).toBeVisible();
  const places = (): Promise<string[]> => graph.locator('.graph-card').evaluateAll((cards) => cards.map((card) => `${(card as HTMLElement).dataset.id} ${(card as HTMLElement).style.left} ${(card as HTMLElement).style.top}`));

  // The first task ends once it is written to, the second once it is approved.
  const ends: readonly [string, 'no-preference' | 'reduce', () => Promise<void>][] = [
    ['desktop-greeting', 'no-preference', async () => {
      await win.locator('header.frame-title').getByRole('button', { name: 'Run', exact: true }).click();
      const running = graph.getByRole('button', { name: /^#1 Add a greeting module, running/ });
      await expect(running).toBeVisible({ timeout: 90_000 });
      await running.click();
      // The stand-in runner takes a message only once it holds its turn open for one.
      await expect(panel).toContainText('sleep 600', { timeout: 60_000 });
      await panel.getByPlaceholder(/^Message the task/).fill('Export it as a named constant, please.');
      await panel.getByRole('button', { name: 'Send', exact: true }).click();
    }],
    ['desktop-farewell', 'reduce', async () => (await sessionsSidebar(win)).getByRole('button', { name: 'Approve: #2 Add a farewell module' }).click({ timeout: 90_000 })],
  ];
  for (const [task, motion, end] of ends) {
    await win.emulateMedia({ reducedMotion: motion });
    const card = graph.locator(`.graph-card[data-id="${task}"]`);
    const before = await places();
    await end();
    await expect(card).toHaveAttribute('data-over', 'true', { timeout: 90_000 });
    expect(await places(), 'nothing moves as a run starts and its task ends').toEqual(before);
    if (task === 'desktop-greeting') {
      const asks = graph.locator('.graph-card[data-id="desktop-farewell"] .graph-card-note');
      await expect(asks).toHaveText('Needs you', { timeout: 90_000 });
      expect(await asks.evaluate((note) => note.scrollWidth <= note.clientWidth), 'that a task needs you is read whole on a narrow card').toBe(true);
    }

    const seen = await frames(win);
    expect(new Set(seen.map((frame) => frame.places)).size, 'one picture, then the next, and none between').toBe(2);
    expect(seen.flatMap((frame) => frame.loose), 'every line ends on its cards in every frame').toEqual([]);
    if (motion === 'reduce') expect(seen.every((frame) => frame.opacity === 1), 'nothing fades for who asked for less motion').toBe(true);
    else expect(Math.min(...seen.map((frame) => frame.opacity)), 'the new picture comes in').toBeLessThan(1);
    expect(seen.at(-1)!.opacity).toBe(1);
    await expect(card).toHaveCount(0);
    // One for each row that went on from it: how many there are hangs on how far the run is by then.
    await expect(graph.getByRole('button', { name: /^\d+ done$/ }).first()).toBeVisible();
  }
});
