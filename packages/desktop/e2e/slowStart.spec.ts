import { expect, test } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OrdewellBridge } from '../src/shared/bridge';
import { appEnv, closeApp, freePort, launchApp, makeSandbox, openFolder, removeSandbox, untilListening } from './fixtures';

type Bridged = { ordewell: OrdewellBridge };

// Playwright reads fixtures from a destructured first parameter, including when only TestInfo is needed.
// eslint-disable-next-line no-empty-pattern
test('an Explorer restored before the daemon is up fills in by itself, and again after the daemon crashes', async ({}, info) => {
  test.skip(process.platform === 'win32', 'The slow start is a slow login shell, which Windows does not resolve PATH through.');
  const sandbox = makeSandbox();
  const port = await freePort();
  // The app starts its daemon once the login shell has answered, so holding the shell holds the daemon.
  // After five seconds the app asks the shell to end, and goes on once it has. A slow machine is not through
  // the checks below by then, so the shell ignores that and stays until it is released.
  const release = join(sandbox.tmp, 'release-shell');
  const shell = join(sandbox.tmp, 'slow-shell');
  writeFileSync(shell, '#!/bin/sh\ntrap "" TERM\nwhile [ ! -f "$ORDEWELL_RELEASE_SHELL" ]; do sleep 0.05; done\nexec /bin/sh -c "$3"\n', { mode: 0o755 });
  mkdirSync(join(sandbox.repo, 'src'));
  writeFileSync(join(sandbox.repo, 'src', 'a.ts'), 'export const a = 1;\n');
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    app = await launchApp(sandbox, {
      ...appEnv(sandbox, port, 0, { noProvider: true }),
      // `exec`, so that the signal reaches this shell and not one around it.
      SHELL: `exec '${shell.replaceAll("'", "'\\''")}'`,
      ORDEWELL_RELEASE_SHELL: release,
    });
    const welcome = await app.firstWindow();
    const page = await openFolder(app, welcome, sandbox.repo);
    // The window was last left on the Explorer: its layout is saved, then the window opens again with the daemon still away.
    // The frame is inert meanwhile, so nothing in it has a role yet.
    await page.locator('button[aria-label^="Explorer"]').first().dispatchEvent('click');
    await expect.poll(() => page.evaluate(async (repo) => JSON.stringify((await (window as unknown as Bridged).ordewell.prefs.get()).layouts[repo] ?? null), sandbox.repo)).toContain('explorer');
    await page.reload();
    await expect(page.locator('.ex')).toBeVisible();
    const failed = page.getByText('The files could not be read', { exact: true });
    // Time for a read that is not held to have failed.
    await page.waitForTimeout(1500);
    await page.screenshot({ path: info.outputPath('daemon-starting.png') });
    expect.soft(await failed.count(), 'no error while the daemon starts').toBe(0);
    // The wait card lies over the body, and takes no column from the rows above and below it.
    await expect(page.locator('.frame-wait-card')).toBeVisible();
    const edges = await page.evaluate(() => ({
      window: [0, window.innerWidth],
      rows: ['.frame-title', '.frame-status'].map((row) => {
        const box = document.querySelector(row)?.getBoundingClientRect();
        return [box?.left, box?.right];
      }),
    }));
    expect.soft(edges.rows, 'the title bar and the status row span the window while the card shows').toEqual([edges.window, edges.window]);

    // Had the daemon come up meanwhile, the checks above would have proved nothing.
    expect(await page.evaluate(() => (window as unknown as Bridged).ordewell.daemon.status().then((s) => s.state))).toBe('connecting');

    writeFileSync(release, 'ready');
    await expect.poll(() => page.evaluate(() => (window as unknown as Bridged).ordewell.daemon.status().then((s) => s.state))).toBe('connected');
    await page.waitForTimeout(1500);
    await page.screenshot({ path: info.outputPath('daemon-ready.png') });
    const readme = page.getByRole('treeitem', { name: 'README.md' });
    await expect(readme).toBeVisible({ timeout: 5_000 });

    // The daemon crashes under the open view: a read made in the gap is answered by the one started in its place.
    const pid = await app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics().find((m) => m.name === 'Ordewell daemon' || m.serviceName === 'Ordewell daemon')?.pid);
    if (pid === undefined) throw new Error('the app has no daemon process');
    process.kill(pid, 'SIGKILL');
    await page.getByRole('button', { name: 'Refresh the tree' }).dispatchEvent('click');
    await page.getByRole('treeitem', { name: 'src' }).dispatchEvent('click');
    await expect(page.getByRole('treeitem', { name: 'a.ts' })).toBeVisible();
    await expect(page.getByText('background service is not running')).toHaveCount(0);
  } finally {
    writeFileSync(release, 'ready');
    await closeApp(app);
    await untilListening(port, false);
    removeSandbox(sandbox);
  }
});
