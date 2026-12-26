#!/usr/bin/env node
/**
 * Draws the iPhone app's session page (`npm run build:phone`) at iPhone sizes
 * and writes a contact sheet, so a change can be looked at: jsdom lays nothing
 * out, and would pass a header that fills the screen or a line cut in half.
 *
 *   npm run build:core && npm run build:web && npm run build:phone
 *   node bench/live/webview-phone.mjs [output folder] [--only=320-large] [--tasks=500]     # .scratch/phone-screens
 *
 * It starts an Ordewell of its own in a throwaway home, with the session of
 * webview-phone-session.mjs, and stands where the app's native half does: it
 * answers the page's bridge (packages/ui/src/phone/bridge.ts) with the
 * daemon's own routes and socket. Nothing leaves this machine, and no real
 * session or phone is read. The engine is bench's Chromium, not the phone's
 * WebKit: the layout is the same page's, the system's own controls are not.
 *
 * It also says what it measured: text cut off, anything wider than the screen,
 * what a finger is given to tap, the height of a task's header, and
 * every state the page passed through while a session opened. The run fails on
 * a page error, a page wider than the screen, a Send button pushed off it, or a chat
 * shown before its messages.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePortApart } from '../lib/free-port.mjs';
import { chromium } from './load-playwright.mjs';
import { phoneSession } from './webview-phone-session.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const only = args.find((arg) => arg.startsWith('--only='))?.slice('--only='.length) ?? '';
const OUT = path.resolve(args.find((arg) => !arg.startsWith('--')) ?? path.join(ROOT, '.scratch/phone-screens'));
/** Where tsup.phone.config.ts writes the page, so another build can be drawn beside this one. */
const PAGE = path.resolve(process.env.ORDEWELL_PHONE_OUT ?? path.join(ROOT, 'ios/App/Web'));
const DAEMON = path.join(ROOT, 'packages/web/dist/server/main.js');
const ROUTES = JSON.parse(fs.readFileSync(path.join(ROOT, 'ios/OrdewellKit/Sources/OrdewellKit/Resources/session-routes.json'), 'utf8')).routes;

for (const [file, command] of [[path.join(PAGE, 'session.js'), 'build:phone'], [DAEMON, 'build:web']]) {
  if (!fs.existsSync(file)) {
    console.error(`${path.relative(ROOT, file)} is missing: run \`npm run build:core\`, then \`npm run ${command}\`.`);
    process.exit(1);
  }
}

/** SessionScreen.swift: ui's 13 px is the app's 17 pt, and a person's largest text stops at 1.9 times that. */
const BASE = 17 / 13;
/** What is left of the screen under the status bar and the app's own bar. */
const VARIANTS = [
  { name: '393-light', width: 393, height: 749, scheme: 'light', scale: BASE },
  { name: '393-dark', width: 393, height: 749, scheme: 'dark', scale: BASE },
  { name: '393-large-text', width: 393, height: 749, scheme: 'light', scale: BASE * 1.6 },
  { name: '320-light', width: 320, height: 504, scheme: 'light', scale: BASE },
  { name: '320-dark', width: 320, height: 504, scheme: 'dark', scale: BASE },
  { name: '320-large-text', width: 320, height: 504, scheme: 'dark', scale: BASE * 1.6 },
].filter(({ name }) => name.startsWith(only));
/** The keyboard with its row of words and the bar over it, as an iPhone 17 and the smallest one draw them. */
const keyboardOf = ({ width }) => (width > 320 ? 363 : 300);
/** How long each load of the session is held, so a wait can be seen: a phone's are longer. */
const LOAD_MS = 250;

const session = phoneSession(Date.now(), Number(args.find((arg) => arg.startsWith('--tasks='))?.slice('--tasks='.length) ?? 28));
const { live } = session;

/** A home and a project of its own. Left where it is when done, with its path printed. */
function sandbox() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-phone-screens-')));
  const home = path.join(dir, 'home');
  const project = path.join(dir, 'storefront');
  // Ordewell's own folder, older than the session and with no seal key yet: the daemon opens an unsealed file from after it as the person's own.
  fs.mkdirSync(path.join(home, '.ordewell'), { recursive: true });
  fs.mkdirSync(path.join(project, '.ordewell/sessions'), { recursive: true });
  for (const [name, description] of [['release-notes', 'Write what changed for the people who use the shop, in plain words'], ['stock-check', 'Compare what the shop says it has with what is there']]) {
    fs.mkdirSync(path.join(project, '.ordewell/skills', name), { recursive: true });
    fs.writeFileSync(path.join(project, '.ordewell/skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nDo it.\n`);
  }
  execFileSync('git', ['init', '-q'], { cwd: project, env: { ...process.env, HOME: home } });
  fs.writeFileSync(path.join(project, '.ordewell/sessions', `2026-01-01T00-00-00_upload_${session.id.slice(8, 16)}.json`), JSON.stringify(session.saved));
  return { dir, home, project };
}

/** Only what names no account, key, planner or relay goes on to the daemon, and no real agent is on its PATH. */
async function startDaemon({ dir, home, project }) {
  const port = await freePortApart([]);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  // The daemon looks past PATH in the usual install folders: a stub of each name is found first, and is no agent.
  for (const agent of ['claude', 'codex', 'opencode', 'pi', 'copilot']) fs.writeFileSync(path.join(bin, agent), '#!/bin/sh\nexit 127\n', { mode: 0o755 });
  const child = spawn(process.execPath, [DAEMON, '--port', String(port)], {
    cwd: project, stdio: ['ignore', fs.openSync(path.join(dir, 'daemon.log'), 'w'), 'inherit'],
    env: { HOME: home, USERPROFILE: home, TMPDIR: os.tmpdir(), SHELL: '/bin/sh', PATH: [bin, '/usr/bin', '/bin'].join(path.delimiter), ORDEWELL_NO_VERSION_CHECK: '1', ORDEWELL_NO_FEEDBACK_NOTICE: '1' },
  });
  const origin = `http://127.0.0.1:${port}`;
  const tokens = () => fs.readdirSync(home, { recursive: true }).map(String).find((file) => /token/.test(path.basename(file)) && file.includes(String(port)));
  for (let i = 0; i < 150; i++) {
    const file = tokens();
    if (file) {
      const token = fs.readFileSync(path.join(home, file), 'utf8').trim();
      const up = await fetch(`${origin}/api/workspaces`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.ok, () => false);
      if (up) return { origin, token, stop: () => child.kill() };
    }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  child.kill();
  throw new Error(`the daemon did not start: see ${path.join(dir, 'daemon.log')}`);
}

/** What the live run knows of the session, over what the daemon read from its file. */
function withLive(route, params, body) {
  if (route === 'sessions.load' && body.plan) {
    return { ...body, plan: { ...body.plan, status: 'running', tasks: live.tasks }, run: { ...body.run, ...live.run } };
  }
  if (route === 'settings.get') return { ...body, ...live.settings };
  if (route === 'runners.list') return { ...body, runners: live.runners };
  if (route === 'models.list') return { ...body, modelsByRunner: live.modelsByRunner };
  if (route === 'children.list') return { children: live.children };
  if (route === 'children.get') return live.childPlans[params.childId];
  if (route === 'children.tree') return live.tree;
  if (route === 'children.taskDiff') return { available: true, text: '[repo .] src/import/form.tsx: +48 -12\n[repo .] src/import/fields.tsx: +96 -0' };
  if (route === 'sessions.taskLog' || route === 'children.taskLog') return { attempts: live.attempts(params.taskId) };
  if (route === 'sessions.taskLogAttempt' || route === 'children.taskLogAttempt') return live.log(Number(params.attempt));
  return body;
}

/** The app's native half for one page: the messages of packages/ui/src/phone/bridge.ts, answered from the daemon. */
function nativeHalf(page, daemon, project, scale) {
  const titles = [];
  const streams = new Map();
  const tell = (name, ...values) => page.evaluate(([fn, args]) => { window.ordewellPhone[fn](...args); }, [name, values]).catch(() => undefined);
  const call = async ({ route, params = {}, body }) => {
    const row = ROUTES[route];
    if (!row || row.screen !== 'session') throw new Error(`the app refuses ${route}`);
    const url = new URL(row.path.replace(/:([A-Za-z]+)/g, (_, name) => encodeURIComponent(params[name] ?? '')), daemon.origin);
    for (const name of row.query ?? []) {
      // What is laid over an answer below is laid over a whole session's: this computer is one that knows no parts.
      if (['part', 'since', 'after'].includes(name)) continue;
      const value = name === 'workspace' ? project : params[name];
      if (value !== undefined) url.searchParams.set(name, value);
    }
    const answer = await fetch(url, { method: row.method, headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' }, ...(body !== undefined ? { body } : {}) });
    const text = await answer.text();
    if (route === 'sessions.load') await new Promise((resolve) => { setTimeout(resolve, LOAD_MS); });
    const laid = withLive(route, params, answer.ok ? JSON.parse(text) : {});
    // A log or a child plan is only ever ours: the daemon has none.
    if (answer.ok || route.startsWith('children.') || route.startsWith('sessions.taskLog')) return { status: 200, body: JSON.stringify(laid) };
    return { status: answer.status, body: text };
  };
  const follow = ({ stream, child }) => {
    if (child !== undefined) { void tell('frame', stream, JSON.stringify({ type: 'connected', sessionId: child })); return; }
    const socket = new WebSocket(`${daemon.origin.replace('http', 'ws')}/ws/session/${session.id}?workspace=${encodeURIComponent(project)}`, { headers: { Authorization: `Bearer ${daemon.token}` } });
    streams.set(stream, socket);
    socket.onmessage = ({ data }) => {
      const frame = JSON.parse(String(data));
      if (frame.type === 'account_limits' || frame.type === 'child_tree') return;
      void tell('frame', stream, JSON.stringify(frame.type === 'run_snapshot' ? { ...frame, view: { ...frame.view, ...live.run } } : frame));
      if (frame.type !== 'connected') return;
      void tell('frame', stream, JSON.stringify({ type: 'child_tree', sessionId: session.id, children: live.children }));
      void tell('frame', stream, JSON.stringify({ type: 'account_limits', sessionId: session.id, limits: live.limits, stream: 'drawn', revision: 1 }));
    };
    socket.onclose = ({ code, reason }) => { if (streams.delete(stream)) void tell('closed', stream, code, reason); };
  };
  const answer = async (message) => {
    switch (message.type) {
      case 'ready': return { sessionId: session.id, workspace: project, connected: true, scale };
      case 'call': return call(message);
      case 'follow': follow(message); return null;
      case 'unfollow': { const socket = streams.get(message.stream); streams.delete(message.stream); socket?.close(); return null; }
      case 'screen': titles.push(message.title ?? null); return null;
      default: return null;
    }
  };
  return { titles, answer, tell, close: () => { for (const socket of streams.values()) socket.close(); streams.clear(); } };
}

/** Every state the page is in while a session opens, one entry each time it changes, as a person would see it. */
function watchOpening() {
  const seen = [];
  const shows = (element) => Boolean(element) && element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const look = () => {
    const chat = document.querySelector('#view-chat');
    const now = [
      [...document.querySelectorAll('.ow-loading')].some(shows) && 'loading sign',
      shows(chat?.querySelector('.message-list')) && (chat.querySelector('.chat-msg') ? 'chat' : 'EMPTY CHAT'),
      shows(document.querySelector('#view-needs')) && 'needs you',
    ].filter(Boolean).join(' + ') || 'blank';
    if (seen.at(-1) !== now) seen.push(now);
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
  window.opening = seen;
}

/** What a person cannot read or hit on the screen as it is drawn, in points. */
function measure(scale) {
  const problems = new Set();
  const visible = (e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !e.closest('.visually-hidden, [aria-hidden="true"]');
  const name = (e) => `${e.tagName.toLowerCase()}.${String(e.className?.baseVal ?? e.className).trim().split(/\s+/).join('.')}`;
  if (document.documentElement.scrollWidth > window.innerWidth + 1) problems.add(`WIDER THAN THE SCREEN: ${document.documentElement.scrollWidth} px in ${window.innerWidth}`);
  for (const e of document.querySelectorAll('.phone *')) {
    if (!visible(e) || e.clientWidth === 0) continue;
    const style = getComputedStyle(e);
    const text = (e.textContent ?? '').trim();
    if (text && e.scrollWidth > e.clientWidth + 1 && style.overflowX !== 'visible' && !['auto', 'scroll'].includes(style.overflowX)) {
      const { right, bottom } = e.getBoundingClientRect();
      const past = [...e.querySelectorAll('*')].filter((inner) => {
        const at = inner.getBoundingClientRect();
        // One wholly below the edge is left out on purpose, not cut through.
        return visible(inner) && (inner.textContent ?? '').trim() && at.right > right + 1 && at.top < bottom - 1;
      }).at(-1);
      // What runs past it and is drawn by nothing, as a finger's reach is, cuts no text.
      if (past || style.textOverflow === 'ellipsis') problems.add(`cut off: ${name(past ?? e)} "${((past ?? e).textContent ?? '').trim().slice(0, 50)}"`);
    }
    if (!e.matches('button, summary, select, textarea, [role="tab"]')) continue;
    // What a finger gets: the control, or the pseudo-element that reaches past it.
    const box = e.getBoundingClientRect();
    const reach = getComputedStyle(e, '::after');
    const past = reach.position === 'absolute' && reach.content !== 'none' ? Math.max(0, -parseFloat(reach.top)) + Math.max(0, -parseFloat(reach.bottom)) : 0;
    const height = (box.height + past) * scale;
    if (height < 43.5) problems.add(`small to tap: ${name(e)} "${text.slice(0, 30)}" ${Math.round(height)} pt`);
  }
  for (const composer of document.querySelectorAll('.send-btn')) {
    const { right, bottom } = composer.getBoundingClientRect();
    if (visible(composer) && (bottom > window.innerHeight || right > window.innerWidth)) problems.add('OFF THE SCREEN: the button that sends');
  }
  const head = document.querySelector('.phone-task-head');
  return { problems: [...problems], head: head && visible(head) ? Math.round(head.getBoundingClientRect().height * scale) : null };
}

const box = sandbox();
fs.mkdirSync(OUT, { recursive: true });
console.log(`home and project: ${box.dir}`);
const daemon = await startDaemon(box);
const browser = await chromium.launch();
const failures = [];
const sheet = [];

const HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Session</title><link rel="stylesheet" href="session.css"></head><body><div id="root"></div></body></html>';

async function draw(variant) {
  const context = await browser.newContext({ viewport: { width: variant.width, height: variant.height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: variant.scheme, reducedMotion: 'reduce' });
  context.setDefaultTimeout(6_000);
  const page = await context.newPage();
  page.on('pageerror', (error) => failures.push(`${variant.name}: ${error.message}`));
  const app = nativeHalf(page, daemon, box.project, variant.scale);
  // Everything the page may load is answered here; nothing else is let out.
  await context.route('**/*', (route) => {
    const { pathname, hostname } = new URL(route.request().url());
    if (hostname !== 'phone.invalid') return route.abort();
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: HTML });
    if (pathname === '/session.css') return route.fulfill({ contentType: 'text/css', body: fs.readFileSync(path.join(PAGE, 'session.css')) });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.exposeFunction('toApp', app.answer);
  await page.addInitScript(() => { window.webkit = { messageHandlers: { ordewell: { postMessage: (message) => window.toApp(message) } } }; });
  await page.goto('http://phone.invalid/');
  await page.evaluate(watchOpening);
  await page.addScriptTag({ path: path.join(PAGE, 'session.js') });

  const settled = () => page.waitForTimeout(120);
  const shoot = async (label) => {
    await settled();
    const file = `${variant.name}-${label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`;
    await page.screenshot({ path: path.join(OUT, file) });
    const { problems, head } = await page.evaluate(measure, variant.scale);
    const title = app.titles.at(-1) ?? null;
    sheet.push({ variant, label, file, title });
    console.log(`${variant.name} · ${label}${head === null ? '' : ` · task header ${head} pt`}`);
    for (const problem of problems) {
      console.log(`    ${problem}`);
      if (/^(WIDER|OFF)/.test(problem)) failures.push(`${variant.name} · ${label}: ${problem}`);
    }
  };
  const tab = (name) => page.getByRole('tab', { name }).tap();
  const usage = () => page.locator('.touch-usage-line:visible, .usage-line:visible').first();
  /** A tap where there is one to make: an older page is drawn too, for a picture of before. */
  const tapIf = async (locator) => { if (await locator.count() > 0 && await locator.first().isVisible()) { await locator.first().tap(); return true; } return false; };

  await page.waitForTimeout(LOAD_MS / 2);
  await shoot('Opening');
  await page.locator('.chat-msg').first().waitFor({ state: 'attached' });
  await settled();
  const opening = await page.evaluate(() => window.opening);
  console.log(`${variant.name} · opened: ${opening.join(' → ')}`);
  if (opening.includes('EMPTY CHAT')) failures.push(`${variant.name}: an empty chat was shown before the messages`);
  await shoot('Needs you');
  await tab(/^Chat/);
  // The account's limits come once the planner is known, a moment after the messages.
  await page.locator('#view-chat').getByText(/limit \d|Weekly/).first().waitFor({ timeout: 3_000 }).catch(() => undefined);
  await shoot('Chat');
  await usage().tap();
  await shoot('Usage');
  await usage().tap();
  await page.locator('.decision-record-summary').tap();
  await shoot('Decision record');
  await page.locator('.decision-record-summary').tap();
  // With the height the keyboard leaves, which the app takes off the page.
  const composer = page.getByRole('textbox', { name: 'Message the planner' });
  await page.setViewportSize({ width: variant.width, height: variant.height - keyboardOf(variant) });
  await composer.fill('/');
  const rows = page.getByRole('list', { name: 'Commands' });
  await rows.waitFor();
  await shoot('Commands');
  const [list, field, tabs, space] = [await rows.boundingBox(), await composer.boundingBox(), await page.locator('.phone-tabs').first().boundingBox(), page.viewportSize().height];
  if (list.y < (tabs ? tabs.y + tabs.height : 0) || list.height * variant.scale < 60 || list.y + list.height > field.y || field.y + field.height > space) failures.push(`${variant.name}: the commands are not whole, over the field and above the keyboard`);
  await composer.fill('/release');
  await shoot('Commands, a skill');
  await rows.getByRole('button').tap();
  if (await composer.inputValue() !== '/release-notes ') failures.push(`${variant.name}: a skill tapped is not in the field`);
  await composer.fill('');
  await page.setViewportSize({ width: variant.width, height: variant.height });
  await tab(/^Plan/);
  await shoot('Plan');
  await page.locator('#view-plan .task-summary-row').nth(1).evaluate((row) => row.scrollIntoView());
  await shoot('Plan, its rows');
  for (const [number, label] of [[2, 'Task at work'], [3, 'Task that asks'], [4, 'Task on a limit'], [5, 'Failed task'], [7, 'Task not started']]) {
    // By its number: the list stands in groups, not in the plan's order.
    await page.locator('#view-plan').getByRole('button', { name: new RegExp(`^#${number} `) }).first().tap();
    await page.locator('.phone-task').waitFor();
    await shoot(label);
    if (await tapIf(page.locator('button.phone-task-status'))) {
      await shoot(`${label}, more`);
      await tapIf(page.locator('button.phone-task-status'));
    }
    if (number === 2) {
      await usage().tap();
      await shoot(`${label}, usage`);
      await page.getByRole('tab', { name: 'Details' }).tap();
      await shoot(`${label}, details`);
    }
    await app.tell('back');
    await settled();
  }

  // The plan under a filter, then down through a subplanner, the one inside it and a task of that.
  const narrow = async (value) => { await page.locator('#view-plan').getByRole('combobox', { name: 'Show tasks' }).selectOption(value); };
  const inPlan = (name) => page.locator('#view-plan').getByRole('button', { name }).first();
  await narrow('running');
  await shoot('Plan, running');
  await narrow('subplanners');
  await shoot('Subplanners');
  await narrow('all');
  await inPlan(/#11 Rework the import screen/).tap();
  await page.locator('.phone-session:not([hidden]) .chat-msg').first().waitFor();
  await shoot('Subplanner');
  const onScreen = page.locator('.phone-session:not([hidden])');
  await onScreen.getByRole('tab', { name: /^Plan/ }).tap();
  await shoot('Subplanner, its plan');
  await tapIf(onScreen.locator('button.phone-task-status'));
  await shoot('Subplanner, more');
  await tapIf(onScreen.locator('button.phone-task-status'));
  await onScreen.getByRole('button', { name: /#2 Rework the import form/ }).tap();
  await onScreen.getByRole('tab', { name: 'Details' }).tap();
  await shoot('Subplanner inside it, details');
  await onScreen.getByRole('button', { name: 'Answer' }).tap();
  await shoot('Subplanner inside it, its question');
  await onScreen.getByRole('combobox', { name: 'Show tasks' }).selectOption('all');
  await onScreen.getByRole('button', { name: /#2 Check each field/ }).tap();
  await shoot('Task of a subplanner');
  await onScreen.getByRole('tab', { name: 'Changes' }).tap();
  await shoot('Task of a subplanner, changes');
  app.close();
  await context.close();
}

try {
  // A few at a time: each is a page of its own, and the machine has other work.
  const left = [...VARIANTS];
  await Promise.all(Array.from({ length: 3 }, async () => { for (let next = left.shift(); next; next = left.shift()) await draw(next); }));

  // The contact sheet: a row for each size, under the bar the app draws.
  const picture = ({ variant, label, file, title }) => `<figure style="width:${variant.width}px"><figcaption>${label}</figcaption><div class="bar ${variant.scheme}"><span>‹</span><b>${(title ?? session.saved.meta.goal).replace(/[<&]/g, (c) => `&#${c.charCodeAt(0)};`)}</b><span></span></div><img src="${file}" width="${variant.width}"></figure>`;
  const html = `<!doctype html><meta charset="utf-8"><title>The session page at iPhone sizes</title><style>body{margin:24px;background:#8e8e93;font:15px system-ui;width:max-content}section{display:flex;gap:16px;margin-bottom:32px}figure{margin:0}figcaption{color:#fff;margin-bottom:4px}.bar{display:flex;align-items:center;gap:10px;height:44px;padding:0 16px;font:17px system-ui}.bar b{flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;text-align:center;font-weight:600}.light{background:#f2f2f7}.dark{background:#000;color:#fff}img{display:block}h2{color:#fff}</style>${VARIANTS.map((variant) => `<h2>${variant.name}</h2><section>${sheet.filter((shot) => shot.variant === variant).map(picture).join('')}</section>`).join('')}`;
  fs.writeFileSync(path.join(OUT, 'index.html'), html);
  const whole = await browser.newPage({ deviceScaleFactor: 1 });
  await whole.goto(`file://${path.join(OUT, 'index.html')}`);
  for (const [at, variant] of VARIANTS.entries()) await whole.locator('section').nth(at).screenshot({ path: path.join(OUT, `sheet-${variant.name}.png`) });
  console.log(`contact sheet: ${path.join(OUT, 'index.html')}`);
} finally {
  await browser.close();
  daemon.stop();
}
for (const failure of failures) console.error(`FAILED ${failure}`);
process.exitCode = failures.length > 0 ? 1 : 0;
