import { existsSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { describe, expect, it } from 'vitest';
import { droppedPaths, readClipboardImage, takeFile } from '../attachFiles';

function folderWith(...names: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ow-drop-'));
  for (const name of names) writeFileSync(path.join(dir, name), 'x');
  return dir;
}

describe('droppedPaths', () => {
  // A backslash-escaped drop is a POSIX terminal's, and a Windows temp folder's path is full of backslashes.
  it.skipIf(process.platform === 'win32')('reads a dragged file whose spaces the terminal escaped', () => {
    const dir = folderWith('My Shot 1.png');
    const dropped = `${dir}/My\\ Shot\\ 1.png`;
    expect(droppedPaths(dropped, { cwd: dir, platform: 'darwin' })).toEqual([path.join(dir, 'My Shot 1.png')]);
  });

  it('reads several dropped files, one quoted, one escaped', () => {
    const dir = folderWith('a b.jpg', 'c d.pdf');
    expect(droppedPaths(`'a b.jpg' c\\ d.pdf\n`, { cwd: dir, platform: 'linux' })).toEqual([path.join(dir, 'a b.jpg'), path.join(dir, 'c d.pdf')]);
  });

  it('reads a quoted Windows path, whose backslashes are separators', () => {
    const dir = folderWith('shot.png');
    expect(droppedPaths(`"${path.join(dir, 'shot.png')}"`, { cwd: dir, platform: 'win32' })).toEqual([path.join(dir, 'shot.png')]);
  });

  it('reads a file:// URL', () => {
    const dir = folderWith('my shot.webp');
    expect(droppedPaths(pathToFileURL(path.join(dir, 'my shot.webp')).href, { cwd: dir, platform: 'linux' })).toEqual([path.join(dir, 'my shot.webp')]);
  });

  it('leaves text that only looks like a path to type', () => {
    const dir = folderWith('shot.png', 'notes.txt');
    for (const text of ['missing.png', 'shot.png missing.png', 'notes.txt', 'look at shot.png', '', '  ', `'shot.png`]) {
      expect(droppedPaths(text, { cwd: dir, platform: 'darwin' }), text).toEqual([]);
    }
  });
});

/** Core's attachment fixtures (models/__tests__/fixtures/attachments), as real encoders wrote them. */
const PNG_3X2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNwaDgAQQxwFgBXFAkBu3uNvAAAAABJRU5ErkJggg==', 'base64');
const PNG_2001X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAB9EAAAABCAIAAADmXckUAAAAIklEQVR42u3CQREAAAgDIKMtmtGMZoh94Zjsqaqqqqqq/QeEg7om3fhJewAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.3\n%%EOF\n');
const MB = 1024 * 1024;
/** `head` followed by zeros up to `bytes`: a file of that size its header still names. */
const padded = (head: Buffer, bytes: number) => Buffer.concat([head, Buffer.alloc(bytes - head.length)]);

describe('takeFile', () => {
  it('takes a PNG as it is, with its size in pixels', () => {
    expect(takeFile(PNG_3X2, 'shot.png')).toEqual({
      file: { name: 'shot.png', mime: 'image/png', kind: 'image', bytes: PNG_3X2.length, width: 3, height: 2, data: PNG_3X2.toString('base64') },
    });
  });

  it('takes a PDF', () => {
    expect(takeFile(PDF, 'spec.pdf')).toMatchObject({ file: { name: 'spec.pdf', mime: 'application/pdf', kind: 'pdf' } });
  });

  it('refuses an image over 2000 px, since the terminal does not shrink it', () => {
    expect(takeFile(PNG_2001X1, 'wide.png')).toEqual({ refused: 'wide.png is 2001×1 px, over 2000 px on its long side: resize it first.' });
  });

  it('refuses an image over 5 MB', () => {
    expect(takeFile(padded(PNG_3X2, 6 * MB), 'big.png')).toEqual({ refused: 'big.png is 6.0 MB, over the 5 MB an image may be: resize it first.' });
  });

  it('refuses an image over 20 MB before reading it', () => {
    expect(takeFile(padded(PNG_3X2, 21 * MB), 'huge.png')).toEqual({ refused: 'huge.png is 21.0 MB, over the 20 MB a file may be: resize it first.' });
  });

  it('refuses a PDF over 20 MB without asking to resize it', () => {
    expect(takeFile(padded(PDF, 21 * MB), 'book.pdf')).toEqual({ refused: 'book.pdf is 21.0 MB, over the 20 MB a file may be.' });
  });

  it('refuses a file that is no image or PDF it can send', () => {
    expect(takeFile(Buffer.from('GIF89a'), 'anim.gif')).toEqual({ refused: 'anim.gif is not a PNG, JPEG or WebP image or a PDF.' });
    expect(takeFile(Buffer.alloc(0), 'empty.png')).toEqual({ refused: 'empty.png is empty.' });
  });
});

interface HelperCall { command: string; args: readonly string[]; env?: Record<string, string>; stdoutTo?: string }

/** Helpers that answer as a clipboard holding `image` would, `installed` the binaries this host has. */
function helpers(platform: NodeJS.Platform, { image = PNG_3X2, installed = [] as string[], env = {} as NodeJS.ProcessEnv, exit = 0, fail = false } = {}) {
  const calls: HelperCall[] = [];
  return {
    calls,
    helpers: {
      platform,
      env,
      hasBin: (bin: string) => installed.includes(bin),
      run: async (command: string, args: readonly string[], options: { env?: Record<string, string>; stdoutTo?: string }) => {
        calls.push({ command, args, ...options });
        if (fail) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' });
        // Each helper writes where it was told: osascript to its last argument, PowerShell to the variable, the others to stdout.
        const out = options.stdoutTo ?? options.env?.ORDEWELL_PASTE_TO ?? args[args.length - 1];
        if (exit === 0) writeFileSync(out, image);
        return exit;
      },
    },
  };
}

describe('readClipboardImage', () => {
  it('reads the PNG on a Mac clipboard with osascript, into a scratch folder it then removes', async () => {
    const { calls, helpers: h } = helpers('darwin');
    expect(await readClipboardImage(h)).toEqual({ bytes: new Uint8Array(PNG_3X2) });
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe('osascript');
    expect(calls[0].args.join(' ')).toContain('«class PNGf»');
    expect(existsSync(path.dirname(calls[0].args[calls[0].args.length - 1]))).toBe(false);
  });

  it('reads the clipboard image on Windows with PowerShell', async () => {
    const { calls, helpers: h } = helpers('win32');
    expect(await readClipboardImage(h)).toEqual({ bytes: new Uint8Array(PNG_3X2) });
    expect(calls[0].command).toBe('powershell.exe');
    expect(calls[0].args.join(' ')).toContain('Clipboard]::GetImage()');
  });

  it('reads it with wl-paste on Wayland', async () => {
    const { calls, helpers: h } = helpers('linux', { installed: ['wl-paste', 'xclip'], env: { WAYLAND_DISPLAY: 'wayland-0' } });
    expect(await readClipboardImage(h)).toEqual({ bytes: new Uint8Array(PNG_3X2) });
    expect(calls[0]).toMatchObject({ command: 'wl-paste', args: ['--no-newline', '--type', 'image/png'] });
  });

  it('reads it with xclip on X11', async () => {
    const { calls, helpers: h } = helpers('linux', { installed: ['wl-paste', 'xclip'] });
    expect(await readClipboardImage(h)).toEqual({ bytes: new Uint8Array(PNG_3X2) });
    expect(calls[0]).toMatchObject({ command: 'xclip', args: ['-selection', 'clipboard', '-t', 'image/png', '-o'] });
  });

  it('says what to install on a Linux with neither helper', async () => {
    const { calls, helpers: h } = helpers('linux');
    expect(await readClipboardImage(h)).toEqual({
      message: 'Pasting an image needs wl-paste (Wayland) or xclip (X11), and neither is installed: install one, or drag the image file in.',
    });
    expect(calls).toEqual([]);
  });

  it('says so when a helper cannot start, rather than throw', async () => {
    const { helpers: h } = helpers('darwin', { fail: true });
    expect(await readClipboardImage(h)).toEqual({ message: 'Could not read the clipboard: osascript did not start (spawn osascript ENOENT).' });
  });

  it('says the clipboard holds no image when the helper finds none', async () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const { helpers: h } = helpers(platform, { exit: 1 });
      expect(await readClipboardImage(h)).toEqual({ message: 'The clipboard holds no image to paste.' });
    }
  });
});
