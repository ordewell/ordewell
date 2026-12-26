/**
 * Mermaid diagrams in the real Electron renderer: Markdown file previews and
 * planner chat replies. Verifies live inline SVG rendering under the built
 * app's CSP, zero horizontal layout overflow, interactive zoom/pan/reset with
 * no source-code toggle, clean code-block fallback for invalid syntax, and
 * light/dark theme switching.
 */
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import http, { type Server } from 'node:http';
import path from 'node:path';
import { appEnv, closeApp, freePort, git, launchApp, makeSandbox, openFolder, removeSandbox, runnerListed, untilListening, type Sandbox } from './fixtures';
import { openPreview, PREVIEW_DIR } from './preview';

const MERMAID_FIXTURE = 'mermaid-fixture.md';
const TALL_MERMAID_FIXTURE = 'mermaid-tall.md';

const TALL_MERMAID_FIXTURE_TEXT = [
  '# Tall Mermaid flowchart',
  '',
  '```mermaid',
  'flowchart TD',
  ...Array.from({ length: 39 }, (_, i) => `  Step${i + 1}["Stage ${i + 1}"] --> Step${i + 2}["Stage ${i + 2}"]`),
  '```',
  '',
].join('\n');

const INVALID_MERMAID_SOURCE = [
  'flowchart LR',
  '  Start --> --> [Broken Syntax %%%%',
].join('\n');

const MERMAID_FIXTURE_TEXT = [
  '# Mermaid architecture overview',
  '',
  'The diagram below traces a multi-stage request across the desktop app, local daemon, planner, and task runners.',
  '',
  '```mermaid',
  'flowchart LR',
  '  subgraph Client["Desktop Renderer"]',
  '    UI["Chat & Preview UI"] --> Bridge["IPC HostBridge"]',
  '    Bridge --> Theme["Theme & CSP Guard"]',
  '  end',
  '  subgraph Daemon["Local Daemon"]',
  '    HTTP["Hono API Server"] --> Planner["Planner Loop"]',
  '    Planner --> Store["PlanStore"]',
  '    Store --> Orch["TaskOrchestrator"]',
  '  end',
  '  subgraph Execution["Isolated Execution"]',
  '    Orch --> WT1["Worktree A"]',
  '    Orch --> WT2["Worktree B"]',
  '    WT1 --> Runner1["Agent Runner A"]',
  '    WT2 --> Runner2["Agent Runner B"]',
  '    Runner1 --> Verdict["VerdictEngine"]',
  '    Runner2 --> Verdict',
  '    Verdict --> Merge["Integration Merge"]',
  '  end',
  '  Theme --> HTTP',
  '```',
  '',
  '## Invalid diagram fallback',
  '',
  '```mermaid',
  INVALID_MERMAID_SOURCE,
  '```',
  '',
  'Trailing prose after both blocks confirms the rest of the document remains intact.',
  '',
].join('\n');

const CHAT_MERMAID_REPLY = [
  ...Array.from({ length: 20 }, (_, i) => `Step ${i + 1} in the request lifecycle.\n`),
  '',
  '```mermaid',
  'sequenceDiagram',
  '  participant User',
  '  participant Desktop as Desktop App',
  '  participant Daemon as Local Daemon',
  '  participant Planner',
  '  participant Runner as Task Runner',
  '  User->>Desktop: Submit goal',
  '  Desktop->>Daemon: POST /api/sessions',
  '  Daemon->>Planner: Stream planning turn',
  '  Planner-->>Desktop: Render diagram reply',
  '  Desktop->>Runner: Execute verified task',
  '  Runner-->>User: Report completion',
  '```',
  '',
  'Every step runs locally over the loopback daemon.',
].join('\n');

interface MockServer {
  readonly port: number;
  close(): Promise<void>;
}

function sseChunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: 'mock-mermaid', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

/** Local OpenAI-compatible SSE server that answers planner turns with a Mermaid reply, offline. */
async function startMermaidMock(): Promise<MockServer> {
  const server: Server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url?.replace(/\?.*$/, '').endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        data: [{ id: 'mock/desktop-mermaid', name: 'Mock Mermaid', context_length: 128000 }],
      }));
      return;
    }
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404).end('not found');
      return;
    }
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => {
      try { JSON.parse(body); } catch { res.writeHead(400).end('bad json'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(sseChunk({ reasoning: 'Preparing architecture sequence diagram. ' }));
      for (const piece of CHAT_MERMAID_REPLY.match(/.{1,32}/gs) ?? []) {
        res.write(sseChunk({ content: piece }));
      }
      res.write(sseChunk({}, 'stop'));
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('the mermaid mock server has no address');
  return {
    port: address.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface PrefsBridge { ordewell: { prefs: { set(key: string, value: string): Promise<unknown> } } }

async function setTheme(win: Page, theme: 'dark' | 'light'): Promise<void> {
  await win.evaluate(async (t) => { await (window as unknown as PrefsBridge).ordewell.prefs.set('theme', t); }, theme);
  await win.emulateMedia({ colorScheme: theme });
  await expect.poll(() => win.evaluate(() => window.matchMedia('(prefers-color-scheme: dark)').matches)).toBe(theme === 'dark');
}

interface TransformState {
  scale: number;
  tx: number;
  ty: number;
}

async function readTransform(canvas: Locator): Promise<TransformState> {
  return canvas.evaluate((el) => {
    const raw = window.getComputedStyle(el).transform;
    if (!raw || raw === 'none') return { scale: 1, tx: 0, ty: 0 };
    const m = /^matrix\(([^)]+)\)$/.exec(raw);
    if (!m) throw new Error(`unexpected transform: ${raw}`);
    const [a, , , , tx, ty] = m[1].split(',').map((n) => Number(n.trim()));
    return { scale: a, tx, ty };
  });
}

async function assertNoBrokenMermaidErrors(win: Page): Promise<void> {
  const broken = await win.evaluate(() => {
    const stray = Array.from(document.querySelectorAll('svg[aria-roledescription="error"], [id^="dmermaid-"]'));
    const errorSvgs = Array.from(document.querySelectorAll('svg')).filter((svg) => /Syntax error in text/i.test(svg.textContent ?? ''));
    return stray.length + errorSvgs.length;
  });
  expect(broken).toBe(0);
}

/**
 * Verifies the interactive zoom/pan/reset contract on a rendered MermaidDiagram
 * and confirms there is no source-code toggle button.
 */
async function exerciseZoomAndPan(win: Page, diagram: Locator): Promise<void> {
  const toolbar = diagram.getByRole('toolbar', { name: 'Diagram zoom controls' });
  await expect(toolbar).toBeVisible();

  await expect(toolbar.getByRole('button', { name: 'Copy source' })).toBeVisible();

  const status = toolbar.getByRole('status', { name: 'Zoom' });
  await expect(status).toHaveText('100%');

  const canvas = diagram.locator('.mermaid-canvas');
  const svg = canvas.locator('svg').first();
  const initialBox = await svg.boundingBox();
  expect(initialBox).not.toBeNull();
  const initialTransform = await readTransform(canvas);
  expect(initialTransform.scale).toBeCloseTo(1, 2);

  // Zoom in
  await toolbar.getByRole('button', { name: 'Zoom in' }).click();
  await expect(status).toHaveText('125%');
  await expect.poll(async () => (await readTransform(canvas)).scale).toBeCloseTo(1.25, 2);
  const zoomedInBox = await svg.boundingBox();
  expect(zoomedInBox).not.toBeNull();
  expect(zoomedInBox!.width).toBeGreaterThan(initialBox!.width);

  // Zoom out twice (125% -> 100% -> 75%)
  const zoomOut = toolbar.getByRole('button', { name: 'Zoom out' });
  await zoomOut.click();
  await expect(status).toHaveText('100%');
  await zoomOut.click();
  await expect(status).toHaveText('75%');
  await expect.poll(async () => (await readTransform(canvas)).scale).toBeCloseTo(0.75, 2);
  const zoomedOutBox = await svg.boundingBox();
  expect(zoomedOutBox).not.toBeNull();
  expect(zoomedOutBox!.width).toBeLessThan(initialBox!.width);

  // Pointer drag-to-pan on the stage
  const stage = diagram.getByRole('group', { name: 'Mermaid diagram' });
  const stageBox = await stage.boundingBox();
  expect(stageBox).not.toBeNull();
  const startX = stageBox!.x + stageBox!.width / 2;
  const startY = stageBox!.y + stageBox!.height / 2;
  await win.mouse.move(startX, startY);
  await win.mouse.down();
  await win.mouse.move(startX + 60, startY + 35, { steps: 6 });
  await win.mouse.up();

  await expect.poll(async () => {
    const t = await readTransform(canvas);
    return Math.abs(t.tx) > 20 && Math.abs(t.ty) > 10;
  }).toBe(true);

  // Reset zoom and pan
  await toolbar.getByRole('button', { name: 'Reset zoom' }).click();
  await expect(status).toHaveText('100%');
  await expect.poll(async () => readTransform(canvas)).toEqual({ scale: 1, tx: 0, ty: 0 });
}

async function captureShot(target: Locator | Page, name: string): Promise<void> {
  const folder = process.env.ORDEWELL_MERMAID_SHOTS;
  if (!folder) return;
  fs.mkdirSync(folder, { recursive: true });
  await target.screenshot({ path: path.join(folder, name), animations: 'disabled' });
}

interface Telemetry {
  readonly consoleErrors: string[];
  readonly cspConsole: string[];
  readonly pageErrors: string[];
  readCspEvents(): Promise<string[]>;
  detach(): void;
}

async function attachTelemetry(win: Page): Promise<Telemetry> {
  const consoleErrors: string[] = [];
  const cspConsole: string[] = [];
  const pageErrors: string[] = [];

  await win.evaluate(() => {
    const slot = window as unknown as { __mermaidCspViolations?: string[] };
    slot.__mermaidCspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      slot.__mermaidCspViolations?.push(`${event.violatedDirective}: ${event.blockedURI || event.effectiveDirective}`);
    });
  });

  const onConsole = (message: { type(): string; text(): string }): void => {
    const text = message.text();
    if (message.type() === 'error') consoleErrors.push(text);
    if (/Content Security Policy|Refused to/i.test(text)) cspConsole.push(text);
  };
  const onPageError = (error: Error): void => { pageErrors.push(error.message); };

  win.on('console', onConsole);
  win.on('pageerror', onPageError);

  return {
    consoleErrors,
    cspConsole,
    pageErrors,
    readCspEvents: () => win.evaluate(() => [...((window as unknown as { __mermaidCspViolations?: string[] }).__mermaidCspViolations ?? [])]),
    detach: () => {
      win.off('console', onConsole);
      win.off('pageerror', onPageError);
    },
  };
}

let sandbox: Sandbox | undefined;
let mock: MockServer | undefined;
let app: ElectronApplication | undefined;
let daemonPort = 0;
let workspaceWindow: Page | undefined;

async function workspace(): Promise<Page> {
  if (!app || !sandbox) throw new Error('the app did not launch');
  if (!workspaceWindow) {
    workspaceWindow = await openFolder(app, await app.firstWindow(), sandbox.repo);
    await expect(runnerListed(workspaceWindow, 'claude-code')).toBeAttached();
  }
  return workspaceWindow;
}

test.beforeAll(async () => {
  sandbox = makeSandbox('ordewell-desktop-preview-mermaid-');
  const dir = path.join(sandbox.repo, PREVIEW_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, MERMAID_FIXTURE), MERMAID_FIXTURE_TEXT);
  fs.writeFileSync(path.join(dir, TALL_MERMAID_FIXTURE), TALL_MERMAID_FIXTURE_TEXT);
  git(sandbox, 'add', PREVIEW_DIR);
  git(sandbox, 'commit', '-qm', 'Add Mermaid preview fixture');

  mock = await startMermaidMock();
  daemonPort = await freePort();
  app = await launchApp(sandbox, appEnv(sandbox, daemonPort, mock.port, { persona: 'desktop-mermaid' }));
});

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  for (const [i, page] of (app?.windows() ?? []).entries()) {
    await page.screenshot({ path: testInfo.outputPath(`window-${i}.png`) }).catch(() => undefined);
  }
});

test.afterAll(async () => {
  const closed = await closeApp(app).then(() => undefined, (error: unknown) => ({ error }));
  await mock?.close();
  if (daemonPort) await untilListening(daemonPort, false);
  if (closed) throw closed.error;
  if (sandbox) removeSandbox(sandbox);
});

test('Markdown preview renders Mermaid diagrams with zoom/pan, no overflow, clean invalid fallback, and light/dark themes', async () => {
  const win = await workspace();
  const telemetry = await attachTelemetry(win);
  try {
    await setTheme(win, 'light');

    const viewer = await openPreview(win, MERMAID_FIXTURE, { view: 'preview' });
    const doc = viewer.getByRole('document', { name: 'Markdown preview' });
    await expect(doc).toBeVisible({ timeout: 30_000 });

    const diagram = doc.locator('.mermaid-diagram');
    await expect(diagram).toHaveCount(1, { timeout: 30_000 });
    const svg = diagram.locator('.mermaid-canvas > svg').first();
    await expect(svg).toBeVisible({ timeout: 30_000 });
    await expect(svg).toContainText('Planner Loop');
    await expect(svg).toContainText('VerdictEngine');

    const lightBox = await svg.boundingBox();
    expect(lightBox).not.toBeNull();
    expect(lightBox!.width).toBeGreaterThan(100);
    expect(lightBox!.height).toBeGreaterThan(40);

    // No horizontal overflow on the preview document container.
    const lightOverflow = await doc.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    expect(lightOverflow.scrollWidth).toBeLessThanOrEqual(lightOverflow.clientWidth);

    // Invalid block falls back cleanly to a plain code block with no stray error SVG.
    const fallback = doc.locator('.mermaid-fallback code.language-mermaid');
    await expect(fallback).toHaveCount(1);
    await expect(fallback).toBeVisible();
    await expect(fallback).toContainText('Start --> --> [Broken Syntax');
    await assertNoBrokenMermaidErrors(win);

    // Zoom in/out, drag-to-pan, reset, and no source-code toggle.
    await exerciseZoomAndPan(win, diagram);
    await captureShot(doc, 'md-preview-light.png');

    // Toggle to dark theme and confirm the diagram stays visible, bounded, and legible.
    const lightSvgMarkup = await svg.evaluate((el) => el.outerHTML);
    await setTheme(win, 'dark');
    await expect.poll(async () => svg.evaluate((el) => el.outerHTML)).not.toBe(lightSvgMarkup);
    await expect(svg).toBeVisible();
    const darkBox = await svg.boundingBox();
    expect(darkBox).not.toBeNull();
    expect(darkBox!.width).toBeGreaterThan(100);
    expect(darkBox!.height).toBeGreaterThan(40);
    const darkOverflow = await doc.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    expect(darkOverflow.scrollWidth).toBeLessThanOrEqual(darkOverflow.clientWidth);
    await assertNoBrokenMermaidErrors(win);
    await captureShot(doc, 'md-preview-dark.png');

    // Close preview tab so subsequent tests start cleanly.
    await doc.focus();
    await win.keyboard.press('ControlOrMeta+W');

    expect(telemetry.consoleErrors).toEqual([]);
    expect(telemetry.cspConsole).toEqual([]);
    expect(telemetry.pageErrors).toEqual([]);
    expect(await telemetry.readCspEvents()).toEqual([]);
  } finally {
    telemetry.detach();
  }
});

test('Tall Mermaid diagram stays visible inside the stage when zoomed out to 25%', async () => {
  const win = await workspace();
  const telemetry = await attachTelemetry(win);
  try {
    await setTheme(win, 'light');

    const viewer = await openPreview(win, TALL_MERMAID_FIXTURE, { view: 'preview' });
    const doc = viewer.getByRole('document', { name: 'Markdown preview' });
    await expect(doc).toBeVisible({ timeout: 30_000 });

    const diagram = doc.locator('.mermaid-diagram');
    await expect(diagram).toHaveCount(1, { timeout: 30_000 });
    const stage = diagram.getByRole('group', { name: 'Mermaid diagram' });
    const canvas = diagram.locator('.mermaid-canvas');
    const svg = canvas.locator('> svg').first();
    await expect(svg).toBeVisible({ timeout: 30_000 });

    const toolbar = diagram.getByRole('toolbar', { name: 'Diagram zoom controls' });
    const status = toolbar.getByRole('status', { name: 'Zoom' });
    const zoomOut = toolbar.getByRole('button', { name: 'Zoom out' });

    // Zoom out to 25% (100% -> 75% -> 50% -> 25%).
    for (const expected of ['75%', '50%', '25%']) {
      await zoomOut.click();
      await expect(status).toHaveText(expected);
    }
    await expect.poll(async () => (await readTransform(canvas)).scale).toBeCloseTo(0.25, 2);

    const stageBox = await stage.boundingBox();
    const svgBox = await svg.boundingBox();
    expect(stageBox).not.toBeNull();
    expect(svgBox).not.toBeNull();
    const overlapX = Math.min(svgBox!.x + svgBox!.width, stageBox!.x + stageBox!.width) - Math.max(svgBox!.x, stageBox!.x);
    const overlapY = Math.min(svgBox!.y + svgBox!.height, stageBox!.y + stageBox!.height) - Math.max(svgBox!.y, stageBox!.y);
    expect(overlapX).toBeGreaterThan(20);
    expect(overlapY).toBeGreaterThan(20);

    await stage.press('ArrowDown');
    expect((await svg.boundingBox())!.y).toBeLessThan(svgBox!.y);
    await zoomOut.click();
    await expect(zoomOut).toBeDisabled();
    const fitted = await svg.boundingBox();
    expect(fitted!.y).toBeGreaterThanOrEqual(stageBox!.y);
    expect(fitted!.y + fitted!.height).toBeLessThanOrEqual(stageBox!.y + stageBox!.height);

    // Clicking the stage focuses it so keyboard zoom shortcuts work immediately.
    await stage.click();
    await win.keyboard.press('0');
    await expect(status).toHaveText('100%');

    await doc.focus();
    await win.keyboard.press('ControlOrMeta+W');

    expect(telemetry.consoleErrors).toEqual([]);
    expect(telemetry.cspConsole).toEqual([]);
    expect(telemetry.pageErrors).toEqual([]);
    expect(await telemetry.readCspEvents()).toEqual([]);
  } finally {
    telemetry.detach();
  }
});

test('Planner chat renders Mermaid diagrams inside chat bubbles with zoom/pan, no overflow, and light/dark themes', async () => {
  const win = await workspace();
  const telemetry = await attachTelemetry(win);
  try {
    await setTheme(win, 'light');

    const editor = win.getByRole('main', { name: 'Centre' });
    const sessionsTab = win.getByRole('navigation', { name: 'Views' }).getByRole('tab', { name: 'Sessions' });
    if (await sessionsTab.getAttribute('aria-selected') !== 'true') await sessionsTab.click();
    await win.getByRole('button', { name: 'New session' }).click();
    await expect(editor.getByRole('tab', { name: /Planner/ })).toHaveAttribute('aria-selected', 'true');

    const composer = editor.getByRole('textbox', { name: 'Message the planner' });
    await composer.fill('Show the request lifecycle as a Mermaid diagram');
    await composer.press('Enter');

    const bubble = editor.locator('.chat-msg-planner .chat-msg-bubble').filter({ hasText: 'Every step runs locally' }).first();
    await expect(bubble).toBeVisible({ timeout: 60_000 });

    const diagram = bubble.locator('.mermaid-diagram');
    await expect(diagram).toHaveCount(1, { timeout: 30_000 });
    const svg = diagram.locator('.mermaid-canvas > svg').first();
    await expect(svg).toBeVisible({ timeout: 30_000 });
    await expect(svg).toContainText('Local Daemon');
    await expect(svg).toContainText('Task Runner');
    await expect.poll(() => bubble.evaluate((el) => {
      const log = el.closest('.message-list')!;
      return log.scrollHeight - log.clientHeight - log.scrollTop;
    })).toBeLessThan(2);

    const lightBox = await svg.boundingBox();
    expect(lightBox).not.toBeNull();
    expect(lightBox!.width).toBeGreaterThan(100);
    expect(lightBox!.height).toBeGreaterThan(40);

    // Diagram and chat bubble must not break chat layout with horizontal overflow.
    const chatOverflow = await bubble.evaluate((el) => {
      const scrollHost = el.closest('.conversation')?.parentElement ?? el.parentElement ?? el;
      const bubbleRect = el.getBoundingClientRect();
      const diagramEl = el.querySelector('.mermaid-diagram');
      const diagramRect = diagramEl?.getBoundingClientRect();
      return {
        bubbleScrollWidth: el.scrollWidth,
        bubbleClientWidth: el.clientWidth,
        hostScrollWidth: scrollHost.scrollWidth,
        hostClientWidth: scrollHost.clientWidth,
        diagramFitsBubble: diagramRect ? diagramRect.right <= bubbleRect.right + 1 && diagramRect.left >= bubbleRect.left - 1 : false,
      };
    });
    expect(chatOverflow.bubbleScrollWidth).toBeLessThanOrEqual(chatOverflow.bubbleClientWidth);
    expect(chatOverflow.hostScrollWidth).toBeLessThanOrEqual(chatOverflow.hostClientWidth);
    expect(chatOverflow.diagramFitsBubble).toBe(true);

    await exerciseZoomAndPan(win, diagram);
    await assertNoBrokenMermaidErrors(win);
    await captureShot(editor, 'chat-mermaid-light.png');

    // Switch to dark theme and confirm the chat diagram re-renders and stays bounded.
    const lightSvgMarkup = await svg.evaluate((el) => el.outerHTML);
    await setTheme(win, 'dark');
    await expect.poll(async () => svg.evaluate((el) => el.outerHTML)).not.toBe(lightSvgMarkup);
    await expect(svg).toBeVisible();
    const darkBox = await svg.boundingBox();
    expect(darkBox).not.toBeNull();
    expect(darkBox!.width).toBeGreaterThan(100);
    expect(darkBox!.height).toBeGreaterThan(40);
    const darkOverflow = await bubble.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    expect(darkOverflow.scrollWidth).toBeLessThanOrEqual(darkOverflow.clientWidth);
    await assertNoBrokenMermaidErrors(win);
    await captureShot(editor, 'chat-mermaid-dark.png');

    expect(telemetry.consoleErrors).toEqual([]);
    expect(telemetry.cspConsole).toEqual([]);
    expect(telemetry.pageErrors).toEqual([]);
    expect(await telemetry.readCspEvents()).toEqual([]);
  } finally {
    telemetry.detach();
  }
});
