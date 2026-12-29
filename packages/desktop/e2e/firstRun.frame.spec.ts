/**
 * The workspace frame moves the way a desktop app does (UI audit, cluster C1):
 *
 * - A window widened past the dock breakpoint docks the Sessions sidebar and
 *   the plan panel again without either saying, for a frame, that the daemon
 *   is on its way or that there is no plan.
 * - What opens over the window (the drawers and their scrim, the palette,
 *   the Needs you popover, a dialog, a docked pane coming back) eases in, and
 *   stands still under reduced motion.
 * - A theme switch is drawn at once, with no surface fading from the old theme.
 * - The active editor tab is fully in view, clear of the strip's edge fade.
 *
 * One app walks them in order: the plan the first test drafts is what the
 * later ones open and widen around.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { sessionsSidebar, startFirstRun, type FirstRun } from './firstRunHarness';

const GOAL = 'Add greeting and farewell modules';
/** A task title of the plan bench/live's desktop-e2e persona answers GOAL with. */
const PLANNED = 'Add a greeting module';
/** Files the tab strip opens, named long enough that six tabs overflow it at 1280. */
const FILES = Array.from({ length: 5 }, (_, i) => `a-module-with-a-long-name-${i + 1}.ts`);
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

test.describe.configure({ mode: 'serial' });

let run: FirstRun | undefined;

test.beforeAll(async () => {
  run = await startFirstRun('ordewell-firstrun-frame-', {
    workspace: (sandbox) => {
      for (const name of FILES) fs.writeFileSync(path.join(sandbox.repo, name), `export const name = '${name}';\n`);
      return sandbox.repo;
    },
  });
});

// eslint-disable-next-line no-empty-pattern
test.afterAll(async ({}, testInfo) => {
  await run?.finish(testInfo);
  run = undefined;
});

function started(): FirstRun {
  if (!run) throw new Error('the app did not launch');
  return run;
}

/** Resizes the window itself, as the user would, and waits for the page to lay out at the new size. */
async function setSize(width: number, height: number): Promise<void> {
  const { app, win } = started();
  const shown = await app.browserWindow(win);
  await shown.evaluate((w, [x, y]) => { w.setContentSize(x as number, y as number); }, [width, height]);
  await expect.poll(() => win.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([width, height]);
}

type Watched = Window & { __frameSeen?: string[]; __frameWatch?: MutationObserver };

/** Every text in `phrases` the sidebar or a shown plan panel says, at any DOM state from now until `seen`. */
async function watchFor(win: Page, phrases: readonly string[]): Promise<{ seen(): Promise<string[]> }> {
  await win.evaluate((words) => {
    const w = window as Watched;
    w.__frameSeen = [];
    const look = (): void => {
      for (const pane of document.querySelectorAll('.frame-sidebar, .frame-plan:not([hidden])')) {
        const text = pane.textContent ?? '';
        for (const word of words) if (text.includes(word) && !w.__frameSeen!.includes(word)) w.__frameSeen!.push(word);
      }
    };
    // A MutationObserver runs before the next paint, so no state the DOM passes through is missed.
    w.__frameWatch = new MutationObserver(look);
    w.__frameWatch.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'class'] });
  }, phrases);
  return {
    seen: () => win.evaluate(() => {
      const w = window as Watched;
      w.__frameWatch?.disconnect();
      return w.__frameSeen ?? [];
    }),
  };
}

type Eased = Window & { __eased?: boolean; __easedOff?: () => void };

/**
 * Whether a transition or an animation started on an element matching
 * `selector` once `open` ran. Heard by event rather than looked for each
 * frame, so one that starts and ends between two looks still counts; under
 * reduced motion the durations are zero and none starts at all.
 */
async function easesIn(win: Page, selector: string, open: () => Promise<void>): Promise<boolean> {
  await win.evaluate((sel) => {
    const w = window as Eased;
    w.__eased = false;
    const heard = (event: Event): void => { if (event.target instanceof Element && event.target.matches(sel)) w.__eased = true; };
    document.addEventListener('transitionrun', heard, true);
    document.addEventListener('animationstart', heard, true);
    w.__easedOff = () => {
      document.removeEventListener('transitionrun', heard, true);
      document.removeEventListener('animationstart', heard, true);
    };
  }, selector);
  await open();
  await win.waitForTimeout(400);
  return win.evaluate(() => {
    const w = window as Eased;
    w.__easedOff?.();
    return w.__eased === true;
  });
}

/** Selects each tab of `strip` in turn, and names those drawn under its edge fade or past its edge. */
async function cutTabs(win: Page, strip: Locator): Promise<string[]> {
  const tabs = strip.getByRole('tab');
  await tabs.first().click();
  const cut: string[] = [];
  const count = await tabs.count();
  for (let at = 0; at < count; at += 1) {
    if (at > 0) await win.keyboard.press('ArrowRight');
    await win.waitForTimeout(150);
    const fit = await strip.evaluate((element) => {
      const active = element.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
      // Planner and Graph stand before the part that scrolls and fades.
      const scroller = active.closest('.frame-tabs') ?? element;
      const fade = parseFloat(getComputedStyle(scroller).getPropertyValue('--frame-tabs-fade')) || 0;
      const box = scroller.getBoundingClientRect();
      const tab = active.getBoundingClientRect();
      const left = box.left + (scroller.classList.contains('frame-tabs-past-start') ? fade : 0);
      const right = box.right - (scroller.classList.contains('frame-tabs-past-end') ? fade : 0);
      return { title: active.textContent ?? '', inView: tab.left >= left - 1 && tab.right <= right + 1 };
    });
    if (!fit.inView) cut.push(fit.title);
  }
  return cut;
}

test('widening past the dock shows the sessions and the plan as they were, with no wait or empty plan between', async () => {
  const { win, composer } = started();
  const planPanel = win.getByRole('complementary', { name: 'Plan', exact: true });
  await setSize(1280, 800);
  await composer.fill(GOAL);
  await composer.press('Enter');
  await expect(planPanel.getByRole('button', { name: new RegExp(PLANNED) }).first()).toBeVisible({ timeout: 60_000 });
  const sidebar = await sessionsSidebar(win);
  await expect(sidebar.getByRole('button', { name: new RegExp(GOAL) })).toBeVisible({ timeout: 30_000 });

  await setSize(900, 700);
  await expect(win.getByRole('complementary', { name: 'Plan, collapsed' })).toBeVisible();
  await expect(sidebar).toBeHidden();

  const watch = await watchFor(win, ['Connecting to the daemon', 'No plan yet', 'Loading sessions']);
  await setSize(1280, 800);
  await expect(planPanel.getByRole('button', { name: new RegExp(PLANNED) }).first()).toBeVisible();
  await expect(sidebar.getByRole('button', { name: new RegExp(GOAL) })).toBeVisible();
  await win.waitForTimeout(500);
  expect(await watch.seen(), 'what the docked panes said on the way').toEqual([]);
});

test('what opens over the window eases in, and stands still under reduced motion', async () => {
  const { win } = started();
  const needsYou = win.locator('header.frame-title').getByRole('button', { name: /^Needs you/ });
  const surfaces: Array<{ name: string; selector: string; open(): Promise<void>; close(): Promise<void> }> = [
    { name: 'palette', selector: '.frame-palette', open: () => win.keyboard.press(`${mod}+K`), close: () => win.keyboard.press('Escape') },
    { name: 'palette scrim', selector: '.frame-scrim', open: () => win.keyboard.press(`${mod}+K`), close: () => win.keyboard.press('Escape') },
    { name: 'Needs you popover', selector: '.frame-popover', open: () => needsYou.click(), close: () => win.keyboard.press('Escape') },
    {
      name: 'sidebar, docked again',
      selector: '.frame-sidebar',
      open: async () => { await win.keyboard.press(`${mod}+B`); await win.keyboard.press(`${mod}+B`); },
      close: async () => undefined,
    },
    {
      name: 'plan panel, expanded again',
      selector: '.frame-plan',
      open: async () => {
        await win.getByRole('button', { name: 'Collapse the plan panel' }).click();
        await win.getByRole('button', { name: 'Expand the plan panel' }).click();
      },
      close: async () => undefined,
    },
    {
      name: 'remove-task dialog',
      selector: '.session-confirm',
      open: async () => {
        const remove = win.getByRole('complementary', { name: 'Plan', exact: true }).getByRole('button', { name: `Remove task ${PLANNED}` });
        if (!await remove.isVisible()) await win.getByRole('complementary', { name: 'Plan', exact: true }).getByRole('button', { name: new RegExp(PLANNED) }).first().click();
        await remove.click();
        await expect(win.getByRole('dialog')).toBeVisible();
      },
      close: async () => { await win.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click(); },
    },
  ];
  const narrow: typeof surfaces = [
    {
      name: 'plan drawer',
      selector: '.frame-plan.frame-drawer',
      open: () => win.getByRole('button', { name: 'Show the plan' }).click(),
      close: () => win.keyboard.press('Escape'),
    },
    { name: 'drawer scrim', selector: '.frame-drawer-scrim', open: () => win.getByRole('button', { name: 'Show the plan' }).click(), close: () => win.keyboard.press('Escape') },
    {
      name: 'sidebar drawer',
      selector: '.frame-sidebar.frame-drawer',
      open: () => win.getByRole('navigation', { name: 'Views' }).getByRole('tab', { name: /^Sessions/ }).click(),
      close: () => win.keyboard.press('Escape'),
    },
  ];

  const check = async (reduced: boolean): Promise<string[]> => {
    await win.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    const wrong: string[] = [];
    await setSize(1280, 800);
    for (const surface of surfaces) {
      if (await easesIn(win, surface.selector, surface.open) === reduced) wrong.push(surface.name);
      await surface.close();
    }
    await setSize(900, 700);
    for (const surface of narrow) {
      if (await easesIn(win, surface.selector, surface.open) === reduced) wrong.push(surface.name);
      await surface.close();
      await expect(win.locator('.frame-drawer')).toHaveCount(0);
    }
    return wrong;
  };

  expect(await check(false), 'surfaces that appeared in one frame').toEqual([]);
  expect(await check(true), 'surfaces that moved under reduced motion').toEqual([]);
  await win.emulateMedia({ reducedMotion: 'no-preference' });
  await setSize(1280, 800);
});

test('a theme switch starts no transition from the old theme\'s colours', async () => {
  const { win } = started();
  const setTheme = (theme: 'dark' | 'light'): Promise<void> => win.evaluate(async (value) => {
    await (window as unknown as { ordewell: { prefs: { set(key: string, value: string): Promise<unknown> } } }).ordewell.prefs.set('theme', value);
  }, theme);
  // Playwright pins the page's colour scheme; unpinned, it follows nativeTheme, which the theme preference sets.
  await win.emulateMedia({ colorScheme: null });
  // The drafted plan's cards, the planner and the sidebar are all drawn: every surface with a colour transition.
  await setTheme('dark');
  await win.waitForTimeout(500);
  for (const theme of ['light', 'dark'] as const) {
    const scheme = theme === 'dark' ? '(prefers-color-scheme: dark)' : '(prefers-color-scheme: light)';
    const ran = await win.evaluate(async ([value, query]) => {
      const seen = new Set<string>();
      const flipped = new Promise<boolean>((resolve) => {
        window.matchMedia(query).addEventListener('change', () => resolve(true), { once: true });
        setTimeout(() => resolve(false), 5_000);
      });
      const done = performance.now() + 600;
      const tick = (): void => {
        for (const animation of document.getAnimations()) {
          if (animation.constructor.name !== 'CSSTransition') continue;
          const target = (animation.effect as KeyframeEffect | null)?.target;
          const property = (animation as unknown as { transitionProperty: string }).transitionProperty;
          if (/color|background/.test(property)) seen.add(`${property} on ${target instanceof Element ? target.className : '?'}`);
        }
        if (performance.now() < done) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      await (window as unknown as { ordewell: { prefs: { set(key: string, value: string): Promise<unknown> } } }).ordewell.prefs.set('theme', value);
      if (!await flipped) return [`the page's colour scheme never turned ${value}`];
      await new Promise((resolve) => setTimeout(resolve, 600));
      return [...seen];
    }, [theme, scheme] as const);
    expect(ran, `colour transitions that ran on the switch to ${theme}`).toEqual([]);
  }
});

test('the active editor tab is fully in view, clear of the edge fade, as each of six tabs is chosen', async () => {
  const { win, editor } = started();
  await setSize(1280, 800);
  await win.getByRole('navigation', { name: 'Views' }).getByRole('tab', { name: 'Explorer' }).click();
  const tree = win.getByRole('navigation', { name: 'Explorer' });
  for (const name of FILES) {
    await tree.getByRole('treeitem', { name: new RegExp(name.replace(/\./g, '\\.')) }).dblclick();
    await expect(editor.getByRole('tab', { name: new RegExp(name.replace(/\./g, '\\.')) })).toHaveAttribute('aria-selected', 'true');
  }
  const strip = editor.getByRole('tablist', { name: 'Editor tabs' });
  const tabs = strip.getByRole('tab');
  expect(await tabs.count()).toBeGreaterThanOrEqual(6);
  const overflows = await strip.locator('.frame-tabs').evaluate((element) => element.scrollWidth > element.clientWidth);
  expect(overflows, 'the tabs overflow the strip, or there is nothing to prove').toBe(true);

  const cut = await cutTabs(win, strip);
  expect(cut, 'active tabs drawn under the edge fade or past the edge').toEqual([]);
});

test('in a split view each group\'s active tab is fully in view, though the strip is too narrow for two full fades', async () => {
  const { win, editor } = started();
  await setSize(1280, 800);
  await win.getByRole('button', { name: 'Split right' }).first().click();
  const strips = editor.getByRole('tablist', { name: /^Editor tabs/ });
  await expect(strips).toHaveCount(2);
  for (let g = 0; g < 2; g += 1) {
    const strip = strips.nth(g);
    const narrow = await strip.locator('.frame-tabs').evaluate((element) => {
      const widest = Math.max(...[...element.querySelectorAll<HTMLElement>('[role="tab"]')].map((tab) => tab.offsetWidth));
      return element.clientWidth - widest < 2 * (parseFloat(getComputedStyle(element).getPropertyValue('--ow-space-12')) || 0);
    });
    if (g === 0) expect(narrow, 'the left group is narrower than its widest tab and two full (48px) fades, or there is nothing to prove').toBe(true);
    expect(await cutTabs(win, strip), `active tabs of group ${g + 1} drawn under the edge fade or past the edge`).toEqual([]);
  }
});

test('Esc with the plan panel hidden reaches what is shown, and leaves the unseen task card open', async () => {
  const { win } = started();
  const planPanel = win.getByRole('complementary', { name: 'Plan', exact: true });
  const card = planPanel.getByRole('button', { name: new RegExp(PLANNED) }).first();
  const expanded = () => win.locator('.task-card-body').count();
  await setSize(1280, 800);
  await expect(card).toBeVisible();
  if (await expanded() === 0) await card.click();
  await expect.poll(expanded).toBe(1);

  // A drawer over a window too narrow to dock the plan: one Esc, with focus on the page, closes it.
  await setSize(900, 700);
  await win.getByRole('navigation', { name: 'Views' }).getByRole('tab', { name: /^Sessions/ }).click();
  const drawer = win.locator('.frame-sidebar.frame-drawer');
  await expect(drawer).toBeVisible();
  await win.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
  await win.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);

  // The plan panel collapsed by hand: an Esc pressed meanwhile leaves its card as it was.
  await setSize(1280, 800);
  await win.getByRole('button', { name: 'Collapse the plan panel' }).click();
  await win.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
  await win.keyboard.press('Escape');
  await win.getByRole('button', { name: 'Expand the plan panel' }).click();
  await expect(card).toBeVisible();
  expect(await expanded(), 'task cards still open after the Esc').toBe(1);
});
