/**
 * OpenRouter's model list when the network is not there yet, as on the
 * owner's Desktop after a reboot (#304): the app's own daemon asks a stub
 * OpenRouter (the e2e's OPENROUTER_BASE_URL) that first refuses connections,
 * then serves a list. The OpenRouter planner stays, the warning names the
 * cause, the saved model stays selected, and the list fills in after the stub
 * comes up with no click.
 */
import { expect, test } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { appEnv, closeApp, freePort, launchApp, makeSandbox, openFolder, removeSandbox, untilListening } from './fixtures';

/** The planner model appEnv saves for the e2e (ORCHESTRATOR_MODEL). */
const SAVED_MODEL = 'mock/desktop-e2e';

/** A stub of OpenRouter's `GET /models/user` (the list a key is served) on `port`, once it is started: until then the port refuses connections. */
function openRouterStub(port: number): { start: () => Promise<void>; stop: () => Promise<void>; asked: () => number } {
  let server: Server | undefined;
  let asked = 0;
  return {
    start: () => new Promise<void>((resolve, reject) => {
      server = createServer((request, response) => {
        if (new URL(request.url ?? '/', 'http://localhost').pathname !== '/v1/models/user') {
          response.writeHead(404).end();
          return;
        }
        asked++;
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          data: [
            { id: SAVED_MODEL, name: 'Desktop E2E' },
            { id: 'stub/recovered-model', name: 'Recovered Model' },
          ],
        }));
      });
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    }),
    stop: () => new Promise<void>((resolve) => {
      if (!server) { resolve(); return; }
      server.closeAllConnections();
      server.close(() => resolve());
    }),
    asked: () => asked,
  };
}

// Playwright reads fixtures from a destructured first parameter.
// eslint-disable-next-line no-empty-pattern
test('OpenRouter stays a planner while its list cannot be loaded, and the list fills in on its own once it can', async ({}, info) => {
  const sandbox = makeSandbox('ordewell-desktop-model-listing-');
  const daemonPort = await freePort();
  // Free now and left unbound: every connection is refused until the stub starts on it.
  const stubPort = await freePort();
  const stub = openRouterStub(stubPort);
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    app = await launchApp(sandbox, appEnv(sandbox, daemonPort, stubPort));
    const page = await openFolder(app, await app.firstWindow(), sandbox.repo);
    const setup = page.locator('.setup-panel-toggle').first();
    await expect(setup).toBeVisible({ timeout: 90_000 });
    if (await setup.getAttribute('aria-expanded') === 'false') await setup.click();

    // The OpenRouter planner stays, with its saved model, and the warning names the cause.
    const openRouter = page.locator('.planner-backends .planner-pill', { hasText: 'OpenRouter' });
    await expect(openRouter).toBeVisible({ timeout: 90_000 });
    const warning = page.locator('.model-discovery-error[data-provider="openrouter"]');
    await expect(warning).toContainText(`Couldn't load models for OpenRouter: could not reach 127.0.0.1:${stubPort} (ECONNREFUSED`, { timeout: 90_000 });
    await expect(warning).not.toContainText('Check the API key');
    await expect(warning.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByText(/No models available/)).toHaveCount(0);
    // An API planner's picker is labelled "Model".
    const model = page.locator('.model-selector', { has: page.locator('label', { hasText: /^Model$/ }) }).locator('.model-picker-trigger');
    await expect(model).toContainText(SAVED_MODEL);
    await expect(model).not.toHaveAttribute('aria-disabled', 'true');
    await page.screenshot({ path: info.outputPath('listing-failed.png') });

    // The stub comes up; nobody clicks. The app reads again on its own and the list fills in.
    await stub.start();
    await expect(warning).toHaveCount(0, { timeout: 90_000 });
    expect(stub.asked()).toBeGreaterThan(0);
    await expect(openRouter).toBeVisible();
    // Still the saved model, now named as the list names it.
    await expect(model).toContainText('Desktop E2E');
    await model.click();
    const items = page.locator('.model-picker-dropdown .model-picker-item-label');
    await expect(items.filter({ hasText: 'Recovered Model' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('listing-recovered.png') });
    // The saved model is one of the list's, and picking it keeps it.
    await items.filter({ hasText: 'Desktop E2E' }).click();
    await expect(model).toContainText('Desktop E2E');
  } finally {
    await closeApp(app);
    await stub.stop();
    await untilListening(daemonPort, false);
    removeSandbox(sandbox);
  }
});
