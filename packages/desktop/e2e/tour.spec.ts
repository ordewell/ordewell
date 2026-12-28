/**
 * The visual tour: every state the desktop app is designed to show, captured in
 * both themes at three sizes, with layout checks on each capture, for a design
 * review to start from. It walks the acceptance test's offline run (mock
 * planner, fake runner) and then a second launch that meets a session a VS Code
 * window holds, joins one another daemon holds, and loses a daemon.
 *
 * Output, all under test-results/tour (gitignored): `<state>--<theme>--<w>x<h>.png`,
 * report.json with every check and probe, and index.html, a contact sheet.
 * TOUR_LEG=k/n walks every state but shoots and judges only the k-th share of
 * the (theme, size) combinations (e2e/legs.ts), so n legs side by side make
 * one walk's captures and checks between them; the plan-card fit probe, which
 * every leg walks, every leg judges.
 * A state the tour cannot reach fails the test; a failing layout check fails it
 * only with TOUR_STRICT=1, since the checks describe the app as it is today.
 *
 * Sizes larger than the screen are drawn by Chromium's device-metrics
 * emulation, so a 1920x1080 capture does not need a 1920x1080 display.
 */
import { expect, test, type CDPSession, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RUNNER_IDS } from '@ordewell/core/plan-utils';
import { bandDefaults, paneBounds } from '../src/renderer/frame/layout';
import {
  appEnv, closeApp, daemonDetail, DESKTOP, DETECTION_FAILED, fakeDaemon, fakedRunners, freePort, git, launchApp, makeSandbox, MIXED, MIXED_RUNNERS, NONE_INSTALLED, openFolder, removeSandbox, ROOT, runnerListed, runnersKnown, startMock, untilListening,
  type Sandbox,
} from './fixtures';
import { assertPartition, combinations, legName, owns, parseLeg } from './legs';
import { CARD_SELECTORS, LIFT_MIN, labelChecks, liftChecks, SHOWN_MIN, TEXT_MIN, type LiftResult } from './surfaces';

const OUT = path.join(DESKTOP, 'test-results', 'tour');
const SIZES = [{ width: 1280, height: 800 }, { width: 1512, height: 982 }, { width: 1920, height: 1080 }] as const;
/** Too narrow to dock the plan panel beside the centre's minimum, so it opens as a drawer. */
const NARROW = { width: 900, height: 800 } as const;
const THEMES = ['dark', 'light'] as const;
const STRICT = process.env.TOUR_STRICT === '1';
const COMBINATIONS = combinations(THEMES, SIZES);
/** Which share of COMBINATIONS this run shoots (e2e/legs.ts); a bad TOUR_LEG fails before anything launches. */
const LEG = parseLeg(process.env.TOUR_LEG);
// "Waiting for merge" is a task's status (docs/desktop/design.md, status table), and "Waiting for a merge"
// the Changes heading over the tasks in that status: neither is a wait that should end.
const LOADING_WORDS = '\\b(Detecting|Loading|Checking|Waiting for(?! (a )?merge))\\b';
const LOADING_GRACE_MS = 15_000;
/** How long a page must stay unchanged to count as settled, and the most a settle waits for that. */
const QUIET_MS = 150;
const SETTLE_MS = 400;
/**
 * A hidden test window, never throttled, still draws one frame a second until
 * a screenshot wakes it, and a theme or size change puts it back to sleep, so
 * every settle and every shot waited out whole seconds. Unlimited, it draws as
 * a shown window does. The shots are judged at a scale factor of 1, and on a
 * display scaled to 125% emulating one sets devicePixelRatio but still snaps a
 * 1px border to 0.8px, so a 24px target measures 23.6px: the window is drawn
 * at 1 from the start.
 */
const SWITCHES = ['--disable-frame-rate-limit', '--force-device-scale-factor=1'];
const ALL_RUNNERS = 'claude-code,codex,opencode,copilot-cli,qwen-code,cline,gemini-cli,cursor-agent';
const RUNNERS_GOAL = 'Spread the work across every agent';
const GOAL = 'Add greeting and farewell modules';
/** The mock planner answers this goal with its widest cards (bench/live/mock-provider.mjs, DESKTOP_FIT_PLAN). */
const FIT_GOAL = 'Check that the plan cards fit';
const COMMENT = 'Export it as a named constant, please.';
/** A catalog long enough to scroll, with provider-qualified ids long enough to truncate, for the allowlist's checks. */
const ALLOWLIST_MODELS = Array.from({ length: 18 }, (_, at) => ({
  modelId: `anthropic/claude-sonnet-4-5-20250929-catalog-entry-${at + 1}`,
  modelLabel: `Sonnet 4.5 catalog entry ${at + 1}`,
  variants: [],
}));

/**
 * What `opencode models` lists: provider-qualified ids, labels that are the id's tail or a vendor's display
 * name, ids with a second slash and a `:tag`, and one name far wider than any row.
 */
const OPENCODE_MODELS = [
  { modelId: 'opencode-go/deepseek-v4.1-flash', modelLabel: 'deepseek-v4.1-flash', variants: [] },
  { modelId: 'openrouter/deepseek-v4.1-flash', modelLabel: 'deepseek-v4.1-flash', variants: [] },
  { modelId: 'openrouter/vendor/flash-one', modelLabel: 'Shared Flash', variants: [] },
  { modelId: 'openrouter/vendor/flash-two', modelLabel: 'Shared Flash', variants: [] },
  ...Array.from({ length: 12 }, (_, at) => ({ modelId: `openrouter/anthropic/claude-3.5-sonnet-20241022:beta-${at + 1}`, modelLabel: `claude-3.5-sonnet-20241022:beta-${at + 1}`, variants: [] })),
  ...Array.from({ length: 10 }, (_, at) => ({ modelId: `github-copilot/gpt-5-mini-${at + 1}`, modelLabel: `gpt-5-mini-${at + 1}`, variants: [] })),
  ...Array.from({ length: 10 }, (_, at) => ({ modelId: `anthropic/claude-sonnet-4-5-${at + 1}`, modelLabel: `Claude Sonnet 4.5 (${at + 1})`, variants: [] })),
  { modelId: 'opencode/big-pickle', modelLabel: 'Big Pickle', variants: [] },
  { modelId: 'openrouter/meta-llama/llama-3.3-70b-instruct-with-an-unusually-long-catalog-name:free', modelLabel: 'Meta Llama 3.3 70B Instruct with an unusually long catalog name for a single row (free)', variants: [] },
];

type Theme = typeof THEMES[number];
interface Size { readonly width: number; readonly height: number }
type CheckId = 'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g' | 'h' | 'i' | 'j' | 'k';

const CHECK_NAMES: Record<CheckId, string> = {
  a: 'title bar controls visible, in the viewport, unclipped and unobscured',
  b: 'every visible button, link, task card and graph node is hit-testable at its centre',
  c: 'nothing overflows horizontally',
  d: 'targets are at least 24x24',
  e: `no loading text still visible ${LOADING_GRACE_MS / 1000} s after the state settles`,
  f: 'no console errors',
  g: 'a chat with messages spans its tab: a long message and the composer fill at least 90% of the chat (1920x1080, plan panel closed)',
  h: 'no element of a graph card overflows the card or overlaps a sibling',
  i: `every card's fill stands off its backdrop by at least ${LIFT_MIN}:1, and its text reads at ${TEXT_MIN}:1 (e2e/surfaces.ts)`,
  j: 'allowlist rows fit, scroll, title truncated ids and distinguish shared labels with visible providers',
  k: `important names and titles (branches, commits, paths, projects, tasks, models) show at least ${SHOWN_MIN}px of their text, carry a tooltip where cut (a title, or a description their keyboard focus opens), and read at ${TEXT_MIN}:1 (e2e/surfaces.ts)`,
};
const CHAT_FILL = 0.9;

interface Check { readonly id: CheckId; readonly name: string; readonly pass: boolean; readonly count: number; readonly details: string[] }
/** Where a shot's time went, in ms: resizing and settling (with `ensure`), the screenshot, and the checks. */
interface ShotTiming { readonly settle: number; readonly shoot: number; readonly judge: number }
interface Shot { readonly file: string; readonly theme: Theme; readonly width: number; readonly height: number; readonly png: Size; readonly checks: Check[]; readonly ms: ShotTiming }
interface StateRecord {
  readonly id: string;
  readonly title: string;
  reached: boolean;
  error?: string;
  readonly notes: string[];
  readonly shots: Shot[];
  loadingSettledMs?: number;
  /** How long driving the app into this state took, and capturing it, in ms. */
  reachMs?: number;
  captureMs?: number;
}

/** What the page reports about itself; computed in the renderer, so it uses nothing from this module. */
interface PageChecks {
  readonly viewport: Size;
  readonly titleBar: { present: boolean; controls: string[]; problems: string[] };
  readonly hit: { checked: number; covered: number; failures: string[] };
  readonly overflow: string[];
  readonly small: { checked: number; failures: string[] };
  readonly loading: string[];
  readonly cards: string[];
}

interface ConsoleError { readonly at: number; readonly page: string; readonly text: string }

let sandbox: Sandbox | undefined;
let mock: ChildProcess | undefined;
const apps: ElectronApplication[] = [];
const daemons: ChildProcess[] = [];
const ports: number[] = [];
const states: StateRecord[] = [];
const consoleErrors: ConsoleError[] = [];
/** Files that hold an operation pending while they exist: removed before anything is closed, so nothing waits on a tour that ended. */
const holds: string[] = [];
const probes: Record<string, unknown> = {};
const cdps = new WeakMap<Page, CDPSession>();

// ---------------------------------------------------------------- in the page

/**
 * Runs in the renderer. The visible part of an element is its box cut by every
 * ancestor that clips, and by the viewport: an element pushed out of a clipping
 * title bar has no visible part even though it is laid out and displayed.
 */
function inPageChecks(loadingSource: string): PageChecks {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const loading = new RegExp(loadingSource);
  const describe = (el: Element): string => {
    const role = el.getAttribute('role') ?? el.tagName.toLowerCase();
    const cls = typeof el.className === 'string' && el.className.trim() !== '' ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : '';
    const name = (el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 48);
    return `${role}${cls} "${name}"`;
  };
  const visibleRect = (el: Element): DOMRect | undefined => {
    const r = el.getBoundingClientRect();
    let left = r.left;
    let top = r.top;
    let right = r.right;
    let bottom = r.bottom;
    let fixed = getComputedStyle(el).position === 'fixed';
    for (let a = el.parentElement; a && !fixed; a = a.parentElement) {
      const s = getComputedStyle(a);
      const ar = a.getBoundingClientRect();
      if (s.overflowX !== 'visible') { left = Math.max(left, ar.left); right = Math.min(right, ar.right); }
      if (s.overflowY !== 'visible') { top = Math.max(top, ar.top); bottom = Math.min(bottom, ar.bottom); }
      fixed = s.position === 'fixed';
    }
    left = Math.max(left, 0);
    top = Math.max(top, 0);
    right = Math.min(right, vw);
    bottom = Math.min(bottom, vh);
    if (right - left < 1 || bottom - top < 1) return undefined;
    return new DOMRect(left, top, right - left, bottom - top);
  };
  const shown = (el: Element): boolean => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  // Monaco parks its screen-reader live region off-screen on purpose: it is the editor's, not a layout fault.
  // A preview's viewer draws a canvas or a library's own DOM (a PDF page, a Word document), marked `.preview-foreign`.
  const foreignSelector = '.monaco-editor, .monaco-aria-container, .xterm, .preview-foreign';
  const foreign = (el: Element): boolean => el.closest(foreignSelector) !== null;
  // A modal's scrim lies over the whole window by design, so what it covers is not a fault.
  const overlay = '[role="dialog"], [role="menu"], [role="listbox"], .frame-popover, .frame-scrim';

  const titleBar = { present: false, controls: [] as string[], problems: [] as string[] };
  const header = document.querySelector('.frame-title');
  if (header) {
    titleBar.present = true;
    if (header.scrollWidth > header.clientWidth + 1) titleBar.problems.push(`the title bar's content is ${header.scrollWidth}px wide in ${header.clientWidth}px`);
    const hr = header.getBoundingClientRect();
    if (hr.right > vw + 1) titleBar.problems.push(`the title bar ends at ${Math.round(hr.right)}px, past the ${vw}px viewport`);
    for (const control of header.querySelectorAll('button, [role="button"], a[href]')) {
      if (!shown(control)) continue;
      const name = describe(control);
      titleBar.controls.push(name);
      const r = control.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) { titleBar.problems.push(`${name} has collapsed to ${Math.round(r.width)}x${Math.round(r.height)}`); continue; }
      if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
        titleBar.problems.push(`${name} is outside the viewport (${Math.round(r.left)}–${Math.round(r.right)} of ${vw})`);
        continue;
      }
      const v = visibleRect(control);
      if (!v || v.width * v.height < r.width * r.height - 2) {
        titleBar.problems.push(`${name} is clipped to ${v ? `${Math.round(v.width)}x${Math.round(v.height)}` : 'nothing'} of ${Math.round(r.width)}x${Math.round(r.height)}`);
        continue;
      }
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (hit?.closest('.frame-scrim')) continue;
      if (!hit || !(hit === control || control.contains(hit))) titleBar.problems.push(`${name} is covered by ${hit ? describe(hit) : 'nothing'}`);
    }
  }

  const targets = [...document.querySelectorAll('button, a[href], [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="treeitem"], .graph-card')]
    // An inert subtree (the frame while it is read-only) takes no pointer and no focus, so it holds no target.
    .filter((el) => !foreign(el) && shown(el) && el.closest('[inert]') === null);
  const hit = { checked: 0, covered: 0, failures: [] as string[] };
  const small = { checked: 0, failures: [] as string[] };
  for (const el of targets) {
    const v = visibleRect(el);
    if (!v) continue;
    // A target scrolled to a sliver at its scroller's edge is not on offer yet, and a sash's grip may lie over it.
    const whole = el.getBoundingClientRect();
    if ((v.width < 24 && v.width < whole.width - 1) || (v.height < 24 && v.height < whole.height - 1)) continue;
    hit.checked += 1;
    const at = document.elementFromPoint(v.left + v.width / 2, v.top + v.height / 2);
    if (!at || !(at === el || el.contains(at))) {
      // Under an open popover or menu, being covered is the design.
      if (at?.closest(overlay) && !el.closest(overlay)) hit.covered += 1;
      else hit.failures.push(`${describe(el)} → ${at ? describe(at) : 'nothing'}`);
    }
    // A link inside running text is exempt from the target size, as WCAG 2.5.8 has it.
    if (el.tagName === 'A' && el.closest('p')) continue;
    small.checked += 1;
    const r = el.getBoundingClientRect();
    if (r.width < 24 || r.height < 24) small.failures.push(`${describe(el)} ${Math.round(r.width)}x${Math.round(r.height)}`);
  }

  const overflow: string[] = [];
  const root = document.documentElement;
  if (root.scrollWidth > vw + 1) overflow.push(`the document is ${root.scrollWidth}px wide in a ${vw}px viewport`);
  for (const el of document.body.querySelectorAll('*')) {
    if (el.closest(foreignSelector)) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const s = getComputedStyle(el);
    // A container that cuts its own content off, other than a deliberate ellipsis.
    if ((s.overflowX === 'hidden' || s.overflowX === 'clip') && s.textOverflow !== 'ellipsis' && el.children.length > 0
      && el.scrollWidth > el.clientWidth + 1 && shown(el)) {
      overflow.push(`${describe(el)} cuts off ${el.scrollWidth - el.clientWidth}px of its content`);
    }
    if (r.right <= vw + 1 && r.left >= -1) continue;
    const parent = el.parentElement;
    if (parent) {
      const pr = parent.getBoundingClientRect();
      if (pr.right > vw + 1 || pr.left < -1) continue;
    }
    let scrolls = false;
    for (let a = el.parentElement; a; a = a.parentElement) {
      const ox = getComputedStyle(a).overflowX;
      if (ox === 'auto' || ox === 'scroll') { scrolls = true; break; }
    }
    if (!scrolls && shown(el)) overflow.push(`${describe(el)} spans ${Math.round(r.left)}–${Math.round(r.right)} of a ${vw}px viewport`);
  }

  const loadingTexts = new Set<string>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.textContent ?? '').trim();
    const parent = node.parentElement;
    if (!text || !parent || !loading.test(text) || foreign(parent) || !shown(parent) || !visibleRect(parent)) continue;
    loadingTexts.add(text.replace(/\s+/g, ' ').slice(0, 80));
  }

  // A graph card holds its parts in a fixed height (design W5): a long title or reason must
  // shorten inside it, never spill past its edge, run into a neighbour or slide under the chat button.
  const cards: string[] = [];
  const overlap = (a: DOMRect, b: DOMRect): boolean =>
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
  for (const card of document.querySelectorAll('.graph-card')) {
    if (!shown(card) || !visibleRect(card)) continue;
    const order = card.querySelector('.graph-card-order')?.textContent ?? describe(card);
    const cr = card.getBoundingClientRect();
    // The peek is a popover that sits beside the card on purpose; an icon's own paths are its drawing.
    const parts = [...card.querySelectorAll('*')].filter((el) => el.closest('.graph-peek') === null && el.parentElement?.closest('svg') == null && shown(el));
    for (const el of parts) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.left < cr.left - 1 || r.right > cr.right + 1 || r.top < cr.top - 1 || r.bottom > cr.bottom + 1) {
        cards.push(`${order}: ${describe(el)} runs past the card (${Math.round(r.left - cr.left)},${Math.round(r.top - cr.top)} ${Math.round(r.width)}x${Math.round(r.height)} in ${Math.round(cr.width)}x${Math.round(cr.height)})`);
      }
      const flow = [...el.children].filter((c) => c.closest('.graph-peek') === null && el.closest('svg') === null && shown(c) && !['absolute', 'fixed'].includes(getComputedStyle(c).position));
      for (let i = 0; i < flow.length; i++) {
        for (let j = i + 1; j < flow.length; j++) {
          if (overlap(flow[i]!.getBoundingClientRect(), flow[j]!.getBoundingClientRect())) cards.push(`${order}: ${describe(flow[i]!)} overlaps ${describe(flow[j]!)}`);
        }
      }
    }
    // Open chat is seen on hover and on focus alone, and the foot makes room for it then.
    const chat = card.querySelector('.graph-card-chat');
    if (chat && shown(chat) && getComputedStyle(chat).opacity !== '0') {
      const hr = chat.getBoundingClientRect();
      for (const leaf of card.querySelectorAll('.graph-card-face *')) {
        if (leaf.children.length > 0 && leaf.tagName.toLowerCase() !== 'svg') continue;
        if (leaf.parentElement?.closest('svg') != null || !shown(leaf)) continue;
        if (overlap(hr, leaf.getBoundingClientRect())) cards.push(`${order}: the chat button covers ${describe(leaf)}`);
      }
    }
  }

  return { viewport: { width: vw, height: vh }, titleBar, hit, overflow, small, loading: [...loadingTexts], cards };
}

// ----------------------------------------------------------------- capturing

function watchConsole(app: ElectronApplication, label: string): void {
  const attach = (page: Page): void => {
    const name = `${label}:${app.windows().indexOf(page)}`;
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push({ at: Date.now(), page: name, text: message.text().slice(0, 300) });
    });
    page.on('pageerror', (error) => consoleErrors.push({ at: Date.now(), page: name, text: `uncaught: ${error.message.slice(0, 300)}` }));
  };
  app.windows().forEach(attach);
  app.on('window', attach);
}

async function cdpOf(page: Page): Promise<CDPSession> {
  const known = cdps.get(page);
  if (known) return known;
  const cdp = await page.context().newCDPSession(page);
  cdps.set(page, cdp);
  return cdp;
}

async function emulate(page: Page, size: Size): Promise<void> {
  const cdp = await cdpOf(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
  await page.waitForFunction(({ width, height }) => window.innerWidth === width && window.innerHeight === height, size, { timeout: 5_000 });
}

async function unemulate(page: Page): Promise<void> {
  await (await cdpOf(page)).send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
}

interface PrefsBridge { ordewell: { prefs: { set(key: string, value: string): Promise<unknown> } } }

/**
 * Playwright pins an Electron page's prefers-color-scheme to light, which hides
 * nativeTheme: the pref still goes through main, for what main draws and
 * broadcasts, and the page's media follows it by emulation.
 */
async function setTheme(page: Page, theme: Theme): Promise<void> {
  await page.evaluate(async (t) => { await (window as unknown as PrefsBridge).ordewell.prefs.set('theme', t); }, theme);
  await page.emulateMedia({ colorScheme: theme });
  await page.waitForFunction((t) => window.matchMedia('(prefers-color-scheme: light)').matches === (t === 'light'), theme, { timeout: 5_000 });
}

/**
 * Waits until the page stops changing after a resize or a theme: its fonts
 * loaded, then no node, attribute or text changed, nothing scrolled and no
 * finite animation ran for QUIET_MS of frames. SETTLE_MS, the fixed wait this
 * replaced, stays its limit, so a page that never goes quiet is judged as late
 * as it always was. A spinner runs for ever and is not waited for; a canvas
 * that resizes changes its attributes, so it is. A finite animation still
 * running at that limit is finished rather than shot halfway: frames come
 * slowly while a window wakes, and a theme's 120ms fades were once judged
 * mid-way after three seconds of them.
 */
async function settle(page: Page): Promise<void> {
  await page.evaluate(async ({ limit, quiet }) => {
    const deadline = performance.now() + limit;
    const frame = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve));
    const finite = (): Animation[] => document.getAnimations().filter((a) => a.playState === 'running' && Number.isFinite(Number(a.effect?.getComputedTiming().endTime)));
    await Promise.race([document.fonts.ready, new Promise((resolve) => setTimeout(resolve, limit))]);
    let changed = performance.now();
    const mark = (): void => { changed = performance.now(); };
    const observer = new MutationObserver(mark);
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    document.addEventListener('scroll', mark, true);
    try {
      await frame();
      await frame();
      while (performance.now() < deadline) {
        if (finite().length) mark();
        if (performance.now() - changed >= quiet) return;
        await frame();
      }
      const late = finite();
      if (late.length) {
        for (const a of late) a.finish();
        await frame();
        await frame();
      }
    } finally {
      observer.disconnect();
      document.removeEventListener('scroll', mark, true);
    }
  }, { limit: SETTLE_MS, quiet: QUIET_MS });
}

/**
 * A fixed wait, after a step that starts a debounce, a hover's delay or a
 * daemon read: the page can sit quiet before those land, so no quiet stands in.
 */
async function pause(page: Page, ms: number): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.waitForTimeout(ms);
}

function pngSize(buffer: Buffer): Size {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function limited(items: readonly string[], max = 15): string[] {
  const unique = [...new Set(items)];
  return unique.length > max ? [...unique.slice(0, max), `… and ${unique.length - max} more`] : unique;
}

function judge(raw: PageChecks, errors: readonly ConsoleError[], lift: LiftResult): Check[] {
  const check = (id: CheckId, problems: readonly string[], details?: string[]): Check =>
    ({ id, name: CHECK_NAMES[id], pass: problems.length === 0, count: new Set(problems).size, details: details ?? limited(problems) });
  return [
    check('a', raw.titleBar.present ? raw.titleBar.problems : [], raw.titleBar.present ? limited(raw.titleBar.problems) : ['no title bar in this window']),
    check('b', raw.hit.failures),
    check('c', raw.overflow),
    check('d', raw.small.failures),
    check('e', raw.loading),
    check('f', errors.map((e) => `${e.page}: ${e.text}`)),
    check('h', raw.cards),
    // A passing lift check keeps what it measured, so the report shows how far each card stands off.
    check('i', lift.problems, lift.problems.length ? undefined : limited(lift.measured)),
  ];
}

/**
 * How much of a chat's width its longest message and its composer use. The
 * chat's width is its scrolling body's inner box: the box the messages and the
 * composer are meant to fill, whatever gutter they keep.
 */
async function chatFill(chat: Locator, parts: { body: string; composer: string }): Promise<Check> {
  const probe = await chat.evaluate((root, selectors) => {
    const box = (el: Element | null): { width: number } | undefined => (el ? { width: el.getBoundingClientRect().width } : undefined);
    const width = root.querySelector(selectors.body)?.clientWidth ?? 0;
    let longest: Element | undefined;
    for (const el of root.querySelectorAll('.chat-msg-bubble .chat-msg-content')) {
      if (!longest || (el.textContent ?? '').length > (longest.textContent ?? '').length) longest = el;
    }
    return { width, message: box(longest ?? null), messageChars: (longest?.textContent ?? '').length, composer: box(root.querySelector(selectors.composer)) };
  }, parts);
  const problems: string[] = [];
  if (probe.width < 1) problems.push(`the chat's body (${parts.body}) has no width`);
  if (!probe.message) problems.push('no message in the chat');
  else if (probe.message.width < probe.width * CHAT_FILL) problems.push(`the longest message (${probe.messageChars} chars) is ${Math.round(probe.message.width)}px wide in a ${probe.width}px chat`);
  if (!probe.composer) problems.push(`no composer (${parts.composer})`);
  else if (probe.composer.width < probe.width * CHAT_FILL) problems.push(`the composer is ${Math.round(probe.composer.width)}px wide in a ${probe.width}px chat`);
  return { id: 'g', name: CHECK_NAMES.g, pass: problems.length === 0, count: problems.length, details: problems };
}

/**
 * The allowlist's rows: each one line inside its own box, apart from its
 * neighbours, the last reachable by scrolling, and every truncated id titled.
 */
async function allowlistLayout(list: Locator): Promise<Check> {
  const problems = await list.evaluate((root) => {
    const found: string[] = [];
    const px = (n: number): number => Math.round(n * 10) / 10;
    const describe = (el: Element): string => (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 48);
    const options = [...root.querySelectorAll('[role="option"]')];
    const labels = new Map<string, Element[]>();
    for (const option of options) {
      const label = option.querySelector('.allowlist-label')?.textContent;
      if (label) labels.set(label, [...(labels.get(label) ?? []), option]);
    }
    for (const [label, group] of labels) {
      if (group.length < 2) continue;
      const distinctions = new Set<string>();
      for (const option of group) {
        const id = option.querySelector('.allowlist-id');
        const prefix = id?.querySelector('.allowlist-id-prefix');
        const value = prefix?.textContent ?? '';
        const full = id?.getAttribute('title') ?? '';
        const provider = full.includes('/') ? full.slice(0, full.indexOf('/') + 1) : '';
        if (!value || !value.startsWith(provider)) found.push(`${label}: missing distinguishing text or provider`);
        if (prefix && id && (prefix.getBoundingClientRect().right > id.getBoundingClientRect().right + 1 || prefix.getBoundingClientRect().left < id.getBoundingClientRect().left - 1)) found.push(`${label}: distinguishing text is clipped`);
        const name = option.querySelector('.allowlist-name');
        if (prefix && name && prefix.getBoundingClientRect().right > name.getBoundingClientRect().right + 1) found.push(`${label}: distinguishing text runs outside its name`);
        if (distinctions.has(value)) found.push(`${label}: repeated distinguishing text ${value}`);
        distinctions.add(value);
      }
    }
    if (options.length === 0) found.push('the picker holds no option');
    let previous: DOMRect | undefined;
    options.forEach((option, at) => {
      const rect = option.getBoundingClientRect();
      const name = `${describe(option)} (option ${at + 1})`;
      if (previous && previous.bottom - rect.top > 1) found.push(`${name} overlaps the option above by ${px(previous.bottom - rect.top)}px`);
      previous = rect;
      const parts = [...option.querySelectorAll('.allowlist-label, .allowlist-id, .allowlist-unlisted')];
      for (const part of parts) {
        const r = part.getBoundingClientRect();
        if (r.top < rect.top - 1 || r.bottom > rect.bottom + 1 || r.left < rect.left - 1 || r.right > rect.right + 1) {
          found.push(`${name}: .${part.className.split(' ')[0]} runs ${px(r.top)}–${px(r.bottom)} outside its ${px(rect.top)}–${px(rect.bottom)} box`);
        }
      }
      if (option.scrollHeight > option.clientHeight + 1) found.push(`${name}'s content is ${option.scrollHeight}px in its ${option.clientHeight}px box`);
    });
    const tally = root.scrollHeight > root.clientHeight + 1 ? ` (${root.scrollHeight}px of rows in ${root.clientHeight}px)` : '';
    root.scrollTop = root.scrollHeight;
    const last = options[options.length - 1];
    if (last) {
      const r = last.getBoundingClientRect();
      const box = root.getBoundingClientRect();
      if (r.top < box.top - 1 || r.bottom > box.bottom + 1) {
        found.push(`the last option runs ${px(r.top)}–${px(r.bottom)} outside the list's ${px(box.top)}–${px(box.bottom)} after scrolling to the end${tally}`);
      }
    }
    for (const id of root.querySelectorAll('.allowlist-id')) {
      const rest = id.querySelector('.allowlist-id-rest');
      if (rest && rest.scrollWidth > rest.clientWidth + 1 && !id.getAttribute('title')) found.push(`${describe(id)} is truncated with no title`);
    }
    root.scrollTop = 0;
    return found;
  });
  return { id: 'j', name: CHECK_NAMES.j, pass: problems.length === 0, count: new Set(problems).size, details: limited(problems) };
}

/**
 * The state's important labels, as `labels` finds them by role and name: each
 * shows a useful part of its text, titles what it cuts and reads at the
 * contrast floor. A label left to its ellipsis keeps the check honest only
 * while some of it still shows, so a hidden label fails rather than passes.
 */
async function labelFit(labels: Locator): Promise<Check> {
  const found = await labels.evaluateAll(labelChecks, { textMin: TEXT_MIN, shownMin: SHOWN_MIN });
  const problems = (await labels.count()) === 0 ? ['no label to measure: the locator found none'] : found;
  return { id: 'k', name: CHECK_NAMES.k, pass: problems.length === 0, count: new Set(problems).size, details: limited(problems) };
}

/**
 * Polls until no loading text shows, at most until `until` (the state's grace period); the shots
 * then judge what is left. `saw` says whether any showed, so the page changed after its last settle.
 */
async function waitForLoading(page: Page, until: number): Promise<{ ms: number; saw: boolean }> {
  const start = Date.now();
  let saw = false;
  while (Date.now() < until) {
    const raw = await page.evaluate(inPageChecks, LOADING_WORDS);
    if (raw.loading.length === 0) break;
    saw = true;
    await page.waitForTimeout(500);
  }
  return { ms: Date.now() - start, saw };
}

interface CaptureOptions {
  /** Puts back what a resize or a theme change may close, such as a popover. */
  readonly ensure?: () => Promise<void>;
  /** A check of this state's own, judged on the shots it applies to (undefined skips the size). */
  readonly measure?: (size: Size, theme: Theme) => Promise<Check | undefined>;
  /** Puts back what the state changed outside the page, once the captures are done. */
  readonly restore?: () => Promise<void>;
}

async function capture(page: Page, record: StateRecord, started: number, options: CaptureOptions = {}): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true });
  // One grace period per state, shared by its sizes: a size can show what the first one hid, such as
  // the planner's setup panel, closed in a short window and open in a tall one, on its loading line.
  const graceEnds = Date.now() + LOADING_GRACE_MS;
  let waited = (await waitForLoading(page, graceEnds)).ms;
  record.loadingSettledMs = waited;
  try {
    let theme: Theme | undefined;
    for (const [at, combination] of COMBINATIONS.entries()) {
      // Every leg drives the app through every combination, in one walk's order, so the
      // ones it shoots meet the app as one walk would; it only leaves the others unshot.
      if (combination.theme !== theme) { theme = combination.theme; await setTheme(page, theme); }
      const { size } = combination;
      const t0 = Date.now();
      await emulate(page, size);
      await settle(page);
      if (options.ensure) { await options.ensure(); await settle(page); }
      // Every leg waits as one walk would, so the legs meet each combination alike.
      const late = await waitForLoading(page, graceEnds);
      waited += late.ms;
      record.loadingSettledMs = waited;
      if (late.saw) await settle(page);
      if (!owns(LEG, at)) continue;
      const t1 = Date.now();
      const { data } = await (await cdpOf(page)).send('Page.captureScreenshot', { format: 'png' });
      const buffer = Buffer.from(data, 'base64');
      const file = `${record.id}--${theme}--${size.width}x${size.height}.png`;
      fs.writeFileSync(path.join(OUT, file), buffer);
      const t2 = Date.now();
      const raw = await page.evaluate(inPageChecks, LOADING_WORDS);
      const lift = await page.evaluate(liftChecks, { selectors: CARD_SELECTORS, liftMin: LIFT_MIN, textMin: TEXT_MIN });
      const png = pngSize(buffer);
      if (png.width !== size.width || png.height !== size.height) record.notes.push(`${file} came out ${png.width}x${png.height}`);
      const extra = await options.measure?.(size, theme);
      const ms = { settle: t1 - t0, shoot: t2 - t1, judge: Date.now() - t2 };
      record.shots.push({ file, theme, ...size, png, checks: [...judge(raw, consoleErrors.filter((e) => e.at >= started), lift), ...(extra ? [extra] : [])], ms });
    }
  } finally {
    await unemulate(page);
    await options.restore?.();
  }
}

/**
 * One state of the tour: `reach` drives the app there, then every theme and
 * size is captured. A state that cannot be reached is recorded with why, and
 * the tour moves on to the next one.
 */
async function state(page: Page | undefined, id: string, title: string, reach: (record: StateRecord) => Promise<void>, options?: CaptureOptions): Promise<StateRecord> {
  const record: StateRecord = { id, title, reached: false, notes: [], shots: [] };
  states.push(record);
  const started = Date.now();
  try {
    if (!page) throw new Error('no window to draw this state in');
    await reach(record);
    record.reached = true;
    record.reachMs = Date.now() - started;
    await capture(page, record, started, options);
    record.captureMs = Date.now() - started - record.reachMs;
  } catch (error) {
    record.error = error instanceof Error ? error.message.split('\n').slice(0, 6).join('\n') : String(error);
    if (page) {
      fs.mkdirSync(path.join(OUT, 'unreached'), { recursive: true });
      await page.screenshot({ path: path.join(OUT, 'unreached', `${id}.png`) }).catch(() => undefined);
    }
  }
  return record;
}

/** Banner titles and the status bar's text, sampled for `ms`: what a user sees come and go. */
async function sampleChrome(page: Page, ms: number): Promise<string[]> {
  const seen: string[] = [];
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const now = await page.evaluate(() => {
      const banners = [...document.querySelectorAll('section h2')].map((h) => h.textContent ?? '');
      const status = document.querySelector('[role="contentinfo"]')?.textContent ?? '';
      return `banners: [${banners.join(' | ')}] status: ${status.replace(/\s+/g, ' ').trim()}`;
    }).catch((error: unknown) => `unreadable: ${String(error)}`);
    if (seen.at(-1) !== now) seen.push(now);
    await page.waitForTimeout(250);
  }
  return seen;
}

async function stubDialogs(app: ElectronApplication): Promise<void> {
  // A native message box cannot be clicked from here: main answers the first
  // button (confirm, or quit anyway), and keeps what it was asked.
  await app.evaluate(({ dialog }) => {
    const asked: string[] = [];
    (globalThis as unknown as { tourAsked: string[] }).tourAsked = asked;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args.find((a): a is { message?: unknown; detail?: unknown } => typeof a === 'object' && a !== null && 'message' in a);
      asked.push(`${String(options?.message ?? '')} — ${String(options?.detail ?? '')}`);
      return { response: 0, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
}

async function dialogsAsked(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as unknown as { tourAsked?: string[] }).tourAsked ?? []);
}

function pidOfDaemon(home: string, port: number): number | undefined {
  for (const name of [`server-${port}.pid`, 'server.pid']) {
    const file = path.join(home, '.ordewell', name);
    if (fs.existsSync(file)) {
      const pid = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
  }
  return undefined;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function startDaemon(box: Sandbox, port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [path.join(ROOT, 'packages/web/dist/server/main.js'), '--port', String(port), '--pid-file', path.join(box.home, '.ordewell', `server-${port}.pid`)], {
    env: appEnv(box, port, 0, { noProvider: true }),
    cwd: box.tmp,
    stdio: 'ignore',
  });
  daemons.push(child);
  ports.push(port);
  if (!await untilListening(port, true)) throw new Error(`the daemon on ${port} never listened`);
  // The port accepts before the daemon's listen callback mints its token, and
  // that callback writes the PID file after the token: a PID file naming this
  // child is a daemon whose token can be read.
  await expect.poll(() => pidOfDaemon(box.home, port), { timeout: 30_000 }).toBe(child.pid);
  return child;
}

async function daemonCall(box: Sandbox, port: number, method: 'GET' | 'POST', route: string): Promise<unknown> {
  const token = fs.readFileSync(path.join(box.home, '.ordewell', `server-${port}.token`), 'utf8').trim();
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { Authorization: `Bearer ${token}` } });
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(`${method} ${route} answered ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

/** The workspace window, whether the app reopened it or the welcome window has to. */
async function workspaceWindow(app: ElectronApplication, dir: string): Promise<Page> {
  const welcome = await app.firstWindow();
  await welcome.waitForLoadState('domcontentloaded');
  await welcome.waitForTimeout(1_500);
  for (const page of app.windows()) {
    if (await page.getByRole('navigation', { name: 'Views' }).count() > 0) return page;
  }
  return openFolder(app, welcome, dir);
}

// --------------------------------------------------------------------- probes

async function titleBarProblems(page: Page): Promise<string[]> {
  return (await page.evaluate(inPageChecks, LOADING_WORDS)).titleBar.problems;
}

/**
 * Runs in the renderer: every way a plan-list card leaves the plan panel's
 * content box, or cuts what it shows with no way to read the rest. A scroller
 * (a code block, the prompt's editor) keeps what it holds reachable, so only
 * its own box is held to the panel; a truncation is fine with an ellipsis and
 * a tooltip that says it all.
 */
function cardOverflow(): string[] {
  const body = document.querySelector('.frame-plan-body');
  if (!body) return ['the plan panel is not drawn'];
  const style = getComputedStyle(body);
  const outer = body.getBoundingClientRect();
  const left = outer.left + body.clientLeft + parseFloat(style.paddingLeft);
  const right = outer.left + body.clientLeft + body.clientWidth - parseFloat(style.paddingRight);
  const px = (n: number): number => Math.round(n);
  const describe = (el: Element): string => {
    const cls = typeof el.className === 'string' && el.className.trim() !== '' ? `.${el.className.trim().split(/\s+/)[0]}` : '';
    const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return `${el.tagName.toLowerCase()}${cls} "${name}"`;
  };
  const problems: string[] = [];
  const cards = [...body.querySelectorAll('.task-card')];
  if (cards.length === 0) problems.push('no task card is drawn');
  for (const card of cards) {
    const box = card.getBoundingClientRect();
    const name = card.querySelector('.task-heading')?.getAttribute('aria-label')?.split(',')[0] ?? describe(card);
    if (box.left < left - 0.5 || box.right > right + 0.5) problems.push(`${name}: the card spans ${px(box.left)}–${px(box.right)}, past the panel's ${px(left)}–${px(right)}`);
    const from = Math.max(left, box.left);
    const to = Math.min(right, box.right);
    const walk = (el: Element, clipped: boolean): void => {
      for (const child of el.children) {
        if (!child.checkVisibility({ checkVisibilityCSS: true })) continue;
        const r = child.getBoundingClientRect();
        // A visually hidden label is a 1px box that clips on purpose.
        if (r.width <= 1 || r.height <= 1) continue;
        const s = getComputedStyle(child);
        if (!clipped && (r.left < from - 0.5 || r.right > to + 0.5)) {
          problems.push(`${name}: ${describe(child)} spans ${px(r.left)}–${px(r.right)}, past ${px(from)}–${px(to)}`);
        }
        const scroller = s.overflowX === 'auto' || s.overflowX === 'scroll';
        if (scroller) continue;
        const over = child.clientWidth > 0 && child.scrollWidth > child.clientWidth + 1;
        if (over && s.overflowX !== 'visible') {
          if (s.textOverflow !== 'ellipsis') problems.push(`${name}: ${describe(child)} is clipped (${child.scrollWidth}px in ${child.clientWidth}px)`);
          else if (!child.closest('[title]') || !card.contains(child.closest('[title]'))) problems.push(`${name}: ${describe(child)} is cut to an ellipsis with no tooltip`);
        } else if (over) {
          problems.push(`${name}: ${describe(child)}'s content spills (${child.scrollWidth}px in ${child.clientWidth}px)`);
        }
        // What overflows a clipping box is reported once, on that box.
        walk(child, clipped || (over && s.overflowX !== 'visible'));
      }
    };
    walk(card, false);
  }
  return problems;
}

const fitFailures: string[] = [];

/** Sets a pane to `size` exactly: Home takes it to its minimum, then a drag of the difference (a drag moves the sash by the pointer's travel). */
async function setPane(page: Page, label: string, size: number): Promise<string | undefined> {
  const sash = page.getByRole('separator', { name: label });
  if (await sash.count() === 0) return undefined;
  await sash.focus();
  await page.keyboard.press('Home');
  const min = Number(await sash.getAttribute('aria-valuenow'));
  const box = await sash.boundingBox();
  if (size !== min && box) {
    // The plan panel grows leftwards.
    const dx = (size - min) * (label === 'Resize plan panel' ? -1 : 1);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y, { steps: 8 });
    await page.mouse.up();
  }
  const now = Number(await sash.getAttribute('aria-valuenow'));
  return now === size ? undefined : `${label} was asked for ${size}px and is ${now}px`;
}

/**
 * The plan cards at the panel's minimum and default widths at every tour
 * size, then in the drawer a narrow window opens instead. What it finds fails
 * the tour under TOUR_STRICT.
 */
async function planCardFit(page: Page, where: string): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  const measure = async (key: string, preset: (string | undefined)[]): Promise<void> => {
    await pause(page, 200);
    const found = [...preset.filter((p): p is string => p !== undefined), ...await page.evaluate(cardOverflow)];
    result[key] = found;
    // Every leg walks this probe, since it sets the panes later states start from, so every leg judges it:
    // one leg run alone then fails on an overflow as the whole tour would.
    fitFailures.push(...found.map((f) => `${where} ${key}: ${f}`));
  };
  for (const size of SIZES) {
    await emulate(page, size);
    await settle(page);
    if (await page.getByRole('button', { name: 'Expand the plan panel' }).isVisible()) await page.getByRole('button', { name: 'Expand the plan panel' }).click();
    const defaults = bandDefaults(size.width);
    const sidebar = await setPane(page, 'Resize sidebar', defaults.sidebar);
    for (const [name, width] of [['minimum', paneBounds('plan', size).min], ['default', defaults.plan]] as const) {
      await measure(`${size.width}x${size.height}, plan panel at its ${name} ${width}px`, [sidebar, await setPane(page, 'Resize plan panel', width)]);
    }
  }
  await emulate(page, NARROW);
  await settle(page);
  await page.getByRole('button', { name: 'Show the plan' }).click();
  await expect(page.locator('.frame-drawer-right')).toBeVisible();
  await measure(`${NARROW.width}x${NARROW.height}, the plan drawer`, []);
  await page.getByRole('button', { name: 'Close the plan' }).click();
  await unemulate(page);
  return result;
}

async function sashProbe(page: Page): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  await emulate(page, SIZES[0]);
  await settle(page);
  result.before = await titleBarProblems(page);
  const separators: Record<string, number> = { 'Resize sidebar': 900, 'Resize plan panel': -900 };
  for (const [label, dx] of Object.entries(separators)) {
    const sash = page.getByRole('separator', { name: label });
    const box = await sash.boundingBox();
    if (!box) { result[`${label}: drag`] = 'the separator is not on screen'; continue; }
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y, { steps: 12 });
    await page.mouse.up();
    await settle(page);
    result[`${label}: after drag`] = {
      valueNow: await sash.getAttribute('aria-valuenow'),
      titleBar: await titleBarProblems(page),
    };
  }
  // The keyboard reaches each pane's maximum exactly, which a drag can stop short of.
  for (const label of Object.keys(separators)) {
    const sash = page.getByRole('separator', { name: label });
    if (await sash.count() === 0) continue;
    await sash.focus();
    await page.keyboard.press('End');
  }
  await settle(page);
  result.afterEnd = {
    sidebar: await page.getByRole('separator', { name: 'Resize sidebar' }).getAttribute('aria-valuenow').catch(() => null),
    plan: await page.getByRole('separator', { name: 'Resize plan panel' }).getAttribute('aria-valuenow').catch(() => null),
    titleBar: await titleBarProblems(page),
  };
  await unemulate(page);
  return result;
}

/**
 * Check k on labels whose answer is known, in this renderer with its fonts: a
 * label a snapping scroller leaves cut at its edge, though the scroller can
 * show it whole, passes; a label its own ellipsis cuts, with no tooltip, fails;
 * a folder shortened in the middle, in a box narrower than its kept tail, still
 * shows a few characters of its head, with the app's own MiddleText styles; a
 * cut label whose focus opens a description holding it whole passes, and one
 * whose focus opens nothing, or a description without it, fails; a cut line of
 * facts passes when the description holds every fact, and fails when it leaves
 * one out; and the scroller ends where it was, snapping as before. What it finds fails the tour
 * under TOUR_STRICT.
 */
async function labelCheckControl(page: Page): Promise<Record<string, unknown>> {
  await page.evaluate(() => {
    // Three 250px snap columns in a 300px scroller: the second column's label starts at 250px, so 50px of it
    // shows; showing it whole needs about 50px of scroll, nearer the first snap point (0) than the second (250).
    const host = document.createElement('div');
    host.dataset.tourControl = 'labels';
    host.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;width:300px;height:40px;overflow:auto;scroll-snap-type:x mandatory;background:#fff;color:#000;font:13px sans-serif;white-space:nowrap';
    const track = document.createElement('div');
    track.style.cssText = 'display:flex;width:max-content';
    const columns = [0, 1, 2].map(() => {
      const column = document.createElement('div');
      column.style.cssText = 'flex:none;width:250px;scroll-snap-align:start';
      track.append(column);
      return column;
    });
    const reachable = document.createElement('span');
    reachable.dataset.control = 'reachable';
    reachable.textContent = 'beyond the snap';
    columns[1]!.append(reachable);
    const cut = document.createElement('span');
    cut.dataset.control = 'cut';
    cut.style.cssText = 'display:block;width:40px;overflow:hidden;text-overflow:ellipsis';
    cut.textContent = 'a label its own ellipsis cuts, with no tooltip';
    columns[0]!.append(cut);
    host.append(track);
    document.body.append(host);
    // MiddleText's markup for a commit's file folder, as splitMiddle cuts it at its longest (a last segment of 40 characters, kept whole): about 250px of tail in a 120px box.
    const narrow = document.createElement('div');
    narrow.dataset.tourControl = 'middle';
    narrow.style.cssText = 'position:fixed;left:0;top:48px;z-index:2147483647;width:120px;display:flex;background:#fff;color:#000;font:12px sans-serif';
    const folder = 'src/search/normalisation-of-composed-unicode-forms';
    const at = folder.lastIndexOf('/');
    const mid = document.createElement('span');
    mid.className = 'mid';
    mid.title = folder;
    for (const [part, text] of [['mid-head', folder.slice(0, at)], ['mid-tail', folder.slice(at)]] as const) {
      const span = document.createElement('span');
      span.className = part;
      span.textContent = text;
      mid.append(span);
    }
    narrow.append(mid);
    document.body.append(narrow);
    // A cut label in a button, as a commit row's subject is: focus opens a description with it whole, one with
    // another text, or nothing. The description is drawn beside it, as the commit card is beside the sidebar.
    // A row's line of facts the card tells apart, in its own words and order, is held only while every fact is.
    const disclosing = document.createElement('div');
    disclosing.dataset.tourControl = 'disclosures';
    disclosing.style.cssText = 'position:fixed;left:0;top:96px;z-index:2147483647;width:300px;display:flex;flex-direction:column;background:#fff;color:#000;font:13px sans-serif';
    const subject = 'a label its own ellipsis cuts, whose focus discloses it';
    const facts = 'now · an author with a long name · 899b705';
    for (const [control, label, says] of [
      ['disclosed', subject, subject],
      ['misdisclosed', subject, 'another text altogether'],
      ['undisclosed', subject, undefined],
      ['factsdisclosed', facts, '899b705 by an author with a long name, just now'],
      ['factsmisdisclosed', facts, '899b705, just now'],
    ] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.control = control;
      button.style.cssText = 'display:block;width:120px;padding:0;border:0;background:#fff;color:#000;font:inherit;text-align:start';
      const text = document.createElement('span');
      text.style.cssText = 'display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      text.textContent = label;
      button.append(text);
      if (says !== undefined) {
        const card = document.createElement('div');
        card.id = `tour-control-${control}`;
        card.dataset.tourControl = 'description';
        card.setAttribute('role', 'tooltip');
        card.style.cssText = 'position:fixed;left:320px;top:96px;z-index:2147483647;width:240px;background:#fff;color:#000;font:13px sans-serif';
        card.hidden = true;
        card.textContent = says;
        document.body.append(card);
        button.addEventListener('focus', () => { card.hidden = false; button.setAttribute('aria-describedby', card.id); });
        button.addEventListener('blur', () => { card.hidden = true; button.removeAttribute('aria-describedby'); });
      }
      disclosing.append(button);
    }
    document.body.append(disclosing);
  });
  const host = page.locator('[data-tour-control="labels"]');
  const judge = (control: string): Promise<string[]> => host.locator(`[data-control="${control}"]`).evaluateAll(labelChecks, { textMin: TEXT_MIN, shownMin: SHOWN_MIN });
  const result: Record<string, unknown> = {};
  const reachable = await judge('reachable');
  const cut = await judge('cut');
  const middle = await page.locator('[data-tour-control="middle"] .mid').evaluateAll(labelChecks, { textMin: TEXT_MIN, shownMin: SHOWN_MIN });
  await page.locator('[data-tour-control="middle"]').evaluate((el) => el.remove());
  const disclosure = (control: string): Promise<string[]> => page.locator(`[data-tour-control="disclosures"] [data-control="${control}"]`).evaluateAll(labelChecks, { textMin: TEXT_MIN, shownMin: SHOWN_MIN });
  const disclosed = await disclosure('disclosed');
  const misdisclosed = await disclosure('misdisclosed');
  const undisclosed = await disclosure('undisclosed');
  const factsDisclosed = await disclosure('factsdisclosed');
  const factsMisdisclosed = await disclosure('factsmisdisclosed');
  await page.locator('[data-tour-control="disclosures"], [data-tour-control="description"]').evaluateAll((els) => { for (const el of els) el.remove(); });
  const after = await host.evaluate((el) => ({ left: Math.round(el.scrollLeft), snap: getComputedStyle(el).scrollSnapType }));
  // What the check works around, recorded: scrollIntoView under the snap, where it lands.
  result.snappedScrollIntoView = await host.evaluate((el) => {
    el.querySelector('[data-control="reachable"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return Math.round(el.scrollLeft);
  });
  await host.evaluate((el) => el.remove());
  Object.assign(result, { reachable, cut, middle, disclosed, misdisclosed, undisclosed, factsDisclosed, factsMisdisclosed, after });
  const wrong: string[] = [];
  if (reachable.length > 0) wrong.push(`a label the scroller can show whole fails: ${reachable.join('; ')}`);
  if (!cut.some((p) => p.includes('cut short with no tooltip'))) wrong.push(`a label cut with no tooltip passes: ${cut.join('; ') || 'no problem found'}`);
  if (middle.length > 0) wrong.push(`a folder shortened in the middle loses a part: ${middle.join('; ')}`);
  if (disclosed.length > 0) wrong.push(`a cut label whose focus discloses it whole fails: ${disclosed.join('; ')}`);
  if (!misdisclosed.some((p) => p.includes('does not hold it'))) wrong.push(`a cut label whose focus discloses another text passes: ${misdisclosed.join('; ') || 'no problem found'}`);
  if (!undisclosed.some((p) => p.includes('discloses nothing'))) wrong.push(`a cut label whose focus discloses nothing passes: ${undisclosed.join('; ') || 'no problem found'}`);
  if (factsDisclosed.length > 0) wrong.push(`a cut line of facts whose focus discloses each fails: ${factsDisclosed.join('; ')}`);
  if (!factsMisdisclosed.some((p) => p.includes('does not hold it'))) wrong.push(`a cut line of facts whose focus leaves one out passes: ${factsMisdisclosed.join('; ') || 'no problem found'}`);
  if (after.left !== 0 || !after.snap.includes('mandatory')) wrong.push(`the scroller was left at ${after.left}px, snapping ${after.snap}`);
  fitFailures.push(...wrong.map((w) => `check k control: ${w}`));
  result.wrong = wrong;
  return result;
}

async function graphProbe(page: Page, graph: Locator): Promise<Record<string, unknown>> {
  await emulate(page, SIZES[0]);
  await settle(page);
  // The graph scrolls; it neither zooms nor pans (design W5), so its scroll position is all a gesture can change.
  const scroll = (): Promise<{ left: number; top: number }> => graph.evaluate((el) => ({ left: Math.round(el.scrollLeft), top: Math.round(el.scrollTop) }));
  const result: Record<string, unknown> = {};
  result.cards = await graph.locator('.graph-card').evaluateAll((cards) => cards.map((card) => {
    const face = card.querySelector('.graph-card-face') as HTMLElement | null;
    const r = (face ?? card).getBoundingClientRect();
    const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      label: face?.getAttribute('aria-label') ?? '',
      tabIndex: face?.tabIndex ?? null,
      size: `${Math.round(r.width)}x${Math.round(r.height)}`,
      hit: !!at && !!face && (at === face || face.contains(at)),
    };
  }));
  result.edges = await graph.locator('.graph-edge').count();
  const box = await graph.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const start = await scroll();
    await page.mouse.wheel(0, 240);
    await pause(page, 300);
    result.wheel = { before: start, after: await scroll() };
    await page.keyboard.down('Shift');
    await page.mouse.wheel(0, 240);
    await page.keyboard.up('Shift');
    await pause(page, 600);
    result.shiftWheel = await scroll();
    await page.mouse.move(box.x + 20, box.y + box.height - 20);
    await page.mouse.down();
    await page.mouse.move(box.x + 140, box.y + box.height - 60, { steps: 8 });
    await page.mouse.up();
    await pause(page, 300);
    result.drag = await scroll();
  }
  const first = graph.locator('.graph-card-face[tabindex="0"]');
  await first.focus().catch(() => undefined);
  const keys: { key: string; focused: string }[] = [];
  for (const key of ['ArrowRight', 'Escape', 'ArrowDown', 'End', 'Home']) {
    await page.keyboard.press(key);
    await pause(page, 100);
    keys.push({ key, focused: await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName ?? '') });
  }
  result.keyboard = keys;
  await unemulate(page);
  return result;
}

// ---------------------------------------------------------------------- output

function writeReport(): void {
  fs.mkdirSync(OUT, { recursive: true });
  const failing: Record<CheckId, number> = { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0, h: 0, i: 0, j: 0, k: 0 };
  for (const record of states) for (const shot of record.shots) for (const c of shot.checks) if (!c.pass) failing[c.id] += 1;
  const report = {
    generatedAt: new Date().toISOString(),
    strict: STRICT,
    leg: legName(LEG),
    sizes: SIZES,
    themes: THEMES,
    shot: COMBINATIONS.filter((_, at) => owns(LEG, at)).map(({ theme, size }) => `${theme} ${size.width}x${size.height}`),
    checks: CHECK_NAMES,
    summary: {
      states: states.length,
      reached: states.filter((s) => s.reached).length,
      unreached: states.filter((s) => !s.reached).map((s) => ({ id: s.id, error: s.error })),
      shots: states.reduce((n, s) => n + s.shots.length, 0),
      failingShotsByCheck: failing,
    },
    states,
    probes,
    consoleErrors,
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);

  const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);
  const sections = states.map((record) => {
    const figures = record.shots.map((shot) => {
      const bad = shot.checks.filter((c) => !c.pass);
      const badges = bad.map((c) => `<li title="${escape(c.details.join('\n'))}"><b>${c.id}</b> ${escape(c.name)} (${c.count})</li>`).join('');
      return `<figure class="${shot.theme}"><a href="${escape(shot.file)}"><img loading="lazy" src="${escape(shot.file)}" alt="${escape(`${record.title}, ${shot.theme}, ${shot.width}x${shot.height}`)}"></a>`
        + `<figcaption>${shot.theme} · ${shot.width}x${shot.height}${bad.length ? `<ul>${badges}</ul>` : ' · all checks pass'}</figcaption></figure>`;
    }).join('');
    const notes = record.notes.map((n) => `<li>${escape(n)}</li>`).join('');
    const error = record.error ? `<p class="error">Not reached: ${escape(record.error)}</p>` : '';
    return `<section id="${escape(record.id)}"><h2>${escape(record.title)} <code>${escape(record.id)}</code></h2>${error}${notes ? `<ul class="notes">${notes}</ul>` : ''}<div class="grid">${figures}</div></section>`;
  }).join('\n');
  const nav = states.map((s) => `<a href="#${escape(s.id)}"${s.reached ? '' : ' class="error"'}>${escape(s.id)}</a>`).join(' ');
  fs.writeFileSync(path.join(OUT, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>Ordewell desktop tour</title><style>
body{font:13px/1.4 system-ui,sans-serif;margin:24px;background:#f4f4f5;color:#18181b}
nav{position:sticky;top:0;background:#f4f4f5;padding:8px 0;border-bottom:1px solid #d4d4d8}
nav a{margin-right:8px}
section{margin:32px 0}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
figure{margin:0;background:#fff;border:1px solid #e4e4e7;border-radius:6px;padding:6px}
figure.dark{background:#27272a;color:#e4e4e7}
img{width:100%;display:block;border-radius:3px}
figcaption ul{margin:4px 0 0;padding-left:16px;color:#b91c1c}
figure.dark figcaption ul{color:#fca5a5}
.error{color:#b91c1c}
</style></head><body><h1>Ordewell desktop tour</h1><p>${new Date().toISOString()} · ${STRICT ? 'strict' : 'report only'} · leg ${legName(LEG)} · checks: ${Object.entries(CHECK_NAMES).map(([id, name]) => `<b>${id}</b> ${escape(name)}`).join('; ')}</p><nav>${nav}</nav>\n${sections}</body></html>\n`);
}

// ----------------------------------------------------------------------- tour

test.beforeAll(() => {
  fs.rmSync(OUT, { recursive: true, force: true });
});

test.afterAll(async () => {
  for (const hold of holds) fs.rmSync(hold, { force: true });
  const visible: unknown[] = [];
  for (const app of apps) {
    await stubDialogs(app).catch(() => undefined);
    await closeApp(app).catch((error: unknown) => { visible.push(error); });
  }
  for (const daemon of daemons) daemon.kill('SIGKILL');
  mock?.kill();
  for (const port of ports) await untilListening(port, false);
  if (sandbox) removeSandbox(sandbox);
  if (visible.length) throw visible[0];
});

// What lets CI split the walk: whatever n it runs, legs 1..n shoot every combination once between them.
test('the legs partition the combinations', () => {
  for (let count = 1; count <= COMBINATIONS.length; count++) assertPartition(COMBINATIONS.length, count);
  expect(() => assertPartition(COMBINATIONS.length, COMBINATIONS.length + 1)).toThrow(/shoot nothing/);
  assertPartition(COMBINATIONS.length, LEG.count);
});

test('the visual tour', async () => {
  const box = makeSandbox('ordewell-desktop-tour-');
  sandbox = box;
  const holdFile = path.join(box.tmp, 'hold-planner');
  const started = await startMock(['--hold-file', holdFile]);
  mock = started.process;

  // Recents as a returning user has them: this repository, another project, and one since deleted.
  // The other project's name is longer than its card or a menu row, so the captures show how a name gives way.
  const LONG_PROJECT = 'another-project-whose-folder-name-runs-longer-than-any-card-or-menu-row';
  const other = path.join(box.tmp, LONG_PROJECT);
  fs.mkdirSync(other);
  fs.mkdirSync(box.userData, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(box.userData, 'recents.json'), JSON.stringify({
    version: 1,
    entries: [
      { path: box.repo, openedAt: new Date(now - 3_600_000).toISOString() },
      { path: other, openedAt: new Date(now - 86_400_000).toISOString() },
      { path: path.join(box.tmp, 'deleted-project'), openedAt: new Date(now - 7 * 86_400_000).toISOString() },
    ],
  }));

  // ------------------------------------------------------------ first launch
  const ownedPort = await freePort();
  // The tour's plan adds cards with long model names behind the e2e plan's two, for the graph's captures.
  const app = await launchApp(box, appEnv(box, ownedPort, started.port, { persona: 'desktop-tour' }), SWITCHES);
  apps.push(app);
  ports.push(ownedPort);
  watchConsole(app, 'launch 1');
  const welcome = await app.firstWindow();

  await state(welcome, 'welcome', 'Welcome window, with recents and the runner check done', async () => {
    await expect(welcome.locator('.welcome-runner[data-state]').first().or(welcome.getByText('The daemon did not list its runners'))).toBeVisible({ timeout: 60_000 });
    // Each live card has its branch and last session from the daemon, so the capture holds no skeletons.
    await expect(welcome.locator('.welcome-recent[data-path]')).toHaveCount(3);
    await expect(welcome.locator('.welcome-recent[data-state="loading"]')).toHaveCount(0, { timeout: 30_000 });
    await expect(welcome.locator('.welcome-recent[data-state="missing"]')).toHaveCount(1);
  }, {
    measure: async () => labelFit(welcome.getByRole('button', { name: LONG_PROJECT, exact: true }).or(welcome.getByTitle(other, { exact: true }))),
  });

  const win = await openFolder(app, welcome, box.repo).catch(() => undefined);
  const views = win?.getByRole('navigation', { name: 'Views' });
  const editor = win?.getByRole('main', { name: 'Centre' });
  const planPanel = win?.getByRole('complementary', { name: 'Plan', exact: true });
  const changes = win?.getByRole('navigation', { name: 'Changes' });
  // The planner tab's draft card offers the same Run: the title bar's is the frame's one.
  const approve = win?.locator('header.frame-title').getByRole('button', { name: 'Run', exact: true });
  const graphTab = async (): Promise<Locator> => {
    const tab = need(editor).getByRole('tab', { name: /Plan graph/ });
    if (await tab.count() > 0) await tab.click();
    else await need(planPanel).getByRole('button', { name: 'Open the plan graph' }).click();
    return need(editor).getByRole('grid', { name: 'Plan graph' });
  };
  const need = <T>(value: T | undefined): T => { if (value === undefined) throw new Error('the workspace window did not open'); return value; };

  // The welcome's other recents are the switcher's: the missing one is left out, as is this window's own.
  const switchMenu = () => need(win).getByRole('menu', { name: 'Switch project' });
  const openSwitcher = async (): Promise<void> => {
    if (await switchMenu().isVisible()) return;
    await need(win).locator('header.frame-title').getByRole('button', { name: /, Switch project$/ }).click();
    await expect(switchMenu().getByRole('menuitem', { name: 'Open Folder…' })).toBeVisible();
  };
  await state(win, 'project-switcher', 'The title bar\'s project switcher open: recent folders, Open Folder… and Open in new window', async () => {
    await expect(runnerListed(need(win), 'claude-code')).toBeAttached({ timeout: 60_000 });
    await openSwitcher();
  }, {
    ensure: openSwitcher,
    measure: async () => labelFit(switchMenu().getByRole('menuitem', { name: LONG_PROJECT })),
  });
  if (win && await switchMenu().isVisible()) await win.keyboard.press('Escape');

  await state(win, 'planning', 'Session while planning', async (record) => {
    const page = need(win);
    await expect(runnerListed(page, 'claude-code')).toBeAttached({ timeout: 60_000 });
    fs.writeFileSync(holdFile, '');
    await page.getByRole('button', { name: 'New session' }).click();
    const box2 = page.getByRole('textbox', { name: 'Message the planner' });
    await box2.fill(GOAL);
    await box2.press('Enter');
    // The mock streams its reasoning, then holds the answer while the file exists.
    await expect(page.locator('.activity-group-summary', { hasText: 'Thinking…' })).toBeVisible({ timeout: 30_000 });
    record.notes.push('the planner turn is held open by the mock provider\'s --hold-file until the captures are done');
  });
  fs.rmSync(holdFile, { force: true });

  await state(win, 'plan-approval', 'Plan approval', async () => {
    await expect(need(approve)).toBeVisible({ timeout: 90_000 });
  });

  await state(win, 'run-list', 'Run in progress: the planner, with the plan panel beside it', async () => {
    const page = need(win);
    await need(approve).click();
    await expect(need(planPanel).getByRole('button', { name: 'Add a greeting module' })).toBeVisible({ timeout: 60_000 });
    await pause(page, 1_000);
  });

  await state(win, 'run-graph', 'The same run, in the plan graph tab', async () => {
    const page = need(win);
    const graph = await graphTab();
    await expect(graph.getByRole('button', { name: /^#1 Add a greeting module, running/ })).toBeVisible({ timeout: 60_000 });
    await pause(page, 600);
    probes.labelCheckControl = await labelCheckControl(page);
    probes.graphNavigation = await graphProbe(page, graph);
    // The probe scrolled the view: bring its start back, as a fresh open shows it.
    await graph.evaluate((el) => el.scrollTo({ left: 0, top: 0 }));
    await expect(graph.locator('.graph-card').first()).toBeVisible();
  }, {
    // The tour plan's #3 has a title longer than its card: it gives way, titled.
    measure: async () => {
      const graph = need(editor).getByRole('grid', { name: 'Plan graph' });
      return labelFit(graph.getByTitle('Port the tokenizer to the streaming parser and keep every existing fixture passing', { exact: true }));
    },
  });

  await state(win, 'graph-reveal', 'A graph card clicked: its task opens in the plan panel', async () => {
    const graph = await graphTab();
    const tabs = need(editor).getByRole('tablist', { name: 'Editor tabs' }).getByRole('tab');
    const opened = await tabs.count();
    await graph.getByRole('button', { name: /^#1 Add a greeting module, / }).click();
    await expect(need(planPanel).getByRole('button', { name: /^#1 Add a greeting module, / })).toHaveAttribute('aria-expanded', 'true');
    await expect(tabs).toHaveCount(opened);
  });

  await state(win, 'task-details', 'Task Details', async () => {
    // Only a card's Open chat opens the task's tab; Details is a view of it.
    const card = need(planPanel).locator('.task-card').filter({ has: need(win).getByRole('button', { name: /^#1 Add a greeting module, / }) });
    await card.getByRole('button', { name: 'Open chat' }).click();
    await expect(need(editor).getByRole('heading', { name: '#1 Add a greeting module' })).toBeVisible();
    await need(editor).getByRole('tablist', { name: 'Task view' }).getByRole('tab', { name: 'Details' }).click();
  });

  await state(win, 'task-chat', 'Task Chat', async () => {
    await need(editor).getByRole('tablist', { name: 'Task view' }).getByRole('tab', { name: 'Chat' }).click();
    await expect(need(editor).locator('.task-log-container .chat-msg-content').first()).toBeVisible({ timeout: 30_000 });
  });

  // The chats with the plan panel closed, so the tab is all the room the chat has (checklist L7).
  const planClosed = async (): Promise<void> => {
    const page = need(win);
    const collapse = page.getByRole('button', { name: 'Collapse the plan panel' });
    if (await collapse.isVisible().catch(() => false)) await collapse.click();
  };
  const fullSize = (size: Size): boolean => size.width === 1920 && size.height === 1080;
  await state(win, 'task-chat-full-width', 'Task Chat across the whole tab, plan panel closed', async () => {
    await planClosed();
    await expect(need(editor).locator('.task-log-container .chat-msg-content').first()).toBeVisible({ timeout: 30_000 });
  }, {
    ensure: planClosed,
    measure: async (size) => fullSize(size)
      ? chatFill(need(editor).locator('.session-task-chat'), { body: '.task-log-body', composer: '.task-log-input' })
      : undefined,
  });

  await state(win, 'planner-chat-full-width', 'Planner chat across the whole tab, plan panel closed', async () => {
    await planClosed();
    await need(editor).getByRole('tab', { name: 'Planner' }).click();
    await expect(need(editor).locator('.chat-layout-conversation .message-list .chat-msg-content').first()).toBeVisible({ timeout: 30_000 });
  }, {
    ensure: planClosed,
    measure: async (size) => fullSize(size)
      ? chatFill(need(editor).locator('.chat-layout-conversation'), { body: '.message-list', composer: '.chat-input textarea' })
      : undefined,
  });
  await need(win).getByRole('button', { name: 'Expand the plan panel' }).click().catch(() => undefined);

  await state(win, 'explorer-file', 'Explorer with a file open', async () => {
    const page = need(win);
    await need(views).getByRole('tab', { name: 'Explorer' }).click();
    await page.getByRole('button', { name: 'Your checkout', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /Task #1 worktree/ }).click();
    const tree = page.getByRole('tree', { name: 'Files in Task #1' });
    await tree.getByRole('treeitem', { name: /^src/ }).click();
    const file = tree.getByRole('treeitem', { name: /greeting\.ts/ });
    await expect(file).toBeVisible({ timeout: 30_000 });
    await file.dblclick();
    await expect(need(editor).locator('.monaco-editor').first()).toBeVisible({ timeout: 30_000 });
    await pause(page, 800);
  });

  await state(win, 'changes-comment', 'Changes: a task diff with a line comment', async () => {
    const page = need(win);
    await need(views).getByRole('tab', { name: 'Changes' }).click();
    const taskOne = need(changes).getByRole('region', { name: 'Task #1: Add a greeting module' });
    await taskOne.getByRole('button', { name: /greeting\.ts/ }).click({ timeout: 60_000 });
    const diff = page.getByTestId('monaco-diff-host');
    await expect(diff).toBeVisible();
    await diff.locator('.editor.modified .view-line').filter({ hasText: 'greeting' }).first().click();
    await page.getByRole('button', { name: 'Comment to task #1' }).click();
    await page.getByRole('textbox', { name: 'Comment to task #1' }).fill(COMMENT);
  });
  await need(win).getByRole('button', { name: 'Send to task #1' }).click().catch(() => undefined);

  await state(win, 'needs-you', 'Needs you popover with an approval', async () => {
    const page = need(win);
    await expect(page.locator('header.frame-title').getByRole('button', { name: 'Needs you, 1' })).toBeVisible({ timeout: 90_000 });
    await page.locator('header.frame-title').getByRole('button', { name: 'Needs you, 1' }).click();
    await expect(page.getByRole('dialog', { name: 'Needs you' })).toBeVisible();
  }, {
    ensure: async () => {
      const page = need(win);
      if (await page.getByRole('dialog', { name: 'Needs you' }).isVisible()) return;
      await page.locator('header.frame-title').getByRole('button', { name: /^Needs you/ }).click();
    },
  });

  // The rest of the run: answer the checkpoint, and let task #2 pass.
  await (async () => {
    const page = need(win);
    // The popover and the Sessions sidebar each list the item; answer it where the sidebar shows it.
    await page.keyboard.press('Escape');
    const sessions = page.getByRole('navigation', { name: 'Sessions' });
    if (!await sessions.isVisible()) await need(views).getByRole('tab', { name: /^Sessions/ }).click();
    await sessions.getByRole('button', { name: 'Approve: #2 Add a farewell module' }).click();
    const graph = await graphTab();
    // What is over is counted, and its card is gone.
    await expect(need(editor).getByRole('button', { name: '2 done in all' })).toBeVisible({ timeout: 90_000 });
    await expect(graph).toBeVisible();
    await expect(sessions.getByRole('button', { name: /Merge all: / })).toBeVisible({ timeout: 60_000 });
  })().catch((error: unknown) => { probes.runFinish = `the run did not finish: ${String(error)}`; });

  // Every kind of card at once: what matters now, the whole plan, and what a count holds.
  const show = (name: 'Now' | 'Whole plan') => need(editor).getByRole('group', { name: 'Show' }).getByRole('button', { name });
  await state(win, 'graph-cards', 'The plan graph with every kind of card, what matters now', async () => {
    const page = need(win);
    const graph = await graphTab();
    await expect(graph.getByRole('button', { name: /^#3 Port the tokenizer/ })).toBeVisible({ timeout: 30_000 });
    await pause(page, 600);
  });

  await state(win, 'graph-whole', 'The same plan whole, a column for each stage', async () => {
    const page = need(win);
    const graph = await graphTab();
    await show('Whole plan').click();
    await expect(graph.getByRole('columnheader', { name: /^Stage 1/ })).toBeVisible();
    await pause(page, 600);
  });
  await show('Now').click().catch(() => undefined);

  await state(win, 'graph-done', 'What is over, opened from its count', async () => {
    const page = need(win);
    await need(editor).getByRole('button', { name: '2 done in all' }).click();
    await expect(need(editor).getByRole('dialog', { name: 'Done' }).getByRole('button')).toHaveCount(2);
    await pause(page, 600);
  }, {
    ensure: async () => {
      const list = need(editor).getByRole('dialog', { name: 'Done' });
      if (!await list.isVisible()) await need(editor).getByRole('button', { name: '2 done in all' }).click();
    },
  });
  await win?.keyboard.press('Escape');

  await state(win, 'checkout-commit', 'Checkout changes with the commit box', async () => {
    const page = need(win);
    fs.appendFileSync(path.join(box.repo, 'README.md'), '\nA line written in the checkout.\n');
    fs.writeFileSync(path.join(box.repo, 'NOTES.md'), '# notes\n');
    await need(views).getByRole('tab', { name: 'Changes' }).click();
    await need(changes).getByRole('button', { name: 'Refresh changes' }).first().click().catch(() => undefined);
    const message = page.getByRole('textbox', { name: /^Commit message for/ });
    await expect(message).toBeVisible({ timeout: 30_000 });
    await expect(need(changes).getByText('NOTES.md').first()).toBeVisible({ timeout: 30_000 });
    await message.fill('Note what the checkout is for');
  });

  // Branch folders, History and a Fetch held pending need a remote and slash-named branches the run made none of.
  // Its upload-pack waits while the hold file exists, so the Fetch stays pending for every capture and ends on release.
  const gitSide = (): Locator => need(win).getByRole('navigation', { name: 'Git' });
  const gitView = (name: 'Branches' | 'History'): Locator => gitSide().getByRole('group', { name: 'Git sidebar view' }).getByRole('button', { name });
  // The activity tab toggles: clicking it while an earlier state left Git showing would close the sidebar.
  const openGit = async (): Promise<void> => { if (!await gitSide().isVisible()) await need(views).getByRole('tab', { name: 'Git' }).click(); };
  const fetchButton = (): Locator => gitSide().getByRole('group', { name: /^Sync / }).getByRole('button', { name: 'Fetch', exact: true });
  const editorTabs = (): Locator => need(editor).getByRole('tablist', { name: 'Editor tabs' }).getByRole('tab');
  const holdFetch = path.join(box.tmp, 'hold-fetch');
  holds.push(holdFetch);
  const FOLDED = ['feature/sso', 'feature/search-box'];
  // A branch, a commit subject and a file path longer than any row they land in: each must still show a useful part, titled.
  const LONG_BRANCH = 'feature/search-box-rewritten-for-unicode-normalisation-and-very-long-query-strings';
  const LONG_SUBJECT = 'Normalise every query string to NFC before it reaches the search index, so accented names match however they were typed';
  const LONG_DIR = ['src', 'search', 'normalisation-of-composed-and-decomposed-unicode-forms'];
  const LONG_FILE = 'unicode-query-normaliser-for-composed-and-decomposed-forms.ts';
  const longSide = path.join(box.tmp, 'long-branch');
  let longSha = '';
  // The branch row sits in the feature folder, which a refresh may leave folded.
  const browseLong = async (): Promise<void> => {
    await openGit();
    await gitView('Branches').click();
    const folder = gitSide().getByRole('button', { name: /^feature/ }).and(gitSide().locator('[aria-expanded]'));
    await expect(folder.first()).toBeVisible({ timeout: 30_000 });
    if (await folder.first().getAttribute('aria-expanded') !== 'true') await folder.first().click();
    await gitSide().getByRole('button', { name: LONG_BRANCH, exact: true }).click();
    await expect(gitSide().getByRole('list', { name: `History of ${LONG_BRANCH}`, exact: true })).toBeVisible({ timeout: 30_000 });
  };
  // The row's name goes on past the subject (by its author, its age, its refs), so it is matched from the start, not whole.
  const longRow = (): Locator => gitSide().getByRole('button', { name: new RegExp(`^Commit ${longSha}: ${LONG_SUBJECT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(, |$)`) });

  await state(win, 'git-branch-folders', 'Git Branches: slash-named branches folded under feature/, one name longer than the sidebar, and a remote', async () => {
    const origin = path.join(box.tmp, 'origin.git');
    const uploadPack = path.join(box.tmp, 'held-upload-pack.sh');
    fs.writeFileSync(uploadPack, `#!/bin/sh\nwhile [ -e '${holdFetch}' ]; do sleep 0.1; done\nexec git upload-pack "$@"\n`, { mode: 0o755 });
    git(box, 'init', '-q', '--bare', origin);
    git(box, 'remote', 'add', 'origin', origin);
    git(box, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git(box, 'config', 'remote.origin.uploadpack', uploadPack);
    for (const name of FOLDED) git(box, 'branch', name);
    // The long branch's commit is made in a worktree of its own, so the checkout and its index stay as the earlier states left them.
    git(box, 'worktree', 'add', '-q', '-b', LONG_BRANCH, longSide);
    fs.mkdirSync(path.join(longSide, ...LONG_DIR), { recursive: true });
    fs.writeFileSync(path.join(longSide, ...LONG_DIR, LONG_FILE), 'export const normalise = (query: string): string => query.normalize(\'NFC\');\n');
    git(box, '-C', longSide, 'add', '.');
    git(box, '-C', longSide, 'commit', '-q', '-m', LONG_SUBJECT);
    git(box, 'worktree', 'remove', longSide);
    longSha = git(box, 'rev-parse', '--short=7', LONG_BRANCH).trim();
    await openGit();
    await gitView('Branches').click();
    await gitSide().getByRole('button', { name: /^Reload branches/ }).click();
    const folder = gitSide().getByRole('button', { name: /^feature/ }).and(gitSide().locator('[aria-expanded]'));
    await expect(folder.first()).toBeVisible({ timeout: 30_000 });
    if (await folder.first().getAttribute('aria-expanded') !== 'true') await folder.first().click();
    const inside = gitSide().getByRole('list', { name: 'feature', exact: true });
    for (const name of [...FOLDED, LONG_BRANCH]) await expect(inside.getByRole('button', { name, exact: true })).toBeVisible();
    await expect(gitSide().getByRole('button', { name: 'origin/main', exact: true })).toBeVisible();
    await expect(gitView('Branches')).toHaveAttribute('aria-pressed', 'true');
  }, {
    measure: async () => labelFit(gitSide().getByRole('button', { name: LONG_BRANCH, exact: true })
      .or(gitSide().getByRole('group', { name: 'Your checkout' }).getByTitle(/^Your checkout: /))),
  });

  await state(win, 'git-graph', 'Git graph in the sidebar: a branch picked in Branches replaces the list with its history, the centre\'s tabs unchanged', async () => {
    const opened = await editorTabs().count();
    const active = await editorTabs().and(need(win).locator('[aria-selected="true"]')).getAttribute('title');
    await browseLong();
    await expect(gitView('History')).toHaveAttribute('aria-pressed', 'true');
    await expect(gitView('Branches')).toHaveAttribute('aria-pressed', 'false');
    await expect(longRow()).toBeVisible({ timeout: 30_000 });
    await expect(gitSide().getByText(/^Browsing only: your checkout stays on /)).toBeVisible();
    await expect(gitSide().getByRole('button', { name: 'Show your checkout’s history' })).toBeVisible();
    // The graph lives under the left navigation now: the centre has no commit list and kept every tab it had, the same one in front.
    await expect(need(win).getByRole('list', { name: 'Commits' })).toHaveCount(0);
    await expect(editorTabs()).toHaveCount(opened);
    if (active !== null) await expect(editorTabs().and(need(win).locator('[aria-selected="true"]'))).toHaveAttribute('title', active);
  }, {
    measure: async () => labelFit(longRow().or(gitSide().getByText(/^Browsing only: /))),
  });

  await state(win, 'git-commit', 'A commit picked in History: it opens in a preview tab, the sidebar still on the history', async () => {
    if (!await longRow().isVisible()) await browseLong();
    const titles = (): Promise<string[]> => editorTabs().evaluateAll((tabs) => tabs.map((t) => t.getAttribute('title') ?? ''));
    const before = await titles();
    // A group holds one preview at most: an earlier one (a file opened from the explorer, say) gives its place to the commit.
    const previews = before.filter((t) => / \(preview: /.test(t) && !t.startsWith(`Commit ${longSha} `));
    const kept = before.filter((t) => !/ \(preview: /.test(t));
    await longRow().click();
    const tab = editorTabs().filter({ hasText: `Commit ${longSha}` });
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(tab).toHaveAttribute('title', /\(preview: /);
    await expect(editorTabs()).toHaveCount(kept.length + 1);
    await expect.poll(titles).toEqual(expect.arrayContaining(kept));
    for (const replaced of previews) await expect.poll(titles).not.toContain(replaced);
    const detail = need(editor).getByRole('complementary', { name: 'Commit' });
    await expect(detail.getByRole('heading', { name: LONG_SUBJECT })).toBeVisible({ timeout: 30_000 });
    await expect(detail.getByRole('button', { name: [...LONG_DIR, LONG_FILE].join('/') })).toBeVisible();
    await expect(longRow()).toHaveAttribute('aria-current', 'true');
    await expect(gitSide().getByRole('list', { name: `History of ${LONG_BRANCH}`, exact: true })).toBeVisible();
  }, {
    measure: async () => {
      const detail = need(editor).getByRole('complementary', { name: 'Commit' });
      return labelFit(detail.getByRole('heading', { name: LONG_SUBJECT })
        .or(detail.getByRole('button', { name: [...LONG_DIR, LONG_FILE].join('/') }))
        .or(longRow()));
    },
  });

  await state(win, 'git-commit-file', 'A commit\'s file opened: its diff in a preview tab, the commit\'s tab kept beside it', async () => {
    const detail = need(editor).getByRole('complementary', { name: 'Commit' });
    if (!await detail.isVisible()) {
      if (!await longRow().isVisible()) await browseLong();
      await longRow().click();
    }
    const opened = await editorTabs().count();
    await detail.getByRole('button', { name: [...LONG_DIR, LONG_FILE].join('/') }).click();
    const diff = editorTabs().filter({ hasText: `${LONG_FILE} @ ${longSha}` });
    await expect(diff).toHaveAttribute('aria-selected', 'true');
    await expect(diff).toHaveAttribute('title', /\(preview: /);
    // Opening a file keeps the commit: its preview tab became a kept one rather than giving way to the diff.
    await expect(editorTabs().filter({ hasText: `Commit ${longSha}` })).toHaveAttribute('title', `Commit ${longSha}`);
    await expect(editorTabs()).toHaveCount(opened + 1);
    await expect(gitSide().getByRole('list', { name: `History of ${LONG_BRANCH}`, exact: true })).toBeVisible();
  }, {
    measure: async () => labelFit(editorTabs().filter({ hasText: `${LONG_FILE} @ ${longSha}` })),
  });

  await state(win, 'git-history', 'Git History from the palette\'s Git: Show history: the sidebar back on the checkout\'s commits, the centre\'s tabs unchanged', async () => {
    const page = need(win);
    // The reset beside the scope leaves a browsed branch for the checkout's own history.
    await browseLong();
    await gitSide().getByRole('button', { name: 'Show your checkout’s history' }).click();
    await expect(gitSide().getByRole('list', { name: 'History', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(gitSide().getByRole('button', { name: 'Show your checkout’s history' })).toHaveCount(0);
    // Browse again and leave Git for Sessions: the command must bring Git back, on History, and drop the browsed branch.
    await browseLong();
    await gitView('Branches').click();
    await need(views).getByRole('tab', { name: /^Sessions/ }).click();
    await expect(gitSide()).toBeHidden();
    const opened = await editorTabs().count();
    const active = await editorTabs().and(page.locator('[aria-selected="true"]')).getAttribute('title');
    await page.keyboard.press('ControlOrMeta+K');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await palette.getByRole('combobox', { name: 'Search commands' }).fill('Git: Show history');
    await expect(palette.getByRole('option', { selected: true })).toHaveText(/^Git: Show history/);
    await page.keyboard.press('Enter');
    await expect(palette).toBeHidden();
    await expect(gitView('History')).toHaveAttribute('aria-pressed', 'true');
    await expect(gitView('Branches')).toHaveAttribute('aria-pressed', 'false');
    const rows = gitSide().getByRole('list', { name: 'History', exact: true }).getByRole('button', { name: /^Commit [0-9a-f]{7}: / });
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    await expect(gitSide().getByRole('list', { name: `History of ${LONG_BRANCH}`, exact: true })).toHaveCount(0);
    await expect(gitSide().getByRole('list', { name: 'feature', exact: true })).toHaveCount(0);
    await expect(page.getByRole('list', { name: 'Commits' })).toHaveCount(0);
    await expect(editorTabs()).toHaveCount(opened);
    if (active !== null) await expect(editorTabs().and(page.locator('[aria-selected="true"]'))).toHaveAttribute('title', active);
  });

  await state(win, 'git-fetch-busy', 'Git Fetch pending, back on Branches: its icon turning, Pull and Push held', async () => {
    await openGit();
    await gitView('Branches').click();
    await expect(gitSide().getByRole('list', { name: 'feature', exact: true })).toBeVisible();
    fs.writeFileSync(holdFetch, '');
    await fetchButton().click();
    await expect(fetchButton()).toHaveAttribute('aria-busy', 'true');
    await expect(fetchButton()).toBeDisabled();
    await expect(fetchButton().locator('.ow-spin')).toBeVisible();
    const sync = gitSide().getByRole('group', { name: /^Sync / });
    await expect(sync.getByRole('button', { name: 'Pull', exact: true })).toBeDisabled();
    await expect(sync.getByRole('button', { name: 'Push', exact: true })).toBeDisabled();
  }, {
    restore: async () => {
      fs.rmSync(holdFetch, { force: true });
      await expect(fetchButton()).toBeEnabled({ timeout: 30_000 });
    },
  });
  // A pull fetches first, so the same hold keeps it pending. Its upstream is one commit past HEAD with HEAD's own
  // tree: the pull that lands on release changes no file, and HEAD is put back after it.
  const PULL_BRANCH = 'tour-pull';
  // While it runs its word says so: "Pulling".
  const pullButton = (): Locator => gitSide().getByRole('group', { name: /^Sync / }).getByRole('button', { name: /^Pull(ing)?$/ });
  let beforePull = '';
  const unpull = (): void => {
    if (!beforePull) return;
    if (git(box, 'rev-parse', 'HEAD').trim() !== beforePull) git(box, 'reset', '-q', '--soft', beforePull);
    git(box, 'branch', '--unset-upstream');
    beforePull = '';
  };
  await state(win, 'git-pull-busy', 'Git Pull pending after its confirm: "Pulling", its arrow gliding down to a still line, Fetch and Push held', async () => {
    await openGit();
    await gitView('Branches').click();
    const head = git(box, 'rev-parse', 'HEAD').trim();
    const next = git(box, 'commit-tree', `${head}^{tree}`, '-p', head, '-m', 'Upstream moved on').trim();
    git(box, 'push', '-q', 'origin', `${next}:refs/heads/${PULL_BRANCH}`);
    git(box, 'update-ref', `refs/remotes/origin/${PULL_BRANCH}`, next);
    beforePull = head;
    git(box, 'branch', `--set-upstream-to=origin/${PULL_BRANCH}`);
    await gitSide().getByRole('button', { name: /^Reload branches/ }).click();
    await expect(pullButton()).toBeEnabled({ timeout: 30_000 });
    fs.writeFileSync(holdFetch, '');
    await pullButton().click();
    await need(win).getByRole('dialog', { name: /^Pull / }).getByRole('button', { name: 'Pull from origin', exact: true }).click();
    await expect(pullButton()).toHaveAttribute('aria-busy', 'true');
    await expect(pullButton()).toBeDisabled();
    // The arrow moves and the line under it does not: no turn on the icon itself.
    await expect(pullButton().locator('svg.ow-glide .ow-glide-down')).toBeVisible();
    await expect(pullButton()).toHaveAccessibleName('Pulling');
    await expect(pullButton().locator('.ow-spin')).toHaveCount(0);
    await expect(fetchButton()).toBeDisabled();
    await expect(gitSide().getByRole('group', { name: /^Sync / }).getByRole('button', { name: 'Push', exact: true })).toBeDisabled();
  }, {
    restore: async () => {
      fs.rmSync(holdFetch, { force: true });
      await expect(pullButton()).not.toHaveAttribute('aria-busy', 'true', { timeout: 30_000 });
      unpull();
    },
  });
  // Whether or not the states were reached, the later ones meet the repository and the centre as they did before these.
  fs.rmSync(holdFetch, { force: true });
  await expect(fetchButton()).toBeEnabled({ timeout: 30_000 }).catch(() => undefined);
  try { unpull(); } catch (error) { probes.gitStatesCleanup = `the tour's pull was not undone: ${String(error)}`; }
  for (const title of [`${LONG_FILE} @ ${longSha}`, `Commit ${longSha}`]) {
    const close = need(editor).getByRole('button', { name: `Close ${title}`, exact: true });
    if (await close.count() > 0) await close.click().catch(() => undefined);
  }
  try {
    git(box, 'remote', 'remove', 'origin');
    if (fs.existsSync(longSide)) git(box, 'worktree', 'remove', '--force', longSide);
    const made = git(box, 'branch', '--list', '--format=%(refname:short)', ...FOLDED, LONG_BRANCH).split('\n').filter(Boolean);
    if (made.length > 0) git(box, 'branch', '-D', ...made);
  } catch (error) {
    probes.gitStatesCleanup = `the tour's remote and branches were not all removed: ${String(error)}`;
  }

  const reviewToggle = (): Locator => need(changes).getByRole('heading', { name: /^Review/ }).getByRole('button');
  await state(win, 'changes-review-folded', 'Changes: Review folded, the whole run and Merge all still shown', async () => {
    await need(views).getByRole('tab', { name: 'Changes' }).click();
    await expect(reviewToggle()).toBeVisible({ timeout: 30_000 });
    if (await reviewToggle().getAttribute('aria-expanded') !== 'false') await reviewToggle().click();
    await expect(reviewToggle()).toHaveAttribute('aria-expanded', 'false');
    await expect(need(changes).getByRole('region', { name: /^Task #1/ })).toHaveCount(0);
    await expect(need(changes).getByRole('region', { name: 'Whole run vs base' })).toBeVisible({ timeout: 30_000 });
    await expect(need(changes).getByRole('button', { name: 'Merge all…' })).toBeVisible();
  }, {
    restore: async () => {
      if (await reviewToggle().getAttribute('aria-expanded') === 'false') await reviewToggle().click();
    },
  });

  await state(win, 'terminal', 'Terminal open', async () => {
    const page = need(win);
    await need(views).getByRole('tab', { name: /^Sessions/ }).click();
    await page.keyboard.press('Control+Backquote');
    await expect(page.getByRole('tablist', { name: 'Terminals' })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 30_000 });
    await page.locator('.xterm').first().click();
    await page.keyboard.type('git log --oneline -3\n');
    await pause(page, 1_000);
  });

  await state(win, 'settings', 'Settings, grouped in sections with Theme first', async () => {
    const page = need(win);
    if (await page.getByRole('tablist', { name: 'Terminals' }).isVisible()) await page.keyboard.press('Control+Backquote');
    await page.getByRole('button', { name: /^Settings/ }).first().click();
    await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: 'Run', exact: true })).toBeVisible({ timeout: 30_000 });
  });

  await state(win, 'settings-allowlist', 'Settings, a runner\'s model picker open with a search typed and models ticked', async (record) => {
    const page = need(win);
    // A catalog that scrolls and ids that truncate: the real four models would leave the row and title checks untested.
    await fakeDaemon(app, { models: { modelsByRunner: { 'claude-code': ALLOWLIST_MODELS } } });
    const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
    await refresh.click();
    await expect(refresh).toBeEnabled({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Edit Claude Code models' }).click();
    const picker = page.getByRole('listbox', { name: 'Claude Code models' });
    await expect(picker).toBeVisible({ timeout: 30_000 });
    const options = picker.getByRole('option');
    await expect(options).toHaveCount(ALLOWLIST_MODELS.length, { timeout: 30_000 });
    const listed = await options.count();
    record.notes.push(`the runner lists ${listed} models`);
    for (let at = 0; at < Math.min(3, listed); at++) await options.nth(at).click();
    await page.getByRole('searchbox', { name: /Search Claude Code models/ }).fill('o');
    await page.getByRole('heading', { name: 'Runners' }).scrollIntoViewIfNeeded();
    // The write goes out on its own once the ticking pauses.
    await expect(page.getByRole('status').filter({ hasText: /of \d+ allowed/ })).toBeVisible();
    await pause(page, 1_200);
  }, {
    // At each tour size, and again in a 900x600 window, where the list's cap is shortest and a squeezed row would show first.
    measure: async (size) => {
      const page = need(win);
      const list = page.getByRole('listbox', { name: 'Claude Code models' });
      const here = await allowlistLayout(list);
      await emulate(page, { width: 900, height: 600 });
      await pause(page, 300);
      const small = await allowlistLayout(list);
      await emulate(page, size);
      await pause(page, 300);
      const details = [...here.details, ...small.details.map((line) => `at 900x600: ${line}`)];
      return { ...here, pass: here.pass && small.pass, count: here.count + small.count, details };
    },
    // The fake ids must not stay ticked into the plans after this state: clear the allowlist, then the catalog.
    restore: async () => {
      const all = need(win).getByRole('button', { name: 'Allow all models' });
      if (await all.isEnabled().catch(() => false)) {
        await all.click();
        await expect(need(win).getByRole('status').filter({ hasText: /^All \d+ allowed$/ })).toBeVisible({ timeout: 30_000 }).catch(() => undefined);
      }
      await fakeDaemon(app, undefined);
    },
  });

  await state(win, 'settings-allowlist-opencode', 'Settings, OpenCode\'s model picker open on a catalog of provider-qualified ids', async (record) => {
    const page = need(win);
    await fakeDaemon(app, {
      runners: fakedRunners(MIXED_RUNNERS.map((runner) => (runner.id === 'opencode' ? { ...runner, enabled: true } : runner))),
      models: { modelsByRunner: { opencode: OPENCODE_MODELS } },
    });
    const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
    await refresh.click();
    await expect(refresh).toBeEnabled({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Edit OpenCode models' }).click();
    const picker = page.getByRole('listbox', { name: 'OpenCode models' });
    await expect(picker).toBeVisible({ timeout: 30_000 });
    const options = picker.getByRole('option');
    await expect(options).toHaveCount(OPENCODE_MODELS.length, { timeout: 30_000 });
    record.notes.push(`the runner lists ${await options.count()} models`);
    await options.nth(1).click();
    await picker.scrollIntoViewIfNeeded();
    await pause(page, 1_200);
  }, {
    measure: async (size, theme) => {
      const page = need(win);
      const list = page.getByRole('listbox', { name: 'OpenCode models' });
      const here = await allowlistLayout(list);
      await emulate(page, { width: 900, height: 600 });
      await pause(page, 300);
      const small = await allowlistLayout(list);
      if (size.width === 1280) {
        await list.scrollIntoViewIfNeeded();
        await pause(page, 200);
        const { data } = await (await cdpOf(page)).send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(OUT, `settings-allowlist-opencode--${theme}--900x600.png`), Buffer.from(data, 'base64'));
      }
      await emulate(page, size);
      await pause(page, 300);
      const details = [...here.details, ...small.details.map((line) => `at 900x600: ${line}`)];
      return { ...here, pass: here.pass && small.pass, count: here.count + small.count, details };
    },
    restore: async () => {
      const all = need(win).getByRole('group', { name: 'OpenCode model allowlist' }).getByRole('button', { name: 'Allow all models' });
      if (await all.isEnabled().catch(() => false)) await all.click();
      await pause(need(win), 600);
      await fakeDaemon(app, undefined);
    },
  });

  // Advanced is last in the tab and closed until opened: its heading is scrolled into view so the shot is of it.
  await state(win, 'settings-advanced-closed', 'Settings with Advanced collapsed, the last section', async () => {
    const page = need(win);
    const advanced = page.getByRole('button', { name: 'Advanced' });
    await expect(advanced).toHaveAttribute('aria-expanded', 'false', { timeout: 30_000 });
    await advanced.scrollIntoViewIfNeeded();
  });

  await state(win, 'settings-advanced-open', 'Settings with Advanced open: planned-with line, wake-up reads, Experimental', async () => {
    const page = need(win);
    const advanced = page.getByRole('button', { name: 'Advanced' });
    await advanced.click();
    await expect(advanced).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('checkbox', { name: /Planned-with line in commits/ })).toBeVisible();
    await expect(page.getByRole('textbox', { name: /Wake-up reads/ })).toBeVisible();
    await page.getByRole('heading', { name: 'Experimental' }).scrollIntoViewIfNeeded();
  });

  // A fresh settings file keeps no tree budget, so the confirmation asks for one.
  await state(win, 'settings-subplanners-confirm', 'Advanced: Subplanners asking to turn on, a first tree budget typed', async () => {
    const page = need(win);
    await page.getByRole('checkbox', { name: /Subplanners/ }).click();
    const ask = page.getByRole('group', { name: 'Turn Subplanners on' });
    await expect(ask).toBeVisible();
    await ask.getByRole('textbox', { name: /Tree budget/ }).fill('40');
    await expect(ask.getByRole('button', { name: 'Turn on' })).toBeEnabled();
    // The box is taller than a short window's spare room: its buttons are what must show.
    await ask.getByRole('button', { name: 'Cancel' }).scrollIntoViewIfNeeded();
  });

  await state(win, 'settings-subplanners-on', 'Advanced with Subplanners on: tree budget and depth', async () => {
    const page = need(win);
    await page.getByRole('group', { name: 'Turn Subplanners on' }).getByRole('button', { name: 'Turn on' }).click();
    await expect(page.getByRole('checkbox', { name: /Subplanners/ })).toBeChecked({ timeout: 30_000 });
    await expect(page.getByRole('textbox', { name: /Maximum depth/ })).toBeVisible();
    await page.getByRole('textbox', { name: /Maximum depth/ }).scrollIntoViewIfNeeded();
  });

  // Restore defaults is disabled while every setting is at its default, so one is moved first.
  await state(win, 'settings-restore-confirm', 'Run asking whether to restore its defaults', async () => {
    const page = need(win);
    // Subplanners go off again, so nothing after this tour state runs with a tree on.
    await page.getByRole('checkbox', { name: /Subplanners/ }).click();
    await expect(page.getByRole('checkbox', { name: /Subplanners/ })).not.toBeChecked({ timeout: 30_000 });
    const parallel = page.getByRole('textbox', { name: /^Parallel tasks/ });
    await parallel.fill('7');
    await parallel.press('Enter');
    const restore = page.getByRole('button', { name: 'Restore defaults' });
    await expect(restore).toBeEnabled({ timeout: 30_000 });
    await restore.click();
    await expect(page.getByText('Restore Run settings to their defaults?')).toBeVisible();
    await page.getByRole('heading', { name: 'Run', exact: true }).scrollIntoViewIfNeeded();
  });

  await state(win, 'settings-restored', 'Run after Restore: back at its defaults, the button disabled again', async () => {
    const page = need(win);
    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Restore defaults' })).toBeDisabled({ timeout: 30_000 });
    await expect(page.getByRole('textbox', { name: /^Parallel tasks/ })).not.toHaveValue('7');
  });

  await state(win, 'squeezed', 'Squeezed: sidebar and plan panel at their maximum widths', async (record) => {
    const page = need(win);
    // Settings' model picker was left open by an earlier state; close it so it is not in every later shot.
    const doneEditing = page.getByRole('button', { name: 'Done editing Claude Code models' });
    if (await doneEditing.isVisible()) await doneEditing.click();
    if (await page.getByRole('tablist', { name: 'Terminals' }).isVisible()) await page.keyboard.press('Control+Backquote');
    if (!await page.getByRole('navigation', { name: 'Sessions' }).isVisible()) await need(views).getByRole('tab', { name: /^Sessions/ }).click();
    probes.sashDrag = await sashProbe(page);
    record.notes.push('panes were dragged at 1280x800, then set to their maximum with End on each separator');
  });

  await state(win, 'plan-card-fit', 'The widest plan cards, expanded, at the plan panel\'s minimum width', async (record) => {
    const page = need(win);
    const panel = need(planPanel);
    // A finished task: its handoff, its badges and Open chat.
    // What is over is folded to its count while anything is left.
    const doneFold = panel.getByRole('button', { name: /^[▸▾]? ?Done \d/ });
    if ((await doneFold.count()) > 0 && (await doneFold.getAttribute('aria-expanded')) === 'false') await doneFold.click();
    const farewell = panel.getByRole('button', { name: /^#2 Add a farewell module, / });
    if (await farewell.getAttribute('aria-expanded') !== 'true') await farewell.click();
    // A `has` locator is resolved inside each card, so it is rooted at the page, not at the panel.
    const done = panel.locator('.task-card').filter({ has: page.getByRole('button', { name: /^#2 Add a farewell module, / }) });
    for (const fold of ['Prompt', 'Handoff']) await done.getByRole('button', { name: new RegExp(`^${fold}`) }).click();
    const run = await planCardFit(page, 'the run\'s #2');
    probes.planCardFitRun = run;

    // A draft at its widest: long titles, a long model and its effort, every badge, the edit controls.
    // The window is narrow enough here that the sidebar is a drawer, over the editor, and the planner a tab behind others.
    if (!await page.getByRole('navigation', { name: 'Sessions' }).isVisible()) await need(views).getByRole('tab', { name: /^Sessions/ }).click();
    await page.getByRole('button', { name: 'New session' }).click();
    if (await page.locator('.frame-drawer').isVisible()) await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+L');
    const box2 = page.getByRole('textbox', { name: 'Message the planner' });
    await box2.fill(FIT_GOAL);
    await box2.press('Enter');
    const widest = panel.getByRole('button', { name: /^#2 Find why the session lease heartbeat/ });
    await expect(widest).toBeVisible({ timeout: 60_000 });
    await widest.click();
    await panel.locator('.task-card').filter({ has: page.getByRole('button', { name: /^#2 Find why the session lease heartbeat/ }) }).getByRole('button', { name: /^Prompt/ }).click();
    const draft = await planCardFit(page, 'the draft\'s #2');
    probes.planCardFitDraft = draft;
    // The capture is the narrowest docked panel, where a card has the least room.
    await emulate(page, SIZES[0]);
    await setPane(page, 'Resize plan panel', paneBounds('plan', SIZES[0]).min);
    await unemulate(page);
    const found = [run, draft].flatMap((result) => Object.values(result)).flat().length;
    record.notes.push(`plan cards measured at the panel's minimum and default widths at every size, and in the ${NARROW.width}px drawer: ${found} problems`);
  });

  probes.activityBar = win ? await win.evaluate(() => [...document.querySelectorAll('nav[aria-label="Views"] button')].map((b) => {
    const r = b.getBoundingClientRect();
    const icon = b.querySelector('svg')?.getBoundingClientRect();
    return { name: b.getAttribute('aria-label') ?? b.textContent ?? '', button: `${Math.round(r.width)}x${Math.round(r.height)}`, icon: icon ? `${Math.round(icon.width)}x${Math.round(icon.height)}` : 'none' };
  })).catch((error: unknown) => String(error)) : 'no window';

  await state(win, 'daemon-stopped', 'The owned daemon stopped twice', async (record) => {
    const page = need(win);
    const kills: Record<string, unknown>[] = [];
    for (let i = 1; i <= 2; i++) {
      // Wait for the daemon of the moment: the first restart writes a new PID file.
      await expect.poll(() => pidOfDaemon(box.home, ownedPort) !== undefined && alive(pidOfDaemon(box.home, ownedPort) ?? 0), { timeout: 30_000 }).toBe(true);
      await expect(runnersKnown(page)).toBeAttached({ timeout: 30_000 });
      const pid = pidOfDaemon(box.home, ownedPort) ?? 0;
      process.kill(pid, 'SIGKILL');
      kills.push({ kill: i, pid, seen: await sampleChrome(page, 8_000) });
    }
    probes.ownedDaemonKilled = kills;
    record.notes.push('the owned daemon was killed once (the app restarted it unasked) and again (no second restart)');
  });

  // The layout persists per workspace, and the second launch should start from the defaults (prefs.ts).
  await win?.evaluate((repo) => {
    const bridge = (window as unknown as { ordewell: { prefs: { set: (key: string, value: unknown) => Promise<unknown> } } }).ordewell;
    return bridge.prefs.set('layouts', { [repo]: {} });
  }, box.repo).catch(() => undefined);
  await stubDialogs(app).catch(() => undefined);
  await closeApp(app);
  apps.splice(apps.indexOf(app), 1);
  await untilListening(ownedPort, false);

  // ----------------------------------------------------------- second launch
  // The app attaches to an external daemon on its own port, with no planner
  // provider. The session is first held by a VS Code window, which the app
  // cannot join, and then by a second daemon, which it joins (ADR-0063 H8).
  const appPort = await freePort();
  const holderPort = await freePort();
  const held: Record<string, unknown> = {};
  probes.held = held;
  let app2: ElectronApplication | undefined;
  let win2: Page | undefined;
  let attached: ChildProcess | undefined;
  let holder: ChildProcess | undefined;
  let sessionId = '';
  const workspace = encodeURIComponent(box.repo);
  try {
    attached = await startDaemon(box, appPort);
    holder = await startDaemon(box, holderPort);
    const sessions = await daemonCall(box, holderPort, 'GET', `/api/sessions?workspace=${workspace}`);
    // The plan-card-fit draft is a second session: the run is the one to hold.
    const listed = Array.isArray(sessions) ? sessions as { id?: unknown; goal?: unknown }[] : [];
    const first = listed.find((s) => s.goal === GOAL) ?? listed[0];
    if (typeof first?.id !== 'string') throw new Error(`the holder listed no session: ${JSON.stringify(sessions)}`);
    sessionId = first.id;
    held.sessionId = sessionId;
    held.holderPid = holder.pid;
    held.attachedPid = attached.pid;

    app2 = await launchApp(box, appEnv(box, appPort, started.port, { noProvider: true }), SWITCHES);
    apps.push(app2);
    watchConsole(app2, 'launch 2');
    await stubDialogs(app2);
    win2 = await workspaceWindow(app2, box.repo);
  } catch (error) {
    held.setupError = String(error);
  }

  await state(win2, 'no-provider', 'Workspace with no planner provider configured', async (record) => {
    const page = need(win2);
    await expect(runnersKnown(page)).toBeAttached({ timeout: 60_000 });
    await page.waitForTimeout(LOADING_GRACE_MS);
    const planner = page.getByRole('main', { name: 'Centre' });
    record.notes.push(`planner panel after ${LOADING_GRACE_MS / 1000} s: ${((await planner.textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)}`);
  });

  // A VS Code window holds a session in its own extension host, with no daemon
  // to join: its lease, as that host writes it, names this test's own live pid.
  const lease = path.join(box.repo, '.ordewell', 'sessions', sessionId, 'lease.json');
  const since = new Date().toISOString();
  const writeVsCodeLease = (): void => {
    if (!sessionId) return;
    fs.mkdirSync(path.dirname(lease), { recursive: true });
    fs.writeFileSync(lease, JSON.stringify({ hostId: 'tour-vscode', pid: process.pid, host: { kind: 'vscode' }, since, heartbeatAt: new Date().toISOString(), runnerGroups: [] }));
  };
  writeVsCodeLease();
  // Its heartbeat, so the lease is not judged stale while the states are captured.
  const vscodeHeartbeat = setInterval(writeVsCodeLease, 5_000);
  const openSession = async (page: Page): Promise<void> => {
    // Clicking the activity already shown collapses its sidebar.
    const sidebar = page.getByRole('navigation', { name: 'Sessions' });
    if (!await sidebar.isVisible()) await page.getByRole('navigation', { name: 'Views' }).getByRole('tab', { name: /^Sessions/ }).click();
    await sidebar.locator('button.session-row').filter({ hasText: GOAL }).first().click({ timeout: 30_000 });
  };

  try {
    await state(win2, 'held', 'Session held by a VS Code window', async () => {
      const page = need(win2);
      const banner = page.getByRole('region', { name: 'This session is open in a VS Code window' });
      if (!await banner.isVisible()) await openSession(page);
      await expect(banner).toBeVisible({ timeout: 30_000 });
      held.banner = (await banner.textContent())?.replace(/\s+/g, ' ').trim();
      held.plannerPanel = ((await page.getByRole('main', { name: 'Centre' }).textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    });

    if (win2) {
      const page = win2;
      // The banner's: the read-only chip beside the planner has one too.
      const button = page.getByRole('region', { name: 'This session is open in a VS Code window' }).getByRole('button', { name: 'Refresh', exact: true });
      held.refresh = await button.isVisible()
        ? await button.click().then(async () => ({ clicked: true, seen: await sampleChrome(page, 4_000) }))
        : { clicked: false, why: 'no "Refresh" button' };
    }

    await state(win2, 'held-read-only', 'Held session, Watch read-only', async () => {
      const page = need(win2);
      await page.getByRole('button', { name: 'Watch read-only', exact: true }).click({ timeout: 10_000 });
      await page.waitForTimeout(2_000);
      held.watchReadOnly = {
        seen: await sampleChrome(page, 2_000),
        editorText: ((await page.getByRole('main', { name: 'Centre' }).textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
      };
    });

    if (win2 && app2) {
      const page = win2;
      const button = page.getByRole('button', { name: 'Take over…', exact: true });
      if (await button.isVisible().catch(() => false)) {
        await button.click();
        const outcome = page.getByRole('region', { name: /^(Take over refused|Taken over)$/ });
        await outcome.waitFor({ timeout: 10_000 }).catch(() => undefined);
        held.takeOverWhileVsCodeLives = { outcome: (await outcome.textContent().catch(() => ''))?.replace(/\s+/g, ' ').trim(), asked: await dialogsAsked(app2) };
        await outcome.getByRole('button', { name: 'Dismiss' }).click().catch(() => undefined);
      } else {
        held.takeOverWhileVsCodeLives = { clicked: false, why: 'no "Take over…" button' };
      }
    }
  } finally {
    clearInterval(vscodeHeartbeat);
  }

  // The VS Code window closes the session, and the second daemon opens it.
  try {
    fs.rmSync(lease, { force: true });
    if (sessionId) await daemonCall(box, holderPort, 'POST', `/api/sessions/${encodeURIComponent(sessionId)}/load?workspace=${workspace}`);
  } catch (error) {
    held.holderLoadError = String(error);
  }

  await state(win2, 'joined', 'Session another daemon holds, joined live', async () => {
    const page = need(win2);
    const refresh = page.getByRole('region', { name: 'This session is open in a VS Code window' }).getByRole('button', { name: 'Refresh', exact: true });
    if (await refresh.isVisible()) await refresh.click();
    else await openSession(page);
    await expect(page.getByText(`Live in the daemon on port ${holderPort} (pid ${holder?.pid ?? ''}), shared.`)).toBeVisible({ timeout: 30_000 });
    await expect(await daemonDetail(page)).toContainText(`Joined :${holderPort}`);
    // Closed again, so the state's capture shows the row as it rests.
    await page.getByRole('contentinfo').locator('.frame-status-daemon').blur();
    await expect(page.getByRole('region', { name: /^Held by|^Can't join|VS Code window/ })).toHaveCount(0);
    held.joined = {
      seen: await sampleChrome(page, 2_000),
      plannerPanel: ((await page.getByRole('main', { name: 'Centre' }).textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
    };
  });

  await state(win2, 'holder-exited', 'The joined daemon exited: Continue here', async () => {
    const page = need(win2);
    holder?.kill('SIGKILL');
    await untilListening(holderPort, false);
    await expect(page.getByRole('region', { name: `The daemon on :${holderPort} that held this session has exited.` })).toBeVisible({ timeout: 60_000 });
  });

  if (win2) {
    const page = win2;
    const gone = page.getByRole('region', { name: /has exited\.$/ });
    const button = gone.getByRole('button', { name: 'Continue here' });
    if (await button.isVisible().catch(() => false)) {
      await button.click();
      const leasePid: unknown = await gone.waitFor({ state: 'hidden', timeout: 30_000 })
        .then(() => (JSON.parse(fs.readFileSync(lease, 'utf8')) as { pid?: unknown }).pid)
        .catch((error: unknown) => String(error));
      held.continueHere = { seen: await sampleChrome(page, 4_000), leasePid, attachedPid: attached?.pid };
    } else {
      held.continueHere = { clicked: false, why: 'no "Continue here" button' };
    }
  }

  await state(win2, 'reconnecting', 'Reconnecting banner (the attached daemon stopped)', async () => {
    const page = need(win2);
    attached?.kill('SIGKILL');
    await expect(page.getByRole('heading', { name: 'Reconnecting to the daemon…' })).toBeVisible({ timeout: 60_000 });
  });

  // ------------------------------------------------------------ third launch
  // The runners the machine does not have. The daemon is the real one, with the
  // runner list and the model errors answered in main's proxy (fixtures.ts), so
  // each window draws what a daemon that found these agents would make it draw.
  await closeApp(app2);
  if (app2) apps.splice(apps.indexOf(app2), 1);
  const thirdPort = await freePort();
  // The real daemon judges the plan's runners: Cline's credential hook finds no
  // key it may hand over (the mock's endpoint is not one Cline reaches), which
  // withholds Cline from the planner (ADR-0052), so it is given one of its own.
  const app3 = await launchApp(box, { ...appEnv(box, thirdPort, started.port, { persona: 'desktop-tour-runners', runners: ALL_RUNNERS }), CLINE_API_KEY: 'mock-cline-key' }, SWITCHES);
  apps.push(app3);
  ports.push(thirdPort);
  watchConsole(app3, 'launch 3');
  await stubDialogs(app3).catch(() => undefined);
  const welcome3 = await app3.firstWindow();
  await expect(welcome3.locator('.welcome-runner[data-state]').first()).toBeVisible({ timeout: 60_000 }).catch(() => undefined);
  const answerRunnersWith = async (faked: Parameters<typeof fakeDaemon>[1]): Promise<void> => {
    await fakeDaemon(app3, faked);
    await welcome3.reload();
  };

  await answerRunnersWith(NONE_INSTALLED);
  // Folded under how to install one; opened here so the install cards are measured too.
  await welcome3.getByText(/^More agents/).click({ timeout: 60_000 }).catch(() => undefined);
  await state(welcome3, 'welcome-none-installed', 'Welcome with no agent installed: how to install one, and every install card with More agents open', async () => {
    await expect(welcome3.getByRole('button', { name: 'Copy the Claude Code install command' })).toBeVisible();
    await expect(welcome3.locator('.welcome-runner[data-state="missing"]')).toHaveCount(RUNNER_IDS.length, { timeout: 60_000 });
    await expect(welcome3.getByRole('button', { name: 'Docs' })).toHaveCount(RUNNER_IDS.length);
    await expect(welcome3.locator('.welcome-recent[data-state="loading"]')).toHaveCount(0, { timeout: 30_000 });
  }, {
    ensure: async () => { await welcome3.locator(`.welcome-runner[data-runner="${RUNNER_IDS[RUNNER_IDS.length - 1]}"]`).evaluate((el) => el.scrollIntoView({ block: 'end' })); },
  });

  await answerRunnersWith(DETECTION_FAILED);
  await state(welcome3, 'welcome-detect-failed', 'Welcome when the daemon could not detect the runners', async () => {
    await expect(welcome3.getByText('The daemon did not list its runners')).toBeVisible({ timeout: 60_000 });
  });

  await answerRunnersWith(MIXED);
  await state(welcome3, 'welcome-runners-mixed', 'Welcome with signed-in, signed-out (login and key), off and too-old runners', async () => {
    await expect(welcome3.locator('.welcome-runner[data-state]')).toHaveCount(RUNNER_IDS.length, { timeout: 60_000 });
    await expect(welcome3.locator('.welcome-runner[data-runner="codex"]').getByRole('button', { name: 'Log in' })).toBeVisible();
    await expect(welcome3.locator('.welcome-runner[data-runner="qwen-code"]').getByRole('button', { name: 'Set API key…' })).toBeVisible();
    await expect(welcome3.locator('.welcome-runner[data-runner="cline"]')).toContainText('older than');
    await expect(welcome3.locator('.welcome-recent[data-state="loading"]')).toHaveCount(0, { timeout: 30_000 });
  }, {
    // At 1280x800 the last rows of runner cards are below the fold, and they hold the key and too-old cards; More agents (Pi, goose, Antigravity CLI, Grok Build, Kimi Code) ends the row.
    ensure: async () => { await welcome3.locator('.welcome-more').evaluate((el) => el.scrollIntoView({ block: 'end' })); },
  });

  await state(welcome3, 'key-dialog', 'The key entry open over the welcome window, for Qwen Code', async () => {
    await welcome3.locator('.welcome-runner[data-runner="qwen-code"]').getByRole('button', { name: 'Set API key…' }).click();
    const dialog = welcome3.getByRole('dialog', { name: 'API key for OpenRouter' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('API key').fill('sk-or-v1-0123456789abcdef');
    await pause(welcome3, 400);
  });
  await welcome3.keyboard.press('Escape');

  const win3 = await openFolder(app3, welcome3, box.repo).catch(() => undefined);
  const settingsOf = (page: Page): Locator => page.getByRole('heading', { name: 'Runners' });
  // A resize or a theme change resets the tab's scroll, so each shot puts the runner rows back at the top.
  const runnersToTop = async (page: Page): Promise<void> => {
    await settingsOf(page).evaluate((el) => el.scrollIntoView({ block: 'start' }));
  };

  await state(win3, 'planner-signed-out', 'The planner\'s first screen with Codex and Qwen Code signed out', async () => {
    const page = need(win3);
    await page.getByRole('button', { name: 'New session' }).click();
    await expect(page.locator('.planner-auth-row[data-runner="codex"]')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.planner-auth-row[data-runner="qwen-code"]')).toBeVisible();
    // The planners are drawn as soon as the runner list answers, but the model catalog answers
    // later. The setup panel that holds the model picker is closed in a short window and open in a
    // taller one, so the visible-text wait passes at the first size and a later size opens the panel
    // on "Loading models…". Wait for the catalog itself, shown or not.
    await expect(page.getByText('Loading models…', { exact: true })).toHaveCount(0, { timeout: 60_000 });
  });

  await state(win3, 'settings-runners-mixed', 'Settings, Runners: flags, reasons, Log in and Set API key in each row', async () => {
    const page = need(win3);
    await page.getByRole('button', { name: /^Settings/ }).first().click();
    await expect(settingsOf(page)).toBeVisible({ timeout: 30_000 });
    await settingsOf(page).scrollIntoViewIfNeeded();
    await expect(page.locator('.settings-runner')).toHaveCount(RUNNER_IDS.length, { timeout: 30_000 });
    await pause(page, 600);
  }, { ensure: () => runnersToTop(need(win3)) });

  await state(win3, 'settings-allowlist-error', 'Settings, a signed-out runner\'s model picker open on its error', async () => {
    const page = need(win3);
    await page.getByRole('button', { name: 'Edit Codex models' }).click();
    await expect(page.locator('.settings-runner').filter({ hasText: 'Codex' }).getByText('Codex is not signed in. Sign in with /login codex')).toBeVisible({ timeout: 30_000 });
    await pause(page, 400);
  }, { ensure: () => runnersToTop(need(win3)) });

  await state(win3, 'settings-key-dialog', 'Settings: the key entry open over the window, for Gemini CLI', async () => {
    const page = need(win3);
    await page.locator('.settings-runner').filter({ hasText: 'Gemini CLI' }).getByRole('button', { name: 'Set API key…' }).click();
    const dialog = page.getByRole('dialog', { name: 'API key for Google' });
    await expect(dialog).toBeVisible();
    await pause(page, 400);
  });
  await win3?.keyboard.press('Escape');

  await state(win3, 'graph-signed-out', 'The plan graph with Qwen Code and Gemini CLI signed out, and every new runner by name', async () => {
    const page = need(win3);
    const sidebar = page.getByRole('navigation', { name: 'Sessions' });
    if (!await sidebar.isVisible()) await page.getByRole('navigation', { name: 'Views' }).getByRole('tab', { name: /^Sessions/ }).click();
    await page.getByRole('button', { name: 'New session' }).click();
    if (await page.locator('.frame-drawer').isVisible()) await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+L');
    const message = page.getByRole('textbox', { name: 'Message the planner' });
    await message.fill(RUNNERS_GOAL);
    await message.press('Enter');
    const plan = page.getByRole('complementary', { name: 'Plan', exact: true });
    await expect(plan.locator('.ow-runner-cursor-agent').first()).toBeVisible({ timeout: 60_000 });
    await plan.getByRole('button', { name: 'Open the plan graph' }).click({ timeout: 30_000 });
    const graph = page.getByRole('main', { name: 'Centre' }).getByRole('grid', { name: 'Plan graph' });
    await expect(graph.locator('.graph-card').first()).toBeVisible({ timeout: 30_000 });
    // One task has them all behind it, more than a row draws: the whole plan has each as a card.
    await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Whole plan' }).click();
    for (const runner of ['copilot-cli', 'qwen-code', 'cline', 'gemini-cli', 'cursor-agent']) {
      const badge = plan.locator(`.ow-runner-${runner}`).first();
      await expect(badge).toBeAttached();
      await expect(graph.locator('.graph-card-who').filter({ hasText: await badge.textContent() ?? '' }).first()).toBeAttached();
    }
    await pause(page, 600);
  });


  await state(win3, 'planner-harness-models', 'A coding agent as the planner: its own models and thinking effort', async (record) => {
    const page = need(win3);
    await page.getByRole('main', { name: 'Centre' }).getByRole('tab', { name: 'Planner' }).click().catch(() => undefined);
    const setup = page.locator('.setup-panel-toggle');
    if (await setup.getAttribute('aria-expanded') === 'false') await setup.click();
    await page.locator('.planner-pill', { hasText: 'Claude Code' }).first().click();

    // The chat lists Claude Code's own catalog, not the vendor's.
    const trigger = page.locator('.setup-panel .model-picker-trigger');
    await expect(trigger).toContainText(/Sonnet|Opus|Haiku|Fable/, { timeout: 60_000 });
    await trigger.click();
    const models = page.locator('.setup-panel .model-picker-item');
    await expect(models.first()).toBeVisible({ timeout: 30_000 });
    record.notes.push(`Claude Code as the planner offers ${await models.count()} models`);
    await models.filter({ hasText: 'Sonnet' }).first().click();
    await page.locator('.setup-panel .variant-select').selectOption('high');
    await pause(page, 800);
  });

  await state(win3, 'planner-model-reopened', 'The picked model and effort after reopening the window', async (record) => {
    const page = need(win3);
    await page.reload();
    await page.getByRole('main', { name: 'Centre' }).getByRole('tab', { name: 'Planner' }).click().catch(() => undefined);
    await expect(page.locator('.setup-panel-toggle')).toBeVisible({ timeout: 60_000 });
    const setup = page.locator('.setup-panel-toggle');
    if (await setup.getAttribute('aria-expanded') === 'false') await setup.click();
    await expect(page.locator('.setup-panel .model-picker-trigger')).toContainText('Sonnet', { timeout: 60_000 });
    await expect(page.locator('.setup-panel .variant-select')).toHaveValue('high');
    record.notes.push('the planner model and effort came back from the shared settings after a reload');
  });


  writeReport();

  const unreached = states.filter((s) => !s.reached);
  expect(unreached.map((s) => `${s.id}: ${s.error ?? ''}`), 'every state of the tour is reached').toEqual([]);
  if (STRICT) {
    const failures = states.flatMap((s) => s.shots.flatMap((shot) => shot.checks.filter((c) => !c.pass).map((c) => `${shot.file} ${c.id}: ${c.details[0] ?? ''}`)));
    expect([...failures, ...fitFailures], 'TOUR_STRICT: every layout check passes').toEqual([]);
  }
});
