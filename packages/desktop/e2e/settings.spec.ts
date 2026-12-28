/**
 * Settings against the app's own daemon on a host with a slow agent: one
 * whose `--version` takes seconds, as some real ones do. Opening Settings and
 * switching a runner must not wait for that agent to answer again.
 */
import { expect, test } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { appEnv, closeApp, freePort, launchApp, makeSandbox, openFolder, removeSandbox, runnersKnown, startMock, untilListening, type Sandbox } from './fixtures';
import { savedSessions } from './firstRunHarness';

/** How long the slow agent takes to answer anything: long enough that a wait on it shows, short of the 8 s probe bound. */
const SLOW_SECONDS = 5;
/** A goal bench/live's desktop-e2e persona plans. */
const GOAL = 'Add greeting and farewell modules';

/** OpenCode, installed in the sandbox's PATH, answering every command after {@link SLOW_SECONDS}. */
function slowOpenCode(env: Record<string, string>): void {
  const bin = (env.PATH ?? env.Path ?? '').split(path.delimiter).find((dir) => fs.existsSync(path.join(dir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode')));
  if (!bin) throw new Error('the sandbox has no opencode stub to replace');
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'opencode.cmd'), `@ping -n ${SLOW_SECONDS + 1} 127.0.0.1 >nul\r\n@echo 1.0.0\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, 'opencode'), `#!/bin/sh\nsleep ${SLOW_SECONDS}\necho 1.0.0\n`, { mode: 0o755 });
  }
}

function enabledRunners(sandbox: Sandbox): unknown {
  try {
    return (JSON.parse(fs.readFileSync(path.join(sandbox.home, '.ordewell', 'settings.json'), 'utf8')) as { enabledRunners?: unknown }).enabledRunners;
  } catch {
    return undefined;
  }
}

// Playwright reads fixtures from a destructured first parameter.
// eslint-disable-next-line no-empty-pattern
test('Settings opens and switches a runner at once on a host with a slow agent', async ({}) => {
  const sandbox = makeSandbox('ordewell-desktop-settings-');
  const daemonPort = await freePort();
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let mock: ChildProcess | undefined;
  try {
    // A planner, so the session's first message can be sent.
    const started = await startMock();
    mock = started.process;
    const env = appEnv(sandbox, daemonPort, started.port);
    slowOpenCode(env);
    // A saved choice, as any user who has switched a runner once has.
    fs.mkdirSync(path.join(sandbox.home, '.ordewell'), { recursive: true });
    fs.writeFileSync(path.join(sandbox.home, '.ordewell', 'settings.json'), JSON.stringify({ enabledRunners: ['claude-code'] }));
    app = await launchApp(sandbox, env);
    const page = await openFolder(app, await app.firstWindow(), sandbox.repo);
    await expect(runnersKnown(page)).toBeAttached({ timeout: 90_000 });

    const opened = Date.now();
    await page.getByRole('navigation', { name: 'Views' }).getByRole('button', { name: 'Settings', exact: true }).click();
    // The page waits on the settings alone; the rows on what the daemon already found.
    const settings = page.locator('.settings-view');
    await expect(settings.getByRole('heading', { name: 'Run', exact: true })).toBeVisible({ timeout: (SLOW_SECONDS - 2) * 1_000 });
    const openCode = settings.getByRole('checkbox', { name: /OpenCode/ });
    await expect(openCode).toBeVisible({ timeout: 30_000 });
    expect(Date.now() - opened).toBeLessThan(SLOW_SECONDS * 1_000);
    await expect(openCode).not.toBeChecked();
    await expect(openCode).toBeEnabled();

    // The session has had no message, so the switch is held in the window
    // (ADR-0086): it shows as it is clicked and waits for no agent's probe.
    await openCode.click();
    await expect(openCode).toBeChecked({ timeout: 1_000 });
    await expect(openCode).toBeEnabled({ timeout: SLOW_SECONDS * 1_000 });
    expect(enabledRunners(sandbox)).toEqual(['claude-code']);

    await openCode.click();
    await expect(openCode).not.toBeChecked({ timeout: 1_000 });
    await expect(openCode).toBeEnabled({ timeout: SLOW_SECONDS * 1_000 });

    await openCode.click();
    await expect(openCode).toBeChecked({ timeout: 1_000 });
    await expect(openCode).toBeEnabled({ timeout: SLOW_SECONDS * 1_000 });
    await expect(settings.locator('.settings-error')).toHaveCount(0);
    expect(enabledRunners(sandbox)).toEqual(['claude-code']);

    // The first message starts the session with the held switch, and the default follows it.
    const editor = page.getByRole('main', { name: 'Centre' });
    await editor.getByRole('tab', { name: /Planner/ }).click();
    const composer = editor.getByRole('textbox', { name: 'Message the planner' });
    await composer.fill(GOAL);
    await composer.press('Enter');
    await expect.poll(() => savedSessions(sandbox.repo).map((text) => (JSON.parse(text) as { plan?: { enabledRunners?: unknown } }).plan?.enabledRunners), { timeout: 60_000 })
      .toEqual([['claude-code', 'opencode']]);
    await expect.poll(() => enabledRunners(sandbox), { timeout: 30_000 }).toEqual(['claude-code', 'opencode']);
  } finally {
    await closeApp(app);
    mock?.kill();
    await untilListening(daemonPort, false);
    removeSandbox(sandbox);
  }
});

// Opened while the app's own startup detection is still asking the slow agent:
// a user who saved a planner (`ordewell planner`, `/planner`) has nothing that
// detection could change, so the page does not wait it out. The pick is in
// `~/.ordewell/.env`, not the app's environment: a Dock launch has none.
// eslint-disable-next-line no-empty-pattern
test('Settings opens at once during the startup detection when a planner is saved', async ({}) => {
  const sandbox = makeSandbox('ordewell-desktop-settings-startup-');
  const daemonPort = await freePort();
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    const env = appEnv(sandbox, daemonPort, 0, { noProvider: true });
    expect(env.AI_PROVIDER).toBeUndefined();
    fs.mkdirSync(path.join(sandbox.home, '.ordewell'), { recursive: true });
    fs.writeFileSync(path.join(sandbox.home, '.ordewell', '.env'), 'AI_PROVIDER=claude-code\n', { mode: 0o600 });
    slowOpenCode(env);
    app = await launchApp(sandbox, env);
    const page = await openFolder(app, await app.firstWindow(), sandbox.repo);

    const opened = Date.now();
    await page.getByRole('navigation', { name: 'Views' }).getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('.settings-view');
    await expect(settings.getByRole('heading', { name: 'Run', exact: true })).toBeVisible({ timeout: (SLOW_SECONDS - 2) * 1_000 });
    expect(Date.now() - opened).toBeLessThan((SLOW_SECONDS - 2) * 1_000);
  } finally {
    await closeApp(app);
    await untilListening(daemonPort, false);
    removeSandbox(sandbox);
  }
});

// The whole path of the OpenTelemetry export: the fields, the app's own daemon and a receiver on this machine.
// eslint-disable-next-line no-empty-pattern
test('Settings sets the OpenTelemetry export up by hand and tests it against a local receiver', async ({}) => {
  const sandbox = makeSandbox('ordewell-desktop-settings-telemetry-');
  const daemonPort = await freePort();
  const requests: Array<{ url?: string; authorization?: string }> = [];
  const receiver = http.createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    request.resume();
    // An empty protobuf message is an OTLP success.
    request.on('end', () => response.writeHead(200, { 'content-type': 'application/x-protobuf' }).end());
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const receiverPort = (receiver.address() as AddressInfo).port;
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    app = await launchApp(sandbox, appEnv(sandbox, daemonPort, 0, { noProvider: true }));
    const page = await openFolder(app, await app.firstWindow(), sandbox.repo);
    await page.getByRole('navigation', { name: 'Views' }).getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Advanced', exact: true }).click();
    const section = page.getByRole('group', { name: 'OpenTelemetry export' });
    await section.getByRole('checkbox', { name: /Export traces, metrics and logs/ }).check();

    const shared = section.getByRole('group', { name: 'Shared endpoint' });
    await shared.getByRole('textbox', { name: 'Port' }).fill(String(receiverPort));
    await shared.getByRole('textbox', { name: 'Port' }).press('Enter');
    await shared.getByRole('combobox', { name: 'Authentication' }).selectOption('bearer');
    await shared.getByLabel('Shared Token', { exact: true }).fill('e2e-token');
    await shared.getByRole('button', { name: 'Save Shared Token' }).click();
    await expect(shared.getByText('Saved', { exact: true })).toBeVisible();
    for (const name of ['Traces', 'Metrics', 'Logs']) {
      await section.getByRole('checkbox', { name, exact: true }).check();
    }
    await expect(section.getByText(`http://127.0.0.1:${receiverPort}/v1/metrics`)).toBeVisible();

    await section.getByRole('button', { name: 'Test', exact: true }).click();
    const results = section.getByRole('list', { name: 'Test results' }).getByRole('listitem');
    await expect(results).toHaveText(['Traces: Accepted', 'Metrics: Accepted', 'Logs: Accepted'], { timeout: 30_000 });
    expect(requests.map((request) => request.url).sort()).toEqual(['/v1/logs', '/v1/metrics', '/v1/traces']);
    expect(requests.every((request) => request.authorization === 'Bearer e2e-token')).toBe(true);
    const saved = JSON.parse(fs.readFileSync(path.join(sandbox.home, '.ordewell', 'settings.json'), 'utf8')) as { telemetry?: { enabled?: boolean } };
    expect(saved.telemetry?.enabled).toBe(true);
    expect(JSON.stringify(saved)).not.toContain('e2e-token');
  } finally {
    await closeApp(app);
    receiver.close();
    await untilListening(daemonPort, false);
    removeSandbox(sandbox);
  }
});
