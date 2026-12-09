/**
 * Runner accounts in Settings (ADR-0082) against the app's own daemon, on a
 * scratch home: Add, the existing-folder choice, a refused add, Rename, Sign
 * in and Remove, the planner picker offering each account at once, and the
 * page holding still around a change. Each state is shot in both themes,
 * into ORDEWELL_ACCOUNT_SHOTS when it is set, else the test's output folder.
 * Only the failed read is faked: the daemon answers everything else itself.
 */
import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { appEnv, closeApp, fakeDaemon, freePort, launchApp, makeSandbox, openFolder, removeSandbox, runnersKnown, untilListening, type Sandbox } from './fixtures';

const THEMES = ['dark', 'light'] as const;
const SIZE = { width: 1280, height: 800 };
/** A hidden window draws one frame a second until shot; unlimited, it draws as a shown one does (tour.spec.ts). */
const SWITCHES = ['--disable-frame-rate-limit', '--force-device-scale-factor=1'];
/** As long as the daemon takes (40 characters). */
const LONG = 'Consulting client we bill by the quarter';
const NARROW = { width: 640, height: 800 };

async function setTheme(page: Page, theme: (typeof THEMES)[number]): Promise<void> {
  await page.evaluate(async (t) => {
    await (window as unknown as { ordewell: { prefs: { set(key: string, value: string): Promise<unknown> } } }).ordewell.prefs.set('theme', t);
  }, theme);
  await page.emulateMedia({ colorScheme: theme });
  await page.waitForFunction((t) => window.matchMedia('(prefers-color-scheme: light)').matches === (t === 'light'), theme, { timeout: 5_000 });
}

// Playwright reads fixtures from a destructured first parameter, including when only TestInfo is needed.
// eslint-disable-next-line no-empty-pattern
test('Settings adds, renames, signs in and removes runner accounts, offering each at once', async ({}, info) => {
  const out = process.env.ORDEWELL_ACCOUNT_SHOTS ?? info.outputPath();
  fs.mkdirSync(out, { recursive: true });
  const sandbox: Sandbox = makeSandbox('ordewell-desktop-accounts-');
  const daemonPort = await freePort();
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let cdp: CDPSession | undefined;
  const shot = async (page: Page, name: string, focus?: Locator): Promise<void> => {
    for (const theme of THEMES) {
      await setTheme(page, theme);
      if (focus) await focus.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      // Two frames, so the theme's colours are the ones drawn.
      await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
      const { data } = await (cdp as CDPSession).send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(out, `accounts-${name}--${theme}.png`), Buffer.from(data, 'base64'));
    }
  };
  try {
    app = await launchApp(sandbox, appEnv(sandbox, daemonPort, 0, { noProvider: true }), SWITCHES);
    const page = await openFolder(app, await app.firstWindow(), sandbox.repo);
    cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...SIZE, deviceScaleFactor: 1, mobile: false });
    await expect(runnersKnown(page)).toBeAttached({ timeout: 60_000 });
    await page.getByRole('navigation', { name: 'Views' }).getByRole('button', { name: 'Settings', exact: true }).click();

    const claude = page.getByRole('group', { name: 'Claude Code accounts' });
    await expect(claude).toBeVisible({ timeout: 30_000 });
    await expect(claude).toContainText('Add another Claude Code sign-in');
    // Only an agent that takes accounts offers them (ADR-0082 A4).
    const opencodeRow = page.locator('.settings-runner').filter({ has: page.getByRole('checkbox', { name: /^OpenCode/ }) });
    await expect(opencodeRow.getByRole('button', { name: 'Add account' })).toHaveCount(0);
    await claude.scrollIntoViewIfNeeded();
    await shot(page, 'empty', claude);

    // The row's top stays put while accounts come and go under it: nothing above it reflows or flashes.
    const row = page.locator('.settings-runner').filter({ has: claude });
    // Measured once the models are in: their loading line above is the models', not the accounts'.
    await expect(page.getByText(/^(Loading|Refreshing) models…$/)).toHaveCount(0, { timeout: 60_000 });
    // Measured in the Settings page's own scroll, which the shots move.
    const top = (): Promise<number> => row.evaluate((el) => {
      const view = el.closest('.settings-view') as HTMLElement;
      return el.getBoundingClientRect().top - view.getBoundingClientRect().top + view.scrollTop;
    });
    const before = await top();

    await claude.getByRole('button', { name: 'Add account' }).click();
    let dialog = page.getByRole('dialog', { name: 'Add a Claude Code account' });
    await expect(dialog.getByRole('textbox', { name: 'Name' })).toBeFocused();
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Work');
    await shot(page, 'add');
    await dialog.getByRole('button', { name: 'Use an existing folder' }).click();
    await expect(dialog.getByRole('textbox', { name: 'Folder' })).toBeFocused();
    await shot(page, 'add-folder');
    await dialog.getByRole('button', { name: 'Use an existing folder' }).click();
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const work = claude.getByRole('listitem', { name: 'Work' });
    await expect(work).toBeVisible();
    await expect(work.getByTitle(path.join(sandbox.home, '.ordewell', 'accounts', 'claude-code', 'work'))).toHaveText(path.join('~', '.ordewell', 'accounts', 'claude-code', 'work'));
    expect(fs.existsSync(path.join(sandbox.home, '.ordewell', 'accounts', 'claude-code', 'work'))).toBe(true);
    expect(await top()).toBe(before);
    // The planner picker offers it at once, named as its agent's.
    await expect(page.getByRole('combobox', { name: 'Planner' }).locator('option', { hasText: 'Claude Code · Work' })).toHaveCount(1);

    // The agent's own default folder is the plain runner's sign-in: the daemon refuses it, and the form says so.
    await claude.getByRole('button', { name: 'Add account' }).click();
    dialog = page.getByRole('dialog', { name: 'Add a Claude Code account' });
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Default');
    await dialog.getByRole('button', { name: 'Use an existing folder' }).click();
    await dialog.getByRole('textbox', { name: 'Folder' }).fill('~/.claude');
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await shot(page, 'add-refused');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await claude.getByRole('button', { name: 'Add account' }).click();
    dialog = page.getByRole('dialog', { name: 'Add a Claude Code account' });
    await dialog.getByRole('textbox', { name: 'Name' }).fill(LONG);
    await dialog.getByRole('textbox', { name: 'Name' }).press('Enter');
    await expect(dialog).toHaveCount(0);
    const long = claude.getByRole('listitem', { name: LONG });
    await expect(long).toBeVisible();
    // A long name stays on its line and ends in an ellipsis.
    const name = long.locator('.settings-account-name');
    expect(LONG).toHaveLength(40);
    await shot(page, 'listed', claude);
    await (cdp as CDPSession).send('Emulation.setDeviceMetricsOverride', { ...NARROW, deviceScaleFactor: 1, mobile: false });
    // Narrow, the actions wrap under the name, and a name still too wide ends in an ellipsis inside its row.
    await expect.poll(async () => {
      const [inner, outer] = await Promise.all([name.boundingBox(), long.boundingBox()]);
      return inner !== null && outer !== null && inner.x + inner.width <= outer.x + outer.width + 0.5;
    }).toBe(true);
    expect(await name.evaluate((el) => [getComputedStyle(el).textOverflow, getComputedStyle(el).whiteSpace])).toEqual(['ellipsis', 'nowrap']);
    await shot(page, 'listed-narrow', claude);
    await (cdp as CDPSession).send('Emulation.setDeviceMetricsOverride', { ...SIZE, deviceScaleFactor: 1, mobile: false });

    await work.getByRole('button', { name: 'Rename' }).click();
    dialog = page.getByRole('dialog', { name: 'Rename Claude Code · Work' });
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Office');
    await shot(page, 'rename');
    await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const office = claude.getByRole('listitem', { name: 'Office' });
    await expect(office).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Planner' }).locator('option', { hasText: 'Claude Code · Office' })).toHaveCount(1);

    // The fake Claude Code says every folder is signed in, so this account's row is answered signed out.
    const signedIn = office.getByText('Signed in');
    await expect(signedIn).toBeVisible();
    await expect(office.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
    await fakeDaemon(app, {
      runners: {
        body: {
          runners: [
            { id: 'claude-code', name: 'Claude Code', enabled: true, plans: true, auth: { state: 'signed-in' } },
            {
              id: 'claude-code:work', name: 'Claude Code · Office', enabled: true, plans: true,
              auth: { state: 'signed-out', signIn: { runner: 'claude-code:work', label: 'Claude Code · Office', login: ['claude', 'auth', 'login'] } },
              account: { runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Office' },
            },
          ],
        },
      },
    });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(office.getByText('Signed out')).toBeVisible({ timeout: 30_000 });
    await office.getByRole('button', { name: 'Sign in' }).click();
    const login = page.getByRole('dialog', { name: 'Sign in to Claude Code · Office' });
    await expect(login).toBeVisible();
    await shot(page, 'sign-in');
    await login.getByRole('button', { name: /Cancel|Close/ }).click();
    await expect(login).toHaveCount(0);
    await expect(office.getByRole('button', { name: 'Sign in' })).toBeFocused();
    await fakeDaemon(app, undefined);
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(signedIn).toBeVisible({ timeout: 30_000 });
    // The runners land before the catalog Refresh asks every agent for: its
    // "Refreshing models…" line above is the Refresh's, so it ends before the
    // row is measured around the removal, as it did before the first measure.
    await expect(page.getByText(/^(Loading|Refreshing) models…$/)).toHaveCount(0, { timeout: 60_000 });

    await office.getByRole('button', { name: 'Remove' }).click();
    const ask = page.getByRole('dialog', { name: 'Remove Claude Code · Office?' });
    await expect(ask).toContainText(path.join(sandbox.home, '.ordewell', 'accounts', 'claude-code', 'work'));
    await expect(ask.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await shot(page, 'remove-confirm');
    await ask.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(office).toHaveCount(0);
    expect(await top()).toBe(before);
    // The folder is kept.
    expect(fs.existsSync(path.join(sandbox.home, '.ordewell', 'accounts', 'claude-code', 'work'))).toBe(true);
    await expect(page.getByRole('combobox', { name: 'Planner' }).locator('option', { hasText: 'Claude Code · Office' })).toHaveCount(0);

    // A list the daemon cannot give is said where the accounts would be; the rest of Settings stays.
    await fakeDaemon(app, { accounts: { status: 500, body: { error: 'the accounts could not be read', code: 'internal' } } });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    const error = page.getByText(/Couldn't load accounts/);
    await expect(error).toBeVisible({ timeout: 30_000 });
    await shot(page, 'error', error);

    await closeApp(app);
    app = undefined;
  } finally {
    await closeApp(app);
    await untilListening(daemonPort, false);
    removeSandbox(sandbox);
  }
});
