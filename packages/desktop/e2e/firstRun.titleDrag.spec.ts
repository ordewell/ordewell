/**
 * The title bar's empty space moves the window (docs/desktop/design.md, Title
 * bar): the stretch past the breadcrumb's last segment, up to the scope chip,
 * resolves to `-webkit-app-region: drag`, while every control in the bar, and
 * the text that shows a tooltip, stays `no-drag` and still takes a click.
 *
 * A drag region is the union of the boxes set to drag less those set to
 * no-drag, so the region at a point is the first value other than `none` on
 * the element there or its nearest ancestor that sets one.
 */
import { expect, test, type Page } from '@playwright/test';
import { startFirstRun, type FirstRun } from './firstRunHarness';

let run: FirstRun | undefined;

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await run?.finish(testInfo);
  run = undefined;
});

interface Hit {
  readonly region: string;
  readonly chain: string[];
  readonly inTitle: boolean;
}

/** The app region resolved at a viewport point, with the elements it walked to find it. */
async function regionAt(win: Page, x: number, y: number): Promise<Hit> {
  return win.evaluate(([px, py]) => {
    const region = (element: Element): string => {
      const style = getComputedStyle(element) as CSSStyleDeclaration & { webkitAppRegion?: string };
      return style.getPropertyValue('-webkit-app-region') || style.webkitAppRegion || 'none';
    };
    const hit = document.elementFromPoint(px as number, py as number);
    const chain: string[] = [];
    let resolved = 'none';
    for (let at: Element | null = hit; at; at = at.parentElement) {
      const value = region(at);
      chain.push(`${at.tagName.toLowerCase()}.${[...at.classList].join('.')}=${value}`);
      if (value !== 'none') { resolved = value; break; }
    }
    return { region: resolved, chain, inTitle: !!hit?.closest('header.frame-title') };
  }, [x, y]);
}

async function centreOf(win: Page, selector: string): Promise<{ x: number; y: number }> {
  const box = await win.locator(selector).first().boundingBox();
  if (!box) throw new Error(`${selector} is not drawn`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test('the empty title bar past the breadcrumb drags the window, and its controls stay clickable', async () => {
  run = await startFirstRun('ordewell-firstrun-title-drag-');
  const { app, win } = run;
  // Wide enough that the breadcrumb's segments and the scope chip are both shown (frame.css, give-way order).
  const shown = await app.browserWindow(win);
  await shown.evaluate((w) => { w.setContentSize(1280, 800); });
  await expect.poll(() => win.evaluate(() => window.innerWidth)).toBe(1280);

  const title = win.locator('header.frame-title');
  const crumbs = title.locator('.frame-breadcrumb ol');
  const chip = title.locator('.scope-chip');
  await expect(crumbs).toBeVisible({ timeout: 60_000 });
  await expect(chip).toBeVisible({ timeout: 60_000 });
  await expect(title.locator('.scope-branch')).toBeVisible({ timeout: 60_000 });

  const header = (await title.boundingBox())!;
  const pathEnd = (await crumbs.boundingBox())!;
  const chipBox = (await chip.boundingBox())!;
  const y = header.y + header.height / 2;
  expect(chipBox.x - (pathEnd.x + pathEnd.width), 'room between the path and the scope chip').toBeGreaterThan(24);

  // The empty stretch, sampled across it, not only at one point.
  for (const share of [0.15, 0.5, 0.85]) {
    const x = pathEnd.x + pathEnd.width + 4 + share * (chipBox.x - pathEnd.x - pathEnd.width - 8);
    const hit = await regionAt(win, x, y);
    expect(hit.inTitle, `(${Math.round(x)}, ${Math.round(y)}) is in the title bar`).toBe(true);
    expect(hit.region, `the empty title bar at x=${Math.round(x)}: ${hit.chain.join(' < ')}`).toBe('drag');
  }

  // What takes a click or shows a tooltip stays no-drag where it is drawn.
  for (const selector of ['.frame-project-switcher', '.scope-branch', '.scope-chip', 'button[aria-label^="Needs you"]', 'button[aria-label="More actions"]']) {
    const { x, y: cy } = await centreOf(win, `header.frame-title ${selector}`);
    const hit = await regionAt(win, x, cy);
    expect(hit.region, `${selector}: ${hit.chain.join(' < ')}`).toBe('no-drag');
  }
  const buttons = await title.locator('button').evaluateAll((all) => all
    .filter((b) => b.getBoundingClientRect().width > 0)
    .map((b) => `${b.getAttribute('aria-label') ?? b.textContent ?? ''}=${getComputedStyle(b).getPropertyValue('-webkit-app-region')}`));
  expect(buttons.length).toBeGreaterThan(0);
  for (const button of buttons) expect(button).toMatch(/=no-drag$/);

  // The switcher and the scope chip still open their menus, which are no-drag too.
  await title.locator('.frame-project-switcher').click();
  const projects = win.locator('.frame-project-menu');
  await expect(projects).toBeVisible();
  expect(await projects.evaluate((menu) => getComputedStyle(menu).getPropertyValue('-webkit-app-region'))).toBe('no-drag');
  await win.keyboard.press('Escape');
  await expect(projects).toBeHidden();

  await chip.click();
  const scopes = win.locator('.scope-menu');
  await expect(scopes).toBeVisible();
  expect(await scopes.evaluate((menu) => getComputedStyle(menu).getPropertyValue('-webkit-app-region'))).toBe('no-drag');
  await win.keyboard.press('Escape');
  await expect(scopes).toBeHidden();
});
