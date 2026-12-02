/**
 * The planner's composer grows a row when the typed text wraps, and holds
 * still in between: at the character that exactly fills a line it neither
 * jumps to a new row and back nor toggles a scrollbar, frame after frame.
 *
 * At 110% zoom a row is a fractional height, so a field heighted to its
 * rounded scrollHeight can overflow by under a pixel and show the app's
 * 6px scrollbar (styles.css `::-webkit-scrollbar`). Near a line end the text
 * then fits one row without that scrollbar and wraps with it, and each
 * re-measure flipped the answer: the loop the owner saw.
 */
import { expect, test, type Locator } from '@playwright/test';
import { startFirstRun, type FirstRun } from './firstRunHarness';

let run: FirstRun | undefined;

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await run?.finish(testInfo);
  run = undefined;
});

interface Frame { readonly height: number; readonly width: number; readonly scrollbar: boolean }

/** The composer's height and text width over `frames` consecutive animation frames. */
async function framesOf(composer: Locator, frames: number): Promise<Frame[]> {
  return composer.evaluate(async (field, count) => {
    const seen: Frame[] = [];
    for (let i = 0; i < count; i += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const box = field as HTMLTextAreaElement;
      // The textarea has no border, so a client width short of its box is a scrollbar's.
      seen.push({ height: box.offsetHeight, width: box.clientWidth, scrollbar: box.clientWidth < box.offsetWidth });
    }
    return seen;
  }, frames);
}

const ZOOM = 1.1;
// Words, as a message is typed, long enough to cross several line ends: each is a chance to land in the scrollbar's few pixels.
const MESSAGE = 'Plan a change that moves the settings page onto the new layout and keeps every link it has today working as before, then check each one. After that, add a test for the redirect from the old path, update the docs page that describes the settings, and make sure the sidebar highlights the new entry.';

test('the composer holds one height, with no scrollbar, while text grows past each line end', async () => {
  run = await startFirstRun('ordewell-firstrun-composer-');
  const { app, win, composer } = run;
  const width = await win.evaluate(() => window.innerWidth);
  await app.evaluate(({ BrowserWindow }, factor) => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.setZoomFactor(factor);
  }, ZOOM);
  await win.waitForFunction((expected) => Math.abs(window.innerWidth - expected) <= 1, Math.round(width / ZOOM));
  await expect(composer).toBeEditable();
  await composer.fill('');
  const empty = (await framesOf(composer, 1))[0]!;

  const unsteady: string[] = [];
  const scrolled: number[] = [];
  let typed = '';
  for (const char of MESSAGE) {
    await composer.pressSequentially(char);
    typed += char;
    const seen = await framesOf(composer, 10);
    const settled = seen.at(-1)!;
    if (seen.some((frame) => frame.height !== settled.height || frame.width !== settled.width)) {
      unsteady.push(`${typed.length} chars: ${seen.map((frame) => `${frame.height}h/${frame.width}w`).join(' ')}`);
    }
    if (settled.scrollbar) scrolled.push(typed.length);
  }

  // The message wrapped, so line ends were crossed: else the checks above proved nothing.
  expect((await framesOf(composer, 1))[0]!.height, 'the composer grew past one row').toBeGreaterThan(empty.height);
  expect(unsteady, 'frames where the composer changed size with no keystroke').toEqual([]);
  // The message stays under the composer's cap, so nothing in it needs scrolling.
  expect(scrolled, 'lengths at which the composer showed a scrollbar').toEqual([]);
});

test('past its cap the composer and its highlight backdrop wrap text at one width', async () => {
  run = await startFirstRun('ordewell-firstrun-composer-');
  const { composer } = run;
  await expect(composer).toBeEditable();
  // The slash token sits where only the scrollbar's few pixels decide its row.
  await composer.fill(`${'x'.repeat(100)} /grilling\n${'filler row\n'.repeat(20)}last row`);

  const seen = await composer.evaluate((field) => {
    const box = field as HTMLTextAreaElement;
    const backdrop = box.previousElementSibling as HTMLElement;
    return {
      scrollbar: box.offsetWidth - box.clientWidth,
      field: { width: box.clientWidth, height: box.scrollHeight },
      backdrop: { width: backdrop.clientWidth, height: backdrop.scrollHeight },
    };
  });

  expect(seen.scrollbar, 'the composer scrolls').toBeGreaterThan(0);
  expect(seen.backdrop).toEqual(seen.field);
});

// A textarea gives a final newline a row of its own for the caret; pre-wrapped text in a block does not.
test('a message ending in a newline scrolls its highlight backdrop to the same row', async () => {
  run = await startFirstRun('ordewell-firstrun-composer-');
  const { composer } = run;
  await expect(composer).toBeEditable();
  await composer.fill(`${'filler row\n'.repeat(15)}visible /grilling\n${'filler row\n'.repeat(3)}`);

  const seen = await composer.evaluate(async (field) => {
    const box = field as HTMLTextAreaElement;
    const backdrop = box.previousElementSibling as HTMLElement;
    box.scrollTop = box.scrollHeight;
    // The backdrop follows on the scroll event, which the next frame delivers.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      field: { height: box.scrollHeight, top: box.scrollTop },
      backdrop: { height: backdrop.scrollHeight, top: backdrop.scrollTop },
    };
  });

  expect(seen.field.top, 'the composer scrolled').toBeGreaterThan(0);
  expect(seen.backdrop).toEqual(seen.field);
});
